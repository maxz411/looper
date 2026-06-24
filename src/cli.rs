//! Command-line surface (clap). Trees are authored in the editor and stored as
//! TOML; the CLI opens the editor or runs stored trees/workflows.

use std::path::PathBuf;

use clap::{Parser, Subcommand, ValueEnum};

use crate::tree::AgentKind;

#[derive(Parser, Debug)]
#[command(
    name = "looper",
    version,
    about = "Build and run agent loops in your terminal"
)]
pub struct Cli {
    /// Working directory for agent runs (defaults to where looper was launched).
    #[arg(short = 'C', long = "cwd", global = true, default_value = ".")]
    pub cwd: PathBuf,

    /// Override the agent backend (otherwise the tree's setting is used).
    #[arg(long, value_enum, global = true)]
    pub agent: Option<AgentArg>,

    /// Run without the TUI, streaming plain logs to stdout.
    #[arg(long, global = true)]
    pub headless: bool,

    #[command(subcommand)]
    pub command: Option<Commands>,
}

#[derive(Subcommand, Debug)]
pub enum Commands {
    /// Open the vim-like editor (new empty tree if no path).
    Edit { path: Option<PathBuf> },
    /// Create and open a new tree file.
    New { path: PathBuf },
    /// Load a tree and open the runner.
    Run { path: PathBuf },
    /// Run a self-improving task loop.
    Loop { path: PathBuf },
    /// Generate a tree from a prompt via the agent's structured planner.
    Plan {
        prompt: String,
        /// Write the generated tree here (otherwise print to stdout).
        #[arg(short = 'o', long)]
        out: Option<PathBuf>,
    },
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum AgentArg {
    Codex,
    Cursor,
    Claude,
}

impl From<AgentArg> for AgentKind {
    fn from(value: AgentArg) -> Self {
        match value {
            AgentArg::Codex => AgentKind::Codex,
            AgentArg::Cursor => AgentKind::Cursor,
            AgentArg::Claude => AgentKind::Claude,
        }
    }
}
