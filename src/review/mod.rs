//! Review-mode domain code. Git, diff parsing, ripgrep, and chat prompt shaping
//! live here so the TUI can stay a thin state/render/input layer.

pub mod chat;
pub mod diff;
pub mod files;
pub mod quick_access;
pub mod search;
