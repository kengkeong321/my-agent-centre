//! Read-only checks against the real services (ignored; `cargo test -p cdt-claude --test live -- --ignored`).
use cdt_claude::{updates::Updates, vscode::VsCode};
use cdt_core::Recorder;
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn live_marketplace_and_vscode_update_service() {
    let u = Updates::new(Recorder::new());
    let s = u.status(true).await;
    println!("extension: {s}");
    assert!(s["latest"].is_string(), "{s}");
    let v = VsCode::new(Recorder::new(), Arc::new(|| serde_json::json!({})));
    let s = v.status(true).await;
    println!("vscode: {s}");
    if s["found"] == true {
        assert!(s["error"].is_null(), "{s}");
    }
}
