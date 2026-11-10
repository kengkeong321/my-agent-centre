//! Shared by the integration tests: the fake CLI (src/bin/fake_claude.rs) and condition waits.
#![allow(dead_code)]
use serde_json::Value;
use std::path::PathBuf;
use std::time::Duration;

pub fn fixtures() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures")
}

pub fn fake_exe() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_cdt-fake-claude"))
}

/// The real CLI of the newest VS Code extension (live tests only).
pub fn real_claude() -> Option<PathBuf> {
    cdt_claude::claude::from_extensions().map(|r| r.path)
}

/// Child environment for a replay: the fake plays `fixture`; `args_out` receives the spawn header and
/// `in_out` every line the client wrote.
pub fn replay_env(fixture: &str, args_out: &std::path::Path, in_out: &std::path::Path) -> Vec<(String, String)> {
    let mut env = cdt_claude::claude::child_env();
    env.push(("CDT_FAKE_MODE".into(), "replay".into()));
    env.push(("CDT_FAKE_FIXTURE".into(), fixtures().join(fixture).display().to_string()));
    env.push(("CDT_FAKE_ARGS_OUT".into(), args_out.display().to_string()));
    env.push(("CDT_FAKE_IN_OUT".into(), in_out.display().to_string()));
    env
}

/// Lines the client wrote during a replay (CDT_FAKE_IN_OUT).
pub fn written(in_out: &std::path::Path) -> Vec<Value> {
    std::fs::read_to_string(in_out).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
}

/// Polls `f` until it is true (10 s at most).
pub async fn until<F: FnMut() -> bool>(what: &str, mut f: F) {
    let end = std::time::Instant::now() + Duration::from_secs(10);
    while !f() {
        assert!(std::time::Instant::now() < end, "timed out waiting for {what}");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}
