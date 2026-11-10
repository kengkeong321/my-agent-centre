//! Port of the EventEmitter side of main/*.js. A module emits its own event names exactly as the JS
//! module did ('event', 'changed', 'data', …); the app maps them to page channels (main/lifecycle.js).
//! `emit_to` is for events that belong to one window (a terminal's output goes to its owner only);
//! the window is named by its label.
use serde_json::Value;
use std::sync::{Arc, Mutex};

pub trait Emit: Send + Sync + 'static {
    /// Every window that listens.
    fn emit(&self, event: &str, payload: Value);
    /// One window, by label.
    fn emit_to(&self, label: &str, event: &str, payload: Value);
}

pub type Emitter = Arc<dyn Emit>;

/// Test sink: records every event in order. `None` label = emitted to all.
#[derive(Default)]
pub struct Recorder(pub Mutex<Vec<(Option<String>, String, Value)>>);

impl Recorder {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }
    pub fn events(&self) -> Vec<(Option<String>, String, Value)> {
        self.0.lock().unwrap().clone()
    }
    pub fn named(&self, event: &str) -> Vec<Value> {
        self.0.lock().unwrap().iter().filter(|e| e.1 == event).map(|e| e.2.clone()).collect()
    }
    pub fn clear(&self) {
        self.0.lock().unwrap().clear();
    }
}

impl Emit for Recorder {
    fn emit(&self, event: &str, payload: Value) {
        self.0.lock().unwrap().push((None, event.to_string(), payload));
    }
    fn emit_to(&self, label: &str, event: &str, payload: Value) {
        self.0.lock().unwrap().push((Some(label.to_string()), event.to_string(), payload));
    }
}

/// A sink that drops everything.
pub struct Null;
impl Emit for Null {
    fn emit(&self, _: &str, _: Value) {}
    fn emit_to(&self, _: &str, _: &str, _: Value) {}
}
