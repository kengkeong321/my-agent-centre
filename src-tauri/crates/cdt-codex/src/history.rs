//! Codex sessions for the sessions list, the activity pane and the office: Codex threads read through
//! app-server (`thread/list`, `thread/read`), never the zstd rollout files. Codex has no transcript a file
//! watcher could tail, so threads are polled: every 5 s while one is working, else every 30 s. A Codex chat
//! started in this app also streams live (chats.rs); terminal sessions update at the poll's pace.
//!
//! Events go out as the watcher's ('event', { kind: 'session' | 'agent', source: 'codex', … }), so the hub,
//! the page's session model and the office treat a Codex thread like any other session. Codex items are
//! named after the Claude tools they match (commandExecution → Bash, fileChange → Edit, …) so the office's
//! state rules and the activity pane's tool rows need nothing new.
use crate::chats::CodexChats;
use cdt_core::Emitter;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Sessions older than this are not listed (the watcher's window).
const RECENT_MS: i64 = 12 * 60 * 60 * 1000;
const POLL_BUSY_MS: u64 = 5_000;
const POLL_IDLE_MS: u64 = 30_000;

// ───── Pure mapping ────────────────────────────────────────────────────
fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

/// Codex timestamps are Unix seconds; the page works in ms.
fn ms(v: &Value, k: &str) -> i64 {
    v.get(k).and_then(Value::as_i64).map(|t| if t < 100_000_000_000 { t * 1000 } else { t }).unwrap_or(0)
}

pub fn is_active(thread: &Value) -> bool {
    thread["status"]["type"].as_str() == Some("active")
}

fn cwd_of(thread: &Value) -> String {
    match &thread["cwd"] {
        Value::String(c) => c.clone(),
        v => v.get("path").and_then(Value::as_str).unwrap_or("").to_string(),
    }
}

/// The project key the page groups by: the folder, as the watcher spells Claude's (lower-case, no slashes).
pub fn project_key(cwd: &str) -> String {
    let k: String = cwd.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    format!("codex-{k}")
}

pub fn session_event(thread: &Value, now_ms: i64) -> Option<Value> {
    let id = s(thread, "id");
    let cwd = cwd_of(thread);
    let ts = ms(thread, "updatedAt").max(ms(thread, "createdAt"));
    if id.is_empty() || cwd.is_empty() || now_ms - ts > RECENT_MS || thread["ephemeral"] == true {
        return None;
    }
    let title = Some(s(thread, "name")).filter(|t| !t.is_empty());
    let preview = s(thread, "preview");
    Some(json!({
        "kind": "session", "source": "codex", "sessionId": id, "projectKey": project_key(&cwd), "project": cwd,
        "title": title, "firstPrompt": if preview.is_empty() { Value::Null } else { json!(preview) }, "ts": ts,
        "dormant": !is_active(thread), "state": if is_active(thread) { "thinking" } else { "idle" },
    }))
}

/// A Codex item as (Claude tool name, input), or None for items that are not tool calls.
pub fn tool_of(item: &Value) -> Option<(String, Value)> {
    match item["type"].as_str()? {
        "commandExecution" => Some(("Bash".into(), json!({ "command": item["command"] }))),
        "fileChange" => {
            let paths: Vec<String> = item["changes"].as_array().into_iter().flatten().map(|c| s(c, "path")).filter(|p| !p.is_empty()).collect();
            Some(("Edit".into(), json!({ "file_path": paths.first().cloned().unwrap_or_default(), "files": paths })))
        }
        "webSearch" => Some(("WebSearch".into(), json!({ "query": item["query"] }))),
        "mcpToolCall" => Some((format!("mcp__{}__{}", s(item, "server"), s(item, "tool")), item["arguments"].clone())),
        "dynamicToolCall" => Some((s(item, "tool"), item["arguments"].clone())),
        "collabAgentToolCall" => Some(("Agent".into(), json!({ "prompt": item["prompt"] }))),
        "plan" => Some(("TodoWrite".into(), json!({ "plan": item["text"] }))),
        "imageView" => Some(("Read".into(), json!({ "file_path": item["path"] }))),
        _ => None,
    }
}

/// The office state of the item a working thread is on (the names config.json's states use).
pub fn state_of(item: Option<&Value>) -> &'static str {
    let Some(item) = item else { return "thinking" };
    match tool_of(item).map(|(t, _)| t) {
        Some(t) if t == "Bash" => "running",
        Some(t) if t == "Edit" => "fixing",
        Some(t) if t == "WebSearch" => "searching",
        Some(t) if t == "Read" => "reading",
        Some(t) if t == "Agent" => "delegating",
        Some(t) if t == "TodoWrite" => "planning",
        Some(t) if t.starts_with("mcp__") => "connector",
        Some(_) => "running",
        None => "thinking",
    }
}

pub fn detail_of(tool: &str, input: &Value) -> String {
    let d = match tool {
        "Bash" => s(input, "command"),
        "Edit" | "Read" => s(input, "file_path"),
        "WebSearch" => s(input, "query"),
        "Agent" => s(input, "prompt"),
        _ => String::new(),
    };
    d.chars().take(300).collect()
}

fn text_of_user(item: &Value) -> String {
    item["content"].as_array().into_iter().flatten().filter_map(|c| c.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n")
}

fn result_of(item: &Value) -> String {
    let r = match item["type"].as_str().unwrap_or("") {
        "commandExecution" => s(item, "aggregatedOutput"),
        "fileChange" => item["changes"].as_array().into_iter().flatten().map(|c| format!("{} {}", s(c, "kind").trim_matches('"'), s(c, "path"))).collect::<Vec<_>>().join("\n"),
        "mcpToolCall" => item["result"].to_string(),
        "webSearch" => s(item, "query"),
        _ => String::new(),
    };
    r.chars().take(4000).collect()
}

fn failed(item: &Value) -> bool {
    let st = item["status"].as_str().unwrap_or("");
    st == "failed" || st == "declined" || item["exitCode"].as_i64().is_some_and(|c| c != 0) || item.get("error").is_some_and(|e| !e.is_null())
}

/// One item of the activity pane (cdt-logic transcript.rs shapes), or None for items it does not show.
/// ts: the turn's start, used when the item has no startedAtMs of its own (older Codex versions).
pub fn pane_item(item: &Value, ts: i64) -> Option<Value> {
    let ty = item["type"].as_str()?;
    let ts = Some(ms(item, "startedAtMs")).filter(|t| *t > 0).unwrap_or(ts);
    match ty {
        "userMessage" => Some(json!({ "role": "user", "text": text_of_user(item), "ts": ts })),
        "agentMessage" => Some(json!({ "role": "assistant", "text": s(item, "text"), "ts": ts })),
        "reasoning" => {
            let t: Vec<String> = item["summary"].as_array().into_iter().flatten().filter_map(|x| x.as_str().map(str::to_string)).collect();
            (!t.is_empty()).then(|| json!({ "role": "thinking", "text": t.join("\n").chars().take(2000).collect::<String>(), "ts": ts }))
        }
        _ => {
            let (tool, input) = tool_of(item)?;
            let done = !matches!(item["status"].as_str(), Some("inProgress"));
            Some(json!({
                "role": "tool", "id": item["id"], "tool": tool, "state": state_of(Some(item)), "text": detail_of(&tool, &input),
                "desc": "", "view": Value::Null, "done": done, "error": failed(item), "result": result_of(item), "resultMd": false, "ts": ts,
            }))
        }
    }
}

/// thread/read (with turns) → the activity pane's view.
pub fn transcript_view(thread: &Value) -> Value {
    let mut items = Vec::new();
    for turn in thread["turns"].as_array().into_iter().flatten() {
        let ts = ms(turn, "startedAt");
        for it in turn["items"].as_array().into_iter().flatten() {
            if let Some(p) = pane_item(it, ts) {
                items.push(p);
            }
        }
        if let Some(e) = turn.get("error").filter(|e| !e.is_null()) {
            items.push(json!({ "role": "error", "text": e.get("message").and_then(Value::as_str).unwrap_or("The turn failed."), "ts": ts }));
        }
    }
    json!({ "items": items, "truncated": false, "plans": [], "sql": [], "model": thread["model"] })
}

/// The main agent's office event: what the newest item of the newest turn is doing.
pub fn agent_event(session: &Value, thread: &Value) -> Value {
    let last = thread["turns"].as_array().and_then(|t| t.last()).and_then(|t| t["items"].as_array()).and_then(|i| i.last());
    let active = is_active(thread);
    let state = if active { state_of(last) } else { "waiting" };
    let tool = last.filter(|_| active).and_then(tool_of);
    let mut ev = session.clone();
    let o = ev.as_object_mut().expect("session event is an object");
    o.insert("kind".into(), json!("agent"));
    o.insert("agentId".into(), json!("main"));
    o.insert("parentId".into(), Value::Null);
    o.insert("agentType".into(), json!("codex"));
    o.insert("label".into(), json!("Codex"));
    o.insert("state".into(), json!(state));
    o.insert("detail".into(), json!(tool.as_ref().map(|(t, i)| detail_of(t, i)).unwrap_or_default()));
    o.insert("tool".into(), tool.map(|(t, _)| json!(t)).unwrap_or(Value::Null));
    o.insert("replay".into(), json!(false));
    ev
}
// ─────────────────────────────────────────────────────────

// ───── Poller ────────────────────────────────────────────────────
#[derive(Clone)]
pub struct CodexHistory {
    emitter: Emitter,
    chats: CodexChats,
    seen: Arc<Mutex<HashMap<String, String>>>,
    wake: Arc<tokio::sync::Notify>,
}

impl CodexHistory {
    pub fn new(emitter: Emitter, chats: CodexChats) -> Self {
        CodexHistory { emitter, chats, seen: Arc::new(Mutex::new(HashMap::new())), wake: Arc::new(tokio::sync::Notify::new()) }
    }

    /// Polls now instead of at the next tick: a Codex chat in this app just started or finished a turn.
    pub fn nudge(&self) {
        self.wake.notify_one();
    }

    /// One pass: lists recent threads, emits those that changed, and their main agent (read for working ones).
    /// Returns whether any thread is working, which sets the next poll's pace.
    pub async fn poll_once(&self) -> bool {
        let Ok(list) = self.chats.server_call("thread/list", json!({ "limit": 50, "sortKey": "updated_at", "sortDirection": "desc" })).await else { return false };
        let now = cdt_claude::approvals::now_ms() as i64;
        let mut busy = false;
        for th in list["data"].as_array().into_iter().flatten() {
            let Some(ev) = session_event(th, now) else { continue };
            let id = s(th, "id");
            let active = is_active(th);
            busy |= active;
            let sig = format!("{}|{}|{}", ev["ts"], active, ev["title"]);
            let changed = self.seen.lock().unwrap().insert(id.clone(), sig.clone()).as_deref() != Some(sig.as_str());
            if !changed && !active {
                continue;
            }
            self.emitter.emit("event", ev.clone());
            let full = if active { self.chats.server_call("thread/read", json!({ "threadId": id, "includeTurns": true })).await.ok().map(|r| r["thread"].clone()) } else { None };
            self.emitter.emit("event", agent_event(&ev, full.as_ref().unwrap_or(th)));
        }
        busy
    }

    pub fn start(&self) {
        let me = self.clone();
        tokio::spawn(async move {
            loop {
                // No Codex on this PC: nothing to list, so look again only now and then.
                let installed = tokio::task::spawn_blocking(cdt_claude::engines::resolve_codex).await.ok().flatten().is_some();
                let busy = installed && me.poll_once().await;
                let wait = if !installed { POLL_IDLE_MS * 4 } else if busy { POLL_BUSY_MS } else { POLL_IDLE_MS };
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(wait)) => {}
                    _ = me.wake.notified() => {}
                }
            }
        });
    }

    pub async fn transcript(&self, thread_id: &str) -> Value {
        match self.chats.server_call("thread/read", json!({ "threadId": thread_id, "includeTurns": true })).await {
            Ok(r) => transcript_view(&r["thread"]),
            Err(e) => json!({ "items": [{ "role": "error", "text": e }], "truncated": false, "plans": [], "sql": [], "model": Value::Null }),
        }
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn thread(status: &str) -> Value {
        json!({
            "id": "t1", "cwd": "C:\\work\\app", "name": null, "preview": "fix the build", "createdAt": 1_763_500_000, "updatedAt": 1_763_500_100,
            "status": { "type": status }, "ephemeral": false, "model": "gpt-5.1",
            "turns": [{ "startedAt": 1_763_500_000, "error": null, "items": [
                { "type": "userMessage", "id": "u", "content": [{ "type": "text", "text": "fix the build" }] },
                { "type": "reasoning", "id": "r", "summary": ["Looking at the error"], "content": [] },
                { "type": "commandExecution", "id": "c", "command": "cargo build", "aggregatedOutput": "ok", "exitCode": 0, "status": "completed" },
                { "type": "fileChange", "id": "f", "changes": [{ "path": "src/main.rs", "kind": "update" }], "status": "inProgress", "startedAtMs": 1_763_500_050_000_i64 },
            ]}],
        })
    }

    #[test]
    fn recent_threads_become_codex_sessions() {
        let now = 1_763_500_100_000;
        let ev = session_event(&thread("idle"), now).unwrap();
        assert_eq!(ev["source"], "codex");
        assert_eq!(ev["sessionId"], "t1");
        assert_eq!(ev["project"], "C:\\work\\app");
        assert_eq!(ev["firstPrompt"], "fix the build");
        assert_eq!(ev["ts"], 1_763_500_100_000_i64);
        assert_eq!(ev["dormant"], true);
        assert_eq!(session_event(&thread("active"), now).unwrap()["dormant"], false);
        assert!(session_event(&thread("idle"), now + RECENT_MS + 1).is_none());
        let mut eph = thread("idle");
        eph["ephemeral"] = json!(true);
        assert!(session_event(&eph, now).is_none());
    }

    #[test]
    fn items_map_to_the_pane_and_the_office() {
        let v = transcript_view(&thread("idle"));
        let items = v["items"].as_array().unwrap();
        let roles: Vec<&str> = items.iter().map(|i| i["role"].as_str().unwrap()).collect();
        assert_eq!(roles, ["user", "thinking", "tool", "tool"]);
        assert_eq!(items[0]["text"], "fix the build");
        assert_eq!((items[2]["tool"].as_str(), items[2]["text"].as_str(), items[2]["done"].as_bool()), (Some("Bash"), Some("cargo build"), Some(true)));
        assert_eq!((items[3]["tool"].as_str(), items[3]["done"].as_bool()), (Some("Edit"), Some(false)));
        // An item's own start wins over the turn's, so a running row counts from when it started.
        assert_eq!(items[2]["ts"], 1_763_500_000_000_i64);
        assert_eq!(items[3]["ts"], 1_763_500_050_000_i64);
        assert_eq!(state_of(Some(&json!({ "type": "commandExecution" }))), "running");
        assert_eq!(state_of(Some(&json!({ "type": "fileChange" }))), "fixing");
        assert_eq!(state_of(Some(&json!({ "type": "webSearch" }))), "searching");
        assert_eq!(state_of(Some(&json!({ "type": "reasoning" }))), "thinking");
        assert_eq!(state_of(Some(&json!({ "type": "plan" }))), "planning");
        assert_eq!(state_of(Some(&json!({ "type": "mcpToolCall", "server": "s", "tool": "t" }))), "connector");
        assert!(failed(&json!({ "type": "commandExecution", "exitCode": 1 })));
    }

    #[test]
    fn the_main_agent_follows_the_newest_item() {
        let ev = session_event(&thread("active"), 1_763_500_100_000).unwrap();
        let a = agent_event(&ev, &thread("active"));
        assert_eq!((a["kind"].as_str(), a["agentId"].as_str(), a["state"].as_str(), a["tool"].as_str()), (Some("agent"), Some("main"), Some("fixing"), Some("Edit")));
        assert_eq!(a["detail"], "src/main.rs");
        let idle = agent_event(&ev, &thread("idle"));
        assert_eq!((idle["state"].as_str(), idle["tool"].is_null()), (Some("waiting"), true));
    }
}
