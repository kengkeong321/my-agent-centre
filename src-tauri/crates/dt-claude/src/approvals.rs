//! Approvals: the permission prompts waiting for an answer from the page, and
//! how an answer becomes the result the prompt's owner gets back. Two adapters raise prompts here: chats
//! this app runs (claude.rs, canUseTool) and the PermissionRequest hook bridge (bridge.rs), whose prompts
//! also carry release() so they can be handed back to the host that raised them.
//!
//! Events: 'permission' (a card to show), 'permission-done' ({ reqId }: the card is gone) and
//! 'auto-allowed' (a plan-mode tool call allowed with no card, for the activity log; see auto_allowed()).
use crate::claude_stream::lock;
use crate::logic::{is_read_action, sig_of, view_of};
use dt_core::{chat_rules, Emitter};
use serde_json::{json, Map, Value};
use std::sync::Mutex;

/// Plan mode explores, so every read needs no card: file reads, web reads, MCP lookups and read-only shell
/// commands (readonly). With config.json approvals.planAutoAllow on, every tool call in plan mode is
/// allowed without a card, except the two that need the user's answer: the plan approval and Claude's
/// questions. Shared by app chats (claude.rs) and bridged prompts (bridge.rs).
pub const PLAN_READS: &[&str] = &["Read", "Glob", "Grep", "LS", "NotebookRead"];
pub const PLAN_ASKS: &[&str] = &["ExitPlanMode", "AskUserQuestion"];

pub fn plan_auto_allow(mode: Option<&str>, tool: &str, all: bool, input: &Value) -> bool {
    mode == Some("plan") && !PLAN_ASKS.contains(&tool) && (all || is_read_action(tool, input))
}

/// The approvals block of the app config: { planAutoAllow } with its default.
pub fn approvals_config(config: &Value) -> Value {
    let mut o = Map::new();
    o.insert("planAutoAllow".into(), Value::Bool(false));
    if let Some(a) = config.get("approvals").and_then(Value::as_object) {
        for (k, v) in a {
            o.insert(k.clone(), v.clone());
        }
    }
    Value::Object(o)
}

/// approvalsConfig(config).planAutoAllow, as JS tests it (truthiness).
pub fn plan_auto_allow_on(config: &Value) -> bool {
    truthy(&approvals_config(config)["planAutoAllow"])
}

/// JavaScript truthiness of a JSON value.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The prompt's owner gets its PermissionResult here.
pub type Resolve = Box<dyn FnOnce(Value) + Send>;
/// Hands a bridge prompt back to its host.
pub type Release = Box<dyn FnOnce() + Send>;
/// The reqId counter (Chats shares its own).
pub type NextId = Box<dyn Fn() -> u64 + Send + Sync>;
/// Told (chatId, mode) when a plan approval switches a chat's permission mode.
pub type SetMode = Box<dyn Fn(Option<&str>, &str) + Send + Sync>;

/// What hold() takes. `meta` rides along on the page event (bridge, host, cwd, agentId, agentType, …).
#[derive(Default)]
pub struct HoldReq {
    pub chat_id: Option<String>,
    pub session_id: Option<String>,
    pub tool: String,
    pub input: Value,
    pub suggestions: Option<Value>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub resolve: Option<Resolve>,
    pub release: Option<Release>,
    pub meta: Map<String, Value>,
}

/// A held prompt as get()/list() show it (its callbacks stay inside).
#[derive(Clone, Debug, PartialEq)]
pub struct AskInfo {
    pub chat_id: Option<String>,
    pub session_id: Option<String>,
    pub tool: String,
    pub sig: String,
    pub input: Value,
    pub suggestions: Vec<Value>,
    pub ts: u64,
    /// The prompt carries release() (a bridge prompt).
    pub bridge: bool,
}

struct Ask {
    info: AskInfo,
    /// The 'permission' event it was shown with.
    card: Value,
    resolve: Option<Resolve>,
    release: Option<Release>,
}

// ───── Approvals ────────────────────────────────────────────────────
pub struct Approvals {
    emitter: Emitter,
    asks: Mutex<Vec<(String, Ask)>>, // reqId -> ask, oldest first
    next_id: NextId,
    set_mode: SetMode,
}

impl Approvals {
    /// next_id: the reqId number (Chats shares its own counter, so ids stay as they were); None = own
    /// counter from 1. set_mode: told when a plan approval switches a chat's permission mode.
    pub fn new(emitter: Emitter, next_id: Option<NextId>, set_mode: Option<SetMode>) -> Self {
        let next_id = next_id.unwrap_or_else(|| {
            let seq = std::sync::atomic::AtomicU64::new(0);
            Box::new(move || seq.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1)
        });
        Approvals { emitter, asks: Mutex::new(Vec::new()), next_id, set_mode: set_mode.unwrap_or_else(|| Box::new(|_, _| {})) }
    }

    /// Registers a permission prompt and shows it on the page as a card; the answer comes back through
    /// reply(), which calls resolve(result). Bridge prompts (bridge.rs) also pass release(). Returns the reqId.
    pub fn hold(&self, h: HoldReq) -> String {
        let req_id = format!("r{}", (self.next_id)());
        let input = if h.input.is_null() { json!({}) } else { h.input };
        // NOTE: an empty sessionId is stored as null, so bridge_asks(Some("")) never finds it: a bridge
        // prompt posted without session_id is not deduped on retry nor dropped by onToolResult/onInterrupted.
        let session_id = h.session_id.filter(|s| !s.is_empty());
        let suggestions: Vec<Value> = h.suggestions.as_ref().and_then(Value::as_array).cloned().unwrap_or_default();
        let ts = now_ms();
        let info = AskInfo {
            chat_id: h.chat_id.clone(),
            session_id: session_id.clone(),
            tool: h.tool.clone(),
            sig: sig_of(&h.tool, &input),
            input: input.clone(),
            suggestions: suggestions.clone(),
            ts,
            bridge: h.release.is_some(),
        };
        let mut p = Map::new();
        p.insert("reqId".into(), json!(req_id));
        p.insert("chatId".into(), json!(h.chat_id));
        p.insert("sessionId".into(), json!(session_id));
        p.insert("tool".into(), json!(h.tool));
        p.insert("title".into(), json!(h.title.filter(|t| !t.is_empty()).unwrap_or_else(|| format!("Claude wants to use {}", h.tool))));
        p.insert("description".into(), json!(h.description.unwrap_or_default()));
        p.insert("view".into(), view_of(&h.tool, &input));
        p.insert("questions".into(), if h.tool == "AskUserQuestion" { input.get("questions").filter(|q| truthy(q)).cloned().unwrap_or(json!([])) } else { Value::Null });
        // The full plan, so the page can show it before the watcher has parsed the transcript line.
        if h.tool == "ExitPlanMode" {
            p.insert("plan".into(), json!(js_str(input.get("plan"))));
        }
        p.insert("ts".into(), json!(now_ms()));
        p.insert("canAlways".into(), json!(!suggestions.is_empty()));
        for (k, v) in h.meta {
            p.insert(k, v);
        }
        let card = Value::Object(p);
        lock(&self.asks).push((req_id.clone(), Ask { info, card: card.clone(), resolve: h.resolve, release: h.release }));
        self.emitter.emit("permission", card);
        req_id
    }

    /// Records a tool call allowed with no card because of approvals.planAutoAllow, so the page can log
    /// it. Reads are not reported: plan mode always allows those.
    pub fn auto_allowed(&self, chat_id: Option<&str>, session_id: Option<&str>, tool: &str, input: &Value, meta: Map<String, Value>) {
        if is_read_action(tool, input) {
            return;
        }
        let mut p = Map::new();
        p.insert("chatId".into(), json!(chat_id));
        p.insert("sessionId".into(), json!(session_id.filter(|s| !s.is_empty())));
        p.insert("tool".into(), json!(tool));
        p.insert("ts".into(), json!(now_ms()));
        for (k, v) in meta {
            p.insert(k, v);
        }
        self.emitter.emit("auto-allowed", Value::Object(p));
    }

    pub fn get(&self, req_id: &str) -> Option<AskInfo> {
        lock(&self.asks).iter().find(|(id, _)| id == req_id).map(|(_, a)| a.info.clone())
    }

    /// The cards still waiting, for a page that loads after they were shown.
    pub fn cards(&self) -> Vec<Value> {
        lock(&self.asks).iter().map(|(_, a)| a.card.clone()).collect()
    }

    /// Every held prompt as (reqId, ask) pairs, oldest first.
    pub fn list(&self) -> Vec<(String, AskInfo)> {
        lock(&self.asks).iter().map(|(id, a)| (id.clone(), a.info.clone())).collect()
    }

    /// Bridge prompts of a session as (reqId, ask) pairs: all of them, or those with one of the given
    /// tool-call signatures (sig_of). session None = a prompt held without a session id.
    pub fn bridge_asks(&self, session_id: Option<&str>, sigs: Option<&[String]>) -> Vec<(String, AskInfo)> {
        lock(&self.asks)
            .iter()
            .filter(|(_, a)| a.release.is_some() && a.info.session_id.as_deref() == session_id && sigs.is_none_or(|s| s.contains(&a.info.sig)))
            .map(|(id, a)| (id.clone(), a.info.clone()))
            .collect()
    }

    /// Drops a prompt without answering it: the host answered or abandoned it elsewhere.
    pub fn cancel(&self, req_id: &str) -> bool {
        let removed = {
            let mut asks = lock(&self.asks);
            asks.iter().position(|(id, _)| id == req_id).map(|i| asks.remove(i))
        };
        if removed.is_none() {
            return false;
        }
        drop(removed);
        self.emitter.emit("permission-done", json!({ "reqId": req_id }));
        true
    }

    /// Hands a bridge prompt back to its host; anything else is left alone.
    pub fn release(&self, req_id: &str) {
        let bridge = lock(&self.asks).iter().any(|(id, a)| id == req_id && a.release.is_some());
        if bridge {
            self.reply(&json!({ "reqId": req_id, "decision": "release" }));
        }
    }

    /// Denies every prompt of a chat (interrupted or closed).
    pub fn deny_chat(&self, chat_id: &str) {
        let ids: Vec<String> = lock(&self.asks).iter().filter(|(_, a)| a.info.chat_id.as_deref() == Some(chat_id)).map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.reply(&json!({ "reqId": id, "decision": "deny" }));
        }
    }

    /// The page's answer (IPC chat:reply): { reqId, decision, answers, message }.
    /// decision: allow | always | deny | plan-edits | plan-ask | plan-bypass | release (bridge prompts only).
    pub fn reply(&self, req: &Value) -> Value {
        let req_id = js_str(req.get("reqId"));
        let decision = req.get("decision").and_then(Value::as_str).map(String::from);
        let a = {
            let mut asks = lock(&self.asks);
            let Some(i) = asks.iter().position(|(id, _)| *id == req_id && req.get("reqId").is_some_and(|v| !v.is_null())) else {
                return json!({ "ok": false });
            };
            if decision.as_deref() == Some("release") && asks[i].1.release.is_none() {
                return json!({ "ok": false });
            }
            asks.remove(i).1
        };
        self.emitter.emit("permission-done", json!({ "reqId": req_id }));
        let Ask { info, resolve, release, .. } = a;
        let resolve = |v: Value| {
            if let Some(r) = resolve {
                r(v)
            }
        };
        let answers = req.get("answers").filter(|v| truthy(v));
        let d = decision.as_deref();
        if d == Some("release") {
            if let Some(r) = release {
                r();
            }
        } else if d == Some("deny") {
            let message = req.get("message").filter(|m| truthy(m)).map(|m| js_str(Some(m))).unwrap_or_else(|| "The user declined this in Dev Tool.".into());
            resolve(json!({ "behavior": "deny", "message": message }));
        } else if let Some(answers) = answers {
            let mut input = info.input.as_object().cloned().unwrap_or_default();
            input.insert("answers".into(), answers.clone());
            resolve(json!({ "behavior": "allow", "updatedInput": input }));
        } else if let Some(mode) = d.and_then(chat_rules::plan_mode) {
            (self.set_mode)(info.chat_id.as_deref(), mode);
            resolve(json!({ "behavior": "allow", "updatedInput": info.input, "updatedPermissions": [{ "type": "setMode", "mode": mode, "destination": "session" }] }));
        } else if d == Some("always") {
            let perms: Vec<Value> = info
                .suggestions
                .iter()
                .map(|s| {
                    let mut o = s.as_object().cloned().unwrap_or_default();
                    o.insert("destination".into(), json!("session"));
                    Value::Object(o)
                })
                .collect();
            resolve(json!({ "behavior": "allow", "updatedInput": info.input, "updatedPermissions": perms }));
        } else if d == Some("allow") {
            resolve(json!({ "behavior": "allow", "updatedInput": info.input }));
        } else {
            // A missing or misspelt decision fails closed.
            let shown = match req.get("decision") {
                None | Some(Value::Null) => "undefined".to_string(),
                Some(v) => js_str(Some(v)),
            };
            resolve(json!({ "behavior": "deny", "message": format!("Unknown decision in Dev Tool: {shown}") }));
        }
        json!({ "ok": true })
    }
}
// ─────────────────────────────────────────────────────────

/// String(x) of a JSON value (undefined/null as "", the way the callers here use it).
pub(crate) fn js_str(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

#[cfg(test)]
mod tests;
