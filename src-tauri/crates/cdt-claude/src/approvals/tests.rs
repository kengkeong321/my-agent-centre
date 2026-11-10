//! test/approvals.test.js: the registry, and how a page decision becomes the owner's result.
use super::*;
use cdt_core::Recorder;
use std::sync::Arc;

type Got = Arc<Mutex<(Vec<Value>, usize)>>; // resolved results, release count

fn setup() -> (Approvals, Arc<Recorder>) {
    let rec = Recorder::new();
    (Approvals::new(rec.clone(), None, None), rec)
}

type Modes = Arc<Mutex<Vec<(Option<String>, String)>>>;

fn with_modes() -> (Approvals, Arc<Recorder>, Modes) {
    let rec = Recorder::new();
    let modes: Modes = Arc::new(Mutex::new(vec![]));
    let m = modes.clone();
    let ap = Approvals::new(rec.clone(), None, Some(Box::new(move |c, mode| lock(&m).push((c.map(String::from), mode.to_string())))));
    (ap, rec, modes)
}

struct One {
    chat: Option<&'static str>,
    session: &'static str,
    tool: &'static str,
    input: Value,
    suggestions: Option<Value>,
    bridge: bool,
}
impl Default for One {
    fn default() -> Self {
        One { chat: None, session: "s1", tool: "Bash", input: json!({ "command": "ls" }), suggestions: None, bridge: false }
    }
}

fn hold_one(ap: &Approvals, o: One) -> (String, Got) {
    let got: Got = Arc::new(Mutex::new((vec![], 0)));
    let (g1, g2) = (got.clone(), got.clone());
    let id = ap.hold(HoldReq {
        chat_id: o.chat.map(String::from),
        session_id: Some(o.session.into()),
        tool: o.tool.into(),
        input: o.input,
        suggestions: o.suggestions,
        resolve: Some(Box::new(move |r| lock(&g1).0.push(r))),
        release: if o.bridge { Some(Box::new(move || lock(&g2).1 += 1)) } else { None },
        ..Default::default()
    });
    (id, got)
}

fn events(rec: &Recorder) -> Vec<(String, Value)> {
    rec.events().into_iter().map(|(_, n, p)| (n, p)).collect()
}

fn done(id: &str) -> (String, Value) {
    ("permission-done".to_string(), json!({ "reqId": id }))
}

// ───── hold ────────────────────────────────────────────────────
#[test]
fn hold_registers_the_ask_and_emits_the_page_card() {
    let (ap, rec) = setup();
    let mut meta = Map::new();
    meta.insert("bridge".into(), json!(true));
    meta.insert("host".into(), json!("vscode"));
    let id = ap.hold(HoldReq {
        chat_id: Some("c9".into()),
        session_id: Some("s1".into()),
        tool: "Bash".into(),
        input: json!({ "command": "ls" }),
        suggestions: Some(json!([{ "type": "addRules" }])),
        title: Some("T".into()),
        description: Some("D".into()),
        resolve: Some(Box::new(|_| {})),
        meta,
        ..Default::default()
    });
    assert_eq!(id, "r1");
    let a = ap.get(&id).unwrap();
    assert_eq!(a.chat_id.as_deref(), Some("c9"));
    assert_eq!(a.session_id.as_deref(), Some("s1"));
    assert_eq!(a.tool, "Bash");
    assert_eq!(a.sig, sig_of("Bash", &json!({ "command": "ls" })));
    assert!(!a.bridge);
    assert_eq!(a.suggestions, vec![json!({ "type": "addRules" })]);
    let ev = events(&rec);
    assert_eq!(ev.len(), 1);
    let (name, p) = &ev[0];
    assert_eq!(name, "permission");
    assert_eq!(p["reqId"], "r1");
    assert_eq!(p["chatId"], "c9");
    assert_eq!(p["title"], "T");
    assert_eq!(p["description"], "D");
    assert_eq!(p["canAlways"], true);
    assert_eq!(p["questions"], Value::Null);
    assert!(p.get("plan").is_none());
    assert_eq!(p["bridge"], true);
    assert_eq!(p["host"], "vscode");
    assert!(p.get("view").is_some_and(|v| !v.is_null()));
}

#[test]
fn hold_defaults_chat_null_empty_session_null_default_title_no_suggestions() {
    let (ap, rec) = setup();
    let id = ap.hold(HoldReq { tool: "Edit".into(), session_id: Some(String::new()), resolve: Some(Box::new(|_| {})), ..Default::default() });
    let a = ap.get(&id).unwrap();
    assert_eq!(a.chat_id, None);
    assert_eq!(a.session_id, None);
    assert_eq!(a.input, json!({}));
    assert!(a.suggestions.is_empty());
    let p = &events(&rec)[0].1;
    assert_eq!(p["title"], "Claude wants to use Edit");
    assert_eq!(p["description"], "");
    assert_eq!(p["canAlways"], false);
}

#[test]
fn hold_carries_questions_and_the_plan() {
    let (ap, rec) = setup();
    for (tool, input) in [("AskUserQuestion", json!({ "questions": [{ "q": 1 }] })), ("AskUserQuestion", json!({})), ("ExitPlanMode", json!({ "plan": "do it" })), ("ExitPlanMode", json!({}))] {
        ap.hold(HoldReq { tool: tool.into(), input, resolve: Some(Box::new(|_| {})), ..Default::default() });
    }
    let e = events(&rec);
    assert_eq!(e[0].1["questions"], json!([{ "q": 1 }]));
    assert_eq!(e[1].1["questions"], json!([]));
    assert_eq!(e[2].1["plan"], "do it");
    assert_eq!(e[3].1["plan"], "");
}

#[test]
fn req_ids_come_from_the_injected_counter() {
    let n = std::sync::atomic::AtomicU64::new(40);
    let ap = Approvals::new(Recorder::new(), Some(Box::new(move || n.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1)), None);
    assert_eq!(ap.hold(HoldReq { tool: "Bash".into(), ..Default::default() }), "r41");
    assert_eq!(ap.hold(HoldReq { tool: "Bash".into(), ..Default::default() }), "r42");
}
// ─────────────────────────────────────────────────────────

// ───── reply mapping ────────────────────────────────────────────────────
#[test]
fn allow_resolves_with_the_original_input_and_drops_the_card() {
    let (ap, rec) = setup();
    let (id, got) = hold_one(&ap, One::default());
    assert_eq!(ap.reply(&json!({ "reqId": id, "decision": "allow" })), json!({ "ok": true }));
    assert_eq!(lock(&got).0, vec![json!({ "behavior": "allow", "updatedInput": { "command": "ls" } })]);
    assert!(ap.get(&id).is_none());
    assert_eq!(events(&rec).last().unwrap(), &done(&id));
}

#[test]
fn deny_resolves_with_the_default_message_or_the_given_one() {
    let (ap, _) = setup();
    let (a, ga) = hold_one(&ap, One::default());
    ap.reply(&json!({ "reqId": a, "decision": "deny" }));
    assert_eq!(lock(&ga).0, vec![json!({ "behavior": "deny", "message": "The user declined this in Claude Dev Tool." })]);
    let (b, gb) = hold_one(&ap, One::default());
    ap.reply(&json!({ "reqId": b, "decision": "deny", "message": "no" }));
    assert_eq!(lock(&gb).0, vec![json!({ "behavior": "deny", "message": "no" })]);
}

#[test]
fn deny_wins_over_answers() {
    let (ap, _) = setup();
    let (id, got) = hold_one(&ap, One::default());
    ap.reply(&json!({ "reqId": id, "decision": "deny", "answers": { "a": 1 } }));
    assert_eq!(lock(&got).0[0]["behavior"], "deny");
}

#[test]
fn answers_allow_with_the_answers_merged_ahead_of_a_plan_decision() {
    let (ap, _, modes) = with_modes();
    let (id, got) = hold_one(&ap, One { tool: "AskUserQuestion", input: json!({ "questions": [] }), chat: Some("c1"), ..Default::default() });
    ap.reply(&json!({ "reqId": id, "decision": "plan-edits", "answers": { "Which?": "A" } }));
    assert_eq!(lock(&got).0, vec![json!({ "behavior": "allow", "updatedInput": { "questions": [], "answers": { "Which?": "A" } } })]);
    assert!(lock(&modes).is_empty());
}

#[test]
fn plan_decisions_map_to_set_mode_and_switch_the_chat_mode() {
    for (decision, mode) in [("plan-edits", "acceptEdits"), ("plan-ask", "default"), ("plan-bypass", "bypassPermissions")] {
        let (ap, _, modes) = with_modes();
        let (id, got) = hold_one(&ap, One { tool: "ExitPlanMode", input: json!({ "plan": "p" }), chat: Some("c7"), ..Default::default() });
        ap.reply(&json!({ "reqId": id, "decision": decision }));
        assert_eq!(*lock(&modes), vec![(Some("c7".to_string()), mode.to_string())], "{decision}");
        assert_eq!(lock(&got).0, vec![json!({ "behavior": "allow", "updatedInput": { "plan": "p" }, "updatedPermissions": [{ "type": "setMode", "mode": mode, "destination": "session" }] })], "{decision}");
    }
}

#[test]
fn a_plan_decision_on_a_bridge_prompt_still_calls_set_mode_with_chat_null() {
    let (ap, _, modes) = with_modes();
    let (id, got) = hold_one(&ap, One { tool: "ExitPlanMode", bridge: true, ..Default::default() });
    ap.reply(&json!({ "reqId": id, "decision": "plan-ask" }));
    assert_eq!(*lock(&modes), vec![(None, "default".to_string())]);
    assert_eq!(lock(&got).0[0]["updatedPermissions"][0]["mode"], "default");
    assert_eq!(lock(&got).1, 0);
}

#[test]
fn always_turns_every_suggestion_into_a_session_scoped_permission() {
    let (ap, _) = setup();
    let sugg = json!([{ "type": "addRules", "rules": [{ "toolName": "Bash" }], "destination": "localSettings" }, { "type": "setMode", "mode": "acceptEdits" }]);
    let (id, got) = hold_one(&ap, One { suggestions: Some(sugg.clone()), ..Default::default() });
    ap.reply(&json!({ "reqId": id, "decision": "always" }));
    let want = json!({ "behavior": "allow", "updatedInput": { "command": "ls" }, "updatedPermissions": [
        { "type": "addRules", "rules": [{ "toolName": "Bash" }], "destination": "session" },
        { "type": "setMode", "mode": "acceptEdits", "destination": "session" },
    ] });
    assert_eq!(lock(&got).0, vec![want]);
    assert_eq!(sugg[0]["destination"], "localSettings");
}

#[test]
fn always_with_no_suggestions_allows_with_an_empty_permission_list() {
    let (ap, _) = setup();
    let (id, got) = hold_one(&ap, One::default());
    ap.reply(&json!({ "reqId": id, "decision": "always" }));
    assert_eq!(lock(&got).0, vec![json!({ "behavior": "allow", "updatedInput": { "command": "ls" }, "updatedPermissions": [] })]);
}

#[test]
fn an_unknown_or_missing_decision_denies() {
    // Fails closed: anything that is not allow/always/deny/plan-*/release (a typo included) denies.
    let (ap, _) = setup();
    for d in [json!("whatever"), Value::Null, json!("constructor"), json!("Allow")] {
        let (id, got) = hold_one(&ap, One::default());
        let mut req = json!({ "reqId": id });
        if !d.is_null() {
            req["decision"] = d.clone();
        }
        ap.reply(&req);
        assert_eq!(lock(&got).0.len(), 1, "{d}");
        assert_eq!(lock(&got).0[0]["behavior"], "deny", "{d}");
    }
    let (id, got) = hold_one(&ap, One::default());
    ap.reply(&json!({ "reqId": id }));
    assert_eq!(lock(&got).0[0]["message"], "Unknown decision in Claude Dev Tool: undefined");
}

#[test]
fn reply_to_an_unknown_req_id_does_nothing_and_a_second_reply_is_refused() {
    let (ap, rec) = setup();
    assert_eq!(ap.reply(&json!({ "reqId": "r99", "decision": "allow" })), json!({ "ok": false }));
    assert!(events(&rec).is_empty());
    let (id, got) = hold_one(&ap, One::default());
    ap.reply(&json!({ "reqId": id, "decision": "allow" }));
    assert_eq!(ap.reply(&json!({ "reqId": id, "decision": "deny" })), json!({ "ok": false }));
    assert_eq!(lock(&got).0.len(), 1);
}
// ─────────────────────────────────────────────────────────

// ───── release (bridge prompts only) ────────────────────────────────────────────────────
#[test]
fn release_hands_a_bridge_prompt_back_without_resolving_it() {
    let (ap, rec) = setup();
    let (id, got) = hold_one(&ap, One { bridge: true, ..Default::default() });
    assert_eq!(ap.reply(&json!({ "reqId": id, "decision": "release" })), json!({ "ok": true }));
    assert_eq!(lock(&got).1, 1);
    assert!(lock(&got).0.is_empty());
    assert!(ap.get(&id).is_none());
    assert_eq!(events(&rec).last().unwrap(), &done(&id));
}

#[test]
fn release_is_refused_for_a_chat_prompt_which_stays_held() {
    let (ap, rec) = setup();
    let (id, got) = hold_one(&ap, One { chat: Some("c1"), ..Default::default() });
    assert_eq!(ap.reply(&json!({ "reqId": id, "decision": "release" })), json!({ "ok": false }));
    assert!(ap.get(&id).is_some());
    assert!(lock(&got).0.is_empty());
    assert_eq!(events(&rec).len(), 1);
}

#[test]
fn release_releases_bridge_prompts_and_ignores_chat_or_unknown_ones() {
    let (ap, _) = setup();
    let (b, gb) = hold_one(&ap, One { bridge: true, ..Default::default() });
    let (c, _) = hold_one(&ap, One { chat: Some("c1"), ..Default::default() });
    ap.release(&b);
    ap.release(&c);
    ap.release("r404");
    assert_eq!(lock(&gb).1, 1);
    assert!(ap.get(&b).is_none());
    assert!(ap.get(&c).is_some());
}
// ─────────────────────────────────────────────────────────

// ───── cancel, lookups, deny_chat ────────────────────────────────────────────────────
#[test]
fn cancel_drops_a_prompt_without_answering_it() {
    let (ap, rec) = setup();
    let (id, got) = hold_one(&ap, One { bridge: true, ..Default::default() });
    assert!(ap.cancel(&id));
    assert!(lock(&got).0.is_empty());
    assert_eq!(lock(&got).1, 0);
    assert_eq!(events(&rec).last().unwrap(), &done(&id));
    assert!(!ap.cancel(&id));
    assert_eq!(events(&rec).len(), 2);
}

#[test]
fn list_returns_every_held_prompt_oldest_first() {
    let (ap, _) = setup();
    let (a, _) = hold_one(&ap, One::default());
    let (b, _) = hold_one(&ap, One { bridge: true, ..Default::default() });
    assert_eq!(ap.list().into_iter().map(|(id, _)| id).collect::<Vec<_>>(), vec![a, b]);
}

fn ids(v: Vec<(String, AskInfo)>) -> Vec<String> {
    v.into_iter().map(|(id, _)| id).collect()
}

#[test]
fn bridge_asks_filters_to_bridge_prompts_of_the_session_optionally_by_signature() {
    let (ap, _) = setup();
    let (chat, _) = hold_one(&ap, One { chat: Some("c1"), ..Default::default() }); // same session, not a bridge prompt
    let (b1, _) = hold_one(&ap, One { bridge: true, ..Default::default() });
    let (b2, _) = hold_one(&ap, One { bridge: true, tool: "Edit", input: json!({ "file_path": "x" }), ..Default::default() });
    hold_one(&ap, One { bridge: true, session: "s2", ..Default::default() });
    assert_eq!(ids(ap.bridge_asks(Some("s1"), None)), vec![b1, b2.clone()]);
    assert_eq!(ids(ap.bridge_asks(Some("s1"), Some(&[sig_of("Edit", &json!({ "file_path": "x" }))]))), vec![b2]);
    assert!(ap.bridge_asks(Some("s1"), Some(&[])).is_empty());
    assert!(!ids(ap.bridge_asks(Some("s1"), None)).contains(&chat));
}

#[test]
fn bridge_asks_never_finds_a_bridge_prompt_held_without_a_session_id() {
    // NOTE: hold stores '' as null, and bridge.rs looks prompts up with the posted session_id, so such a
    // prompt is never deduped on retry nor dropped by on_tool_result/on_interrupted.
    let (ap, _) = setup();
    hold_one(&ap, One { bridge: true, session: "", ..Default::default() });
    assert!(ap.bridge_asks(Some(""), None).is_empty());
    assert_eq!(ap.bridge_asks(None, None).len(), 1);
}

#[test]
fn deny_chat_denies_every_prompt_of_that_chat_only() {
    let (ap, _) = setup();
    let (_, ga) = hold_one(&ap, One { chat: Some("c1"), ..Default::default() });
    let (_, gb) = hold_one(&ap, One { chat: Some("c1"), ..Default::default() });
    let (other, _) = hold_one(&ap, One { chat: Some("c2"), ..Default::default() });
    let (bridge, _) = hold_one(&ap, One { bridge: true, ..Default::default() });
    ap.deny_chat("c1");
    assert_eq!(lock(&ga).0[0]["behavior"], "deny");
    assert_eq!(lock(&gb).0[0]["behavior"], "deny");
    assert_eq!(ids(ap.list()), vec![other, bridge]);
}
// ─────────────────────────────────────────────────────────

// ───── Plan mode auto-allow ────────────────────────────────────────────────────
#[test]
fn plan_auto_allow_reads_only_or_with_all_every_tool_but_the_plan_and_questions() {
    let e = json!({});
    for t in ["Read", "Glob", "Grep", "LS", "NotebookRead", "WebFetch", "WebSearch", "mcp__x__get_y", "mcp__x__list-things"] {
        assert!(plan_auto_allow(Some("plan"), t, false, &e), "{t}");
    }
    for t in ["Bash", "Edit", "Write", "mcp__x__y", "mcp__x__create_y", "ExitPlanMode", "AskUserQuestion"] {
        assert!(!plan_auto_allow(Some("plan"), t, false, &e), "{t}");
    }
    assert!(plan_auto_allow(Some("plan"), "Bash", false, &json!({ "command": "git log --oneline -5" })), "read-only Bash");
    assert!(plan_auto_allow(Some("plan"), "PowerShell", false, &json!({ "command": "Get-Content a.txt | Select-Object -First 5" })), "read-only PowerShell");
    assert!(!plan_auto_allow(Some("plan"), "Bash", false, &json!({ "command": "rm -rf build" })), "writing Bash");
    assert!(!plan_auto_allow(Some("default"), "Bash", false, &json!({ "command": "git status" })), "reads outside plan mode");
    for t in ["Bash", "Edit", "Write", "Read", "WebFetch", "mcp__x__y"] {
        assert!(plan_auto_allow(Some("plan"), t, true, &e), "{t}");
    }
    for t in ["ExitPlanMode", "AskUserQuestion"] {
        assert!(!plan_auto_allow(Some("plan"), t, true, &e), "{t}");
    }
    for m in [Some("default"), Some("acceptEdits"), Some("bypassPermissions"), None] {
        assert!(!plan_auto_allow(m, "Bash", true, &e));
        assert!(!plan_auto_allow(m, "Read", false, &e));
    }
}

#[test]
fn approvals_config_plan_auto_allow_is_off_unless_turned_on() {
    assert!(!plan_auto_allow_on(&Value::Null));
    assert!(!plan_auto_allow_on(&json!({})));
    let bundled: Value = serde_json::from_str(&std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../config.json")).unwrap()).unwrap();
    assert!(!plan_auto_allow_on(&bundled), "the bundled default");
    assert!(plan_auto_allow_on(&json!({ "approvals": { "planAutoAllow": true } })));
}
// ─────────────────────────────────────────────────────────
