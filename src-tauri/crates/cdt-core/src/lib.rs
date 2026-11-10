//! Shared pieces of the Rust main process: the event sink every module emits through, the app folders,
//! hidden-window process spawning, and the parts of renderer/lib/*.js the main process requires
//! (file-types, paths, chat-rules constants).
pub mod chat_rules;
pub mod dirs;
pub mod emit;
pub mod file_types;
pub mod paths;
pub mod proc;

pub use emit::{Emit, Emitter, Null, Recorder};

/// Result type of every module call: Err carries the message the page shows (Error.message in JS).
pub type CallResult = Result<serde_json::Value, String>;
