//! The SDK protocol (claude_stream.rs) against a fake CLI that replays a session recorded from the real
//! Agent SDK 0.3.284 driving the real claude.exe (tests/fixtures/chat.jsonl, probe.jsonl; sanitized). The
//! client must write the same lines, in the same order, as the SDK did; the fake checks each one.
//! `live_*` tests (ignored) run the same scenario against the real CLI through the recorder.
mod common;
use dt_claude::claude_stream::{build_args, build_env, CanUseTool, Input, Query, QueryOptions};
use common::*;
use futures_util::FutureExt;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};

fn allow_all(asks: Arc<Mutex<Vec<Value>>>) -> CanUseTool {
    Arc::new(move |tool, input, ctx| {
        asks.lock().unwrap().push(json!({ "tool": tool, "input": input, "title": ctx.title, "suggestions": ctx.suggestions, "toolUseId": ctx.tool_use_id }));
        async move { Ok(json!({ "behavior": "allow", "updatedInput": input })) }.boxed()
    })
}

/// The options Chats opens a chat with (as the SDK capture used them).
fn chat_options(exe: std::path::PathBuf, cwd: std::path::PathBuf, env: Vec<(String, String)>, asks: Arc<Mutex<Vec<Value>>>) -> QueryOptions {
    QueryOptions {
        cwd,
        env: Some(env),
        path_to_claude_code_executable: exe,
        setting_sources: Some(vec!["user".into(), "project".into(), "local".into()]),
        permission_mode: Some("default".into()),
        allow_dangerously_skip_permissions: true,
        can_use_tool: Some(allow_all(asks)),
        include_partial_messages: true,
        replay_user_messages: false,
        model: Some("haiku".into()),
        effort: Some("low".into()),
        settings: Some(json!({ "ultracode": true })),
        resume: None,
        strict_mcp_config: false,
        mcp_config: None,
        append_system_prompt: None,
        chrome: false,
    }
}

type Seen = Arc<Mutex<Vec<Value>>>;

/// Collects every message; returns the pump task.
fn pump(q: &Arc<Query>, seen: Seen) -> tokio::task::JoinHandle<Option<String>> {
    let mut m = q.messages().expect("messages once");
    assert!(q.messages().is_none(), "the stream can be taken only once");
    tokio::spawn(async move {
        while let Some(r) = m.next().await {
            match r {
                Ok(v) => seen.lock().unwrap().push(v),
                Err(e) => return Some(e),
            }
        }
        None
    })
}

async fn wait_for(seen: &Seen, what: &str, f: impl Fn(&Value) -> bool) -> Value {
    let mut out = None;
    until(what, || {
        out = seen.lock().unwrap().iter().find(|v| f(v)).cloned();
        out.is_some()
    })
    .await;
    out.unwrap()
}

/// rec.mjs's chat scenario: lists, panels, settings calls, a turn with a Write permission prompt, then a
/// turn interrupted at its first text delta.
async fn chat_scenario(q: &Arc<Query>, input: &Input, seen: &Seen) -> Vec<(String, Result<Value, String>)> {
    let mut log = vec![];
    let mut put = |name: &str, r: Result<Value, String>| log.push((name.to_string(), r));
    let len = |r: Result<Value, String>| r.map(|v| json!(v.as_array().map_or(0, |a| a.len())));
    put("models", len(q.supported_models().await));
    put("commands", len(q.supported_commands().await));
    put("agents", len(q.supported_agents().await));
    put("account", q.account_info().await);
    put("usage", q.usage(true).await);
    put("mcp", q.mcp_server_status().await);
    put("context", q.get_context_usage().await);
    put("status", q.get_status().await);
    put("skills", q.get_skills_dialog().await);
    put("memory", q.get_memory_dialog().await);
    put("hooks", q.get_hooks_listing().await);
    put("perms", q.list_permission_rules().await);
    put("reloadSkills", q.reload_skills().await);
    put("reloadPlugins", q.reload_plugins(true).await);
    put("reconnect", q.reconnect_mcp_server("dt-no-such-server").await.map(|_| Value::Null));
    put("setModel", q.set_model(Some("haiku")).await.map(|_| Value::Null));
    put("flags", q.apply_flag_settings(json!({ "effortLevel": "low", "ultracode": true })).await.map(|_| Value::Null));
    put("mode", q.set_permission_mode("default").await.map(|_| Value::Null));
    input.push(json!({ "type": "user", "message": { "role": "user", "content": "Use the Write tool to create the file probe.txt containing dt-fixture-ok. Then reply with only the word: done" }, "parent_tool_use_id": null }));
    let r1 = wait_for(seen, "the first result", |v| v["type"] == "result").await;
    put("result1", Ok(r1));
    input.push(json!({ "type": "user", "message": { "role": "user", "content": "Write the numbers from 1 to 300, separated by single spaces, nothing else." }, "parent_tool_use_id": null }));
    let n = seen.lock().unwrap().len();
    let mut at = 0;
    until("a text delta of the second turn", || {
        let s = seen.lock().unwrap();
        at = s.len();
        s[n..].iter().any(|v| v["type"] == "stream_event" && v["event"]["type"] == "content_block_delta")
    })
    .await;
    put("interrupt", q.interrupt().await);
    let _ = at;
    let r2 = wait_for(seen, "the interrupted result", |v| v["type"] == "result" && v["subtype"] != "success").await;
    put("result2", Ok(r2));
    log
}

fn get<'a>(log: &'a [(String, Result<Value, String>)], name: &str) -> &'a Result<Value, String> {
    &log.iter().find(|(n, _)| n == name).unwrap_or_else(|| panic!("no {name}")).1
}

// ───── Arguments and environment ────────────────────────────────────────────────────
#[test]
fn build_args_match_the_sdk_capture() {
    let header = |f: &str| -> Value { serde_json::from_str(std::fs::read_to_string(fixtures().join(f)).unwrap().lines().next().unwrap()).unwrap() };
    let asks = Arc::new(Mutex::new(vec![]));
    let chat = chat_options("x".into(), ".".into(), vec![], asks);
    assert_eq!(json!(build_args(&chat)), header("chat.jsonl")["argv"]);
    let probe = QueryOptions { setting_sources: Some(vec!["user".into(), "project".into(), "local".into()]), strict_mcp_config: true, ..Default::default() };
    assert_eq!(json!(build_args(&probe)), header("probe.jsonl")["argv"]);
    let resumed = QueryOptions { resume: Some("abc".into()), settings: Some(json!("-x")), ..Default::default() };
    let a = build_args(&resumed);
    assert!(a.contains(&"--resume=abc".to_string()));
    assert!(a.contains(&"--settings=-x".to_string()), "a flag-like value is joined with =");
    let ruled = QueryOptions { append_system_prompt: Some(dt_core::chat_rules::GRAPH_RULE.into()), ..Default::default() };
    let a = build_args(&ruled);
    let i = a.iter().position(|x| x == "--append-system-prompt").expect("--append-system-prompt");
    assert_eq!(a[i + 1], dt_core::chat_rules::GRAPH_RULE);
    let empty = QueryOptions { append_system_prompt: Some(String::new()), ..Default::default() };
    assert!(!build_args(&empty).iter().any(|x| x.starts_with("--append-system-prompt")), "an empty rule passes no flag");
    let browser = QueryOptions { chrome: true, ..Default::default() };
    assert!(build_args(&browser).contains(&"--chrome".to_string()), "a chat asks for Claude in Chrome");
    assert!(!build_args(&QueryOptions::default()).contains(&"--chrome".to_string()), "probes stay without it");
}

#[test]
fn build_env_adds_what_the_sdk_adds() {
    let e = build_env(Some(&[("CLAUDE_CODE_ENTRYPOINT".into(), "sdk-ts".into()), ("NODE_OPTIONS".into(), "--x".into()), ("DEBUG".into(), "1".into())]));
    let get = |k: &str| e.iter().find(|(x, _)| x == k).map(|(_, v)| v.as_str());
    assert_eq!(get("CLAUDE_CODE_ENTRYPOINT"), Some("sdk-ts"));
    assert_eq!(get("CLAUDE_AGENT_SDK_VERSION"), Some("0.3.284"));
    assert_eq!(get("CLAUDE_CODE_SDK_READS_SESSION_STATE"), Some("1"));
    assert_eq!(get("NODE_OPTIONS"), None);
    assert_eq!(get("DEBUG"), None);
}
// ─────────────────────────────────────────────────────────

// ───── Replay ────────────────────────────────────────────────────
#[tokio::test(flavor = "multi_thread")]
async fn chat_session_replays_line_for_line() {
    let dir = tempfile::tempdir().unwrap();
    let (args_out, in_out) = (dir.path().join("args.json"), dir.path().join("in.jsonl"));
    let asks = Arc::new(Mutex::new(vec![]));
    let (input, rx) = Input::new();
    let q = Query::spawn(rx, chat_options(fake_exe(), dir.path().into(), replay_env("chat.jsonl", &args_out, &in_out), asks.clone()));
    let seen: Seen = Arc::new(Mutex::new(vec![]));
    let task = pump(&q, seen.clone());
    let log = chat_scenario(&q, &input, &seen).await;

    // Answers, post-processed as the SDK does.
    assert_eq!(get(&log, "models").as_ref().unwrap(), &json!(6));
    assert!(get(&log, "account").as_ref().unwrap()["email"].is_string());
    assert!(get(&log, "usage").as_ref().unwrap()["session"].is_object());
    assert!(get(&log, "mcp").as_ref().unwrap().is_array(), "mcp_status answers .mcpServers");
    assert!(get(&log, "context").as_ref().unwrap()["totalTokens"].is_number());
    assert!(get(&log, "reloadPlugins").as_ref().unwrap().get("held").is_some());
    assert_eq!(get(&log, "reconnect"), &Err("Server not found: dt-no-such-server".to_string()));
    assert_eq!(get(&log, "setModel"), &Ok(Value::Null));
    assert_eq!(get(&log, "result1").as_ref().unwrap()["result"], "done");
    assert_eq!(get(&log, "interrupt"), &Ok(json!({ "still_queued": [] })));
    assert_eq!(get(&log, "result2").as_ref().unwrap()["subtype"], "error_during_execution");

    // canUseTool got the prompt with its options.
    let a = asks.lock().unwrap().clone();
    assert_eq!(a.len(), 1);
    assert_eq!(a[0]["tool"], "Write");
    assert_eq!(a[0]["suggestions"], json!([{ "type": "setMode", "mode": "acceptEdits", "destination": "session" }]));
    assert!(a[0]["toolUseId"].as_str().unwrap().starts_with("toolu_"));

    // Control traffic is consumed; everything else reaches the iterator. commands_changed updates
    // supportedCommands.
    let s = seen.lock().unwrap().clone();
    assert!(s.iter().all(|v| !v["type"].as_str().unwrap().starts_with("control_")));
    assert!(s.iter().any(|v| v["type"] == "system" && v["subtype"] == "init"));
    assert!(s.iter().any(|v| v["type"] == "rate_limit_event"));

    input.end();
    q.close();
    assert_eq!(task.await.unwrap(), None, "close() ends the stream without an error");
    assert_eq!(q.request(json!({ "subtype": "get_status" })).await, Err("Query closed before response received".to_string()));

    // The client wrote exactly what the SDK wrote, request ids aside.
    let strip = |mut v: Value| {
        if let Some(o) = v.as_object_mut() {
            o.remove("request_id");
        }
        v
    };
    let ours: Vec<Value> = written(&in_out).into_iter().map(strip).collect();
    let sdk: Vec<Value> = std::fs::read_to_string(fixtures().join("chat.jsonl")).unwrap().lines().skip(1).filter_map(|l| serde_json::from_str::<Value>(l).ok()).filter_map(|e| e.get("in").cloned()).map(strip).collect();
    // Paths in the can_use_tool answer differ by the sanitizer only; compare that one by shape.
    assert_eq!(ours.len(), sdk.len(), "ours: {ours:#?}");
    for (o, s) in ours.iter().zip(&sdk) {
        if s["type"] == "control_response" {
            assert_eq!(o["response"]["response"]["toolUseID"], s["response"]["response"]["toolUseID"]);
            assert_eq!(o["response"]["response"]["behavior"], "allow");
            assert_eq!(o["response"]["request_id"], s["response"]["request_id"]);
        } else {
            assert_eq!(o, s);
        }
    }
    let header: Value = serde_json::from_str(std::fs::read_to_string(&args_out).unwrap().lines().next().unwrap()).unwrap();
    let sdk_header: Value = serde_json::from_str(std::fs::read_to_string(fixtures().join("chat.jsonl")).unwrap().lines().next().unwrap()).unwrap();
    assert_eq!(header["argv"], sdk_header["argv"]);
    assert_eq!(header["env"], sdk_header["env"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn probe_session_replays_and_ends_when_the_prompt_ends() {
    let dir = tempfile::tempdir().unwrap();
    let (args_out, in_out) = (dir.path().join("args.json"), dir.path().join("in.jsonl"));
    let (input, rx) = Input::new();
    let opts = QueryOptions {
        cwd: dir.path().into(),
        env: Some(replay_env("probe.jsonl", &args_out, &in_out)),
        path_to_claude_code_executable: fake_exe(),
        setting_sources: Some(vec!["user".into(), "project".into(), "local".into()]),
        strict_mcp_config: true,
        ..Default::default()
    };
    let q = Query::spawn(rx, opts);
    let seen: Seen = Arc::new(Mutex::new(vec![]));
    let task = pump(&q, seen.clone());
    assert!(q.supported_models().await.unwrap().is_array());
    assert!(q.usage(true).await.unwrap().is_object());
    assert_eq!(q.mcp_server_status().await.unwrap(), json!([]));
    assert!(q.get_context_usage().await.unwrap().is_object());
    // No message was ever sent: ending the prompt closes stdin, the CLI exits, the stream ends.
    input.end();
    assert_eq!(task.await.unwrap(), None);
    until("the query to close", || q.is_closed()).await;
    let w = written(&in_out);
    assert_eq!(w[0]["request"], json!({ "subtype": "initialize", "systemPrompt": [""] }));
    assert_eq!(w[1]["request"], json!({ "subtype": "get_usage", "skip_behaviors": true }));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_missing_binary_fails_every_call_with_the_sdk_message() {
    let (_input, rx) = Input::new();
    let exe = std::env::temp_dir().join("dt-no-such-dir").join("claude.exe");
    let q = Query::spawn(rx, QueryOptions { cwd: std::env::temp_dir(), path_to_claude_code_executable: exe.clone(), ..Default::default() });
    let want = format!("Claude Code native binary not found at {}. Please ensure Claude Code is installed via native installer or specify a valid path with options.pathToClaudeCodeExecutable.", exe.display());
    assert_eq!(q.supported_models().await, Err(want.clone()));
    let mut m = q.messages().unwrap();
    assert_eq!(m.next().await, Some(Err(want)));
    assert_eq!(m.next().await, None);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_cli_that_exits_with_an_error_reports_its_code_and_stderr() {
    // The fake with no mode set prints its usage to stderr and exits 2.
    let (_input, rx) = Input::new();
    let env: Vec<(String, String)> = dt_claude::claude::child_env().into_iter().filter(|(k, _)| k != "DT_FAKE_MODE").collect();
    let q = Query::spawn(rx, QueryOptions { cwd: std::env::temp_dir(), env: Some(env), path_to_claude_code_executable: fake_exe(), ..Default::default() });
    let want = "Claude Code process exited with code 2. stderr: dt-fake-claude: set DT_FAKE_MODE to record or replay".to_string();
    let mut m = q.messages().unwrap();
    assert_eq!(m.next().await, Some(Err(want.clone())));
    assert_eq!(q.supported_commands().await, Err(want));
}
// ─────────────────────────────────────────────────────────

// ───── Live (real CLI; `cargo test -p dt-claude -- --ignored live_`) ────────────────────────────────────────────────────
/// Runs the chat scenario through the recorder against the real CLI and writes
/// %TEMP%\dt-rec\rust-chat.jsonl, to compare with the SDK's capture.
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn live_chat_session_against_the_real_cli() {
    let real = real_claude().expect("the Claude CLI in ~/.local/bin");
    let root = std::env::temp_dir().join("dt-rec");
    let cwd = root.join("cwd-rust");
    std::fs::create_dir_all(&cwd).unwrap();
    let _ = std::fs::remove_file(cwd.join("probe.txt"));
    let mut env = dt_claude::claude::child_env();
    env.push(("DT_FAKE_MODE".into(), "record".into()));
    env.push(("DT_FAKE_REAL".into(), real.display().to_string()));
    env.push(("DT_FAKE_FIXTURE".into(), root.join("rust-chat.jsonl").display().to_string()));
    let asks = Arc::new(Mutex::new(vec![]));
    let (input, rx) = Input::new();
    let q = Query::spawn(rx, chat_options(fake_exe(), cwd.clone(), env, asks.clone()));
    let seen: Seen = Arc::new(Mutex::new(vec![]));
    let task = pump(&q, seen.clone());
    let log = chat_scenario(&q, &input, &seen).await;
    for (n, r) in log.iter().filter(|(n, _)| n != "account") {
        println!("{n}: {}", match r {
            Ok(v) => v.to_string().chars().take(120).collect::<String>(),
            Err(e) => format!("ERR {e}"),
        });
    }
    assert_eq!(get(&log, "result1").as_ref().unwrap()["is_error"], false);
    assert_eq!(asks.lock().unwrap().len(), 1, "one Write prompt");
    assert_eq!(std::fs::read_to_string(cwd.join("probe.txt")).unwrap_or_default().trim(), "dt-fixture-ok");
    input.end();
    q.close();
    assert_eq!(task.await.unwrap(), None);
}
// ─────────────────────────────────────────────────────────
