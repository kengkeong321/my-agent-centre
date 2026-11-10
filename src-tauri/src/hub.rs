// Port of the event hub in main/main.js: keeps the latest state per session and per agent so a reloaded
// window can rebuild itself (init's snapshot), and forwards what the transcript watcher sees to every page
// as 'stage:events', batched every 80 ms.
use crate::windows::Windows;
use serde_json::{json, Map, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Default)]
struct Inner {
    /// sessionKey -> merged session (insertion order kept, like a JS Map).
    sessions: Map<String, Value>,
    /// sessionKey|agentId -> latest agent event.
    agents: Map<String, Value>,
    pending: Vec<Value>,
    timer: bool,
}

pub struct Hub {
    windows: Arc<Windows>,
    inner: Arc<Mutex<Inner>>,
}

impl Hub {
    pub fn new(windows: Arc<Windows>) -> Self {
        Hub { windows, inner: Arc::default() }
    }

    pub fn on_event(&self, ev: &Value) {
        let mut i = self.inner.lock().unwrap();
        let kind = ev["kind"].as_str().unwrap_or("");
        if kind == "agent" || kind == "session" {
            // Merged by the page's own rules (SessionModel.mergeSessionFacts); the hub's dormant rule is in hubSession.
            let sk = cdt_logic::session_model::session_key(ev);
            let merged = cdt_logic::session_model::hub_session(i.sessions.get(&sk), ev);
            i.sessions.insert(sk.clone(), merged);
            if kind == "agent" {
                // Only the latest event per agent is kept, so its prompt (sent once) rides along for a reloaded window.
                let ak = format!("{sk}|{}", js_string(&ev["agentId"]));
                let old_prompt = i.agents.get(&ak).map(|o| o["prompt"].clone()).filter(truthy);
                let mut next = ev.clone();
                if !truthy(&ev["prompt"]) {
                    if let (Some(p), Some(o)) = (old_prompt, next.as_object_mut()) {
                        o.insert("prompt".into(), p);
                    }
                }
                i.agents.insert(ak, next);
            }
        }
        i.pending.push(ev.clone());
        if !i.timer {
            i.timer = true;
            let inner = Arc::clone(&self.inner);
            let windows = Arc::clone(&self.windows);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(80));
                let batch = {
                    let mut i = inner.lock().unwrap();
                    i.timer = false;
                    std::mem::take(&mut i.pending)
                };
                windows.broadcast("stage:events", Value::Array(batch));
            });
        }
    }

    pub fn snapshot(&self) -> Value {
        let i = self.inner.lock().unwrap();
        json!({
            "sessions": i.sessions.values().cloned().collect::<Vec<_>>(),
            "agents": i.agents.values().cloned().collect::<Vec<_>>(),
        })
    }

    /// The listed session with this id (the notifier's sessionInfo).
    pub fn session_info(&self, id: &str) -> Option<Value> {
        self.inner.lock().unwrap().sessions.values().find(|s| s["sessionId"].as_str() == Some(id)).cloned()
    }

    pub fn has_session(&self, id: &str) -> bool {
        self.session_info(id).is_some()
    }
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map_or(false, |f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
fn js_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "null".into(),
        other => other.to_string(),
    }
}
