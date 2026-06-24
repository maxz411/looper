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

use anyhow::{Context, Result};
use clap::Parser;

use cli::{Cli, Commands};
use tree::{AgentKind, SandboxMode, Tree};

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let cwd = resolve_cwd(cli.cwd)?;
    let agent_override: Option<AgentKind> = cli.agent.map(Into::into);
    let headless = cli.headless;

    match cli.command.unwrap_or(Commands::Edit { path: None }) {
        Commands::Edit { path } => {
            let tree = with_cwd(load_or_new(path.as_deref())?, &cwd);
            let default = agent_override.unwrap_or(tree.agent);
            tui::run(tree, path, default, false).await
        }
        Commands::New { path } => {
            let tree = with_cwd(Tree::default(), &cwd);
            std::fs::write(&path, tree.to_toml()?)
                .with_context(|| format!("failed to create {}", path.display()))?;
            let default = agent_override.unwrap_or(tree.agent);
            tui::run(tree, Some(path), default, false).await
        }
        Commands::Run { path } => {
            let tree = with_cwd(load_tree(&path)?, &cwd);
            let default = agent_override.unwrap_or(tree.agent);
            if headless {
                run_headless(tree, default, Some(path)).await
            } else {
                tui::run(tree, Some(path), default, true).await
            }
        }
        Commands::Loop { path } => {
            let text = std::fs::read_to_string(&path)
                .with_context(|| format!("failed to read {}", path.display()))?;
            let tree = with_cwd(workflow::WorkflowSpec::from_toml(&text)?.into_tree(), &cwd);
            let default = agent_override.unwrap_or(tree.agent);
            if headless {
                run_headless(tree, default, None).await
            } else {
                tui::run(tree, None, default, true).await
            }
        }
        Commands::Plan { prompt, out } => {
            let kind = agent_override.unwrap_or(AgentKind::Codex);
            let agent = agent::build_agent(kind);
            let tree = planner::plan_tree(
                agent.as_ref(),
                &prompt,
                cwd.clone(),
                SandboxMode::WorkspaceWrite,
                kind,
            )
            .await?;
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
