//! The Bridge parts of test/approvals.test.js and test/security-hardening.test.js, plus the HTTP side
//! (auth, health, held responses with keep-alive spaces, a host that hangs up) and settings.json edits.
use super::*;
use dt_core::Recorder;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct T {
    bridge: Bridge,
    approvals: Arc<Approvals>,
    rec: Arc<Recorder>,
    dir: tempfile::TempDir,
}

fn new_bridge(cfg: Value) -> T {
    let rec = Recorder::new();
    let approvals = Arc::new(Approvals::new(rec.clone(), None, None));
    let dir = tempfile::tempdir().unwrap();
    let bridge = Bridge::new(BridgeOpts {
        emitter: rec.clone(),
        user_dir: dir.path().to_path_buf(),
        approvals: approvals.clone(),
        has_session: Arc::new(|_| false),
        get_config: Arc::new(move || cfg.clone()),
        version: "t".into(),
    });
    bridge.set_settings_path(dir.path().join("claude").join("settings.json"));
    T { bridge, approvals, rec, dir }
}

fn prompt(tool: &str, input: Value, session: &str, mode: Option<&str>) -> Value {
    let mut p = json!({ "hook_event_name": "PermissionRequest", "tool_name": tool, "tool_input": input, "session_id": session });
    if let Some(m) = mode {
        p["permission_mode"] = json!(m);
    }
    p
}

const VS: Option<&str> = Some("claude-vscode");

fn now(r: Reply) -> String {
    match r {
        Reply::Now(b) => b,
        Reply::Held { .. } => panic!("expected an answer straight away"),
    }
}

fn held(r: Reply) -> (String, mpsc::UnboundedReceiver<Bytes>) {
    match r {
        Reply::Held { req_id, rx } => (req_id, rx),
        Reply::Now(b) => panic!("expected a held prompt, got {b}"),
    }
}

/// The final body of a held response (keep-alive spaces skipped).
async fn body_of(rx: &mut mpsc::UnboundedReceiver<Bytes>) -> String {
    let mut s = String::new();
    while let Some(b) = rx.recv().await {
        s.push_str(&String::from_utf8_lossy(&b));
    }
    s.trim().to_string()
}

fn tools(ap: &Approvals) -> Vec<String> {
    ap.list().into_iter().map(|(_, a)| a.tool).collect()
}

const ALLOW: &str = r#"{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}"#;

#[test]
fn host_of_maps_the_entrypoint() {
    assert_eq!(host_of("claude-vscode"), "vscode");
    assert_eq!(host_of("cli"), "cli");
    assert_eq!(host_of("sdk-ts"), "sdk");
    assert_eq!(host_of(""), "other");
}

// ───── Bridge adapter (test/approvals.test.js) ────────────────────────────────────────────────────
#[tokio::test]
async fn release_on_tool_result_and_on_interrupted_work_through_approvals() {
    let t = new_bridge(json!({}));
    let (a, mut ra) = held(t.bridge.ask(VS, "", &prompt("Bash", json!({ "command": "ls" }), "s1", None)));
    let (b, mut rb) = held(t.bridge.ask(VS, "", &prompt("Edit", json!({ "file_path": "x" }), "s1", None)));
    let (_c, mut rc) = held(t.bridge.ask(VS, "", &prompt("Bash", json!({ "command": "ls" }), "s2", None)));
    let (_d, mut rd) = held(t.bridge.ask(VS, "", &prompt("Bash", json!({ "command": "pwd" }), "s2", None)));
    t.bridge.release(&a);
    assert_eq!(body_of(&mut ra).await, "{}");
    assert!(t.approvals.get(&a).is_none());
    t.bridge.on_tool_result("s1", &[sig_of("Edit", &json!({ "file_path": "x" }))]);
    assert_eq!(body_of(&mut rb).await, "{}");
    assert!(t.approvals.get(&b).is_none());
    t.bridge.on_interrupted("s2");
    assert_eq!(body_of(&mut rc).await, "{}");
    assert_eq!(body_of(&mut rd).await, "{}");
    assert!(t.approvals.list().is_empty());
    // An answer from the page ends the held response with the hook decision.
    let (e, mut re) = held(t.bridge.ask(VS, "", &prompt("Bash", json!({ "command": "ls" }), "s3", None)));
    t.approvals.reply(&json!({ "reqId": e, "decision": "allow" }));
    let v: Value = serde_json::from_str(&body_of(&mut re).await).unwrap();
    assert_eq!(v, json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": { "behavior": "allow", "updatedInput": { "command": "ls" } } } }));
    assert_eq!(t.bridge.holds(), 0);
}

#[tokio::test]
async fn by_default_holds_a_plan_mode_bash_prompt_that_writes() {
    let t = new_bridge(json!({}));
    let _h = held(t.bridge.ask(VS, "", &prompt("Bash", json!({ "command": "python x.py" }), "s1", Some("plan"))));
    assert_eq!(tools(&t.approvals), vec!["Bash"]);
    assert!(t.rec.named("auto-allowed").is_empty());
    t.bridge.stop();
}

#[tokio::test]
async fn by_default_allows_plan_mode_reads_straight_away_with_no_card_or_log() {
    let t = new_bridge(json!({}));
    for (tool, input) in [
        ("Read", json!({ "file_path": "C:\\Users\\x\\.claude\\agents\\a.md" })),
        ("Bash", json!({ "command": "cd \"/c/x\" && git diff --stat && grep -n foo a.js | head -5" })),
        ("PowerShell", json!({ "command": "Get-ChildItem -Recurse *.js | Select-String plan" })),
        ("WebFetch", json!({ "url": "https://example.com" })),
    ] {
        assert_eq!(now(t.bridge.ask(VS, "", &prompt(tool, input, "s1", Some("plan")))), ALLOW, "{tool}");
    }
    let _h = held(t.bridge.ask(VS, "", &prompt("Bash", json!({ "command": "git status" }), "s1", Some("default"))));
    assert_eq!(tools(&t.approvals), vec!["Bash"], "outside plan mode a read still shows a card");
    assert!(t.rec.named("auto-allowed").is_empty());
    t.bridge.stop();
}

#[tokio::test]
async fn with_plan_auto_allow_answers_a_plan_mode_prompt_and_holds_exit_plan_mode() {
    let t = new_bridge(json!({ "approvals": { "planAutoAllow": true } }));
    assert_eq!(now(t.bridge.ask(VS, "", &prompt("Bash", json!({}), "s1", Some("plan")))), ALLOW);
    assert!(t.approvals.list().is_empty());
    let auto: Vec<Value> = t.rec.named("auto-allowed").iter().map(|x| json!([x["sessionId"], x["tool"], x["bridge"], x["host"]])).collect();
    assert_eq!(auto, vec![json!(["s1", "Bash", true, "vscode"])]);
    let _b = held(t.bridge.ask(VS, "", &prompt("ExitPlanMode", json!({}), "s1", Some("plan"))));
    let _c = held(t.bridge.ask(VS, "", &prompt("Bash", json!({}), "s1", Some("default"))));
    assert_eq!(tools(&t.approvals), vec!["ExitPlanMode", "Bash"]);
    t.bridge.stop();
}

#[tokio::test]
async fn answers_nothing_for_its_own_chats_other_hosts_and_non_prompts() {
    let rec = Recorder::new();
    let approvals = Arc::new(Approvals::new(rec.clone(), None, None));
    let dir = tempfile::tempdir().unwrap();
    let bridge = Bridge::new(BridgeOpts { emitter: rec, user_dir: dir.path().into(), approvals: approvals.clone(), has_session: Arc::new(|s| s == "mine"), get_config: Arc::new(|| json!({})), version: "t".into() });
    let p = prompt("Bash", json!({ "command": "x" }), "s1", None);
    assert_eq!(now(bridge.ask(VS, "1", &p)), "{}", "a chat this app runs (X-Dev-Tool: 1)");
    assert_eq!(now(bridge.ask(VS, "", &prompt("Bash", json!({}), "mine", None))), "{}", "a session a live chat owns");
    assert_eq!(now(bridge.ask(Some("sdk-ts"), "", &p)), "{}", "a host the config leaves alone");
    assert_eq!(now(bridge.ask(VS, "", &json!({ "hook_event_name": "PreToolUse", "tool_name": "Bash" }))), "{}");
    assert_eq!(now(bridge.ask(VS, "", &json!({ "hook_event_name": "PermissionRequest" }))), "{}");
    assert!(approvals.list().is_empty());
}

#[tokio::test]
async fn the_same_prompt_posted_again_replaces_the_one_held() {
    let t = new_bridge(json!({}));
    let (a, mut ra) = held(t.bridge.ask(VS, "", &prompt("Bash", json!({ "command": "ls" }), "s1", None)));
    let (b, _rb) = held(t.bridge.ask(VS, "", &prompt("Bash", json!({ "command": "ls" }), "s1", None)));
    assert_eq!(body_of(&mut ra).await, "{}");
    assert_eq!(t.approvals.list().into_iter().map(|(id, _)| id).collect::<Vec<_>>(), vec![b]);
    assert_ne!(a, t.approvals.list()[0].0);
    t.bridge.stop();
}

#[tokio::test]
async fn the_card_carries_the_bridge_meta_and_suggestions_with_a_type() {
    let t = new_bridge(json!({}));
    let mut p = prompt("Bash", json!({ "command": "x" }), "s1", Some("default"));
    p["cwd"] = json!("C:\\w");
    p["agent_id"] = json!("a1");
    p["permission_suggestions"] = json!([{ "type": "addRules" }, { "nope": 1 }, null]);
    let _h = held(t.bridge.ask(Some("cli"), "", &p));
    let c = &t.rec.named("permission")[0];
    assert_eq!(c["bridge"], true);
    assert_eq!(c["host"], "cli");
    assert_eq!(c["cwd"], "C:\\w");
    assert_eq!(c["agentId"], "a1");
    assert_eq!(c["agentType"], Value::Null);
    assert_eq!(c["permissionMode"], "default");
    assert_eq!(c["chatId"], Value::Null);
    assert_eq!(t.approvals.list()[0].1.suggestions, vec![json!({ "type": "addRules" })]);
    t.bridge.stop();
}

#[tokio::test]
async fn stop_hands_every_held_prompt_back() {
    let t = new_bridge(json!({}));
    let (_a, mut ra) = held(t.bridge.ask(VS, "", &prompt("Bash", json!({ "command": "ls" }), "s1", None)));
    t.bridge.stop();
    assert_eq!(body_of(&mut ra).await, "{}");
    assert!(t.approvals.list().is_empty());
    assert_eq!(t.rec.named("permission-done").len(), 1);
}
// ─────────────────────────────────────────────────────────

// ───── Limits (test/security-hardening.test.js) ────────────────────────────────────────────────────
#[tokio::test]
async fn a_full_bridge_hands_a_new_prompt_back_to_its_host_and_shows_no_card() {
    let t = new_bridge(json!({}));
    for i in 0..MAX_HOLDS {
        lock(&t.bridge.inner.holds).insert(format!("x{i}"), Hold { tx: None, done: false, timers: vec![] });
    }
    assert_eq!(now(t.bridge.ask(VS, "", &prompt("Bash", json!({ "command": "python x.py" }), "s1", None))), "{}");
    assert!(t.approvals.list().is_empty());
}

#[test]
fn the_bridge_bounds_how_long_a_request_takes_to_arrive_never_a_held_response() {
    const { assert!(HEADERS_TIMEOUT_MS > 0) };
    const { assert!(REQUEST_TIMEOUT_MS >= HEADERS_TIMEOUT_MS) };
}

#[cfg(windows)]
#[test]
fn owner_only_leaves_the_file_to_this_user_alone() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("bridge.json");
    std::fs::write(&file, r#"{"token":"x"}"#).unwrap();
    owner_only(&file);
    let out = dt_core::proc::std_command("icacls").arg(&file).output().unwrap();
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let lines: Vec<&str> = text.lines().filter(|l| l.contains(":(")).collect();
    assert_eq!(lines.len(), 1, "{text}");
    let me = std::env::var("USERNAME").unwrap().to_lowercase();
    assert!(lines[0].to_lowercase().contains(&format!("{me}:(f)")), "{}", lines[0]);
    std::fs::write(&file, r#"{"token":"y"}"#).unwrap(); // the bridge rewrites it on every save
    assert_eq!(std::fs::read_to_string(&file).unwrap(), r#"{"token":"y"}"#);
}
// ─────────────────────────────────────────────────────────

// ───── Listening ────────────────────────────────────────────────────
#[tokio::test]
async fn a_bridge_that_cannot_listen_reports_running_false_with_the_error() {
    let t = new_bridge(json!({ "bridge": { "port": 70000 } }));
    t.bridge.start().await;
    let seen = t.rec.named("status");
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0]["running"], false);
    assert_eq!(seen[0]["error"], "options.port should be >= 0 and < 65536. Received type number (70000).");
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(t.dir.path().join("bridge.json")).unwrap()).unwrap();
    assert_eq!(saved["token"].as_str().unwrap().len(), 48);
    assert_eq!(saved["port"], Value::Null);
}

#[tokio::test]
async fn the_server_closing_on_its_own_is_pushed_as_a_status_stop_is_not() {
    let t = new_bridge(json!({}));
    t.bridge.listen(0).await.unwrap();
    t.bridge.crash_listener();
    dt_test_until(|| !t.rec.named("status").is_empty()).await;
    let seen = t.rec.named("status");
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0]["running"], false);
    assert_eq!(seen[0]["error"], "The approvals bridge stopped listening.");
    t.bridge.listen(0).await.unwrap();
    *lock(&t.bridge.inner.error) = None;
    t.bridge.stop();
    tokio::time::sleep(Duration::from_millis(100)).await; // nothing may arrive; there is no event to wait for
    assert_eq!(t.rec.named("status").len(), 1, "stop() closes without an alert");
}

async fn dt_test_until(mut f: impl FnMut() -> bool) {
    let end = std::time::Instant::now() + Duration::from_secs(10);
    while !f() {
        assert!(std::time::Instant::now() < end, "timed out");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn start_takes_the_next_free_port_and_keeps_the_stored_token() {
    // A random port can sit just below the top of the range or a block Windows reserves (CI runners have
    // Hyper-V ones), leaving start() nothing to move on to: take one whose next port is bindable.
    let (_taken, port) = loop {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let p = l.local_addr().unwrap().port();
        if p < 65000 && std::net::TcpListener::bind(("127.0.0.1", p + 1)).is_ok() {
            break (l, p);
        }
    };
    let t = new_bridge(json!({ "bridge": { "port": port } }));
    let token = "a".repeat(48);
    std::fs::write(t.dir.path().join("bridge.json"), json!({ "token": token }).to_string()).unwrap();
    t.bridge.start().await;
    let s = t.bridge.status();
    assert_eq!(s["running"], true, "{s}");
    assert!(s["port"].as_u64().unwrap() > u64::from(port), "{s}");
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(t.dir.path().join("bridge.json")).unwrap()).unwrap();
    assert_eq!(saved["token"], json!(token));
    assert_eq!(saved["port"], s["port"]);
    assert_eq!(saved["version"], "t");
    t.bridge.stop();
}
// ─────────────────────────────────────────────────────────

// ───── HTTP ────────────────────────────────────────────────────
/// One request over a raw socket; the body is written in the given chunks. (status, body).
async fn http(port: u16, method: &str, path: &str, headers: &[(&str, String)], chunks: &[&[u8]]) -> (u16, String) {
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let len: usize = chunks.iter().map(|c| c.len()).sum();
    let mut head = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {len}\r\n");
    for (k, v) in headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("\r\n");
    s.write_all(head.as_bytes()).await.unwrap();
    for c in chunks {
        if s.write_all(c).await.is_err() {
            break;
        }
        s.flush().await.unwrap();
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    let mut out = Vec::new();
    let _ = s.read_to_end(&mut out).await;
    parse_response(&out)
}

fn parse_response(out: &[u8]) -> (u16, String) {
    let text = String::from_utf8_lossy(out).to_string();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head.split_whitespace().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    if !head.to_lowercase().contains("transfer-encoding: chunked") {
        return (status, body.to_string());
    }
    let mut rest = body;
    let mut out = String::new();
    while let Some((size, after)) = rest.split_once("\r\n") {
        let n = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
        if n == 0 {
            break;
        }
        out.push_str(&after[..n.min(after.len())]);
        rest = after.get(n + 2..).unwrap_or("");
    }
    (status, out)
}

async fn running(cfg: Value) -> (T, u16, Vec<(&'static str, String)>) {
    let t = new_bridge(cfg);
    let port = t.bridge.listen(0).await.unwrap();
    *lock(&t.bridge.inner.port) = Some(port);
    t.bridge.set_token(&"x".repeat(48));
    let auth = vec![("Authorization", format!("Bearer {}", "x".repeat(48))), ("X-Claude-Entrypoint", "claude-vscode".to_string())];
    (t, port, auth)
}

#[tokio::test(flavor = "multi_thread")]
async fn auth_health_and_unknown_paths() {
    let (t, port, auth) = running(json!({})).await;
    assert_eq!(http(port, "GET", HEALTH_PATH, &[], &[]).await.0, 401);
    assert_eq!(http(port, "GET", HEALTH_PATH, &[("Authorization", "Bearer wrong".into())], &[]).await.0, 401);
    let (code, body) = http(port, "GET", HEALTH_PATH, &auth, &[]).await;
    assert_eq!(code, 200);
    assert_eq!(serde_json::from_str::<Value>(&body).unwrap(), json!({ "ok": true, "version": "t", "port": port }));
    assert_eq!(http(port, "GET", ASK_PATH, &auth, &[]).await.0, 404);
    assert_eq!(http(port, "POST", ASK_PATH, &auth, &[b"not json"]).await, (400, "{}".to_string()));
    t.bridge.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn decodes_a_body_whose_chunks_split_multi_byte_characters() {
    let (t, port, auth) = running(json!({})).await;
    let input = json!({ "command": "echo \"a → b ─ c — d\"" });
    let bytes = prompt("Bash", input.clone(), "s1", None).to_string().into_bytes();
    // Every multi-byte character is cut in the middle by a chunk edge.
    let mut cuts = vec![];
    for ch in ["→", "─", "—"] {
        let pat = ch.as_bytes();
        cuts.push(bytes.windows(pat.len()).position(|w| w == pat).unwrap() + 1);
    }
    let mut chunks: Vec<&[u8]> = vec![];
    let mut from = 0;
    for at in cuts.iter().copied().chain([bytes.len()]) {
        chunks.push(&bytes[from..at]);
        from = at;
    }
    let ap = t.approvals.clone();
    let b2 = t.bridge.clone();
    let watcher = tokio::spawn(async move {
        dt_test_until(|| !ap.list().is_empty()).await;
        assert_eq!(ap.list()[0].1.input, input);
        // The transcript side builds its signature from correctly decoded text; it must match.
        b2.on_tool_result("s1", &[sig_of("Bash", &input)]);
        assert!(ap.list().is_empty());
    });
    let (code, body) = http(port, "POST", ASK_PATH, &auth, &chunks).await;
    watcher.await.unwrap();
    assert_eq!((code, body.trim()), (200, "{}"));
    t.bridge.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn caps_the_body_by_bytes() {
    let (t, port, auth) = running(json!({})).await;
    // 1.5M three-byte characters: 4.5 MB of bytes, but only 1.5M characters.
    let big = "─".repeat(1_500_000);
    assert_eq!(http(port, "POST", ASK_PATH, &auth, &[big.as_bytes()]).await.0, 413);
    t.bridge.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_held_response_sends_spaces_then_the_answer() {
    let (t, port, auth) = running(json!({ "bridge": { "keepAliveMs": 20 } })).await;
    let body = prompt("Bash", json!({ "command": "x" }), "s1", None).to_string();
    let ap = t.approvals.clone();
    let answer = tokio::spawn(async move {
        dt_test_until(|| !ap.list().is_empty()).await;
        tokio::time::sleep(Duration::from_millis(120)).await; // a few keep-alive spaces
        let id = ap.list()[0].0.clone();
        ap.reply(&json!({ "reqId": id, "decision": "deny" }));
    });
    let (code, text) = http(port, "POST", ASK_PATH, &auth, &[body.as_bytes()]).await;
    answer.await.unwrap();
    assert_eq!(code, 200);
    assert!(text.starts_with(' '), "keep-alive spaces before the JSON: {text:?}");
    let v: Value = serde_json::from_str(text.trim()).unwrap();
    assert_eq!(v["hookSpecificOutput"]["decision"]["behavior"], "deny");
    t.bridge.stop();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_that_hangs_up_drops_its_card() {
    let (t, port, auth) = running(json!({ "bridge": { "keepAliveMs": 20 } })).await;
    let body = prompt("Bash", json!({ "command": "x" }), "s1", None).to_string();
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let mut head = format!("POST {ASK_PATH} HTTP/1.1\r\nHost: x\r\nContent-Length: {}\r\n", body.len());
    for (k, v) in &auth {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    s.write_all(format!("{head}\r\n{body}").as_bytes()).await.unwrap();
    dt_test_until(|| t.approvals.list().len() == 1).await;
    drop(s);
    // cancel() empties the list before it emits permission-done and the hold ends after both, so wait on
    // the event and the hold count too: on the multi-thread runtime the list can be seen empty in between.
    dt_test_until(|| t.approvals.list().is_empty() && !t.rec.named("permission-done").is_empty() && t.bridge.holds() == 0).await;
    assert_eq!(t.rec.named("permission-done").len(), 1);
    assert_eq!(t.bridge.holds(), 0);
    t.bridge.stop();
}
// ─────────────────────────────────────────────────────────

// ───── settings.json ────────────────────────────────────────────────────
#[tokio::test]
async fn install_adds_the_hook_keeps_everything_else_and_uninstall_removes_only_it() {
    let (t, port, _) = running(json!({})).await;
    let path = t.bridge.settings_path();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    let original = "{\n  \"model\": \"opus\",\n  \"hooks\": {\n    \"PermissionRequest\": [\n      {\n        \"matcher\": \"Bash\",\n        \"hooks\": [\n          {\n            \"type\": \"command\",\n            \"command\": \"x\"\n          }\n        ]\n      }\n    ],\n    \"Stop\": []\n  },\n  \"env\": {\n    \"A\": \"→\"\n  }\n}\n";
    std::fs::write(&path, original).unwrap();
    assert_eq!(t.bridge.status()["enabled"], false);
    let r = t.bridge.set_enabled(true);
    assert_eq!(r["ok"], true);
    assert_eq!(r["enabled"], true);
    assert_eq!(r["stale"], false);
    let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(v["model"], "opus");
    assert_eq!(v["env"]["A"], "→");
    assert_eq!(v["hooks"]["PermissionRequest"][0]["hooks"][0]["command"], "x");
    let ours = &v["hooks"]["PermissionRequest"][1]["hooks"][0];
    assert_eq!(ours["url"], format!("http://127.0.0.1:{port}{ASK_PATH}"));
    assert_eq!(ours["timeout"], 3600);
    assert_eq!(ours["headers"]["Authorization"], format!("Bearer {}", "x".repeat(48)));
    assert_eq!(ours["allowedEnvVars"], json!(["CLAUDE_CODE_ENTRYPOINT", "DEV_TOOL"]));
    assert_eq!(ours["statusMessage"], STATUS_MESSAGE);
    let text = std::fs::read_to_string(&path).unwrap();
    assert!(text.ends_with("}\n") && text.contains("\n  \"model\": \"opus\",\n"), "2-space JSON with a final newline");
    assert_eq!(std::fs::read_to_string(format!("{}.dt-backup", path.display())).unwrap(), original, "a one-time backup");
    // Installing again writes nothing; a new token marks it stale and a reinstall replaces it in place.
    let mtime = std::fs::metadata(&path).unwrap().modified().unwrap();
    t.bridge.install().unwrap();
    assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), mtime);
    t.bridge.set_token(&"y".repeat(48));
    assert_eq!(t.bridge.status()["stale"], true);
    t.bridge.install().unwrap();
    let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(v["hooks"]["PermissionRequest"].as_array().unwrap().len(), 2);
    assert_eq!(v["hooks"]["PermissionRequest"][1]["hooks"][0]["headers"]["Authorization"], format!("Bearer {}", "y".repeat(48)));
    let r = t.bridge.set_enabled(false);
    assert_eq!(r["enabled"], false);
    let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    assert_eq!(v["hooks"], json!({ "PermissionRequest": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "x" }] }], "Stop": [] }));
    assert_eq!(t.rec.named("status").len(), 2);
    t.bridge.stop();
}

#[tokio::test]
async fn uninstall_drops_empty_hook_blocks_and_install_refuses_a_stopped_bridge() {
    let t = new_bridge(json!({}));
    assert_eq!(t.bridge.install(), Err("The bridge is not running.".to_string()));
    let path = t.bridge.settings_path();
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, json!({ "a": 1, "hooks": { "PermissionRequest": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:1/claude-agent-stage/ask" }] }] } }).to_string()).unwrap();
    assert_eq!(t.bridge.status()["enabled"], true, "the legacy URL is ours too");
    t.bridge.uninstall().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&std::fs::read_to_string(&path).unwrap()).unwrap(), json!({ "a": 1 }));
    std::fs::write(&path, json!({ "hooks": { "PermissionRequest": [{ "hooks": [{ "type": "http", "url": "http://127.0.0.1:1/claude-dev-tool/ask" }] }] } }).to_string()).unwrap();
    assert_eq!(t.bridge.status()["enabled"], true, "the Claude Dev Tool URL is ours too");
    std::fs::write(&path, "[1]").unwrap();
    assert_eq!(t.bridge.status()["error"], "settings.json could not be read: settings.json is not a JSON object");
    let r = t.bridge.set_enabled(false);
    assert_eq!(r["ok"], false);
    assert_eq!(r["error"], "settings.json is not a JSON object");
}

#[tokio::test]
async fn call_answers_the_bridge_channels() {
    let t = new_bridge(json!({}));
    let s = t.bridge.call("bridge:status", &[], "main").await.unwrap();
    assert_eq!(s["running"], false);
    assert_eq!(s["hosts"], json!(["vscode", "cli"]));
    // bridge:enable with no argument means on; a stopped bridge cannot install.
    let r = t.bridge.call("bridge:enable", &[], "main").await.unwrap();
    assert_eq!(r["ok"], false);
    assert_eq!(r["error"], "The bridge is not running.");
    assert!(t.bridge.call("bridge:nope", &[], "main").await.is_err());
}
// ─────────────────────────────────────────────────────────
