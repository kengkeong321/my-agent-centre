//! The Claude side of the main process: chats through claude.exe (claude, on top of the SDK's stdio
//! protocol, claude_stream), permission prompts (approvals) and the hook bridge (bridge), the usage
//! meter (usage), the Claude extension updater (updates), VS Code itself (vscode), and the Claude and
//! Codex command lines: install, sign-in, updates (engines).
pub mod approvals;
pub mod bridge;
pub mod claude;
pub mod claude_stream;
pub mod engines;
mod logic;
pub mod updates;
pub mod usage;
pub mod vscode;
