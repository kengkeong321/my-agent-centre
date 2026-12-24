//! claude.js behaviours that need no process (test/process-limits.test.js, the Chats parts of
//! test/approvals.test.js, and the pure helpers).
use super::*;
use dt_core::Recorder;
use tokio_util::sync::CancellationToken;

fn chats(cfg: Value) -> (Chats, Arc<Recorder>) {
    let rec = Recorder::new();
    let c = Chats::new(rec.clone(), Arc::new(move || cfg.clone()));
    (c, rec)
}

fn chat(id: &str, sid: &str, mode: &str) -> Arc<Chat> {
    let (input, _rx) = Input::new();
    Arc::new(Chat {
        id: id.into(),
        input,
        q: OnceLock::new(),
        s: Mutex::new(ChatState {
            session_id: Some(sid.into()),
            cwd: String::new(),
            closed: false,
            busy: false,
            timer: None,
            model: None,
            effort: None,
            mode: mode.into(),
            ultracode: false,
            spare: false,
            claimed: false,
            held: vec![],
            slash: false,
            stream_id: None,
            buf: vec![],
            flush_timer: None,
            commands_sig: None,
            last_used: 0,
            steers: vec![],
            dropped: vec![],
            steer_timer: None,
            tasks: 0,
            helper: false,
            stopped: false,
            tries: 0,
        }),
        questions: Mutex::new(HashMap::new()),
    })
}

fn ctx() -> ToolPermissionContext {
    ToolPermissionContext {
        signal: CancellationToken::new(),
        suggestions: None,
        blocked_path: None,
        decision_reason: None,
        title: None,
        display_name: None,
        description: None,
        tool_use_id: None,
        agent_id: None,
        request_id: "x".into(),
        session_id: None,
        request: json!({}),
    }
}

// ───── Process limits (test/process-limits.test.js) ────────────────────────────────────────────────────
#[test]
fn chats_config_defaults_overrides_and_clamping() {
    let c = |v: Value| chats_config(&v);
    assert_eq!(c(json!({})), ChatsConfig { idle_close_ms: 10 * 60 * 1000, max_live: 6, auto_continue: true });
    assert_eq!(c(json!({ "chats": { "idleCloseMinutes": 3, "maxLive": 2 } })), ChatsConfig { idle_close_ms: 3 * 60 * 1000, max_live: 2, auto_continue: true });
    assert_eq!(c(json!({ "chats": { "idleCloseMinutes": 0, "maxLive": 999 } })), ChatsConfig { idle_close_ms: 60 * 1000, max_live: 50, auto_continue: true });
    assert_eq!(c(json!({ "chats": { "idleCloseMinutes": "x", "maxLive": null } })), ChatsConfig { idle_close_ms: 10 * 60 * 1000, max_live: 6, auto_continue: true });
    assert_eq!(c(json!({ "chats": { "idleCloseMinutes": "2.5", "maxLive": true } })), ChatsConfig { idle_close_ms: 3 * 60 * 1000, max_live: 1, auto_continue: true });
}

fn lc(id: &str, busy: bool, last_used: u64) -> LiveChat {
    LiveChat { id: id.into(), busy, last_used }
}

#[test]
fn pick_evictions_nothing_under_the_limit() {
    assert_eq!(pick_evictions(&[lc("a", false, 1)], 2), Some(vec![]));
}

#[test]
fn pick_evictions_closes_least_recently_used_idle_never_busy() {
    let live = [lc("old-busy", true, 1), lc("newer", false, 30), lc("older", false, 20)];
    assert_eq!(pick_evictions(&live, 3), Some(vec!["older".to_string()]));
    assert_eq!(pick_evictions(&live, 2), Some(vec!["older".to_string(), "newer".to_string()]));
}

#[test]
fn pick_evictions_none_when_every_chat_is_busy() {
    assert_eq!(pick_evictions(&[lc("a", true, 0), lc("b", true, 0)], 2), None);
}
// ─────────────────────────────────────────────────────────

// ───── Helpers ────────────────────────────────────────────────────
#[test]
fn cmp_version_orders_numerically() {
    assert!(cmp_version("2.1.10", "2.1.9") > 0);
    assert!(cmp_version("2.0.0", "2.1") < 0);
    assert_eq!(cmp_version("1.2.3", "1.2.3"), 0);
}

#[test]
fn from_extensions_takes_the_newest_with_a_binary() {
    let home = tempfile::tempdir().unwrap();
    let mk = |root: &str, d: &str, bin: bool| {
        let p = home.path().join(root).join("extensions").join(d).join("resources").join("native-binary");
        std::fs::create_dir_all(&p).unwrap();
        if bin {
            std::fs::write(p.join(if cfg!(windows) { "claude.exe" } else { "claude" }), "").unwrap();
        }
    };
    mk(".vscode", "anthropic.claude-code-2.1.9-win32-x64", true);
    mk(".vscode", "anthropic.claude-code-2.1.30-win32-x64", false); // no binary: skipped
    mk(".vscode-insiders", "anthropic.claude-code-2.1.10-win32-x64", true);
    mk(".vscode", "other.thing-9.9.9", true);
    let r = from_extensions_in(home.path()).unwrap();
    assert_eq!(r.version, "2.1.10");
    assert_eq!(r.from, "VS Code extension");
    assert!(r.path.starts_with(home.path().join(".vscode-insiders")));
    assert!(from_extensions_in(&home.path().join("none")).is_none());
}

#[test]
fn resolve_uses_only_the_native_cli() {
    let home = tempfile::tempdir().unwrap();
    let exe = if cfg!(windows) { "claude.exe" } else { "claude" };
    // A VS Code extension binary alone is not used.
    let ext = home.path().join(".vscode").join("extensions").join("anthropic.claude-code-2.1.9-win32-x64").join("resources").join("native-binary");
    std::fs::create_dir_all(&ext).unwrap();
    std::fs::write(ext.join(exe), "").unwrap();
    assert!(resolve_in(home.path()).is_none());
    // The native install is, even with the extension present.
    let local = home.path().join(".local").join("bin");
    std::fs::create_dir_all(&local).unwrap();
    std::fs::write(local.join(exe), "").unwrap();
    let r = resolve_in(home.path()).unwrap();
    assert_eq!((r.from.as_str(), r.path.clone()), ("Claude CLI", local.join(exe)));
}

#[test]
fn defaults_user_then_project_then_local() {
    let home = tempfile::tempdir().unwrap();
    let proj = tempfile::tempdir().unwrap();
    let put = |dir: &Path, f: &str, v: Value| {
        std::fs::create_dir_all(dir.join(".claude")).unwrap();
        std::fs::write(dir.join(".claude").join(f), v.to_string()).unwrap();
    };
    put(home.path(), "settings.json", json!({ "model": "opus", "effortLevel": "high", "modelSettings": { "a": 1 } }));
    put(proj.path(), "settings.json", json!({ "model": "sonnet", "modelSettings": { "b": 2 } }));
    put(proj.path(), "settings.local.json", json!({ "effortLevel": 5, "modelSettings": { "a": 3 } }));
    let d = defaults_in(home.path(), Some(&proj.path().display().to_string()));
    assert_eq!(d, json!({ "model": "sonnet", "effortLevel": "high", "modelSettings": { "a": 3, "b": 2 } }));
    assert_eq!(defaults_in(&home.path().join("x"), None), json!({ "model": null, "effortLevel": null, "modelSettings": {} }));
}

#[test]
fn same_dir_resolves_and_folds_case() {
    assert!(same_dir("C:\\Work\\App", "c:/work/app/"));
    assert!(same_dir("C:\\work\\x\\..\\app", "C:\\work\\app"));
    assert!(!same_dir("", "C:\\work"));
    assert!(!same_dir("C:\\a", "C:\\b"));
}

#[test]
fn message_content_inlines_images_and_lists_every_file() {
    let dir = tempfile::tempdir().unwrap();
    let png = dir.path().join("a.png");
    std::fs::write(&png, [1u8, 2, 3]).unwrap();
    let zip = dir.path().join("b.zip");
    std::fs::write(&zip, vec![0u8; 2048]).unwrap();
    assert_eq!(message_content("hi", &json!([])).unwrap(), json!("hi"));
    assert_eq!(message_content("hi", &json!([{ "path": dir.path().join("gone.png").display().to_string() }])).unwrap(), json!("hi"));
    let c = message_content("hi", &json!([{ "path": png.display().to_string(), "type": "image/png" }, { "path": zip.display().to_string() }])).unwrap();
    let blocks = c.as_array().unwrap();
    assert_eq!(blocks.len(), 2);
    assert_eq!(blocks[0], json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AQID" } }));
    let text = blocks[1]["text"].as_str().unwrap();
    assert!(text.starts_with("hi\n\nAttached files:\n- "), "{text}");
    assert!(text.contains(&format!("- {} (image/png, {})", png.display(), file_types::fmt_bytes(3))));
    assert!(text.contains(&format!("- {} (file, {})", zip.display(), file_types::fmt_bytes(2048))));
}

#[test]
fn child_env_pins_the_entrypoint_and_drops_claudecode() {
    let e = child_env();
    let get = |k: &str| e.iter().filter(|(x, _)| x == k).map(|(_, v)| v.clone()).collect::<Vec<_>>();
    assert_eq!(get("CLAUDE_CODE_ENTRYPOINT"), vec!["sdk-ts"]);
    assert_eq!(get("DEV_TOOL"), vec!["1"]);
    assert!(get("CLAUDECODE").is_empty());
}
// ─────────────────────────────────────────────────────────

// ───── Steering a running turn ────────────────────────────────────────────────────
fn chat_events(rec: &Recorder) -> Vec<String> {
    rec.named("chat").iter().map(|p| p["type"].as_str().unwrap_or("").to_string()).collect()
}

#[test]
fn content_text_reads_strings_and_text_blocks_only() {
    assert_eq!(content_text(&json!("hi")), "hi");
    assert_eq!(content_text(&json!([{ "type": "image", "source": {} }, { "type": "text", "text": "a" }, { "type": "text", "text": "b" }])), "a\nb");
    assert_eq!(content_text(&json!(null)), "");
}

#[tokio::test]
async fn a_prompt_sent_while_busy_is_a_steer_and_keeps_the_turns_slash_flag() {
    let (c, _) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    assert_eq!(c.inner.push_text(&ch, "/cost", json!("/cost")), None);
    assert!(ch.st().slash && ch.st().steers.is_empty());
    ch.st().busy = true;
    let id = c.inner.push_text(&ch, "also this", json!([{ "type": "text", "text": "also this" }])).expect("a steer has a message id");
    assert!(ch.st().slash, "a steer leaves the running command's flag");
    assert_eq!(ch.st().steers, vec![Steer { id, text: "also this".into() }]);
}

#[tokio::test]
async fn a_turn_the_cli_starts_by_itself_makes_the_chat_busy_so_a_prompt_is_a_steer() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    let start = json!({ "type": "message_start", "message": { "id": "m1" } });
    c.inner.on_stream(&ch, &start);
    assert!(ch.st().busy);
    assert!(c.inner.push_text(&ch, "also this", json!("also this")).is_some());
    c.inner.on_stream(&ch, &json!({ "type": "message_start", "message": { "id": "m2" } }));
    assert_eq!(chat_events(&rec).iter().filter(|t| *t == "busy").count(), 1, "only once per turn");
    let spare = chat("c2", "s2", "default");
    spare.st().spare = true;
    c.inner.on_stream(&spare, &start);
    assert!(!spare.st().busy);
}

#[tokio::test]
async fn a_steer_taken_back_goes_by_its_id_and_the_running_turn_stays_busy() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    ch.st().busy = true;
    let a = c.inner.push_text(&ch, "same", json!("same")).unwrap();
    let b = c.inner.push_text(&ch, "same", json!("same")).unwrap();
    c.inner.forget_steer(&ch, &b);
    assert_eq!(ch.st().steers.iter().map(|s| s.id.clone()).collect::<Vec<_>>(), vec![a.clone()]);
    c.inner.forget_steer(&ch, &a);
    assert!(ch.st().busy && chat_events(&rec).is_empty(), "the turn itself still runs");
    assert!(!c.inner.steers_after_turn(&ch, false), "nothing unread: its end is the chat's end");
}

#[tokio::test]
async fn taking_back_the_last_steer_after_its_turn_ended_makes_the_chat_idle() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    ch.st().busy = true;
    let a = c.inner.push_text(&ch, "one", json!("one")).unwrap();
    let b = c.inner.push_text(&ch, "two", json!("two")).unwrap();
    assert!(c.inner.steers_after_turn(&ch, false));
    c.inner.forget_steer(&ch, &a);
    assert!(ch.st().busy && ch.st().steer_timer.is_some(), "another steer still waits");
    c.inner.forget_steer(&ch, &b);
    assert!(!ch.st().busy && ch.st().steer_timer.is_none());
    assert_eq!(chat_events(&rec), vec!["idle", "result"]);
    assert_eq!(rec.named("chat")[1]["more"], false);
    let t = ch.st().timer.take();
    if let Some(t) = t {
        t.abort();
    }
}

#[tokio::test]
async fn a_steer_read_as_the_next_turn_leaves_the_rest_to_that_turns_end() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    ch.st().busy = true;
    let a = c.inner.push_text(&ch, "one", json!("one")).unwrap();
    let b = c.inner.push_text(&ch, "two", json!("two")).unwrap();
    assert!(c.inner.steers_after_turn(&ch, false));
    c.inner.on_replay(&ch, &json!({ "type": "user", "isReplay": true, "uuid": a, "message": { "content": "one" } }));
    c.inner.forget_steer(&ch, &b);
    assert!(ch.st().busy && chat_events(&rec).is_empty(), "the turn the first steer started still runs");
}

#[tokio::test]
async fn unsend_without_a_live_chat_is_an_error_not_a_throw() {
    let (c, _) = chats(json!({}));
    let r = c.inner.unsend(&json!({ "chatId": "gone", "messageId": "x" })).await;
    assert_eq!(r["ok"], false);
    assert!(r["error"].is_string());
}

#[test]
fn a_refused_rewind_says_why() {
    assert_eq!(super::rewind_error(&json!({ "rewound": false, "reason": "stale_target", "error": "stale target" })), "Claude can no longer take this message back.");
    assert!(super::rewind_error(&json!({ "reason": "persist_failed", "error": "disk full" })).ends_with(": disk full"));
    assert!(super::rewind_error(&Value::Null).ends_with(": no reason given"));
}

#[tokio::test]
async fn a_turn_ending_before_its_steer_is_read_keeps_the_chat_busy_until_the_replay() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    ch.st().busy = true;
    c.inner.push_text(&ch, "next", json!("next"));
    assert!(c.inner.steers_after_turn(&ch, false), "unread steer: the chat stays busy");
    assert!(ch.st().busy && ch.st().steer_timer.is_some());
    c.inner.on_replay(&ch, &json!({ "type": "user", "isReplay": true, "message": { "content": "next" } }));
    assert!(ch.st().steers.is_empty() && ch.st().steer_timer.is_none());
    assert!(chat_events(&rec).is_empty(), "still the same busy stretch");
    assert!(!c.inner.steers_after_turn(&ch, false), "read: the next turn's end is the chat's end");
}

#[tokio::test]
async fn a_stopped_turn_drops_its_steers_and_a_late_replay_restarts_the_chat() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    ch.st().busy = true;
    c.inner.push_text(&ch, "next", json!("next"));
    assert!(!c.inner.steers_after_turn(&ch, true));
    assert!(ch.st().steers.is_empty());
    ch.st().busy = false;
    c.inner.on_replay(&ch, &json!({ "type": "user", "isReplay": true, "message": { "content": "other" } }));
    assert!(!ch.st().busy, "only a dropped steer's replay restarts the chat (not a /command or a resume)");
    c.inner.on_replay(&ch, &json!({ "type": "user", "isReplay": true, "message": { "content": "next" } }));
    assert!(ch.st().busy);
    assert_eq!(chat_events(&rec), vec!["busy"]);
    let t = ch.st().timer.take();
    if let Some(t) = t {
        t.abort();
    }
}

#[tokio::test]
async fn an_unread_steer_is_given_up_after_steer_wait_ms() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    ch.st().busy = true;
    c.inner.push_text(&ch, "next", json!("next"));
    assert!(c.inner.steers_after_turn(&ch, false));
    let t = ch.st().steer_timer.take();
    if let Some(t) = t {
        t.abort();
    }
    c.inner.give_up_steers(&ch); // what the STEER_WAIT_MS timer runs
    assert!(!ch.st().busy && ch.st().steers.is_empty());
    assert_eq!(chat_events(&rec), vec!["idle", "result"]);
    assert_eq!(rec.named("chat")[1]["more"], false);
    let t = ch.st().timer.take();
    if let Some(t) = t {
        t.abort();
    }
}
// ─────────────────────────────────────────────────────────

// ───── Chats adapter (test/approvals.test.js) ────────────────────────────────────────────────────
#[tokio::test]
async fn chats_keeps_its_approval_methods_and_events_sharing_its_id_counter() {
    let (c, rec) = chats(json!({}));
    c.inner.seq.store(4, Ordering::SeqCst); // as if four chats had been started
    lock(&c.inner.st).chats.push(chat("c1", "s", "plan"));
    let got = Arc::new(Mutex::new(None));
    let g = got.clone();
    let req_id = c.hold(HoldReq {
        chat_id: Some("c1".into()),
        session_id: Some("s".into()),
        tool: "ExitPlanMode".into(),
        input: json!({ "plan": "p" }),
        resolve: Some(Box::new(move |r| *lock(&g) = Some(r))),
        ..Default::default()
    });
    assert_eq!(req_id, "r5");
    assert_eq!(c.inner.seq.load(Ordering::SeqCst), 5);
    assert_eq!(c.reply(&json!({ "reqId": req_id, "decision": "plan-edits" })), json!({ "ok": true }));
    assert_eq!(c.inner.get("c1").unwrap().st().mode, "acceptEdits");
    assert_eq!(lock(&got).as_ref().unwrap()["updatedPermissions"][0]["mode"], "acceptEdits");
    let r2 = c.hold(HoldReq { session_id: Some("s".into()), tool: "Bash".into(), resolve: Some(Box::new(|_| {})), release: Some(Box::new(|| {})), ..Default::default() });
    assert_eq!(c.bridge_asks(Some("s"), None).into_iter().map(|(id, _)| id).collect::<Vec<_>>(), vec![r2.clone()]);
    assert!(c.cancel(&r2));
    let evs: Vec<(String, String)> = rec.events().into_iter().map(|(_, n, p)| (n, p["reqId"].as_str().unwrap_or("").to_string())).collect();
    let want: Vec<(String, String)> = [("permission", "r5"), ("permission-done", "r5"), ("permission", "r6"), ("permission-done", "r6")].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
    assert_eq!(evs, want);
}

#[tokio::test]
async fn ask_in_plan_mode_by_default_holds_bash_and_allows_reads_with_no_card() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "plan");
    let r = c.inner.ask(&ch, "Read".into(), json!({ "file_path": "a" }), ctx()).await;
    assert_eq!(r, Ok(json!({ "behavior": "allow", "updatedInput": { "file_path": "a" } })));
    let pending = c.inner.ask(&ch, "Bash".into(), json!({ "command": "python x.py" }), ctx());
    assert_eq!(rec.named("permission").iter().map(|p| p["tool"].clone()).collect::<Vec<_>>(), vec![json!("Bash")]);
    assert!(rec.named("auto-allowed").is_empty());
    for (id, _) in c.approvals().list() {
        c.reply(&json!({ "reqId": id, "decision": "deny" }));
    }
    assert_eq!(pending.await.unwrap()["behavior"], "deny");
}

#[tokio::test]
async fn ask_with_plan_auto_allow_allows_bash_logs_it_and_still_holds_the_plan() {
    let (c, rec) = chats(json!({ "approvals": { "planAutoAllow": true } }));
    let ch = chat("c1", "s", "plan");
    let r = c.inner.ask(&ch, "Bash".into(), json!({ "command": "python x.py" }), ctx()).await;
    assert_eq!(r, Ok(json!({ "behavior": "allow", "updatedInput": { "command": "python x.py" } })));
    c.inner.ask(&ch, "Read".into(), json!({ "file_path": "a" }), ctx()).await.unwrap();
    assert!(rec.named("permission").is_empty());
    let auto: Vec<Value> = rec.named("auto-allowed").iter().map(|p| json!([p["chatId"], p["sessionId"], p["tool"]])).collect();
    assert_eq!(auto, vec![json!(["c1", "s", "Bash"])], "reads are not logged");
    let _a = c.inner.ask(&ch, "ExitPlanMode".into(), json!({ "plan": "p" }), ctx());
    let _b = c.inner.ask(&ch, "AskUserQuestion".into(), json!({ "questions": [] }), ctx());
    ch.st().mode = "default".into();
    let _c = c.inner.ask(&ch, "Bash".into(), json!({ "command": "ls" }), ctx());
    let shown: Vec<Value> = rec.named("permission").iter().map(|p| p["tool"].clone()).collect();
    assert_eq!(shown, vec![json!("ExitPlanMode"), json!("AskUserQuestion"), json!("Bash")]);
}

// ───── Questions shown early ────────────────────────────────────────────────────
fn question_message(id: &str) -> Value {
    json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": "AskUserQuestion", "input": { "questions": [{ "question": "Which?" }] } }] } })
}
fn question_ctx(id: &str) -> ToolPermissionContext {
    ToolPermissionContext { tool_use_id: Some(json!(id)), ..ctx() }
}
fn result_message(id: &str) -> Value {
    json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": "x" }] } })
}

#[tokio::test]
async fn a_question_shows_before_the_cli_asks_and_its_early_answer_waits_for_the_request() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    c.inner.show_questions(&ch, &question_message("t1"));
    c.inner.show_questions(&ch, &question_message("t1"));
    let cards = rec.named("permission");
    assert_eq!(cards.len(), 1, "one card for one question");
    assert_eq!((&cards[0]["chatId"], &cards[0]["sessionId"], &cards[0]["questions"][0]["question"]), (&json!("c1"), &json!("s"), &json!("Which?")));
    c.reply(&json!({ "reqId": cards[0]["reqId"], "decision": "allow", "answers": { "Which?": "Red" } }));
    assert_eq!(rec.named("permission-done").len(), 1);
    // The command before it ended: the CLI asks, and gets the answer with no second card.
    let asked = json!({ "questions": [{ "question": "Which?" }], "hook": 1 });
    let r = c.inner.ask(&ch, "AskUserQuestion".into(), asked, question_ctx("t1")).await.unwrap();
    assert_eq!(r, json!({ "behavior": "allow", "updatedInput": { "questions": [{ "question": "Which?" }], "hook": 1, "answers": { "Which?": "Red" } } }));
    assert_eq!(rec.named("permission").len(), 1);
    c.inner.settle_questions(&ch, &result_message("t1"));
    assert!(lock(&ch.questions).is_empty());
}

#[tokio::test]
async fn a_question_answered_after_the_cli_asks_keeps_its_card() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    c.inner.show_questions(&ch, &question_message("t1"));
    let f = c.inner.ask(&ch, "AskUserQuestion".into(), json!({ "questions": [] }), question_ctx("t1"));
    c.inner.drop_early_questions(&ch);
    assert!(rec.named("permission-done").is_empty(), "the card stays up");
    c.reply(&json!({ "reqId": rec.named("permission")[0]["reqId"], "decision": "deny", "message": "skipped" }));
    assert_eq!(f.await.unwrap(), json!({ "behavior": "deny", "message": "skipped" }));
}

#[tokio::test]
async fn a_request_ahead_of_its_message_raises_one_card() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    let _f = c.inner.ask(&ch, "AskUserQuestion".into(), json!({ "questions": [{ "question": "Which?" }] }), question_ctx("t1"));
    c.inner.show_questions(&ch, &question_message("t1"));
    assert_eq!(rec.named("permission").len(), 1);
}

#[tokio::test]
async fn a_question_the_cli_never_asks_about_loses_its_card() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    c.inner.show_questions(&ch, &question_message("t1"));
    c.inner.show_questions(&ch, &question_message("t2"));
    c.inner.settle_questions(&ch, &result_message("t1"));
    assert_eq!(rec.named("permission-done").len(), 1, "refused: its result came with no request");
    c.inner.drop_early_questions(&ch);
    assert_eq!(rec.named("permission-done").len(), 2, "the turn ended first");
    assert!(c.approvals().list().is_empty() && lock(&ch.questions).is_empty());
}
// ─────────────────────────────────────────────────────────

#[tokio::test]
async fn ask_carries_title_description_and_suggestions_and_denies_on_cancel() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s", "default");
    let mut x = ctx();
    x.title = Some(json!("Write probe.txt?"));
    x.decision_reason = Some(json!("because"));
    x.suggestions = Some(json!([{ "type": "setMode", "mode": "acceptEdits", "destination": "session" }]));
    let sig = x.signal.clone();
    let f = c.inner.ask(&ch, "Write".into(), json!({ "file_path": "a" }), x);
    let p = &rec.named("permission")[0];
    assert_eq!(p["title"], "Write probe.txt?");
    assert_eq!(p["description"], "because");
    assert_eq!(p["canAlways"], true);
    assert_eq!(p["chatId"], "c1");
    sig.cancel(); // the CLI cancelled the prompt
    assert_eq!(f.await.unwrap(), json!({ "behavior": "deny", "message": "The user declined this in Dev Tool." }));
    assert_eq!(rec.named("permission-done").len(), 1);
}

#[tokio::test]
async fn control_rejects_an_unknown_panel_and_send_refuses_nothing() {
    let (c, _) = chats(json!({}));
    assert_eq!(c.control(&json!({ "kind": "nope" })).await, json!({ "ok": false, "error": "Unknown panel: nope" }));
    assert_eq!(c.send(&json!({ "prompt": "   " })).await, Ok(json!({ "ok": false, "error": "Nothing to send." })));
    c.set_resolver(Arc::new(|| None));
    assert_eq!(c.send(&json!({ "prompt": "hi" })).await, Ok(json!({ "ok": false, "error": NOT_FOUND })));
    assert_eq!(c.runtime(), json!({ "ok": false, "error": NOT_FOUND }));
    assert_eq!(c.lists(None).await.unwrap()["models"], json!([]));
    c.set_resolver(Arc::new(|| Some(Runtime { path: "x.exe".into(), version: String::new(), from: "PATH".into() })));
    assert_eq!(c.send(&json!({ "prompt": "hi", "cwd": "C:\\definitely\\not\\here" })).await, Ok(json!({ "ok": false, "error": "Folder not found: C:\\definitely\\not\\here" })));
    assert_eq!(c.send(&json!({ "prompt": "hi" })).await, Ok(json!({ "ok": false, "error": "Folder not found: (none)" })));
    assert_eq!(c.set_options(&json!({ "chatId": "c9" })).await, json!({ "ok": false }));
    assert_eq!(c.interrupt(&json!({ "sessionId": "s" })).await, json!({ "ok": false }));
    assert_eq!(c.state(), json!([]));
}

#[tokio::test]
async fn make_room_refuses_when_every_chat_is_busy_and_closes_the_oldest_idle() {
    let (c, rec) = chats(json!({ "chats": { "maxLive": 2 } }));
    let a = chat("c1", "s1", "default");
    let b = chat("c2", "s2", "default");
    a.st().busy = true;
    b.st().busy = true;
    lock(&c.inner.st).chats.extend([a.clone(), b.clone()]);
    let r = c.inner.make_room();
    assert_eq!(r["ok"], false);
    assert_eq!(r["error"], "2 chats are working right now, the most this app runs at once (chats.maxLive in config.json). Stop one or wait for one to finish.");
    b.st().busy = false;
    assert_eq!(c.inner.make_room(), json!({ "ok": true }));
    assert_eq!(rec.named("chat").last().unwrap(), &json!({ "type": "closed", "chatId": "c2", "sessionId": "s2", "reason": "limit" }));
    assert_eq!(c.state().as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn make_room_closes_a_chat_with_a_background_task_only_when_the_others_are_not_enough() {
    let cfg = Arc::new(Mutex::new(json!({ "chats": { "maxLive": 3 } })));
    let get = cfg.clone();
    let c = Chats::new(Recorder::new(), Arc::new(move || lock(&get).clone()));
    let (task, plain, busy) = (chat("c1", "s1", "default"), chat("c2", "s2", "default"), chat("c3", "s3", "default"));
    task.st().tasks = 1;
    plain.st().last_used = 9; // used later than the one with the task, and still the one to go
    busy.st().busy = true;
    lock(&c.inner.st).chats.extend([task.clone(), plain.clone(), busy.clone()]);
    assert_eq!(c.inner.make_room(), json!({ "ok": true }));
    assert!(plain.closed() && !task.closed());
    *lock(&cfg) = json!({ "chats": { "maxLive": 2 } });
    assert_eq!(c.inner.make_room(), json!({ "ok": true }));
    assert!(task.closed() && !busy.closed());
}

#[tokio::test]
async fn a_chat_with_a_background_task_has_no_idle_timeout_until_the_task_ends() {
    let (c, rec) = chats(json!({}));
    let ch = chat("c1", "s1", "default");
    lock(&c.inner.st).chats.push(ch.clone());
    c.inner.touch(&ch, true);
    c.inner.on_tasks(&ch, 1);
    c.inner.touch(&ch, false);
    assert!(ch.st().timer.is_none() && c.any_busy(), "no timeout, and an update waits for it too");
    c.pause_for_update(true);
    c.pause_for_update(false);
    assert!(!ch.closed());
    c.inner.on_tasks(&ch, 0);
    assert!(ch.st().timer.is_some() && !c.any_busy());
    assert_eq!(chat_events(&rec), ["busy", "idle"], "the task's end alone draws nothing on the page");
    c.inner.on_tasks(&ch, 1);
    assert!(ch.st().timer.is_none(), "a task started late stops a running timeout");
}
// ─────────────────────────────────────────────────────────

// ───── Cut-off chats ────────────────────────────────────────────────────
#[tokio::test]
async fn a_chat_is_listed_while_it_works_and_a_quit_leaves_it_there() {
    let (c, _) = chats(json!({}));
    let ch = chat("c1", "s1", "bypassPermissions");
    lock(&c.inner.st).chats.push(ch.clone());
    let listed = || c.inner.unfinished.list().into_iter().map(|e| (e.session_id, e.mode)).collect::<Vec<_>>();
    c.inner.touch(&ch, true);
    assert_eq!(listed(), [("s1".to_string(), "bypassPermissions".to_string())]);
    c.inner.on_tasks(&ch, 1);
    c.inner.touch(&ch, false);
    assert_eq!(listed().len(), 1, "a background task is work too");
    c.inner.on_tasks(&ch, 0);
    assert!(listed().is_empty());
    c.inner.touch(&ch, true);
    c.close_all();
    assert_eq!(listed().len(), 1);
    c.forget_unfinished();
    assert!(listed().is_empty(), "signed out");
}

#[tokio::test]
async fn a_stopped_turn_a_helper_and_a_closed_chat_are_not_continued() {
    let (c, _) = chats(json!({}));
    let (stopped, helper, closed) = (chat("c1", "s1", "default"), chat("c2", "s2", "default"), chat("c3", "s3", "default"));
    lock(&c.inner.st).chats.extend([stopped.clone(), helper.clone(), closed.clone()]);
    c.inner.touch(&stopped, true);
    c.inner.on_tasks(&stopped, 1);
    stopped.st().stopped = true; // the aborted result
    c.inner.touch(&stopped, false);
    helper.st().helper = true;
    c.inner.touch(&helper, true);
    c.inner.touch(&closed, true);
    c.close("c3");
    assert_eq!(c.inner.unfinished.list(), []);
}

#[tokio::test]
async fn a_chat_that_cannot_be_continued_is_told_and_forgotten() {
    let entry = |sid: &str, tries: u64| unfinished::Entry { session_id: sid.into(), cwd: "C:/no/such/folder".into(), mode: "default".into(), tries, ..Default::default() };
    let news = |rec: &Recorder| rec.named("cut-off").iter().map(|e| (e["continued"].clone(), js_str(e.get("reason")))).collect::<Vec<_>>();
    for (cfg, on, tries, says) in [
        (json!({ "chats": { "autoContinue": false } }), true, 0, "autoContinue"),
        (json!({}), false, 0, "switched off"),
        (json!({}), true, unfinished::MAX_TRIES, "several times"),
    ] {
        let (c, rec) = chats(cfg);
        c.inner.unfinished.put(entry("no-such-session", tries));
        c.continue_unfinished(on).await;
        let n = news(&rec);
        assert!(n.len() == 1 && n[0].0 == json!(false) && n[0].1.contains(says), "{n:?}");
        assert_eq!(c.inner.unfinished.list(), []);
        assert_eq!(c.call("chat:cutOffs", &[], "main").await.unwrap().as_array().unwrap().len(), 1, "a page that loads later asks for it");
    }
    // The folder is gone: send() refuses it.
    let (c, rec) = chats(json!({}));
    c.set_resolver(Arc::new(|| Some(Runtime { path: "x".into(), version: "1".into(), from: "x".into() })));
    c.inner.unfinished.put(entry("no-such-session", 0));
    c.continue_unfinished(true).await;
    assert!(news(&rec)[0].1.contains("Folder not found"));
    assert_eq!(c.inner.unfinished.list(), []);
}

#[tokio::test]
async fn a_chat_closed_for_room_with_a_task_running_is_told() {
    let (c, rec) = chats(json!({ "chats": { "maxLive": 1 } }));
    let ch = chat("c1", "s1", "default");
    lock(&c.inner.st).chats.push(ch.clone());
    c.inner.on_tasks(&ch, 1);
    assert_eq!(c.inner.make_room(), json!({ "ok": true }));
    let n = rec.named("cut-off");
    assert_eq!((n.len(), n[0]["continued"].clone()), (1, json!(false)));
    assert_eq!(c.inner.unfinished.list(), []);
}
// ─────────────────────────────────────────────────────────
