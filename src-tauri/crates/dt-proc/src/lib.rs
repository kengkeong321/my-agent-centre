//! Process modules of the main process, one file per module: the integrated terminal
//! (terminal.js), Flutter (flutter.js), screen mirroring (mirror.js), the live MCP meter (mcp-live.js),
//! the orphan sweep (orphans.js) and the toast decisions (notify.js).
pub mod js;
pub mod terminal;
pub mod flutter;
pub mod mcp_live;
pub mod mirror;
pub mod mirror_bar;
mod mirror_place;
pub mod notify;
pub mod orphans;
