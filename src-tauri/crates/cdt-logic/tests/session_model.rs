// The hub merge (session_model): the parts of test/session-model.test.js that cover sessionKey,
// hubSession and mergeSessionFacts. upsertSession is the page's and stays in JS; the golden test
// (tests/golden.rs) checks hub_session against the real JS over the same event stream.
use cdt_logic::session_model::{hub_session, merge_session_facts, session_key, SESSION_FIELDS};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

/// The hub merge as the app wrote it inline before it moved to SessionModel.hubSession, kept as the
/// reference the shared version must match.
fn old_hub(prev: Option<&Value>, ev: &Value) -> Value {
    let empty = json!({});
    let prev = prev.unwrap_or(&empty);
    let or = |k: &str| -> Option<Value> { ev.get(k).filter(|v| truthy(v)).or_else(|| prev.get(k)).cloned() };
    let mut o: Map<String, Value> = prev.as_object().cloned().unwrap_or_default();
    o.insert("kind".into(), json!("session"));
    o.insert("source".into(), ev["source"].clone());
    o.insert("sessionId".into(), ev["sessionId"].clone());
    for (k, v) in [("projectKey", or("projectKey")), ("project", or("project")), ("root", or("root")), ("title", or("title"))] {
        set(&mut o, k, v);
    }
    let num = |v: Option<&Value>| v.filter(|v| truthy(v)).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let ts = num(prev.get("ts")).max(num(ev.get("ts")));
    set(&mut o, "ts", if ts != 0.0 { Some(json!(ts as i64)) } else { None });
    set(&mut o, "firstPrompt", or("firstPrompt"));
    let dormant = if ev.get("kind") == Some(&json!("agent")) { false } else { ev.get("dormant") == Some(&json!(true)) || prev.get("dormant").map(truthy).unwrap_or(false) };
    o.insert("dormant".into(), json!(dormant));
    Value::Object(o)
}
fn set(o: &mut Map<String, Value>, k: &str, v: Option<Value>) {
    match v {
        Some(v) => {
            o.insert(k.into(), v);
        }
        None => {
            o.remove(k);
        }
    }
}
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
/// What survives the IPC snapshot: undefined keys read the same as missing ones, and nulls written by
/// `||` chains read as missing too.
fn plain(v: &Value) -> Value {
    match v {
        Value::Object(o) => Value::Object(o.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.clone(), plain(v))).collect()),
        v => v.clone(),
    }
}

/// A deterministic stream of watcher-shaped events over a few sessions (the JS LCG, in doubles).
pub fn event_stream(n: usize, seed: f64) -> Vec<Value> {
    let mut x = seed;
    let mut rnd = |k: usize| -> usize {
        x = (x * 1103515245.0 + 12345.0) % 2147483648.0;
        ((x as u64 as u32) >> 16) as usize % k
    };
    let mut out = Vec::new();
    for _ in 0..n {
        let kinds = ["agent", "agent", "session"];
        let kind = kinds[rnd(3)];
        let source = ["cli", "vscode"][rnd(2)];
        let sid = ["a", "b"][rnd(2)];
        let mut ev = json!({ "kind": kind, "source": source, "sessionId": sid });
        for f in SESSION_FIELDS {
            let r = rnd(4);
            let pick = rnd(4);
            match pick {
                0 => {}
                1 => ev[f] = json!(""),
                2 => ev[f] = Value::Null,
                _ => ev[f] = json!(format!("{f}-{r}")),
            }
        }
        let tsr = rnd(500);
        let tsp = rnd(3);
        match tsp {
            0 => {}
            1 => ev["ts"] = json!(0),
            _ => ev["ts"] = json!(1000 + tsr),
        }
        if kind == "session" {
            match rnd(3) {
                0 => {}
                1 => ev["dormant"] = json!(true),
                _ => ev["dormant"] = json!(false),
            }
        }
        if kind == "agent" && rnd(2) == 1 {
            ev["replay"] = json!(true);
        }
        out.push(ev);
    }
    out
}

#[test]
fn hub_session_matches_the_hub_merge_main_js_had_inline() {
    let mut hub: HashMap<String, Value> = HashMap::new();
    let mut reference: HashMap<String, Value> = HashMap::new();
    for ev in event_stream(400, 7.0) {
        let k = session_key(&ev);
        let h = hub_session(hub.get(&k), &ev);
        let r = old_hub(reference.get(&k), &ev);
        assert_eq!(plain(&h), plain(&r), "{ev}");
        hub.insert(k.clone(), h);
        reference.insert(k, r);
    }
    assert_eq!(hub.len(), 4);
}

#[test]
fn hub_session_keeps_its_own_dormant_rule() {
    let mut h: Option<Value> = None;
    let mut ev = |o: Value| -> Value {
        let mut e = json!({ "source": "cli", "sessionId": "x" });
        for (k, v) in o.as_object().unwrap() {
            e[k] = v.clone();
        }
        let next = hub_session(h.as_ref(), &e);
        h = Some(next.clone());
        next
    };
    assert_eq!(ev(json!({ "kind": "session" }))["dormant"], json!(false));
    assert_eq!(ev(json!({ "kind": "session", "dormant": true }))["dormant"], json!(true));
    assert_eq!(ev(json!({ "kind": "session", "dormant": false }))["dormant"], json!(true)); // unlike upsertSession
    assert_eq!(ev(json!({ "kind": "agent", "replay": true }))["dormant"], json!(false)); // unlike upsertSession
    assert_eq!(ev(json!({ "kind": "session", "dormant": 1 }))["dormant"], json!(false)); // only true itself sets it
    assert!(ev(json!({})).get("ts").is_none());
    assert_eq!(ev(json!({ "ts": 9 }))["ts"], json!(9));
    let last = ev(json!({ "ts": 3 }));
    assert_eq!(last["ts"], json!(9));
    assert_eq!(last["kind"], json!("session"));
}

#[test]
fn merge_session_facts_non_empty_fields_win_and_the_later_timestamp_is_returned() {
    let mut s: Map<String, Value> = json!({ "title": "T" }).as_object().cloned().unwrap();
    assert_eq!(merge_session_facts(&mut s, &json!({ "title": "", "project": "C:\\p", "ts": 5 }), Some(9.0)), 9.0);
    assert_eq!(Value::Object(s.clone()), json!({ "title": "T", "project": "C:\\p" }));
    assert_eq!(merge_session_facts(&mut s, &json!({ "title": "U", "ts": 12 }), Some(9.0)), 12.0);
    assert_eq!(s["title"], json!("U"));
    assert_eq!(merge_session_facts(&mut Map::new(), &json!({}), None), 0.0);
}

#[test]
fn session_key_is_source_bar_session_id() {
    assert_eq!(session_key(&json!({ "source": "cli", "sessionId": "abc" })), "cli|abc");
    assert_eq!(session_key(&json!({})), "undefined|undefined");
}
