//! One transcript record -> agent state changes, plus the tool-input preview
//! the activity pane shows. Record facts (prompt, spawn, tool results, text) and the prompt cut lengths
//! live in record_facts; they are re-exported here under their old names for transcript and the watcher.
use crate::classify::{clip, Classify};
use crate::js::{self, OrderedMap};
use crate::record_facts::{background_id_of, cut_value, is_spawn_tool, pane_prompt_of, spawn_of, stopped_task_id_of, task_notification_ids_of, AGENT_PROMPT_MAX};
pub use crate::record_facts::{cut, prompt_of, text_of, tool_results_of};
use serde_json::{json, Map, Value};

// ───── Session state ────────────────────────────────────────────────────
/// owner: Agent tool_use id -> agent that issued it; spawns: Agent tool_use id -> what it asked for
/// ({ agentType, label, prompt }); tools: tool_use id -> its call signature (sig_of), so a tool_result
/// can be matched to a held prompt; bg: background task id -> launch time, for tasks the main agent
/// started that have not reported back. tools loses each entry when its result arrives, bg when its
/// <task-notification> does; all four are capped (STATE_MAX, oldest out), so a session left running
/// for weeks holds a bounded amount. Keys are JS Map keys (js::map_key): a string id is itself.
#[derive(Debug, Default, Clone)]
pub struct SessionState {
    pub owner: OrderedMap<String>,
    pub spawns: OrderedMap<Value>,
    pub tools: OrderedMap<String>,
    pub bg: OrderedMap<f64>,
}

pub fn new_session_state() -> SessionState {
    SessionState::default()
}

pub const STATE_MAX: usize = 2000;

fn capped<V>(map: &mut OrderedMap<V>, key: String, value: V) {
    map.set(key, value);
    if map.len() > STATE_MAX {
        if let Some(first) = map.first_key().cloned() {
            map.delete(&first);
        }
    }
}
// ─────────────────────────────────────────────────────────

// ───── Call signature ────────────────────────────────────────────────────
/// A tool call's identity shared by the approvals bridge (hook payload) and the transcript: the tool
/// name plus its input with keys sorted, so the two serializations compare equal.
pub fn stable(v: &Value) -> String {
    match v {
        Value::Array(a) => format!("[{}]", a.iter().map(stable).collect::<Vec<_>>().join(",")),
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort_by(|a, b| js::cmp16(a, b));
            format!("{{{}}}", keys.iter().map(|k| format!("{}:{}", js::quote(k), stable(&o[k.as_str()]))).collect::<Vec<_>>().join(","))
        }
        v => js::stringify(v, None),
    }
}

/// `${name}|${stable(input || {})}`.
pub fn sig_of(name: &str, input: &Value) -> String {
    let empty = json!({});
    format!("{name}|{}", stable(if js::truthy(Some(input)) { input } else { &empty }))
}
// ─────────────────────────────────────────────────────────

/// `/^\[Request interrupted/.test(text)`.
pub fn is_interrupted(text: &str) -> bool {
    text.starts_with("[Request interrupted")
}
/// The text INTERRUPTED matches at the start.
pub const INTERRUPTED: &str = "[Request interrupted";

fn put(o: &mut Map<String, Value>, k: &str, v: Option<&Value>) {
    if let Some(v) = v {
        o.insert(k.to_string(), v.clone());
    }
}

fn change(agent_id: &str, state: &str, detail: String) -> Map<String, Value> {
    let mut o = Map::new();
    o.insert("agentId".into(), json!(agent_id));
    o.insert("state".into(), json!(state));
    o.insert("detail".into(), json!(detail));
    o
}

// ───── interpret ────────────────────────────────────────────────────
/// One record -> the agent changes it causes, each the JS object: { agentId, state, detail } plus tool
/// / toolUseId / msg for a tool call, pending for a main turn end, prompt / text for a typed prompt.
pub fn interpret(sess: &mut SessionState, agent_id: &str, rec: &Value, classify: &dyn Classify) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let rtype = rec.get("type").and_then(|t| t.as_str());
    // A task-notification that lands mid-turn is queued into the turn as an attachment, not a prompt.
    if rtype == Some("attachment") {
        let a = rec.get("attachment");
        if agent_id == "main" && js::truthy(a) && js::get(a, "type").and_then(|t| t.as_str()) == Some("queued_command") {
            for done in task_notification_ids_of(&text_of(js::get(a, "prompt"))) {
                sess.bg.delete(&done);
            }
        }
        return out;
    }
    let msg = rec.get("message");
    if !js::truthy(msg) {
        return out;
    }
    let content = js::get(msg, "content");

    if rtype == Some("assistant") {
        if let Some(Value::Array(blocks)) = content {
            for c in blocks {
                let ctype = js::get(Some(c), "type").and_then(|t| t.as_str());
                if ctype == Some("thinking") || ctype == Some("redacted_thinking") {
                    out.push(Value::Object(change(agent_id, "thinking", String::new())));
                } else if ctype == Some("text") && js::truthy(c.get("text")) && !js::trim(&js::to_string(c.get("text"))).is_empty() {
                    let end = js::get(msg, "stop_reason").and_then(|s| s.as_str()) == Some("end_turn");
                    let mut ch = change(agent_id, if end { "done" } else { "thinking" }, clip(&js::to_string(c.get("text")), 140));
                    // pending: background tasks still running when the main agent ends its turn; the task is done at 0.
                    if end && agent_id == "main" {
                        ch.insert("pending".into(), json!(sess.bg.len()));
                    }
                    out.push(Value::Object(ch));
                } else if ctype == Some("tool_use") {
                    let empty = json!({});
                    let input = if js::truthy(c.get("input")) { &c["input"] } else { &empty };
                    let name = js::to_string(c.get("name"));
                    let id = js::map_key(c.get("id"));
                    capped(&mut sess.tools, id.clone(), sig_of(&name, input));
                    // Only an Agent call's owner is ever looked up (a subagent's meta.toolUseId names it).
                    if let Some(spawn) = spawn_of(c) {
                        capped(&mut sess.spawns, id.clone(), spawn);
                        capped(&mut sess.owner, id, agent_id.to_string());
                    }
                    let r = classify.classify(&name, input);
                    let mut ch = change(agent_id, &r.state, r.detail);
                    put(&mut ch, "tool", c.get("name"));
                    put(&mut ch, "toolUseId", c.get("id"));
                    // A message to a teammate: the office shows it as a chat bubble from the sender to the receiver.
                    if name == "SendMessage" && js::truthy(input.get("to")) {
                        let body = match input.get("message") {
                            Some(Value::String(s)) => Some(Value::String(s.clone())),
                            _ => js::or(input.get("summary"), None).cloned(),
                        };
                        let text = if js::truthy(body.as_ref()) { js::to_string(body.as_ref()) } else { "…".into() };
                        ch.insert("msg".into(), json!({ "to": js::to_string(input.get("to")), "text": clip(&text, 220) }));
                    }
                    out.push(Value::Object(ch));
                }
            }
            return out;
        }
    }

    if rtype == Some("user") {
        let results = tool_results_of(rec);
        if !results.is_empty() {
            // The watcher's answered() has read the signatures by now; a matched call needs none.
            for b in &results {
                sess.tools.delete(&js::map_key(b.get("tool_use_id")));
                if agent_id == "main" {
                    let text = text_of(b.get("content"));
                    if let Some(id) = background_id_of(&text) {
                        let ts = rec.get("timestamp").and_then(|t| t.as_str()).and_then(js::date_parse).filter(|t| *t != 0.0);
                        capped(&mut sess.bg, id, ts.unwrap_or_else(js::now_ms));
                    } else if let Some(id) = stopped_task_id_of(&text) {
                        sess.bg.delete(&id);
                    }
                }
            }
            let failed = results.iter().find(|c| js::truthy(c.get("is_error")));
            out.push(Value::Object(match failed {
                Some(f) => {
                    let t = text_of(f.get("content"));
                    change(agent_id, "error", clip(if t.is_empty() { "Tool failed" } else { &t }, 140))
                }
                None => change(agent_id, "thinking", String::new()),
            }));
            return out;
        }
        if agent_id == "main" {
            for done in task_notification_ids_of(&text_of(content)) {
                sess.bg.delete(&done);
            }
        }
        let Some(t) = prompt_of(rec) else { return out };
        if is_interrupted(&t) {
            out.push(Value::Object(change(agent_id, "done", "Interrupted".into())));
        } else {
            // text: the whole prompt (a subagent's first one is the task it was given), for the office's pop-up.
            let mut ch = change(agent_id, "thinking", clip(&t, 140));
            ch.insert("prompt".into(), json!(true));
            ch.insert("text".into(), json!(cut(&t, AGENT_PROMPT_MAX)));
            out.push(Value::Object(ch));
        }
    }
    out
}
// ─────────────────────────────────────────────────────────

// ───── Previews ────────────────────────────────────────────────────
fn or_empty(input: &Value) -> Value {
    if js::truthy(Some(input)) {
        input.clone()
    } else {
        json!({})
    }
}

/// Readable body for a tool call: the diff, the file written, the command run, or the raw input.
/// Line breaks are kept (cut, unlike clip) so diffs and file bodies stay readable.
pub fn preview_of(name: &str, input: &Value) -> String {
    let input = or_empty(input);
    let at = |k: &str| js::get(Some(&input), k);
    if name == "Edit" || name == "MultiEdit" {
        let single = json!([{ "old_string": at("old_string"), "new_string": at("new_string") }]);
        let edits = match at("edits") {
            Some(Value::Array(a)) if js::truthy(at("edits")) => a.clone(),
            Some(e) if js::truthy(Some(e)) => Vec::new(),
            _ => single.as_array().cloned().unwrap_or_default(),
        };
        let mark = |sign: &str, t: Option<&Value>| {
            cut_value(t, 1500).split('\n').map(|l| format!("{sign} {l}")).collect::<Vec<_>>().join("\n")
        };
        let mut parts = vec![js::str_or_empty(at("file_path"))];
        for e in &edits {
            parts.push(format!("{}\n{}", mark("-", js::get(Some(e), "old_string")), mark("+", js::get(Some(e), "new_string"))));
        }
        return parts.join("\n");
    }
    if name == "Write" {
        return format!("{}\n{}", js::str_or_empty(at("file_path")), cut_value(at("content"), 3000));
    }
    if name == "Bash" || name == "PowerShell" {
        return js::str_or_empty(at("command"));
    }
    if name == "ExitPlanMode" {
        return cut_value(at("plan"), 8000);
    }
    cut(&js::stringify(&input, Some("  ")), 2000)
}

/// How the activity pane draws a tool call's input: code for commands and diffs, formatted text for
/// plans and prompts, a checklist for todos, the options for a question, labelled fields otherwise.
pub const CODE_TOOLS: [&str; 5] = ["Edit", "MultiEdit", "Write", "Bash", "PowerShell"];

pub fn view_of(name: &str, input: &Value) -> Value {
    let input = or_empty(input);
    let at = |k: &str| js::get(Some(&input), k);
    if CODE_TOOLS.contains(&name) {
        return json!({ "type": "code", "text": preview_of(name, &input) });
    }
    if name == "ExitPlanMode" {
        return json!({ "type": "md", "text": cut_value(at("plan"), 12000) });
    }
    if is_spawn_tool(name) {
        let title: Vec<String> = [at("subagent_type"), at("description")].into_iter().filter(|v| js::truthy(*v)).map(js::to_string).collect();
        return json!({ "type": "md", "title": title.join(" · "), "text": pane_prompt_of(&input) });
    }
    if name == "TodoWrite" {
        if let Some(Value::Array(todos)) = at("todos") {
            let items: Vec<Value> = todos
                .iter()
                .map(|t| {
                    let text = js::or(js::get(Some(t), "content"), js::get(Some(t), "activeForm")).filter(|v| js::truthy(Some(v))).cloned().unwrap_or(json!(""));
                    let status = js::or(js::get(Some(t), "status"), None).cloned().unwrap_or(json!("pending"));
                    json!({ "text": text, "status": status })
                })
                .collect();
            return json!({ "type": "todos", "items": items });
        }
    }
    if name == "AskUserQuestion" {
        if let Some(Value::Array(qs)) = at("questions") {
            let items: Vec<Value> = qs
                .iter()
                .map(|q| {
                    let s = |k: &str| js::or(js::get(Some(q), k), None).cloned().unwrap_or(json!(""));
                    let options: Vec<Value> = match js::get(Some(q), "options") {
                        Some(Value::Array(o)) => o
                            .iter()
                            .map(|o| {
                                let s = |k: &str| js::or(js::get(Some(o), k), None).cloned().unwrap_or(json!(""));
                                json!({ "label": s("label"), "description": s("description") })
                            })
                            .collect(),
                        _ => Vec::new(),
                    };
                    json!({ "header": s("header"), "question": s("question"), "options": options })
                })
                .collect();
            return json!({ "type": "questions", "items": items });
        }
    }
    let entries: Vec<(String, Value)> = match &input {
        Value::Object(o) => js::keys(o).into_iter().map(|k| (k.clone(), o[k.as_str()].clone())).collect(),
        Value::Array(a) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v.clone())).collect(),
        Value::String(s) => s.encode_utf16().enumerate().map(|(i, u)| (i.to_string(), json!(String::from_utf16_lossy(&[u])))).collect(),
        _ => Vec::new(),
    };
    let items: Vec<Value> = entries
        .into_iter()
        .filter(|(_, v)| !v.is_null() && v.as_str() != Some(""))
        .map(|(key, v)| {
            let value = match &v {
                Value::String(s) => cut(s, 1500),
                v => cut(&js::stringify(v, Some("  ")), 1500),
            };
            json!({ "key": key, "value": value })
        })
        .collect();
    json!({ "type": "fields", "items": items })
}
// ─────────────────────────────────────────────────────────

// ───── Replies ────────────────────────────────────────────────────
/// Tools whose result is prose (a subagent's report, a fetched page) rather than program output.
pub const PROSE_RESULTS: [&str; 7] = ["Agent", "Task", "ExitPlanMode", "Skill", "WebFetch", "WebSearch", "SendMessage"];

static HAND_BACK: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    crate::record_facts::re(&format!(r"^[{}]*\[Subagent hand-back\](?s:.)*?The report follows:[^\n]*\n", js::SPACE_CLASS))
});

/// A subagent's report arrives wrapped by the harness: a preamble, then every line indented. Keep the report.
pub fn clean_reply(text: &str) -> String {
    let text = match HAND_BACK.find(text) {
        Some(m) => &text[m.end()..],
        None => text,
    };
    let lines: Vec<&str> = text.split('\n').collect();
    let indent = |l: &str| l.len() - l.trim_start_matches(' ').len();
    let pad = lines.iter().filter(|l| !js::trim(l).is_empty()).map(|l| indent(l)).min().unwrap_or(0);
    if pad == 0 {
        return text.to_string();
    }
    lines.iter().map(|l| &l[pad.min(indent(l))..]).collect::<Vec<_>>().join("\n")
}
// ─────────────────────────────────────────────────────────
