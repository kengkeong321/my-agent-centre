//! Chats end to end against the fake CLI replaying the recorded session: prewarm through
//! lists(), claiming the spare on send(), settings applied by control calls, streamed deltas, a
//! permission card answered from the page, an interrupt, and the panel probes.
mod common;
use dt_claude::claude::{Chats, Runtime};
use dt_core::Recorder;
use common::*;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

/// chat.jsonl with every control request but these (and their answers) dropped.
fn derived(keep: &[&str], to: &Path) {
    let text = std::fs::read_to_string(fixtures().join("chat.jsonl")).unwrap();
    let mut dropped = vec![];
    let mut out = vec![];
    for (i, line) in text.lines().enumerate() {
        let e: Value = serde_json::from_str(line).unwrap();
        if i > 0 {
            if let Some(r) = e.get("in").filter(|r| r["type"] == "control_request") {
                if !keep.contains(&r["request"]["subtype"].as_str().unwrap_or("")) {
                    dropped.push(r["request_id"].clone());
                    continue;
                }
            }
            if let Some(o) = e.get("out").filter(|o| o["type"] == "control_response") {
                if dropped.contains(&o["response"]["request_id"]) {
                    continue;
                }
            }
        }
        out.push(line.to_string());
    }
    std::fs::write(to, out.join("\n") + "\n").unwrap();
}

struct T {
    chats: Chats,
    rec: Arc<Recorder>,
    dir: tempfile::TempDir,
}

impl T {
    fn new(fixture: &Path) -> T {
        let rec = Recorder::new();
        let chats = Chats::new(rec.clone(), Arc::new(|| json!({})));
        chats.set_resolver(Arc::new(|| Some(Runtime { path: fake_exe(), version: "9.9.9".into(), from: "VS Code extension".into() })));
        let dir = tempfile::tempdir().unwrap();
        chats.set_extra_env(vec![
            ("DT_FAKE_MODE".into(), "replay".into()),
            ("DT_FAKE_FIXTURE".into(), fixture.display().to_string()),
            ("DT_FAKE_ARGS_OUT".into(), dir.path().join("args.jsonl").display().to_string()),
            ("DT_FAKE_IN_OUT".into(), dir.path().join("in.jsonl").display().to_string()),
        ]);
        T { chats, rec, dir }
    }
    fn chat_events(&self) -> Vec<Value> {
        self.rec.named("chat")
    }
    fn written(&self) -> Vec<Value> {
        written(&self.dir.path().join("in.jsonl"))
    }
    fn headers(&self) -> Vec<Value> {
        std::fs::read_to_string(self.dir.path().join("args.jsonl")).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_from_prewarm_to_interrupt() {
    let work = tempfile::tempdir().unwrap();
    let fixture = work.path().join("fixture.jsonl");
    derived(&["initialize", "set_model", "apply_flag_settings", "set_permission_mode", "interrupt"], &fixture);
    let t = T::new(&fixture);
    let cwd = work.path().display().to_string();

    // lists() prewarms the folder's process and answers from its handshake; the second call is cached.
    let l = t.chats.lists(Some(&cwd)).await.unwrap();
    assert_eq!(l["models"].as_array().unwrap().len(), 6);
    assert!(l["commands"].is_array());
    assert!(l["defaults"]["modelSettings"].is_object());
    assert_eq!(t.chats.lists(Some(&cwd)).await.unwrap()["models"], l["models"]);
    assert_eq!(t.headers().len(), 1, "one prewarmed process");
    assert!(t.chats.state().as_array().unwrap().is_empty(), "a spare is not a chat yet");

    // send() claims it and applies the settings with control calls.
    let r = t.chats.send(&json!({ "cwd": cwd, "prompt": "Use the Write tool …", "model": "haiku", "effort": "low", "ultracode": true, "mode": "plan" })).await.unwrap();
    assert_eq!(r["ok"], true);
    assert_eq!(r["prewarmed"], true);
    assert_eq!(r["runtime"]["version"], "9.9.9");
    let chat_id = r["chatId"].as_str().unwrap().to_string();
    // The spare's held events (its hook activity) come out on claim, then the chat turns busy.
    let ev = t.chat_events();
    let busy = ev.iter().position(|e| *e == json!({ "type": "busy", "chatId": chat_id, "sessionId": null })).expect("busy");
    assert!(ev[..busy].iter().all(|e| e["type"] == "activity" || e["type"] == "commands"), "{ev:?}");

    // The Write prompt becomes a card (init reported the session's mode as default).
    until("the permission card", || !t.rec.named("permission").is_empty()).await;
    let card = t.rec.named("permission")[0].clone();
    assert_eq!(card["tool"], "Write");
    assert_eq!(card["chatId"], json!(chat_id));
    assert_eq!(card["canAlways"], true);
    assert!(card["sessionId"].is_string());
    assert_eq!(t.chats.reply(&json!({ "reqId": card["reqId"], "decision": "allow" })), json!({ "ok": true }));
    until("the first result", || t.chat_events().iter().any(|e| e["type"] == "result")).await;
    let ev = t.chat_events();
    let types: Vec<&str> = ev.iter().filter_map(|e| e["type"].as_str()).collect();
    for want in ["init", "stream-start", "delta", "stream-end", "assistant", "activity", "commands", "result", "idle"] {
        assert!(types.contains(&want), "{want} in {types:?}");
    }
    let init = ev.iter().find(|e| e["type"] == "init").unwrap();
    assert_eq!(init["cwd"], json!(cwd));
    assert_eq!(init["mode"], "default");
    let sid = init["sessionId"].as_str().unwrap().to_string();
    let delta = ev.iter().find(|e| e["type"] == "delta" && e["kind"] == "text").unwrap();
    assert_eq!(delta["sessionId"], json!(sid));
    assert!(delta["messageId"].is_string());
    // A tool block's start names the tool and its tool_use id; an empty thinking start is sent too.
    let tool = ev.iter().find(|e| e["type"] == "delta" && e["kind"] == "tool").expect("tool delta");
    assert_eq!(tool["toolName"], "Write");
    assert_eq!(tool["toolId"], "toolu_01CQejN2WBxrVvENid1rBfiL");
    // Its finished input follows, before its message is over or the tool has run.
    let input = ev.iter().find(|e| e["type"] == "tool-input").expect("tool input");
    assert_eq!((&input["toolId"], &input["sessionId"]), (&tool["toolId"], &json!(sid)));
    assert!(ev.iter().any(|e| e["type"] == "delta" && e["kind"] == "thinking"), "thinking delta from an empty start");
    let result = ev.iter().find(|e| e["type"] == "result").unwrap();
    assert_eq!(result["error"], Value::Null);
    assert!(result.get("text").is_none(), "only a /command passes its result text on");
    assert_eq!(t.rec.named("rate-limit").len(), 1);
    assert!(t.chats.has_session(&sid));
    let st = &t.chats.state()[0];
    assert_eq!(st["model"], "haiku");
    assert_eq!(st["effort"], "low");
    assert_eq!(st["ultracode"], true);

    // The second turn is interrupted at its first text.
    let n = t.chat_events().len();
    let r2 = t.chats.send(&json!({ "chatId": chat_id, "prompt": "Write the numbers …" })).await.unwrap();
    assert_eq!(r2, json!({ "ok": true, "chatId": chat_id }));
    until("a delta of the second turn", || t.chat_events()[n..].iter().any(|e| e["type"] == "delta")).await;
    assert_eq!(t.chats.interrupt(&json!({ "sessionId": sid })).await, json!({ "ok": true }));
    until("the interrupted result", || t.chat_events()[n..].iter().any(|e| e["type"] == "result")).await;
    let r = t.chat_events()[n..].iter().find(|e| e["type"] == "result").cloned().unwrap();
    // The CLI's errors are only its "[ede_diagnostic] …" line; a user's stop is no error banner.
    assert_eq!(r["error"], Value::Null, "{r}");

    // What the CLI was sent: the claimed spare's settings calls, the turn, the card's answer, the interrupt.
    let w = t.written();
    let kinds: Vec<String> = w.iter().map(|v| format!("{}{}", v["type"].as_str().unwrap(), v["request"]["subtype"].as_str().map(|s| format!("/{s}")).unwrap_or_default())).collect();
    assert_eq!(kinds, vec!["control_request/initialize", "control_request/set_model", "control_request/apply_flag_settings", "control_request/set_permission_mode", "user", "control_response", "user", "control_request/interrupt"]);
    assert_eq!(w[1]["request"], json!({ "subtype": "set_model", "model": "haiku" }));
    assert_eq!(w[2]["request"], json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": "low", "ultracode": true } }));
    assert_eq!(w[3]["request"], json!({ "subtype": "set_permission_mode", "mode": "plan" }));
    assert_eq!(w[4], json!({ "type": "user", "message": { "role": "user", "content": "Use the Write tool …" }, "parent_tool_use_id": null }));
    assert_eq!(w[5]["response"]["response"]["behavior"], "allow");
    assert!(w[5]["response"]["response"]["toolUseID"].as_str().unwrap().starts_with("toolu_"));
    // The spare started with the chat options of claude.js open() and no model or effort.
    let argv: Vec<String> = serde_json::from_value(t.headers()[0]["argv"].clone()).unwrap();
    assert!(argv.contains(&"--permission-prompt-tool".to_string()) && argv.contains(&"--include-partial-messages".to_string()));
    assert!(argv.contains(&"--replay-user-messages".to_string()), "steered prompts are tracked by their replay");
    assert!(!argv.contains(&"--model".to_string()));
    assert_eq!(t.headers()[0]["env"]["DEV_TOOL"], "1");

    // closeAll ends it with a 'closed' event and no reason.
    t.chats.close_all();
    assert_eq!(t.chat_events().last().unwrap(), &json!({ "type": "closed", "chatId": chat_id, "sessionId": sid }));
    assert!(t.chats.state().as_array().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_lean_meter_skips_the_transcript_scan_and_the_popup_asks_for_it() {
    let t = T::new(&fixtures().join("probe.jsonl"));
    let a = t.chats.control(&json!({ "kind": "usage", "keep": true, "lean": true })).await;
    assert_eq!(a["ok"], true, "{a}");
    assert_eq!(a["live"], false);
    assert!(a["data"]["session"].is_object());
    let b = t.chats.control(&json!({ "kind": "usage", "cwd": "C:/x/does-not-exist" })).await;
    assert_eq!(b["ok"], true, "{b}");
    // The kept lean probe is reused.
    let c = t.chats.control(&json!({ "kind": "usage", "keep": true, "lean": true })).await;
    assert_eq!(c["ok"], false, "the replay has one get_usage per process: {c}");
    let usage: Vec<Value> = t.written().into_iter().filter(|v| v["request"]["subtype"] == "get_usage").map(|v| v["request"].clone()).collect();
    assert_eq!(usage.len(), 3);
    assert!(usage.contains(&json!({ "subtype": "get_usage", "skip_behaviors": true })));
    assert!(usage.contains(&json!({ "subtype": "get_usage" })));
    let h = t.headers();
    assert_eq!(h.len(), 2, "two probes: lean and the folder's");
    let lean: Vec<bool> = h.iter().map(|x| x["argv"].as_array().unwrap().contains(&json!("--strict-mcp-config"))).collect();
    assert!(lean.contains(&true) && lean.contains(&false));
    // A folder that does not exist runs the probe in the home folder.
    assert!(h.iter().any(|x| x["cwd"].as_str().unwrap().eq_ignore_ascii_case(&dt_core::dirs::home().display().to_string())));
    t.chats.close_all();
}

#[tokio::test(flavor = "multi_thread")]
async fn call_maps_the_chat_channels_like_main_js() {
    let t = T::new(&fixtures().join("probe.jsonl"));
    let rt = t.chats.call("chat:runtime", &[], "main").await.unwrap();
    assert_eq!(rt["ok"], true);
    assert_eq!(rt["from"], "VS Code extension");
    assert_eq!(t.chats.call("chat:send", &[Value::Null], "main").await.unwrap(), json!({ "ok": false, "error": "Nothing to send." }));
    assert_eq!(t.chats.call("chat:state", &[], "main").await.unwrap(), json!([]));
    assert_eq!(t.chats.call("chat:reply", &[json!({ "reqId": "r1", "decision": "allow" })], "main").await.unwrap(), json!({ "ok": false }));
    assert_eq!(t.chats.call("chat:control", &[json!({ "kind": "x" })], "main").await.unwrap(), json!({ "ok": false, "error": "Unknown panel: x" }));
    // No folder: a throwaway process in the home folder answers the lists.
    let l = t.chats.call("chat:lists", &[Value::Null], "main").await.unwrap();
    assert_eq!(l["ok"], true, "{l}");
    assert_eq!(l["models"].as_array().unwrap().len(), 6);
    assert!(t.chats.call("chat:nope", &[], "main").await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn with_claude_off_the_lists_start_no_process() {
    let t = T::new(&fixtures().join("probe.jsonl"));
    t.chats.set_enabled(false);
    let folder = t.dir.path().display().to_string();
    for cwd in [Value::Null, json!(folder)] {
        let l = t.chats.call("chat:lists", &[cwd], "main").await.unwrap();
        assert_eq!((l["ok"].clone(), l["models"].clone(), l["commands"].clone()), (json!(true), json!([]), json!([])), "{l}");
    }
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(t.headers().is_empty(), "no Claude process was started: {:?}", t.headers());
    // Switched back on, the lists come from a process again.
    t.chats.set_enabled(true);
    let l = t.chats.call("chat:lists", &[Value::Null], "main").await.unwrap();
    assert_eq!(l["models"].as_array().unwrap().len(), 6);
    assert!(!t.headers().is_empty(), "the spawn header is recorded, so the empty check above means something");
}

#[tokio::test(flavor = "multi_thread")]
async fn an_update_pause_closes_idle_chats_and_starts_no_new_process() {
    let work = tempfile::tempdir().unwrap();
    let fixture = work.path().join("fixture.jsonl");
    derived(&["initialize", "set_model", "apply_flag_settings", "set_permission_mode", "interrupt"], &fixture);
    let t = T::new(&fixture);
    let cwd = work.path().display().to_string();
    t.chats.lists(Some(&cwd)).await.unwrap();
    let r = t.chats.send(&json!({ "cwd": cwd, "prompt": "Use the Write tool …", "model": "haiku", "effort": "low", "ultracode": true, "mode": "plan" })).await.unwrap();
    let chat_id = r["chatId"].as_str().unwrap().to_string();
    until("the permission card", || !t.rec.named("permission").is_empty()).await;
    assert!(t.chats.any_busy(), "a chat in a turn is busy");
    let card = t.rec.named("permission")[0].clone();
    t.chats.reply(&json!({ "reqId": card["reqId"], "decision": "allow" }));
    until("the chat goes idle", || t.chat_events().iter().any(|e| e["type"] == "idle")).await;
    assert!(!t.chats.any_busy());

    t.chats.pause_for_update(true);
    let closed = t.chat_events().into_iter().find(|e| e["type"] == "closed").expect("closed");
    assert_eq!(closed["chatId"], json!(chat_id));
    assert_eq!(closed["reason"], "idle", "closed the way the idle timeout closes it, so it resumes");
    assert!(t.chats.state().as_array().unwrap().is_empty());
    let spawned = t.headers().len();
    let r = t.chats.send(&json!({ "cwd": cwd, "prompt": "hi" })).await.unwrap();
    assert_eq!(r["ok"], false);
    assert!(r["error"].as_str().unwrap().contains("updating"), "{r}");
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert_eq!(t.headers().len(), spawned, "no process started while paused");
    // Where the CLI is still answers (the page's runtime chip does not flip to not installed).
    assert_eq!(t.chats.runtime()["ok"], true);
    t.chats.pause_for_update(false);
    let l = t.chats.call("chat:lists", &[Value::Null], "main").await.unwrap();
    assert_eq!(l["ok"], true, "{l}");
}

#[tokio::test(flavor = "multi_thread")]
async fn lists_for_two_folders_at_once_both_answer() {
    // Folder B's prewarm replaces folder A's spare while A still waits for its handshake. A used to
    // fail with "Query closed before response received"; now a throwaway process in A answers.
    let work = tempfile::tempdir().unwrap();
    let fixture = work.path().join("fixture.jsonl");
    derived(&["initialize"], &fixture);
    let t = T::new(&fixture);
    let (a, b) = (work.path().join("a"), work.path().join("b"));
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();
    let (a, b) = (a.display().to_string(), b.display().to_string());
    let (la, lb) = tokio::join!(t.chats.lists(Some(&a)), t.chats.lists(Some(&b)));
    let (la, lb) = (la.expect("folder a"), lb.expect("folder b"));
    assert_eq!(la["models"].as_array().unwrap().len(), 6);
    assert_eq!(lb["models"].as_array().unwrap().len(), 6);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_cut_off_by_a_quit_carries_on_in_the_next_run_as_it_was() {
    let work = tempfile::tempdir().unwrap();
    let fixture = work.path().join("fixture.jsonl");
    derived(&["initialize"], &fixture);
    let file = work.path().join("working-chats.json");
    let cwd = work.path().display().to_string();
    let a = T::new(&fixture);
    a.chats.keep_unfinished(file.clone());
    a.chats.send(&json!({ "cwd": cwd, "prompt": "Use the Write tool …", "model": "haiku", "effort": "low", "mode": "default" })).await.unwrap();
    // Waiting on its permission card is mid-turn.
    until("init", || a.chat_events().iter().any(|e| e["type"] == "init")).await;
    until("the permission card", || !a.rec.named("permission").is_empty()).await;
    let sid = a.chat_events().iter().find(|e| e["type"] == "init").unwrap()["sessionId"].as_str().unwrap().to_string();
    let card = a.rec.named("permission")[0].clone();
    assert_eq!(a.chats.call("chat:cards", &[], "main").await.unwrap(), json!([card]), "a page that loads now still gets the card");
    // The file is already right before any quit: the updater ends the app without one.
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    assert_eq!((saved[0]["sessionId"].clone(), saved[0]["model"].clone()), (json!(sid), json!("haiku")));
    a.chats.close_all();

    let b = T::new(&fixture);
    b.chats.keep_unfinished(file.clone());
    b.chats.continue_unfinished(true).await;
    let argv = |t: &T| -> Vec<String> { serde_json::from_value(t.headers()[0]["argv"].clone()).unwrap() };
    until("the resumed process", || !b.headers().is_empty()).await;
    let args = argv(&b).join(" ");
    for want in [format!("--resume={sid}").as_str(), "--model haiku", "--effort low", "--permission-mode default"] {
        assert!(args.contains(want), "{want} in {args}");
    }
    until("the prompt", || b.written().iter().any(|v| v["type"] == "user")).await;
    let prompt = b.written().into_iter().find(|v| v["type"] == "user").unwrap()["message"]["content"].to_string();
    assert!(prompt.contains("cut off") && prompt.contains("Carry on"), "{prompt}");
    assert_eq!(b.rec.named("cut-off")[0]["continued"], true);
    // Its turn ends: a third run has nothing to continue.
    until("the permission card", || !b.rec.named("permission").is_empty()).await;
    b.chats.reply(&json!({ "reqId": b.rec.named("permission")[0]["reqId"], "decision": "allow" }));
    until("the chat goes idle", || b.chat_events().iter().any(|e| e["type"] == "idle")).await;
    b.chats.close_all();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "[]");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_whose_process_dies_mid_turn_is_continued_until_it_dies_every_time() {
    // The fake quits (exit 3) when the prompt comes, as its fixture then wants something else.
    let work = tempfile::tempdir().unwrap();
    let fixture = work.path().join("fixture.jsonl");
    std::fs::write(&fixture, "{}\n{\"in\":{\"type\":\"control_request\",\"request\":{\"subtype\":\"initialize\"}}}\n{\"in\":{\"type\":\"nothing\"}}\n").unwrap();
    let t = T::new(&fixture);
    let cwd = work.path().display().to_string();
    t.chats.send(&json!({ "cwd": cwd, "sessionId": "dies-every-time", "prompt": "go" })).await.unwrap();
    until("the give-up notice", || t.rec.named("cut-off").iter().any(|e| e["continued"] == false)).await;
    let n = t.rec.named("cut-off");
    assert_eq!(n.iter().filter(|e| e["continued"] == true).count(), 3, "{n:?}");
    assert_eq!(t.headers().len(), 4, "the first process and three tries");
}
