//! How a node engages the agent relative to its blockers.
//!
//! Pure logic: given a strategy and the upstream context (built by the runner
//! from a node's completed blockers), decide whether to start a fresh
//! conversation with the blockers' output injected, or resume the single
//! blocker's conversation.

use serde::{Deserialize, Serialize};

use crate::agent::SessionId;

/// Per-node policy, serialized in TOML as `"new"`, `"share"`, or `{ auto = 75 }`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(try_from = "EngagementRepr", into = "EngagementRepr")]
pub enum EngagementStrategy {
    /// Fresh session; inject blocker outputs into the prompt.
    NewConversation,
    /// Resume the blocker's conversation when there is exactly one blocker;
    /// joins inject every parent instead because no backend can resume multiple
    /// conversations into one.
    #[default]
    ShareConversation,
    /// Share until context usage reaches `threshold_pct`, then start fresh + inject.
    Auto { threshold_pct: u8 },
}

impl EngagementStrategy {
    pub fn label(self) -> String {
        match self {
            EngagementStrategy::NewConversation => "new".to_string(),
            EngagementStrategy::ShareConversation => "share".to_string(),
            EngagementStrategy::Auto { threshold_pct } => format!("auto {threshold_pct}%"),
        }
    }

    /// Cycle order used by the editor's `e` keybinding.
    pub fn next(self) -> EngagementStrategy {
        match self {
            EngagementStrategy::NewConversation => EngagementStrategy::ShareConversation,
            EngagementStrategy::ShareConversation => EngagementStrategy::Auto { threshold_pct: 75 },
            EngagementStrategy::Auto { .. } => EngagementStrategy::NewConversation,
        }
    }
}

/// TOML wire form for [`EngagementStrategy`].
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum EngagementRepr {
    Named(String),
    Auto { auto: u8 },
}

impl TryFrom<EngagementRepr> for EngagementStrategy {
    type Error = String;

    fn try_from(repr: EngagementRepr) -> Result<Self, Self::Error> {
        match repr {
            EngagementRepr::Named(name) => match name.as_str() {
                "new" => Ok(EngagementStrategy::NewConversation),
                "share" => Ok(EngagementStrategy::ShareConversation),
                other => Err(format!(
                    "unknown engagement `{other}` (use \"new\", \"share\", or {{ auto = N }})"
                )),
            },
            EngagementRepr::Auto { auto } => Ok(EngagementStrategy::Auto {
                threshold_pct: auto,
            }),
        }
    }
}

impl From<EngagementStrategy> for EngagementRepr {
    fn from(strategy: EngagementStrategy) -> Self {
        match strategy {
            EngagementStrategy::NewConversation => EngagementRepr::Named("new".to_string()),
            EngagementStrategy::ShareConversation => EngagementRepr::Named("share".to_string()),
            EngagementStrategy::Auto { threshold_pct } => EngagementRepr::Auto {
                auto: threshold_pct,
            },
        }
    }
}

/// Context drawn from a node's completed blockers.
#[derive(Debug, Clone)]
pub struct Upstream<'a> {
    /// Primary (first) blocker's session, used when resuming.
    pub lineage_session: Option<&'a SessionId>,
    /// Every blocker's output, already labeled by id (and title), for injection.
    pub injection: String,
    /// Number of effective upstream blockers.
    pub blocker_count: usize,
    /// Primary blocker's context usage as a percentage of the window.
    pub context_pct: Option<u8>,
}

/// The concrete decision the runner acts on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Engagement {
    New { inject: Option<String> },
    Resume { session_id: SessionId },
}

/// Turn a strategy + upstream context into a concrete engagement.
///
/// `resume_supported` comes from `Agent::supports_resume()`. When resuming is not
/// possible (unsupported agent, no blockers, or no recorded session) `Share`/`Auto`
/// transparently fall back to a fresh conversation with the blockers' output
/// injected.
pub fn decide_engagement(
    strategy: EngagementStrategy,
    upstream: Option<Upstream<'_>>,
    resume_supported: bool,
) -> Engagement {
    // The blocker output to inject when starting fresh; computed once and consumed
    // by whichever arm wins (Resume ignores it).
    let inject = upstream
        .as_ref()
        .map(|u| u.injection.clone())
        .filter(|s| !s.trim().is_empty());

    match strategy {
        EngagementStrategy::NewConversation => Engagement::New { inject },
        EngagementStrategy::ShareConversation => resume_or_new(&upstream, resume_supported, inject),
        EngagementStrategy::Auto { threshold_pct } => {
            let over_threshold = upstream
                .as_ref()
                .and_then(|u| u.context_pct)
                .map(|pct| pct >= threshold_pct)
                .unwrap_or(false);
            if over_threshold {
                Engagement::New { inject }
            } else {
                resume_or_new(&upstream, resume_supported, inject)
            }
        }
    }
}

fn resume_or_new(
    upstream: &Option<Upstream<'_>>,
    resume_supported: bool,
    inject: Option<String>,
) -> Engagement {
    if resume_supported {
        if let Some(session) = upstream
            .as_ref()
            .filter(|u| u.blocker_count == 1)
            .and_then(|u| u.lineage_session)
        {
            return Engagement::Resume {
                session_id: session.clone(),
            };
        }
    }
    Engagement::New { inject }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn upstream(session: Option<&SessionId>, pct: Option<u8>) -> Upstream<'_> {
        Upstream {
            lineage_session: session,
            injection: "out".to_string(),
            blocker_count: 1,
            context_pct: pct,
        }
    }

    fn join_upstream<'a>(session: Option<&'a SessionId>) -> Upstream<'a> {
        Upstream {
            lineage_session: session,
            injection: "left\nright".to_string(),
            blocker_count: 2,
            context_pct: Some(10),
        }
    }

    #[test]
    fn default_engagement_is_share() {
        assert_eq!(
            EngagementStrategy::default(),
            EngagementStrategy::ShareConversation
        );
    }

    #[test]
    fn new_injects_blocker_output() {
        let session = SessionId("s".into());
        let got = decide_engagement(
            EngagementStrategy::NewConversation,
            Some(upstream(Some(&session), None)),
            true,
        );
        assert_eq!(
            got,
            Engagement::New {
                inject: Some("out".into())
            }
        );
    }

    #[test]
    fn share_resumes_when_supported() {
        let session = SessionId("s".into());
        let got = decide_engagement(
            EngagementStrategy::ShareConversation,
            Some(upstream(Some(&session), None)),
            true,
        );
        assert_eq!(
            got,
            Engagement::Resume {
                session_id: session
            }
        );
    }

    #[test]
    fn share_degrades_to_new_without_resume_support() {
        let session = SessionId("s".into());
        let got = decide_engagement(
            EngagementStrategy::ShareConversation,
            Some(upstream(Some(&session), None)),
            false,
        );
        assert_eq!(
            got,
            Engagement::New {
                inject: Some("out".into())
            }
        );
    }

    #[test]
    fn share_with_multiple_blockers_injects_all_context() {
        let session = SessionId("left".into());
        let got = decide_engagement(
            EngagementStrategy::ShareConversation,
            Some(join_upstream(Some(&session))),
            true,
        );
        assert_eq!(
            got,
            Engagement::New {
                inject: Some("left\nright".into())
            }
        );
    }

    #[test]
    fn auto_switches_to_new_over_threshold() {
        let session = SessionId("s".into());
        let below = decide_engagement(
            EngagementStrategy::Auto { threshold_pct: 75 },
            Some(upstream(Some(&session), Some(50))),
            true,
        );
        assert_eq!(
            below,
            Engagement::Resume {
                session_id: session.clone()
            }
        );

        let join_below = decide_engagement(
            EngagementStrategy::Auto { threshold_pct: 75 },
            Some(join_upstream(Some(&session))),
            true,
        );
        assert_eq!(
            join_below,
            Engagement::New {
                inject: Some("left\nright".into())
            }
        );

        let above = decide_engagement(
            EngagementStrategy::Auto { threshold_pct: 75 },
            Some(upstream(Some(&session), Some(90))),
            true,
        );
        assert_eq!(
            above,
            Engagement::New {
                inject: Some("out".into())
            }
        );
    }

    #[test]
    fn zero_blockers_is_a_fresh_conversation() {
        let got = decide_engagement(EngagementStrategy::ShareConversation, None, true);
        assert_eq!(got, Engagement::New { inject: None });
    }
}
