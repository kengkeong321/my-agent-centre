// The transcript module through its interface: JSONL bytes in, the activity pane's payload out. Port
// of test/transcript.test.js.
use dt_logic::classify::Class;
use dt_logic::interpret::{interpret, new_session_state};
use dt_logic::transcript::{feed, last_prompt_of, new_transcript, running_of, view, Sub, Tools, Transcript};
use serde_json::{json, Value};

fn classify(tool: &str, _: &Value) -> Class {
    Class { state: if tool == "Bash" { "running" } else { "reading" }.into(), detail: tool.into() }
}
fn no_plans(_: &str) -> Option<String> {
    None
}

const T0: &str = "2026-10-02T10:00:00.000Z";
fn user(content: Value, extra: Value) -> Value {
    let mut o = json!({ "type": "user", "timestamp": T0, "message": { "role": "user", "content": content } });
    if let Value::Object(e) = extra {
        for (k, v) in e {
            o[k] = v;
        }
    }
    o
}
fn u(content: &str) -> Value {
    user(json!(content), json!({}))
}
fn assistant(content: Value, model: &str) -> Value {
    json!({ "type": "assistant", "timestamp": T0, "message": { "model": model, "content": content } })
}
fn a(content: Value) -> Value {
    assistant(content, "claude-opus-5-5")
}
fn tool_use(id: &str, name: &str, input: Value) -> Value {
    json!({ "type": "tool_use", "id": id, "name": name, "input": input })
}
fn tool_result(id: &str, content: Value, is_error: bool) -> Value {
    json!({ "type": "tool_result", "tool_use_id": id, "content": content, "is_error": is_error })
}
fn jsonl(recs: &[Value]) -> Vec<u8> {
    (recs.iter().map(|r| serde_json::to_string(r).unwrap()).collect::<Vec<_>>().join("\n") + "\n").into_bytes()
}
fn read(recs: &[Value]) -> Value {
    let mut tools = Tools::default();
    let mut t = new_transcript();
    feed(&mut t, &jsonl(recs), &mut tools, &classify);
    view(&t, &[], &tools, &no_plans, 400)
}
fn fed(recs: &[Value], tools: &mut Tools) -> Transcript {
    let mut t = new_transcript();
    feed(&mut t, &jsonl(recs), tools, &classify);
    t
}
fn pairs(v: &Value, keys: &[&str]) -> Vec<Vec<Value>> {
    v["items"].as_array().unwrap().iter().map(|i| keys.iter().map(|k| i.get(*k).cloned().unwrap_or(Value::Null)).collect()).collect()
}

fn queued(prompt: Value, mode: &str, ts: &str) -> Value {
    json!({ "type": "attachment", "timestamp": ts, "attachment": { "type": "queued_command", "commandMode": mode, "prompt": prompt, "timestamp": ts } })
}

fn with_uuid(mut o: Value, id: &str) -> Value {
    o["uuid"] = json!(id);
    o
}
fn rewound(cut: &str) -> Value {
    json!({ "type": "last-prompt", "explicit": true, "rewound": true, "cutUuid": cut })
}
fn texts(t: &Transcript) -> Vec<String> {
    t.items_value().iter().map(|i| i["text"].as_str().unwrap().to_string()).collect()
}

#[test]
fn a_rewind_takes_out_the_prompt_and_all_after_it() {
    let recs = [
        with_uuid(u("one"), "p1"),
        a(json!([{ "type": "text", "text": "first answer" }])),
        with_uuid(u("typo"), "p2"),
        with_uuid(user(json!("[Image: source: a.png]"), json!({ "isMeta": true })), "m2"),
        a(json!([tool_use("t1", "Bash", json!({ "command": "npm start" }))])),
        user(json!([tool_result("t1", json!("Command running in background with ID: b1. Output is being written to: x"), false)]), json!({})),
        a(json!([{ "type": "text", "text": "wrong answer" }])),
        rewound("p2"),
        with_uuid(u("fixed"), "p3"),
        a(json!([{ "type": "text", "text": "right answer" }])),
    ];
    let want = ["one", "first answer", "fixed", "right answer"];
    let mut tools = Tools::default();
    let t = fed(&recs[..7], &mut tools);
    assert_eq!(running_of(&t, &[], &tools).len(), 1);
    let t = fed(&recs, &mut Tools::default());
    assert_eq!(texts(&t), want);
    assert!(t.bg.is_empty(), "what the old reply started in the background is gone too");
    // Fed as the file grows, record by record, it ends the same.
    let (mut t, mut tools) = (new_transcript(), Tools::default());
    for r in &recs {
        feed(&mut t, &jsonl(std::slice::from_ref(r)), &mut tools, &classify);
    }
    assert_eq!(texts(&t), want);
    assert_eq!(last_prompt_of(&t), json!({ "uuid": "p3", "after": 1 }));
}

#[test]
fn rewinds_stack_reach_the_first_prompt_and_ignore_an_unknown_one() {
    let mut recs = vec![with_uuid(u("a"), "p1"), rewound("p1"), with_uuid(u("b"), "p2"), rewound("p2"), with_uuid(u("c"), "p3"), rewound("nope"), rewound("p1")];
    assert_eq!(texts(&fed(&recs, &mut Tools::default())), ["c"]);
    recs.push(rewound("p3"));
    let t = fed(&recs, &mut Tools::default());
    assert!(t.items.is_empty());
    assert_eq!(last_prompt_of(&t), Value::Null);
    // An ordinary last-prompt record changes nothing.
    let t = fed(&[with_uuid(u("a"), "p1"), json!({ "type": "last-prompt", "lastPrompt": "a", "leafUuid": "p1" })], &mut Tools::default());
    assert_eq!(texts(&t), ["a"]);
}

#[test]
fn the_last_prompt_may_be_a_steered_one_never_a_stop_marker_or_a_command() {
    let last = |recs: &[Value]| last_prompt_of(&fed(recs, &mut Tools::default()));
    let one = with_uuid(u("one"), "p1");
    assert_eq!(last(&[one.clone(), with_uuid(u("[Request interrupted by user]"), "x")])["uuid"], "p1");
    assert_eq!(last(&[one.clone(), with_uuid(queued(json!("also"), "prompt", T0), "q1")]), json!({ "uuid": "q1", "after": 0 }));
    let t = fed(&[one.clone(), with_uuid(queued(json!("also"), "prompt", T0), "q1"), rewound("q1")], &mut Tools::default());
    assert_eq!(texts(&t), ["one"]);
    let cmd = with_uuid(u("<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>"), "c1");
    assert_eq!(last(&[one, cmd]), Value::Null);
    assert_eq!(last(&[u("no uuid")]), Value::Null);
}

#[test]
fn a_prompt_sent_mid_turn_shows_where_claude_took_it_in() {
    let v = read(&[
        u("first"),
        a(json!([tool_use("t1", "Bash", json!({ "command": "sleep 20" }))])),
        user(json!([tool_result("t1", json!("ok"), false)]), json!({})),
        queued(json!("second"), "prompt", "2026-10-02T10:00:05.000Z"),
        queued(json!([{ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "AAAA" } }, { "type": "text", "text": "with a picture" }]), "prompt", T0),
        queued(json!("<task-notification>\n<task-id>abc</task-id>\n</task-notification>"), "task-notification", T0),
        json!({ "type": "attachment", "timestamp": T0, "attachment": { "type": "output_style", "style": "default" } }),
    ]);
    assert_eq!(pairs(&v, &["role", "text"]), vec![
        vec![json!("user"), json!("first")],
        vec![json!("tool"), json!("Bash")],
        vec![json!("user"), json!("second")],
        vec![json!("user"), json!("with a picture")],
    ]);
    // The time the prompt was sent, which the record carries.
    assert_eq!(v["items"][2]["ts"], json!(1_790_935_205_000_i64));
}

#[test]
fn keeps_typed_prompts_and_slash_commands_drops_meta_and_tool_result_records() {
    let v = read(&[
        u("fix the build"),
        u("<command-name>/clear</command-name>"),
        user(json!("caveat"), json!({ "isMeta": true })),
        u("   "),
        user(json!([{ "type": "text", "text": "second prompt" }]), json!({})),
    ]);
    assert_eq!(pairs(&v, &["role", "text"]), vec![vec![json!("user"), json!("fix the build")], vec![json!("user"), json!("/clear")], vec![json!("user"), json!("second prompt")]]);
}

#[test]
fn a_slash_command_shows_as_typed_with_what_it_printed() {
    let v = read(&[
        u("<command-message>b2u-spec</command-message>\n<command-name>/b2u-spec</command-name>\n<command-args>login flow</command-args>"),
        json!({ "type": "system", "subtype": "local_command", "timestamp": T0, "content": "<local-command-stdout>\u{1b}[1mContext\u{1b}[22m 12k / 200k</local-command-stdout>" }),
        u("<local-command-stderr>/resume isn't available in this environment.</local-command-stderr>"),
        json!({ "type": "system", "subtype": "local_command", "timestamp": T0, "content": "<local-command-stdout>   </local-command-stdout>" }),
    ]);
    let got: Vec<(Value, Value, bool)> = v["items"].as_array().unwrap().iter().map(|i| (i["role"].clone(), i["text"].clone(), i.get("error") == Some(&json!(true)))).collect();
    assert_eq!(
        got,
        vec![
            (json!("user"), json!("/b2u-spec login flow"), false),
            (json!("command-output"), json!("Context 12k / 200k"), false),
            (json!("command-output"), json!("/resume isn't available in this environment."), true),
        ]
    );
}

#[test]
fn pairs_a_tool_result_with_its_call_and_cleans_a_subagent_report() {
    let report = "[Subagent hand-back] preamble\nThe report follows:\n  # Found it\n  line two";
    let v = read(&[
        a(json!([{ "type": "text", "text": "Looking." }, tool_use("t1", "Bash", json!({ "command": "ls" })), tool_use("t2", "Agent", json!({ "subagent_type": "Explore", "prompt": "go" }))])),
        user(json!([tool_result("t1", json!("a.txt"), false), tool_result("t2", json!([{ "type": "text", "text": report }]), false)]), json!({})),
        user(json!([tool_result("missing", json!("boom"), true)]), json!({})),
    ]);
    let items = v["items"].as_array().unwrap();
    assert_eq!(items[0]["role"], json!("assistant"));
    let bash = &items[1];
    assert_eq!((bash["state"].clone(), bash["done"].clone(), bash["error"].clone(), bash["result"].clone(), bash["resultMd"].clone()), (json!("running"), json!(true), json!(false), json!("a.txt"), json!(false)));
    let agent = &items[2];
    assert_eq!((agent["done"].clone(), agent["resultMd"].clone(), agent["result"].clone()), (json!(true), json!(true), json!("# Found it\nline two")));
    assert_eq!((items[3]["role"].clone(), items[3]["text"].clone()), (json!("error"), json!("boom")));
    assert_eq!(v["model"], json!("claude-opus-5-5"));
}

#[test]
fn reading_in_arbitrary_chunks_gives_the_same_view_even_mid_character() {
    let recs = [
        u("héllo — 世界 🚀"),
        a(json!([{ "type": "text", "text": "ünïcødé reply ✓" }, tool_use("t1", "Read", json!({ "file_path": "C:/x/é.md" }))])),
        user(json!([tool_result("t1", json!("contents 世界"), false)]), json!({})),
        assistant(json!([{ "type": "text", "text": "done" }]), "claude-sonnet-5-5"),
    ];
    let bytes = jsonl(&recs);
    let whole = read(&recs);
    for size in [1, 2, 3, 5, 7, 64] {
        let mut tools = Tools::default();
        let mut t = new_transcript();
        for chunk in bytes.chunks(size) {
            feed(&mut t, chunk, &mut tools, &classify);
        }
        assert_eq!(view(&t, &[], &tools, &no_plans, 400), whole, "chunk size {size}");
    }
}

#[test]
fn a_last_line_without_its_newline_is_read_once() {
    let mut tools = Tools::default();
    let mut t = new_transcript();
    feed(&mut t, serde_json::to_string(&u("one")).unwrap().as_bytes(), &mut tools, &classify);
    assert_eq!(t.items.len(), 1);
    feed(&mut t, format!("\n{}\n", serde_json::to_string(&u("two")).unwrap()).as_bytes(), &mut tools, &classify);
    assert_eq!(t.items_value().iter().map(|i| i["text"].clone()).collect::<Vec<_>>(), vec![json!("one"), json!("two")]);
}

#[test]
fn nests_a_subagent_under_its_call_and_a_nested_subagent_under_that_one() {
    let mut tools = Tools::default();
    let main = fed(&[a(json!([tool_use("spawn1", "Agent", json!({ "subagent_type": "Explore", "description": "scan" }))]))], &mut tools);
    let inner = fed(&[a(json!([{ "type": "text", "text": "deep result" }]))], &mut tools);
    let outer = fed(&[a(json!([tool_use("spawn2", "Task", json!({ "subagent_type": "Plan" }))]))], &mut tools);
    let v = view(&main, &[(Some("spawn2".into()), &inner), (Some("spawn1".into()), &outer)], &tools, &no_plans, 400);
    assert_eq!(v["items"][0]["children"][0]["id"], json!("spawn2"));
    assert_eq!(v["items"][0]["children"][0]["children"][0]["text"], json!("deep result"));
}

// ───── Running background tasks ────────────────────────────────────────────────────
fn at(sec: u32, mut rec: Value) -> Value {
    rec["timestamp"] = json!(format!("2026-10-02T10:{:02}:{:02}.000Z", sec / 60, sec % 60));
    rec
}
fn launched(call: &str, id: &str) -> Value {
    user(json!([tool_result(call, json!([{ "type": "text", "text": format!("Async agent launched successfully. (internal)\nagentId: {id} (internal ID)") }]), false)]), json!({}))
}
fn resumed(call: &str, id: &str) -> Value {
    user(json!([tool_result(call, json!(format!(r#"{{"success":true,"message":"Resuming agent x","resumedAgentId":"{id}"}}"#)), false)]), json!({}))
}
fn over(ids: &[&str]) -> String {
    let ids: String = ids.iter().map(|i| format!("<task-id>{i}</task-id>\n")).collect();
    format!("<task-notification>\n{ids}<status>completed</status>\n</task-notification>")
}
fn agent_call(id: &str) -> Value {
    a(json!([tool_use(id, "Agent", json!({ "subagent_type": "bantu-qa", "description": "Analyze", "prompt": "go" }))]))
}
fn sub<'a>(id: &'a str, call: &str, t: &'a Transcript) -> Sub<'a> {
    Sub { id, call: Some(call.into()), agent_type: "bantu-qa".into(), desc: "Analyze".into(), transcript: t }
}
fn ids(v: &[Value]) -> Vec<&str> {
    v.iter().map(|r| r["id"].as_str().unwrap()).collect()
}

#[test]
fn a_background_agent_runs_until_it_reports_back_in_any_of_three_records() {
    let start = [at(0, agent_call("c1")), at(1, launched("c1", "ag1"))];
    let ends = [
        at(60, u(&over(&["ag1"]))),
        at(60, queued(json!(over(&["ag1"])), "task-notification", T0)),
        at(60, json!({ "type": "queue-operation", "operation": "enqueue", "content": over(&["ag1"]) })),
    ];
    for end in &ends {
        let mut tools = Tools::default();
        let mut main = fed(&start, &mut tools);
        let steps = fed(&[at(2, a(json!([tool_use("s1", "Read", json!({}))]))), at(30, a(json!([tool_use("s2", "Bash", json!({ "command": "flutter analyze" }))])))], &mut tools);
        let run = running_of(&main, &[sub("ag1", "c1", &steps)], &tools);
        assert_eq!(ids(&run), vec!["ag1"]);
        let r = &run[0];
        assert_eq!((r["call"].clone(), r["type"].clone(), r["desc"].clone(), r["agent"].clone()), (json!("c1"), json!("bantu-qa"), json!("Analyze"), json!(true)));
        assert_eq!(r["items"].as_array().unwrap().iter().map(|i| i["id"].clone()).collect::<Vec<_>>(), vec![json!("s1"), json!("s2")]);
        assert_eq!(r["last"].as_i64().unwrap() - r["ts"].as_i64().unwrap(), 29_000, "its newest step");
        feed(&mut main, &jsonl(&[end.clone()]), &mut tools, &classify);
        assert!(running_of(&main, &[sub("ag1", "c1", &steps)], &tools).is_empty(), "{end}");
    }
}

#[test]
fn a_background_command_stopped_with_task_stop_ends_on_the_stop_result() {
    let mut tools = Tools::default();
    let launch = user(json!([tool_result("c1", json!("Command running in background with ID: b5tn0oqok. Output is being written to: C:\\Temp\\b5tn0oqok.output."), false)]), json!({}));
    let mut main = fed(&[at(0, a(json!([tool_use("c1", "Bash", json!({ "command": "dotnet run", "description": "Run gateway", "run_in_background": true }))]))), at(1, launch)], &mut tools);
    assert_eq!(ids(&running_of(&main, &[], &tools)), vec!["b5tn0oqok"]);
    let stop = user(json!([tool_result("k1", json!(r#"{"message":"Successfully stopped task: b5tn0oqok (dotnet run)","task_id":"b5tn0oqok","task_type":"local_bash"}"#), false)]), json!({}));
    feed(&mut main, &jsonl(&[at(90, a(json!([tool_use("k1", "TaskStop", json!({ "task_id": "b5tn0oqok" }))]))), at(91, stop)]), &mut tools, &classify);
    assert!(running_of(&main, &[], &tools).is_empty());
}

#[test]
fn an_agent_with_no_file_yet_is_named_by_its_call_and_a_foreground_one_is_not_listed() {
    let mut tools = Tools::default();
    let main = fed(&[agent_call("c0"), user(json!([tool_result("c0", json!("the report"), false)]), json!({})), agent_call("c1"), launched("c1", "ag1")], &mut tools);
    let run = running_of(&main, &[], &tools);
    assert_eq!(ids(&run), vec!["ag1"]);
    assert_eq!((run[0]["type"].clone(), run[0]["desc"].clone(), run[0]["items"].clone(), run[0]["agent"].clone()), (json!("bantu-qa"), json!("Analyze"), json!([]), json!(true)));
}

#[test]
fn a_resumed_agent_runs_again_under_its_first_call() {
    let mut tools = Tools::default();
    let mut main = fed(&[at(0, agent_call("c1")), at(10, user(json!([tool_result("c1", json!("report"), false)]), json!({}))), at(12, a(json!([tool_use("m1", "SendMessage", json!({ "to": "bantu-qa" }))]))), at(12, resumed("m1", "ag1"))], &mut tools);
    let steps = fed(&[at(5, a(json!([tool_use("s1", "Read", json!({}))])))], &mut tools);
    let run = running_of(&main, &[sub("ag1", "c1", &steps)], &tools);
    assert_eq!((run[0]["id"].clone(), run[0]["call"].clone(), run[0]["tool"].clone()), (json!("ag1"), json!("c1"), json!("Agent")));
    feed(&mut main, &jsonl(&[at(20, u(&over(&["ag1"])))]), &mut tools, &classify);
    assert!(running_of(&main, &[sub("ag1", "c1", &steps)], &tools).is_empty());
    // A second resume after that end, then its own end.
    feed(&mut main, &jsonl(&[at(30, resumed("m2", "ag1"))]), &mut tools, &classify);
    assert_eq!(ids(&running_of(&main, &[sub("ag1", "c1", &steps)], &tools)), vec!["ag1"]);
    feed(&mut main, &jsonl(&[at(40, u(&over(&["ag1"])))]), &mut tools, &classify);
    assert!(running_of(&main, &[sub("ag1", "c1", &steps)], &tools).is_empty());
}

#[test]
fn a_resumed_agents_row_holds_only_the_round_it_works_on() {
    let step = |id: &str| a(json!([tool_use(id, "Read", json!({}))]));
    let says = |t: &str| a(json!([{ "type": "text", "text": t }]));
    let shown = |run: &[Value]| run[0]["items"].as_array().unwrap().iter().map(|i| i["id"].as_str().or(i["text"].as_str()).unwrap().to_string()).collect::<Vec<_>>();
    let mut tools = Tools::default();
    let mut main = fed(&[at(0, agent_call("c1")), at(1, launched("c1", "ag1")), at(20, u(&over(&["ag1"])))], &mut tools);
    // The next round's task is written just before the call that resumed the agent gets its result.
    let mut steps = fed(&[at(5, step("s1")), at(20, says("report 1")), at(29, u("task 2"))], &mut tools);
    feed(&mut main, &jsonl(&[at(30, resumed("m1", "ag1"))]), &mut tools, &classify);
    assert_eq!(shown(&running_of(&main, &[sub("ag1", "c1", &steps)], &tools)), ["task 2"]);
    feed(&mut steps, &jsonl(&[at(35, step("s2")), at(36, says("Now the build."))]), &mut tools, &classify);
    assert_eq!(shown(&running_of(&main, &[sub("ag1", "c1", &steps)], &tools)), ["task 2", "s2", "Now the build."]);
    // Its first call's own row keeps every round.
    let v = view(&main, &[(Some("c1".into()), &steps)], &tools, &|_| None, 400);
    assert_eq!(v["items"][0]["children"].as_array().unwrap().len(), 5);

    // The first round was a foreground call: its report is the call's result, and no notice says it ended.
    let mut tools = Tools::default();
    let main = fed(&[at(0, agent_call("c1")), at(10, user(json!([tool_result("c1", json!("report"), false)]), json!({}))), at(12, resumed("m1", "ag1"))], &mut tools);
    let steps = fed(&[at(5, step("s1")), at(10, says("report")), at(15, step("s2"))], &mut tools);
    assert_eq!(shown(&running_of(&main, &[sub("ag1", "c1", &steps)], &tools)), ["s2"]);
}

#[test]
fn an_agent_a_queued_message_resumed_runs_while_it_writes_after_its_end() {
    let mut tools = Tools::default();
    let mut main = fed(&[at(0, agent_call("c1")), at(1, launched("c1", "ag1")), at(20, u(&over(&["ag1"])))], &mut tools);
    let steps = fed(&[at(25, a(json!([tool_use("s1", "Read", json!({}))])))], &mut tools);
    assert_eq!(ids(&running_of(&main, &[sub("ag1", "c1", &steps)], &tools)), vec!["ag1"]);
    feed(&mut main, &jsonl(&[at(40, u(&over(&["ag1"])))]), &mut tools, &classify);
    assert!(running_of(&main, &[sub("ag1", "c1", &steps)], &tools).is_empty());
}

#[test]
fn a_stopped_agent_ends_at_its_interrupt_marker_until_it_works_again() {
    let ms = |t: &str, mut rec: Value| {
        rec["timestamp"] = json!(format!("2026-10-02T10:{t}Z"));
        rec
    };
    let marker = || user(json!([{ "type": "text", "text": "[Request interrupted by user]" }]), json!({}));
    let start = [at(0, agent_call("c1")), at(1, launched("c1", "ag1"))];
    let step = |id: &str| a(json!([tool_use(id, "Read", json!({}))]));
    // The stop's notice is written just before the agent's own marker; some stops write no notice at all.
    let notice = json!({ "type": "queue-operation", "operation": "enqueue", "content": over(&["ag1"]) });
    for end in [Some(ms("01:20.366", notice)), None] {
        let mut tools = Tools::default();
        let mut main = fed(&start, &mut tools);
        feed(&mut main, &jsonl(&end.into_iter().collect::<Vec<_>>()), &mut tools, &classify);
        let mut steps = fed(&[at(2, step("s1")), ms("01:20.368", marker())], &mut tools);
        assert!(running_of(&main, &[sub("ag1", "c1", &steps)], &tools).is_empty(), "stopped");
        // A message queued for it: it writes again.
        feed(&mut steps, &jsonl(&[at(90, step("s2"))]), &mut tools, &classify);
        assert_eq!(ids(&running_of(&main, &[sub("ag1", "c1", &steps)], &tools)), vec!["ag1"], "works again");
        feed(&mut steps, &jsonl(&[at(95, marker())]), &mut tools, &classify);
        assert!(running_of(&main, &[sub("ag1", "c1", &steps)], &tools).is_empty(), "stopped again");
        // Resumed by a call, before its first new step.
        feed(&mut main, &jsonl(&[at(100, resumed("m1", "ag1"))]), &mut tools, &classify);
        assert_eq!(ids(&running_of(&main, &[sub("ag1", "c1", &steps)], &tools)), vec!["ag1"], "resumed");
    }
}

#[test]
fn background_commands_and_workflows_run_too_and_one_notice_can_end_several() {
    let mut tools = Tools::default();
    let mut main = fed(
        &[
            at(0, a(json!([tool_use("b1", "Bash", json!({ "command": "npm run dev", "description": "Start the server" })), tool_use("w1", "Workflow", json!({ "name": "audit" }))]))),
            at(2, user(json!([tool_result("w1", json!("Workflow launched in background. Task ID: wf9\nSummary: audit"), false)]), json!({}))),
            at(1, user(json!([tool_result("b1", json!("Command running in background with ID: bg7. Output is being written to: x"), false)]), json!({}))),
        ],
        &mut tools,
    );
    let run = running_of(&main, &[], &tools);
    assert_eq!(ids(&run), vec!["bg7", "wf9"], "oldest start first");
    assert_eq!((run[0]["type"].clone(), run[0]["desc"].clone(), run[0]["agent"].clone()), (json!("Bash"), json!("Start the server"), json!(false)));
    feed(&mut main, &jsonl(&[at(60, u(&over(&["bg7", "wf9"])))]), &mut tools, &classify);
    assert!(running_of(&main, &[], &tools).is_empty());
}

#[test]
fn a_task_a_subagent_started_is_listed_and_either_file_may_end_it() {
    for in_main in [false, true] {
        let mut tools = Tools::default();
        let mut main = fed(&[at(0, agent_call("c1")), at(1, launched("c1", "ag1"))], &mut tools);
        let mut outer = fed(&[at(2, agent_call("c2")), at(3, launched("c2", "ag2"))], &mut tools);
        let inner = fed(&[at(4, a(json!([tool_use("s1", "Read", json!({}))])))], &mut tools);
        assert_eq!(ids(&running_of(&main, &[sub("ag1", "c1", &outer), sub("ag2", "c2", &inner)], &tools)), vec!["ag1", "ag2"]);
        let end = jsonl(&[at(20, u(&over(&["ag2"])))]);
        feed(if in_main { &mut main } else { &mut outer }, &end, &mut tools, &classify);
        assert_eq!(ids(&running_of(&main, &[sub("ag1", "c1", &outer), sub("ag2", "c2", &inner)], &tools)), vec!["ag1"]);
    }
}
// ─────────────────────────────────────────────────────────

#[test]
fn plans_carry_their_approval_status_and_an_unshown_plan_file_is_a_draft() {
    let mut tools = Tools::default();
    let t = fed(
        &[
            a(json!([tool_use("p1", "ExitPlanMode", json!({ "plan": "# First plan\nbody" }))])),
            user(json!([tool_result("p1", json!("User rejected"), true)]), json!({})),
            a(json!([tool_use("p2", "ExitPlanMode", json!({ "plan": "# Second plan" }))])),
            a(json!([tool_use("w1", "Write", json!({ "file_path": "C:/Users/me/.claude/plans/next.md", "content": "x" }))])),
        ],
        &mut tools,
    );
    assert_eq!(t.plan_paths(), vec!["C:/Users/me/.claude/plans/next.md".to_string()]);
    let read_plan = |file: &str| if file.ends_with("next.md") { Some("# Draft plan\n...".to_string()) } else { None };
    let v = view(&t, &[], &tools, &read_plan, 400);
    let got: Vec<(Value, Value, Value)> = v["plans"].as_array().unwrap().iter().map(|p| (p["kind"].clone(), p["title"].clone(), p["status"].clone())).collect();
    assert_eq!(
        got,
        vec![
            (json!("plan"), json!("First plan"), json!("Not approved")),
            (json!("plan"), json!("Second plan"), json!("Awaiting approval")),
            (json!("draft"), json!("Draft plan"), json!("Draft")),
        ]
    );
}

#[test]
fn collects_each_distinct_sql_block_once_labelled_with_its_agent() {
    let mut tools = Tools::default();
    let main = fed(
        &[
            a(json!([{ "type": "text", "text": "Run:\n```sql\nSELECT 1;\n```" }])),
            a(json!([{ "type": "text", "text": "Again:\n```sql\nSELECT 1;\n```" }, tool_use("a1", "Agent", json!({ "subagent_type": "bantu-db", "description": "schema" }))])),
        ],
        &mut tools,
    );
    let sub = fed(&[a(json!([{ "type": "text", "text": "```SQL\nSHOW TABLES;\n```" }]))], &mut tools);
    let v = view(&main, &[(Some("a1".into()), &sub)], &tools, &no_plans, 400);
    let got: Vec<(Value, Value)> = v["sql"].as_array().unwrap().iter().map(|s| (s["agent"].clone(), s["sql"].clone())).collect();
    assert_eq!(got, vec![(json!("Main agent"), json!("SELECT 1;")), (json!("bantu-db · schema"), json!("SHOW TABLES;"))]);
}

#[test]
fn limit_keeps_the_newest_items_and_reports_the_cut() {
    let mut tools = Tools::default();
    let t = fed(&(1..=5).map(|n| u(&format!("p{n}"))).collect::<Vec<_>>(), &mut tools);
    let v = view(&t, &[], &tools, &no_plans, 2);
    assert_eq!(v["items"].as_array().unwrap().iter().map(|i| i["text"].clone()).collect::<Vec<_>>(), vec![json!("p4"), json!("p5")]);
    assert_eq!(v["truncated"], json!(true));
    // slice(-0) keeps everything, as in JS.
    assert_eq!(view(&t, &[], &tools, &no_plans, 0)["items"].as_array().unwrap().len(), 5);
}

#[test]
fn the_live_interpreter_applies_the_same_prompt_rule() {
    let run = |rec: Value| interpret(&mut new_session_state(), "main", &rec, &classify);
    assert!(run(user(json!("caveat"), json!({ "isMeta": true }))).is_empty());
    assert!(run(u("<command-name>/clear</command-name>")).is_empty());
    assert_eq!(run(u("fix it"))[0]["prompt"], json!(true));
    assert_eq!(run(u("line one\nline two"))[0]["text"], json!("line one\nline two"));
    assert_eq!(run(u("[Request interrupted by user]"))[0]["detail"], json!("Interrupted"));
    assert_eq!(run(user(json!([tool_result("x", json!("bad"), true)]), json!({ "isMeta": true })))[0]["state"], json!("error"));
}

#[test]
fn a_message_to_a_teammate_carries_whom_it_is_for_and_what_it_says() {
    let run = |input: Value| interpret(&mut new_session_state(), "a1", &a(json!([tool_use("m1", "SendMessage", input)])), &classify)[0].clone();
    assert_eq!(run(json!({ "to": "bantu-db", "message": "need the   column list" }))["msg"], json!({ "to": "bantu-db", "text": "need the column list" }));
    assert_eq!(run(json!({ "to": "main", "message": { "type": "x" }, "summary": "status" }))["msg"], json!({ "to": "main", "text": "status" }));
    assert!(run(json!({ "message": "no receiver" })).get("msg").is_none());
    let bash = interpret(&mut new_session_state(), "a1", &a(json!([tool_use("b1", "Bash", json!({ "command": "ls" }))])), &classify);
    assert!(bash[0].get("msg").is_none());
}
