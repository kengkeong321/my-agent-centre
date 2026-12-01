//! Codex chats end to end against the fake app-server: a chat turn with streamed deltas and a second
//! turn, an approval round trip, an interrupt, the version gate, sign-in and install errors, the real
//! usage-limit failure (recorded from 0.170.0), headless ask() and the rate-limit rows.
mod common;
use dt_codex::chats::{NOT_INSTALLED, NOT_SIGNED_IN};
use common::*;
use serde_json::{json, Value};
use std::sync::Arc;

const THREAD: &str = "01a1f167-df3c-74c3-b497-a1eda53aa636";

fn text_of(deltas: &[Value], kind: &str, mid: &str) -> String {
    deltas.iter().filter(|d| d["kind"] == kind && d["messageId"] == mid).map(|d| d["text"].as_str().unwrap_or("")).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_turn_streams_deltas_and_continues() {
    let t = T::new("chat.jsonl", "0.170.0", &[]);
    let r = t.chats.send(&json!({ "prompt": "Reply with the word ok and nothing else.", "cwd": t.cwd })).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(r["sessionId"], THREAD);
    assert_eq!(r["engine"], "codex");
    let chat_id = r["chatId"].as_str().unwrap().to_string();
    until("the first result", || t.of_type("result").len() == 1).await;

    let evs = t.chat_events();
    assert!(evs.iter().all(|e| e["engine"] == "codex" && e["chatId"] == chat_id.as_str()), "{evs:?}");
    let types: Vec<&str> = evs.iter().map(|e| e["type"].as_str().unwrap()).filter(|t| *t != "activity" && *t != "delta").collect();
    assert_eq!(types, ["init", "busy", "stream-start", "stream-end", "stream-start", "stream-end", "assistant", "idle", "result"]);
    let init = &t.of_type("init")[0];
    assert_eq!((init["sessionId"].as_str(), init["mode"].as_str(), init["version"].as_str()), (Some(THREAD), Some("default"), Some("0.170.0")));
    let deltas = t.of_type("delta");
    assert_eq!(text_of(&deltas, "thinking", "rs-1"), "Short answer.");
    assert_eq!(text_of(&deltas, "text", "msg-1"), "ok");
    assert_eq!(t.of_type("assistant")[0]["text"], "ok");
    assert_eq!(t.of_type("result")[0]["error"], Value::Null);
    assert_eq!(t.of_type("result")[0]["status"], "completed");

    // The blank "premium" update leaves the meter alone; the codex snapshot gives a 5H and a Week row.
    let rl = t.rec.named("rate-limit");
    let rows = &rl.last().unwrap()["rows"];
    assert_eq!(rows.as_array().unwrap().iter().map(|r| (r["label"].as_str().unwrap(), r["pct"].as_i64().unwrap())).collect::<Vec<_>>(), [("5H", 12), ("Week", 30)]);
    assert_eq!(t.chats.rate_limits().await, *rows, "fresh rows come from the notification, with no process");

    // What went to app-server: the fixed start, the folder and the default mode's policy, no config.
    let w = t.written();
    let methods: Vec<&str> = w.iter().map(|l| l["method"].as_str().unwrap_or("response")).collect();
    assert_eq!(methods, ["initialize", "initialized", "account/read", "thread/start", "turn/start"]);
    assert_eq!(w[0]["params"]["clientInfo"]["name"], "dev_tool");
    assert!(w[1].get("params").is_none());
    let ts = &w[3]["params"];
    assert_eq!((ts["cwd"].as_str(), ts["approvalPolicy"].as_str(), ts["sandbox"].as_str()), (Some(t.cwd.as_str()), Some("on-request"), Some("workspace-write")));
    assert!(ts.get("config").is_none() && ts.get("model").is_none());
    assert_eq!(ts["developerInstructions"].as_str(), Some(dt_core::chat_rules::GRAPH_RULE), "a shown chat learns the graph blocks");
    assert_eq!(w[4]["params"]["input"][0]["text"], "Reply with the word ok and nothing else.");
    assert_eq!(w[4]["params"]["threadId"], THREAD);

    // state() lists it; a second message on the same chat is a new turn on the same thread.
    let st = t.chats.state();
    assert_eq!((st[0]["chatId"].as_str(), st[0]["busy"].as_bool(), st[0]["engine"].as_str()), (Some(chat_id.as_str()), Some(false), Some("codex")));
    let r = t.chats.call("codex:send", &[json!({ "chatId": chat_id, "prompt": "And again.", "mode": "plan" })], "main").await.unwrap();
    assert_eq!(r["chatId"], chat_id.as_str());
    until("the second result", || t.of_type("result").len() == 2).await;
    assert_eq!(t.of_type("assistant")[1]["text"], "ok again");
    assert_eq!(text_of(&t.of_type("delta"), "text", "msg-2"), "ok again");
    let turns = t.wrote("turn/start");
    assert_eq!(turns[1]["params"]["approvalPolicy"], "on-request");
    assert_eq!(turns[1]["params"]["sandboxPolicy"], json!({ "type": "readOnly" }), "a mode change rides on the next turn");

    let r = t.chats.call("codex:close", &[json!({ "chatId": chat_id })], "main").await.unwrap();
    assert_eq!(r["ok"], true);
    assert_eq!(t.of_type("closed").len(), 1);
    assert_eq!(t.chats.state(), json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn approvals_round_trip_through_permission_cards() {
    let t = T::new("approval.jsonl", "0.170.0", &[]);
    let r = t.chats.send(&json!({ "prompt": "Create note.txt containing ok, show it, then go online.", "cwd": t.cwd })).await;
    assert_eq!(r["ok"], true, "{r}");
    let approvals = t.chats.approvals();
    let answers = ["allow", "always", "deny"];
    for (i, answer) in answers.iter().enumerate() {
        until("a permission card", || t.rec.named("permission").len() > i).await;
        let card = t.rec.named("permission")[i].clone();
        assert_eq!(card["engine"], "codex");
        assert_eq!(card["sessionId"], THREAD);
        assert_eq!(card["canAlways"], true);
        match i {
            0 => {
                assert_eq!(card["tool"], "Write");
                assert_eq!(card["title"], "Codex wants to change a file");
                assert!(card["view"]["text"].as_str().unwrap().contains("note.txt"), "{card}");
            }
            1 => {
                assert_eq!(card["tool"], "Bash");
                assert_eq!(card["view"]["text"], "cmd /c type note.txt");
                assert_eq!(card["description"], "Show the new file.");
            }
            _ => assert_eq!(card["tool"], "Permissions"),
        }
        assert_eq!(approvals.reply(&json!({ "reqId": card["reqId"], "decision": answer })), json!({ "ok": true }));
    }
    until("the result", || t.of_type("result").len() == 1).await;
    assert_eq!(t.of_type("assistant")[0]["text"], "done");
    let replies: Vec<Value> = t.written().into_iter().filter(|l| l.get("method").is_none()).collect();
    assert_eq!(
        replies,
        [
            json!({ "id": 0, "result": { "decision": "accept" } }),
            json!({ "id": 1, "result": { "decision": "acceptForSession" } }),
            json!({ "id": "perm-2", "result": { "permissions": {}, "scope": "turn" } }),
        ]
    );
    assert_eq!(t.rec.named("permission-done").len(), 3);
    // Each tool item streams a live row from item/started (tool, detail, item id) until item/completed.
    let tool = t.of_type("delta").into_iter().find(|d| d["kind"] == "tool" && d["toolId"] == "ce-1").expect("live command row");
    assert_eq!((tool["toolName"].as_str(), tool["text"].as_str(), tool["messageId"].as_str()), (Some("Bash"), Some("cmd /c type note.txt"), Some("ce-1")));
    assert!(t.of_type("stream-end").iter().any(|e| e["messageId"] == "ce-1"), "the row's stream ends with the item");
}

#[tokio::test(flavor = "multi_thread")]
async fn interrupt_stops_the_running_turn() {
    let t = T::new("interrupt.jsonl", "0.170.0", &[]);
    let r = t.chats.send(&json!({ "prompt": "Count to 300.", "cwd": t.cwd })).await;
    assert_eq!(r["ok"], true, "{r}");
    until("the first delta", || !t.of_type("delta").is_empty()).await;
    let r = t.chats.call("codex:interrupt", &[json!({ "sessionId": THREAD })], "main").await.unwrap();
    assert_eq!(r["ok"], true);
    until("the result", || t.of_type("result").len() == 1).await;
    let res = &t.of_type("result")[0];
    assert_eq!((res["interrupted"].as_bool(), res["status"].as_str(), &res["error"]), (Some(true), Some("interrupted"), &Value::Null));
    let i = t.wrote("turn/interrupt");
    assert_eq!(i.len(), 1);
    assert_eq!(i[0]["params"], json!({ "threadId": THREAD, "turnId": "01a1f167-dfc2-7b21-bc2c-060cb335c400" }));
    // The half-written message is closed, and the chat is idle again.
    assert_eq!(t.of_type("stream-start").len(), t.of_type("stream-end").len());
    assert_eq!(t.chats.state()[0]["busy"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unsupported_version_is_refused_before_anything_starts() {
    // "" = the driver asks the binary (`--version`), as it must for resolve_codex()'s runtimes.
    let t = T::new("not_logged_in.jsonl", "", &[("DT_FAKE_VERSION", "codex-cli 0.167.0-alpha.3.2")]);
    let r = t.chats.send(&json!({ "prompt": "hi", "cwd": t.cwd })).await;
    assert_eq!(r, json!({ "ok": false, "error": "Codex 0.167.0-alpha.3.2 is not supported. Update it in Updates.", "engine": "codex" }));
    assert!(read_lines(&t.dir.path().join("args.jsonl")).is_empty(), "app-server was never started");
    let e = t.chats.ask("hi", &t.cwd, None, true).await.unwrap_err();
    assert!(e.contains("not supported"));

    // The gate is injectable (tests, fixture recording with a pre-release build): it then gets as far as sign-in.
    t.chats.set_gate(Arc::new(|_| true));
    let r = t.chats.send(&json!({ "prompt": "hi", "cwd": t.cwd })).await;
    assert_eq!(r["error"], NOT_SIGNED_IN);
}

#[tokio::test(flavor = "multi_thread")]
async fn not_signed_in_fails_at_once() {
    let t = T::new("not_logged_in.jsonl", "0.170.0", &[]);
    let started = std::time::Instant::now();
    let r = t.chats.send(&json!({ "prompt": "hi", "cwd": t.cwd })).await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["error"], NOT_SIGNED_IN);
    assert!(started.elapsed().as_secs() < 5);
    assert_eq!(t.chats.state(), json!([]));
    assert!(t.chat_events().is_empty());
    assert!(t.wrote("thread/start").is_empty());
    assert_eq!(t.chats.ask("hi", &t.cwd, None, true).await.unwrap_err(), NOT_SIGNED_IN);
}

#[tokio::test(flavor = "multi_thread")]
async fn not_installed_and_bad_folders_are_clear_errors() {
    let t = T::new("chat.jsonl", "0.170.0", &[]);
    let r = t.chats.send(&json!({ "prompt": "hi", "cwd": t.dir.path().join("missing").display().to_string() })).await;
    assert!(r["error"].as_str().unwrap().starts_with("Folder not found"), "{r}");
    t.chats.set_resolver(Arc::new(|| None));
    let r = t.chats.send(&json!({ "prompt": "hi", "cwd": t.cwd })).await;
    assert_eq!(r["error"], NOT_INSTALLED);
    assert_eq!(t.chats.send(&json!({ "prompt": "  ", "cwd": t.cwd })).await["error"], "Nothing to send.");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_real_usage_limit_failure_reaches_the_result() {
    // Recorded from codex-cli 0.170.0 on an account at its plan limit (scrubbed).
    let t = T::new("usage_limit.jsonl", "0.170.0", &[]);
    let r = t.chats.send(&json!({ "prompt": "Reply with the word ok and nothing else.", "cwd": t.cwd })).await;
    assert_eq!(r["ok"], true, "{r}");
    until("the result", || t.of_type("result").len() == 1).await;
    let res = &t.of_type("result")[0];
    assert_eq!(res["status"], "failed");
    assert!(res["error"].as_str().unwrap().contains("usage limit"), "{res}");
    assert!(t.of_type("error").is_empty(), "a turn error is the result's, not a process error");
    assert_eq!(t.of_type("idle").len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn ask_runs_headless_and_continues_by_thread_id() {
    let t = T::new("chat.jsonl", "0.170.0", &[]);
    let (answer, thread) = t.chats.ask("Reply with the word ok and nothing else.", &t.cwd, None, true).await.unwrap();
    assert_eq!((answer.as_str(), thread.as_str()), ("ok", THREAD));
    let (answer, thread) = t.chats.ask("And again.", &t.cwd, Some(thread), true).await.unwrap();
    assert_eq!((answer.as_str(), thread.as_str()), ("ok again", THREAD));
    assert!(t.chat_events().is_empty(), "a helper run sends no chat events");
    assert_eq!(t.chats.state(), json!([]));
    assert!(t.chats.has_thread(THREAD));
    assert_eq!(t.wrote("thread/start").len(), 1, "the follow-up reused the live thread");
    assert!(t.wrote("thread/start")[0]["params"].get("developerInstructions").is_none(), "a helper run gets no graph rule");
}

#[tokio::test(flavor = "multi_thread")]
async fn rate_limits_read_through_a_short_lived_app_server() {
    // Real 0.170.0 answer: a free plan's 30-day window at 100%.
    let t = T::new("rate_limits.jsonl", "0.170.0", &[]);
    let rows = t.chats.rate_limits().await;
    assert_eq!(rows.as_array().unwrap().len(), 1, "{rows}");
    let r = &rows[0];
    assert_eq!((r["key"].as_str(), r["label"].as_str(), r["pct"].as_i64(), r["engine"].as_str()), (Some("codex:codex:primary"), Some("Month"), Some(100), Some("codex")));
    assert!(r["resetsAt"].as_str().unwrap().ends_with("+00:00"));
    assert_eq!(t.wrote("account/rateLimits/read").len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_update_pause_closes_idle_chats_and_starts_no_app_server() {
    let t = T::new("chat.jsonl", "0.170.0", &[]);
    let r = t.chats.send(&json!({ "prompt": "Reply with the word ok and nothing else.", "cwd": t.cwd })).await;
    let chat_id = r["chatId"].as_str().unwrap().to_string();
    until("the first result", || t.of_type("result").len() == 1).await;
    assert!(!t.chats.any_busy());

    t.chats.pause_for_update(true);
    let closed = t.of_type("closed");
    assert_eq!(closed.len(), 1);
    assert_eq!(closed[0]["chatId"], chat_id.as_str());
    assert_eq!(closed[0]["reason"], "idle", "closed the way the idle timeout closes it, so it resumes");
    assert_eq!(t.chats.state(), json!([]));
    let r = t.chats.send(&json!({ "prompt": "hi", "cwd": t.cwd })).await;
    assert_eq!(r["ok"], false);
    assert_eq!(r["error"], dt_codex::chats::UPDATING);
    t.chats.pause_for_update(false);
    let r = t.chats.send(&json!({ "prompt": "hi", "cwd": "Z:/no/such/folder" })).await;
    assert_ne!(r["error"], dt_codex::chats::UPDATING, "sends start again after the pause: {r}");
}
