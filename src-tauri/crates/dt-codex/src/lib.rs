//! The Codex side of the main process: chats through `codex app-server` (chats, on top of the JSON-RPC
//! stdio connection in rpc), Codex's approval requests as the page's permission cards (approvals) and
//! Codex plan usage as meter rows (limits). Page events match the Claude driver's, with engine: 'codex'.
pub mod approvals;
pub mod chats;
pub mod history;
pub mod limits;
pub mod peer;
pub mod rpc;

pub use chats::CodexChats;
pub use history::CodexHistory;
pub use peer::Peer;
