// The transcript module through its interface: JSONL bytes in, the activity pane's payload out. Port
// of test/transcript.test.js.
use cdt_logic::classify::Class;
use cdt_logic::interpret::{interpret, new_session_state};
use cdt_logic::transcript::{feed, new_transcript, view, Tools, Transcript};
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
