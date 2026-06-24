//! Looper: a ratatui TUI for building and running agent loops.

mod agent;
mod checkpoint;
mod cli;
mod engagement;
mod git;
mod planner;
mod review;
mod run;
mod tree;
mod tui;
mod workflow;
mod worktree;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use clap::Parser;

use cli::{Cli, Commands};
use tree::{AgentKind, SandboxMode, Tree};

#[tokio::main]
async fn main() -> Result<()> {
    let mut cli = Cli::parse();
    let cwd = resolve_cwd(cli.cwd.clone())?;
    let agent_override: Option<AgentKind> = cli.agent.map(Into::into);
    let headless = cli.headless;
    let command = cli.command.take().unwrap_or(Commands::Edit { path: None });

    match command {
        Commands::Edit { path } => {
            let mut tree = with_cwd(load_or_new(path.as_deref())?, &cwd);
            let default = agent_override.unwrap_or(tree.agent);
            apply_cli_agent_config(&cli, &mut tree, default)?;
            tui::run(tree, path, default, false).await
        }
        Commands::New { path } => {
            let mut tree = with_cwd(Tree::default(), &cwd);
            let default = agent_override.unwrap_or(tree.agent);
            apply_cli_agent_config(&cli, &mut tree, default)?;
            std::fs::write(&path, tree.to_toml()?)
                .with_context(|| format!("failed to create {}", path.display()))?;
            tui::run(tree, Some(path), default, false).await
        }
        Commands::Run { path } => {
            let mut tree = with_cwd(load_tree(&path)?, &cwd);
            let default = agent_override.unwrap_or(tree.agent);
            apply_cli_agent_config(&cli, &mut tree, default)?;
            if headless {
                run_headless(tree, default, Some(path)).await
            } else {
                tui::run(tree, Some(path), default, true).await
            }
        }
        Commands::Loop { path } => {
            let text = std::fs::read_to_string(&path)
                .with_context(|| format!("failed to read {}", path.display()))?;
            let mut tree = with_cwd(workflow::WorkflowSpec::from_toml(&text)?.into_tree(), &cwd);
            let default = agent_override.unwrap_or(tree.agent);
            apply_cli_agent_config(&cli, &mut tree, default)?;
            if headless {
                run_headless(tree, default, None).await
            } else {
                tui::run(tree, None, default, true).await
            }
        }
        Commands::Plan { prompt, out } => {
            let kind = agent_override.unwrap_or(AgentKind::Codex);
            let mut tree = Tree::default();
            apply_cli_agent_config(&cli, &mut tree, kind)?;
            let agent = agent::build_agent(kind, &tree.agent_configs);
            let mut tree = planner::plan_tree(
                agent.as_ref(),
                &prompt,
                cwd.clone(),
                SandboxMode::WorkspaceWrite,
                kind,
            )
            .await?;
            apply_cli_agent_config(&cli, &mut tree, kind)?;
            let toml = tree.to_toml()?;
            match out {
                Some(path) => {
                    std::fs::write(&path, toml)
                        .with_context(|| format!("failed to write {}", path.display()))?;
                    println!("wrote {}", path.display());
                }
                None => println!("{toml}"),
            }
            Ok(())
        }
    }
}

fn apply_cli_agent_config(cli: &Cli, tree: &mut Tree, default_agent: AgentKind) -> Result<()> {
    if let Some(model) = &cli.codex_model {
        tree.agent_configs.codex.model = Some(model.clone());
    }
    if let Some(effort) = &cli.codex_effort {
        tree.agent_configs.codex.effort = Some(effort.clone());
    }
    if let Some(model) = &cli.cursor_model {
        tree.agent_configs.cursor.model = Some(model.clone());
    }
    if let Some(model) = &cli.claude_model {
        tree.agent_configs.claude.model = Some(model.clone());
    }
    if let Some(effort) = &cli.claude_effort {
        tree.agent_configs.claude.effort = Some(effort.clone());
    }
    if !cli.claude_fallback_models.is_empty() {
        tree.agent_configs.claude.fallback_models = cli.claude_fallback_models.clone();
    }

    if let Some(model) = &cli.model {
        match default_agent {
            AgentKind::Codex => tree.agent_configs.codex.model = Some(model.clone()),
            AgentKind::Cursor => tree.agent_configs.cursor.model = Some(model.clone()),
            AgentKind::Claude => tree.agent_configs.claude.model = Some(model.clone()),
        }
    }

    if let Some(effort) = &cli.effort {
        match default_agent {
            AgentKind::Codex => tree.agent_configs.codex.effort = Some(effort.clone()),
            AgentKind::Claude => tree.agent_configs.claude.effort = Some(effort.clone()),
            AgentKind::Cursor => {
                bail!("cursor-agent does not expose a documented startup effort flag")
            }
        }
    }

    Ok(())
}

/// Resolve `-C` to an absolute path. Relative paths are taken from the process cwd.
fn resolve_cwd(cwd: PathBuf) -> Result<PathBuf> {
    let path = if cwd.is_absolute() {
        cwd
    } else {
        std::env::current_dir()?.join(cwd)
    };
    path.canonicalize()
        .with_context(|| format!("invalid cwd {}", path.display()))
}

fn with_cwd(mut tree: Tree, cwd: &Path) -> Tree {
    tree.cwd = cwd.to_path_buf();
    tree
}

fn load_or_new(path: Option<&Path>) -> Result<Tree> {
    match path {
        Some(path) if path.exists() => load_tree(path),
        _ => Ok(Tree::default()),
    }
}

fn load_tree(path: &Path) -> Result<Tree> {
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("failed to read {}", path.display()))?;
    Tree::from_toml(&text)
}

async fn run_headless(tree: Tree, default: AgentKind, path: Option<PathBuf>) -> Result<()> {
    let tree = Arc::new(tree);
    let sidecar = path.as_deref().map(run::state_path_for);
    // Resume from a sidecar if one exists, otherwise start fresh.
    let state = match &sidecar {
        Some(path) if path.exists() => {
            run::RunState::load(path).unwrap_or_else(|_| run::RunState::new(&tree))
        }
        _ => run::RunState::new(&tree),
    };
    run::run_headless_planned(tree, default, state, sidecar).await;
    Ok(())
}
