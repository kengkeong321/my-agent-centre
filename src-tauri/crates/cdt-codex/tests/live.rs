//! The real Codex on this PC (resolve_codex()), in a throwaway folder with a trivial prompt:
//! cargo test -p cdt-codex --test live -- --ignored --nocapture
//! Passes when the turn answers, or when it fails cleanly at the plan's usage limit.
use cdt_codex::CodexChats;
use cdt_core::Recorder;
use serde_json::json;
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn a_real_turn() {
    let rec = Recorder::new();
    let chats = CodexChats::new(rec.clone(), Arc::new(|| json!({})));
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().display().to_string();
    let r = chats.ask("Reply with the word ok and nothing else.", &cwd, None, true).await;
    println!("ask: {r:?}");
    match r {
        Ok((answer, thread)) => assert!(!answer.is_empty() && !thread.is_empty()),
        Err(e) => assert!(e.contains("usage limit") || e.contains("model is not supported"), "{e}"),
    }
    println!("rate limits: {}", chats.rate_limits().await);
    chats.close_all();
}

/// Real thread/list + thread/read on this PC: cargo test -p cdt-codex --test live history -- --ignored --nocapture
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn history_of_this_pc() {
    let chats = CodexChats::new(Recorder::new(), Arc::new(|| json!({})));
    let list = chats.server_call("thread/list", json!({ "limit": 5, "sortKey": "updated_at", "sortDirection": "desc" })).await.unwrap();
    let data = list["data"].as_array().cloned().unwrap_or_default();
    println!("threads: {}", data.len());
    if let Some(t) = data.first() {
        println!("first: id={} cwd={} status={} updatedAt={}", t["id"], t["cwd"], t["status"], t["updatedAt"]);
        let r = chats.server_call("thread/read", json!({ "threadId": t["id"], "includeTurns": true })).await.unwrap();
        let v = cdt_codex::history::transcript_view(&r["thread"]);
        let items = v["items"].as_array().unwrap();
        println!("pane items: {}", items.len());
        for i in items.iter().take(6) {
            println!("  {} {} {}", i["role"], i["tool"], i["text"].as_str().unwrap_or("").chars().take(70).collect::<String>());
        }
    }
    let rec = Recorder::new();
    let h = cdt_codex::CodexHistory::new(rec.clone(), chats.clone());
    h.poll_once().await;
    println!("events emitted: {}", rec.events().len());
    chats.close_all();
}

/// Real peer calls over HTTP with the real drivers: cargo test -p cdt-codex --test live peer -- --ignored --nocapture
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn peer_calls_of_this_pc() {
    let claude = cdt_claude::claude::Chats::new(Recorder::new(), Arc::new(|| json!({})));
    let codex = CodexChats::new(Recorder::new(), Arc::new(|| json!({})));
    codex.set_approvals(claude.approvals());
    let peer = cdt_codex::Peer::new(claude.clone(), codex.clone());
    let port = peer.start().await.unwrap();
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().display().to_string();
    let http = reqwest::Client::new();
    let call = |caller: &'static str, tool: &'static str, prompt: &'static str| {
        let (http, url, tok) = (http.clone(), cdt_codex::peer::url_for(port, caller, &cwd, "live"), peer.token());
        async move {
            let t0 = std::time::Instant::now();
            let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": tool, "arguments": { "prompt": prompt } } });
            let r: serde_json::Value = http.post(url).bearer_auth(tok).json(&body).send().await.unwrap().json().await.unwrap();
            println!("{caller} -> {tool} ({:.1}s): {}", t0.elapsed().as_secs_f32(), r["result"]["content"][0]["text"]);
            r
        }
    };
    let a = call("codex", "ask_claude", "Reply with the word ok and nothing else.").await;
    assert_eq!(a["result"]["isError"], false, "{a}");
    let b = call("claude", "ask_codex", "Reply with the word ok and nothing else.").await;
    assert!(b["result"]["content"][0]["text"].is_string());
    // A real Claude given the chat's --mcp-config lists the peer tool.
    let cfg = cdt_codex::peer::claude_mcp_config(port, &peer.token(), &cwd, "live").to_string();
    let exe = cdt_claude::claude::resolve_claude().unwrap().path;
    let out = std::process::Command::new(exe).current_dir(&cwd)
        .args(["-p", "List the exact names of your tools that contain cdt_peer, one per line, nothing else.", "--mcp-config", &cfg, "--strict-mcp-config"])
        .output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    println!("claude sees: {}", text.trim());
    assert!(text.contains("mcp__cdt_peer__ask_codex"), "{text}");
    // Codex given the thread override lists the server.
    let x = cdt_codex::peer::codex_thread_config(port, &cwd, "live");
    let mut c = std::process::Command::new(cdt_claude::engines::resolve_codex().unwrap().path);
    for (k, v) in x.as_object().unwrap() { c.arg("-c").arg(format!("{k}={v}")); }
    let out = c.args(["mcp", "list"]).env(cdt_codex::peer::TOKEN_ENV, peer.token()).output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout);
    println!("codex mcp list: {}", text.lines().filter(|l| l.contains("cdt_peer")).collect::<Vec<_>>().join(" | "));
    assert!(text.contains("cdt_peer"), "{text}");
    codex.close_all();
}

/// A helper that needs a tool raises its card for the CALLER's chat, and the call finishes once it is
/// answered: cargo test -p cdt-codex --test live helper_card -- --ignored --nocapture
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn helper_card_reaches_the_caller() {
    let rec = Recorder::new();
    let claude = cdt_claude::claude::Chats::new(rec.clone(), Arc::new(|| json!({})));
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().display().to_string();
    let c2 = claude.clone();
    let task = tokio::spawn(async move { c2.ask("Create a file named ok.txt containing the word ok. Use the Write tool.", &cwd, None, Some("x-caller".into())).await });
    let t0 = std::time::Instant::now();
    let mut answered = 0;
    while !task.is_finished() && t0.elapsed().as_secs() < 240 {
        for p in rec.named("permission") {
            if answered == 0 {
                println!("card: tool={} chatId={} ownerChatId={} helper={}", p["tool"], p["chatId"], p["ownerChatId"], p["helper"]);
                assert_eq!(p["ownerChatId"], "x-caller");
                claude.reply(&json!({ "reqId": p["reqId"], "decision": "allow" }));
                answered += 1;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
    let r = task.await.unwrap();
    println!("answer: {r:?} after {:.1}s", t0.elapsed().as_secs_f32());
    assert_eq!(answered, 1, "no permission card was raised");
    assert!(r.is_ok());
    assert_eq!(std::fs::read_to_string(dir.path().join("ok.txt")).unwrap_or_default().trim(), "ok");
    claude.close_all();
}
