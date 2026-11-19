//! Shared by the integration tests: the fake Codex (src/bin/fake_codex.rs) and condition waits.
#![allow(dead_code)]
use cdt_claude::claude::Runtime;
use cdt_codex::CodexChats;
use cdt_core::Recorder;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures")
}

pub fn fake_exe() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_cdt-fake-codex"))
}

/// Codex chats on the fake replaying `fixture`. version "" = read with `--version` (CDT_FAKE_VERSION).
pub struct T {
    pub chats: CodexChats,
    pub rec: Arc<Recorder>,
    pub dir: tempfile::TempDir,
    pub cwd: String,
}

impl T {
    pub fn new(fixture: &str, version: &str, extra: &[(&str, &str)]) -> T {
        let rec = Recorder::new();
        let chats = CodexChats::new(rec.clone(), Arc::new(|| json!({})));
        let v = version.to_string();
        chats.set_resolver(Arc::new(move || Some(Runtime { path: fake_exe(), version: v.clone(), from: "Codex CLI".into() })));
        chats.set_sandbox_mode("native");
        let dir = tempfile::tempdir().unwrap();
        let mut env = vec![
            ("CDT_FAKE_MODE".to_string(), "replay".to_string()),
            ("CDT_FAKE_FIXTURE".to_string(), fixtures().join(fixture).display().to_string()),
            ("CDT_FAKE_ARGS_OUT".to_string(), dir.path().join("args.jsonl").display().to_string()),
            ("CDT_FAKE_IN_OUT".to_string(), dir.path().join("in.jsonl").display().to_string()),
        ];
        for (k, v) in extra {
            env.push((k.to_string(), v.to_string()));
        }
        chats.set_extra_env(env);
        let work = dir.path().join("cwd");
        std::fs::create_dir_all(&work).unwrap();
        let cwd = work.display().to_string();
        T { chats, rec, dir, cwd }
    }

    pub fn chat_events(&self) -> Vec<Value> {
        self.rec.named("chat")
    }

    pub fn of_type(&self, ty: &str) -> Vec<Value> {
        self.chat_events().into_iter().filter(|e| e["type"] == ty).collect()
    }

    /// Lines the client wrote during the replay (CDT_FAKE_IN_OUT).
    pub fn written(&self) -> Vec<Value> {
        read_lines(&self.dir.path().join("in.jsonl"))
    }

    pub fn wrote(&self, method: &str) -> Vec<Value> {
        self.written().into_iter().filter(|l| l["method"] == method).collect()
    }
}

pub fn read_lines(p: &Path) -> Vec<Value> {
    std::fs::read_to_string(p).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

/// Polls `f` until it is true (10 s at most).
pub async fn until<F: FnMut() -> bool>(what: &str, mut f: F) {
    let end = std::time::Instant::now() + Duration::from_secs(10);
    while !f() {
        assert!(std::time::Instant::now() < end, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
