//! The Claude side of the main process: chats through claude.exe (main/claude.js on top of the SDK's
//! stdio protocol, claude_stream), permission prompts (main/approvals.js) and the hook bridge
//! (main/bridge.js), the usage meter (main/usage.js), the Claude extension updater (main/updates.js) and
//! VS Code itself (main/vscode.js).
pub mod approvals;
pub mod bridge;
pub mod claude;
pub mod claude_stream;
mod logic;
pub mod updates;
pub mod usage;
pub mod vscode;
