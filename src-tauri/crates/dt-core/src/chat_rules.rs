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

/// Appended to every chat's system prompt (Claude: --append-system-prompt; Codex: thread developer
/// instructions), so a plain "show me a graph of …" comes back in a block the chat draws inline
/// (renderer/lib/chat-graphs.js for ```chart, mermaid for ```mermaid). Keep the JSON shape in step with
/// parseChart there.
pub const GRAPH_RULE: &str = "This chat app (Dev Tool) draws two kinds of fenced code block in your replies as graphs, once the reply finishes. Use them only when the user asks for a chart, graph, plot or diagram; never add one unasked.\n\
- Data charts: a ```chart block holding one JSON object: {\"type\": \"bar\" | \"line\" | \"pie\" | \"scatter\", \"title\": \"…\", \"xLabel\": \"…\", \"yLabel\": \"…\", \"labels\": [\"…\"], \"series\": [{\"name\": \"…\", \"data\": [numbers]}]}. bar and line: one number (or null) per label, at most 8 series. pie: exactly one series, one non-negative value per label. scatter: no labels, data is [[x, y], …], at most 3 series. Plain JSON only: no comments, no trailing commas, no functions.\n\
- Diagrams: a ```mermaid block (flowchart, sequenceDiagram, erDiagram, classDiagram, stateDiagram-v2, gantt, pie, mindmap and the other Mermaid diagram types).\n\
Write the numbers you actually have; do not invent data. Keep a sentence of explanation outside the block.";
