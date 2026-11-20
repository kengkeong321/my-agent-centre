//! Port of the session-merge part of renderer/lib/session-model.js that the app's event hub uses
//! (sessionKey, mergeSessionFacts, hubSession). The page keeps its own copy of the file; only these three
//! run in the main process.
//!
//! Two keepers merge watcher events into sessions: the page (upsertSession: a live session with its
//! agents and lastTs) and the main process's event hub (hub_session: an event-shaped record a reloaded
//! window rebuilds from, via upsertSession). The rules both apply live once, in merge_session_facts:
//!   key    source|sessionId (session_key)
//!   fields a non-empty projectKey / project / root / title / firstPrompt replaces the kept one; an empty one
//!          never clears it
//!   time   the later of the kept timestamp and the event's
use crate::js;
use serde_json::{Map, Value};

// ───── Session merge (shared with the page) ────────────────────────────────────────────────────
pub const SESSION_FIELDS: [&str; 5] = ["projectKey", "project", "root", "title", "firstPrompt"];

/// `${ev.source}|${ev.sessionId}`.
pub fn session_key(ev: &Value) -> String {
    format!("{}|{}", js::to_string(ev.get("source")), js::to_string(ev.get("sessionId")))
}

/// `x || 0` as a number.
fn or_zero(v: Option<&Value>) -> f64 {
    if js::truthy(v) {
        js::to_number(v)
    } else {
        0.0
    }
}

/// Math.max with JS NaN propagation.
fn js_max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}

/// Copies the event's non-empty shared fields onto s; returns the later of ts and the event's ts (0:
/// none). ts None = undefined.
pub fn merge_session_facts(s: &mut Map<String, Value>, ev: &Value, ts: Option<f64>) -> f64 {
    let ts = ts.filter(|t| *t != 0.0 && !t.is_nan()).unwrap_or(0.0);
    merge_facts(s, ev, ts)
}

fn merge_facts(s: &mut Map<String, Value>, ev: &Value, ts: f64) -> f64 {
    for f in SESSION_FIELDS {
        if js::truthy(ev.get(f)) {
            s.insert(f.to_string(), ev[f].clone());
        }
    }
    js_max(ts, or_zero(ev.get("ts")))
}

/// Sets or (for undefined) removes a key, as `o.k = v` reads after JSON.
fn assign(s: &mut Map<String, Value>, k: &str, v: Option<&Value>) {
    match v {
        Some(v) => {
            s.insert(k.to_string(), v.clone());
        }
        None => {
            s.remove(k);
        }
    }
}

/// The hub's record after ev (a new object; prev is the record kept so far, or None). ts is absent until
/// some event carried one.
pub fn hub_session(prev: Option<&Value>, ev: &Value) -> Value {
    let prev_obj = prev.and_then(|p| p.as_object()).cloned().unwrap_or_default();
    let mut s = prev_obj.clone();
    s.insert("kind".into(), Value::String("session".into()));
    assign(&mut s, "source", ev.get("source"));
    assign(&mut s, "sessionId", ev.get("sessionId"));
    // A dormant (history) session has no agents: its last activity and first prompt ride on the session.
    let ts = merge_facts(&mut s, ev, or_zero(prev_obj.get("ts")));
    if ts != 0.0 && !ts.is_nan() {
        s.insert("ts".into(), js::num(ts));
    } else {
        s.remove("ts");
    }
    // Differs from upsertSession: any agent event clears dormant, replayed ones included, and only
    // dormant:true sets it, so a session event never clears it.
    let dormant = if ev.get("kind").and_then(|k| k.as_str()) == Some("agent") {
        false
    } else {
        ev.get("dormant") == Some(&Value::Bool(true)) || js::truthy(prev_obj.get("dormant"))
    };
    s.insert("dormant".into(), Value::Bool(dormant));
    Value::Object(s)
}
// ─────────────────────────────────────────────────────────
