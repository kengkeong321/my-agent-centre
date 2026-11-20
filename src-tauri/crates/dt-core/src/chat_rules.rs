//! The renderer/lib/chat-rules.js constants the main process uses.
pub const EFFORTS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
/// Permission-mode ids, in menu order (ChatRules.CYCLE).
pub const CYCLE: &[&str] = &["default", "acceptEdits", "plan", "bypassPermissions"];
/// The mode a plan answer starts the chat in (ChatRules.PLAN_MODES).
pub const PLAN_MODES: &[(&str, &str)] = &[("plan-edits", "acceptEdits"), ("plan-ask", "default"), ("plan-bypass", "bypassPermissions")];
pub const PLAN_STOP: &str = "The user did not approve this plan. Stop here and wait for the user's next message. Do not revise the plan and do not start working.";
pub const PLAN_REVISE: &str = "The user wants you to keep planning. Revise the plan and present it again when it is ready.";

pub fn plan_mode(answer: &str) -> Option<&'static str> {
    PLAN_MODES.iter().find(|(k, _)| *k == answer).map(|(_, v)| *v)
}
