// Record facts (record_facts): title, cwd, entrypoint / source, the typed prompt and a subagent spawn,
// read from raw JSONL text (string probes) and from parsed records. Port of test/record-facts.test.js.
// Samples are built with serde_json, so Windows paths carry escaped backslashes exactly as Claude writes them.
use dt_logic::classify::Class;
use dt_logic::interpret::{interpret, new_session_state, view_of, STATE_MAX};
use dt_logic::record_facts as f;
use dt_logic::record_facts::Titles;
use serde_json::{json, Value};

fn line(o: &Value) -> String {
    format!("{}\n", serde_json::to_string(o).unwrap())
}
const WIN: &str = "C:\\Users\\bantu\\Downloads\\My Agent Centre";
const UNC: &str = "\\\\BantuNAS\\IT\\share";
fn user_rec(content: Value, extra: Value) -> Value {
    let mut o = json!({ "type": "user", "cwd": WIN, "entrypoint": "claude-vscode", "message": { "role": "user", "content": content } });
    if let Value::Object(e) = extra {
        for (k, v) in e {
            o[k] = v;
        }
    }
    o
}
fn u(content: &str) -> Value {
    user_rec(json!(content), json!({}))
}
fn tool_use(name: &str, input: Value, id: &str) -> Value {
    json!({ "type": "tool_use", "id": id, "name": name, "input": input })
}
fn classify(tool: &str, _: &Value) -> Class {
    Class { state: "running".into(), detail: tool.into() }
}
fn titles(ai: Option<&str>, custom: Option<&str>) -> Titles {
    Titles { ai_title: ai.map(String::from), custom_title: custom.map(String::from) }
}

// ───── Constants ────────────────────────────────────────────────────
#[test]
fn prompt_cut_lengths_keep_their_values() {
    assert_eq!(f::AGENT_PROMPT_MAX, 4000);
    assert_eq!(f::PANE_PROMPT_MAX, 6000);
    assert_eq!(f::FIRST_PROMPT_MAX, 200);
    assert_eq!(f::SPAWN_TOOLS, ["Agent", "Task"]);
}

#[test]
fn cut_keeps_short_text_and_marks_a_cut_one() {
    assert_eq!(f::cut("abc", 3), "abc");
    assert_eq!(f::cut("abcd", 3), "abc\n…");
    assert_eq!(f::cut_value(None, 3), "");
    assert_eq!(f::cut_value(Some(&Value::Null), 3), "");
}
// ─────────────────────────────────────────────────────────

// ───── Titles ────────────────────────────────────────────────────
#[test]
fn titles_in_the_first_ai_title_sticks_and_a_later_rename_wins() {
    let text = line(&json!({ "type": "ai-title", "aiTitle": "First", "sessionId": "s" }))
        + &line(&u("hi"))
        + &line(&json!({ "type": "custom-title", "customTitle": "Mine", "sessionId": "s" }))
        + &line(&json!({ "type": "ai-title", "aiTitle": "Second", "sessionId": "s" }))
        + &line(&json!({ "type": "custom-title", "customTitle": "Mine again", "sessionId": "s" }));
    assert_eq!(f::titles_in(&text, Titles::default()), titles(Some("First"), Some("Mine again")));
    // A head's AI name is kept when the tail is read into it.
    let head = f::titles_in(&line(&json!({ "type": "ai-title", "aiTitle": "Head" })), Titles::default());
    assert_eq!(f::titles_in(&line(&json!({ "type": "ai-title", "aiTitle": "Tail" })), head), titles(Some("Head"), None));
}

#[test]
fn titles_in_decodes_escapes_and_merges_into() {
    let text = line(&json!({ "type": "ai-title", "aiTitle": "Fix \"quoted\" C:\\path — ✓" }));
    assert_eq!(f::titles_in(&text, Titles::default()), titles(Some("Fix \"quoted\" C:\\path — ✓"), None));
    let into = f::titles_in(&line(&json!({ "type": "custom-title", "customTitle": "Head" })), Titles::default());
    assert_eq!(f::titles_in(&line(&json!({ "type": "ai-title", "aiTitle": "Tail" })), into), titles(Some("Tail"), Some("Head")));
    assert_eq!(f::titles_in("", titles(Some("kept"), None)), titles(Some("kept"), None));
    assert_eq!(f::titles_in(&line(&json!({ "type": "ai-title", "aiTitle": "T" })), Titles::default()).to_value(), json!({ "aiTitle": "T", "customTitle": null }));
}

#[test]
fn titles_in_garbage_partial_and_nested_find_nothing() {
    assert_eq!(f::titles_in("not json {{{ \"type\":\"ai-title\"", Titles::default()), Titles::default());
    assert_eq!(f::titles_in("{\"type\":\"ai-title\",\"aiTitle\":\"cut off", Titles::default()), Titles::default());
    // A title quoted inside a prompt is escaped JSON, not a record.
    assert_eq!(f::titles_in(&line(&u("{\"type\":\"ai-title\",\"aiTitle\":\"fake\"}")), Titles::default()), Titles::default());
}

#[test]
fn title_of_records() {
    assert_eq!(f::title_of(&json!({ "type": "ai-title", "aiTitle": "A" })), Some(("aiTitle", "A".to_string())));
    assert_eq!(f::title_of(&json!({ "type": "custom-title", "customTitle": "C" })), Some(("customTitle", "C".to_string())));
    assert_eq!(f::title_of(&json!({ "type": "ai-title", "aiTitle": "" })), None);
    assert_eq!(f::title_of(&json!({ "type": "custom-title" })), None);
    assert_eq!(f::title_of(&json!({ "type": "ai-title", "customTitle": "wrong key" })), None);
    assert_eq!(f::title_of(&u("hi")), None);
    assert_eq!(f::title_of(&Value::Null), None);
    assert_eq!(f::title_of_value(&json!({ "type": "ai-title", "aiTitle": "A" })), json!({ "key": "aiTitle", "text": "A" }));
}
// ─────────────────────────────────────────────────────────

// ───── cwd ────────────────────────────────────────────────────
#[test]
fn cwd_in_windows_paths_first_by_default_last_on_request() {
    let text = line(&u("a")) + &line(&user_rec(json!("b"), json!({ "cwd": UNC }))) + &line(&json!({ "type": "assistant", "cwd": "D:\\other", "message": { "content": [] } }));
    assert!(text.contains("C:\\\\Users\\\\bantu"), "the raw text carries escaped backslashes");
    assert_eq!(f::cwd_in(&text, false, false).as_deref(), Some(WIN));
    assert_eq!(f::cwd_in(&text, true, false).as_deref(), Some("D:\\other"));
    assert_eq!(f::cwd_in(&line(&json!({ "cwd": UNC })), false, false).as_deref(), Some(UNC));
    assert_eq!(f::cwd_in(&text, false, false).as_deref(), Some(WIN));
    assert_eq!(f::cwd_in(&text, true, false).as_deref(), Some("D:\\other"));
}

#[test]
fn cwd_in_posix_escaped_quote_empty() {
    assert_eq!(f::cwd_in(&line(&json!({ "cwd": "/home/me/repo" })), false, false).as_deref(), Some("/home/me/repo"));
    assert_eq!(f::cwd_in(&line(&json!({ "cwd": "C:\\a \"b\"" })), false, false).as_deref(), Some("C:\\a \"b\""));
    assert_eq!(f::cwd_in(&line(&json!({ "cwd": "" })), false, false).as_deref(), Some(""));
}

#[test]
fn cwd_in_none_partial_or_undecodable() {
    assert_eq!(f::cwd_in("", false, false), None);
    assert_eq!(f::cwd_in("garbage", false, false), None);
    assert_eq!(f::cwd_in("{\"type\":\"user\",\"cwd\":\"C:\\\\Users\\\\ba", false, false), None);
    let bad = "{\"cwd\":\"C:\\q\"}"; // \q is no JSON escape
    assert_eq!(f::cwd_in(bad, false, false).as_deref(), Some("C:\\q"));
    assert_eq!(f::cwd_in(bad, false, true), None);
    assert_eq!(f::cwd_in(&line(&json!({ "cwd": WIN })), false, true).as_deref(), Some(WIN));
}

#[test]
fn cwd_of_as_written() {
    assert_eq!(f::cwd_of(&u("x")).as_deref(), Some(WIN));
    assert_eq!(f::cwd_of(&json!({ "type": "ai-title" })), None);
    assert_eq!(f::cwd_of(&json!({ "cwd": "" })), None);
    assert_eq!(f::cwd_of(&Value::Null), None);
}
// ─────────────────────────────────────────────────────────

// ───── Entrypoint / source ────────────────────────────────────────────────────
#[test]
fn entrypoint_in_and_of() {
    let text = line(&json!({ "type": "ai-title", "aiTitle": "t" })) + &line(&u("a")) + &line(&user_rec(json!("b"), json!({ "entrypoint": "sdk-ts" })));
    assert_eq!(f::entrypoint_in(&text).as_deref(), Some("claude-vscode"));
    assert_eq!(f::entrypoint_in(&line(&json!({ "type": "ai-title", "aiTitle": "t" }))), None);
    assert_eq!(f::entrypoint_in("{\"entrypoint\":\""), None);
    assert_eq!(f::entrypoint_of(&user_rec(json!("a"), json!({ "entrypoint": "cli" }))).as_deref(), Some("cli"));
    assert_eq!(f::entrypoint_of(&json!({})), None);
}

#[test]
fn source_of_entrypoints() {
    assert_eq!(f::source_of(Some("claude-vscode")), "vscode");
    assert_eq!(f::source_of(Some("cli")), "cli");
    assert_eq!(f::source_of(None), "cli");
    assert_eq!(f::source_of(Some("")), "cli");
    assert_eq!(f::source_of(Some("sdk-ts")), "sdk");
    assert_eq!(f::source_of(Some("sdk-py")), "sdk");
}
// ─────────────────────────────────────────────────────────

// ───── Prompts ────────────────────────────────────────────────────
#[test]
fn prompt_of_typed_text_only() {
    assert_eq!(f::prompt_of(&u("  hello  ")).as_deref(), Some("hello"));
    assert_eq!(
        f::prompt_of(&user_rec(json!([{ "type": "text", "text": "a" }, { "type": "image" }, { "type": "text", "text": "b" }]), json!({}))).as_deref(),
        Some("a  b")
    );
    assert_eq!(f::prompt_of(&user_rec(json!("meta"), json!({ "isMeta": true }))), None);
    assert_eq!(f::prompt_of(&user_rec(json!([{ "type": "tool_result", "tool_use_id": "x", "content": "ok" }]), json!({}))), None);
    assert_eq!(f::prompt_of(&u("<command-name>/clear</command-name>")), None);
    assert_eq!(f::prompt_of(&u("   ")), None);
    assert_eq!(f::prompt_of(&json!({ "type": "assistant", "message": { "content": "x" } })), None);
    assert_eq!(f::tool_results_of(&user_rec(json!([{ "type": "tool_result", "tool_use_id": "x" }, { "type": "text", "text": "y" }]), json!({}))).len(), 1);
}

#[test]
fn first_prompt_in_head() {
    let head = line(&json!({ "type": "ai-title", "aiTitle": "t" }))
        + "garbage line {{{\n"
        + &line(&user_rec(json!("meta"), json!({ "isMeta": true })))
        + &line(&user_rec(json!([{ "type": "tool_result", "tool_use_id": "x", "content": "ok" }]), json!({})))
        + &line(&u("  Fix the\n\n   login   bug  "))
        + &line(&u("second"));
    assert_eq!(f::first_prompt_in(&head).as_deref(), Some("Fix the login bug"));
    assert_eq!(f::first_prompt_in(&line(&u(&"x".repeat(500)))), Some("x".repeat(200)));
    assert_eq!(f::first_prompt_in(&serde_json::to_string(&u("no newline yet")).unwrap()), None);
    assert_eq!(f::first_prompt_in(""), None);
    assert_eq!(f::first_prompt_in("{\"type\":\"user\",\"message\":{\"content\":\"cut\n"), None);
}

#[test]
fn a_head_without_a_typed_prompt_is_named_after_its_first_command() {
    let bare = "<command-message>agent-skills:interview-me</command-message>\n<command-name>/agent-skills:interview-me</command-name>\n<command-args></command-args>";
    let head = line(&user_rec(json!("<local-command-caveat>Caveat</local-command-caveat>"), json!({ "isMeta": true })))
        + &line(&u("<command-name>/advisor</command-name>\n            <command-message>advisor</command-message>\n            <command-args>opus</command-args>"))
        + &line(&u(bare))
        + &line(&user_rec(json!("skill body"), json!({ "isMeta": true })))
        + &line(&user_rec(json!([{ "type": "tool_result", "tool_use_id": "x", "content": "answer" }]), json!({})))
        + &line(&u("<command-name>/clear</command-name>"));
    assert_eq!(f::first_label_in(&head), Some(("/advisor opus".to_string(), true)));
    assert_eq!(f::first_prompt_in(&head).as_deref(), Some("/advisor opus"));
    // A prompt typed after the command still names the session.
    let typed = head + &line(&u("fix login"));
    assert_eq!(f::first_label_in(&typed), Some(("fix login".to_string(), false)));
}

#[test]
fn a_skill_command_sent_with_a_request_is_named_after_the_request() {
    let skill = "<command-message>agent-skills:interview-me</command-message>\n<command-name>/agent-skills:interview-me</command-name>\n<command-args>Issues /\n  Before Changes\n\nAttached files:\n- C:\\a\\b.png (image/png, 2.0 KB)</command-args>";
    assert_eq!(f::first_request_of(&u(skill)).as_deref(), Some("Issues / Before Changes"));
    let head = line(&u(skill)) + &line(&u("3"));
    assert_eq!(f::first_label_in(&head), Some(("Issues / Before Changes".to_string(), false)), "a short reply does not replace the request");
    // A local command's args are a setting, not a request; a skill sent bare has none.
    assert_eq!(f::first_request_of(&u("<command-name>/advisor</command-name>\n<command-message>advisor</command-message>\n<command-args>opus</command-args>")), None);
    assert_eq!(f::first_request_of(&u("<command-message>x</command-message>\n<command-name>/x</command-name>\n<command-args>  </command-args>")), None);
    assert_eq!(f::first_request_of(&user_rec(json!("<command-message>x</command-message><command-name>/x</command-name><command-args>a</command-args>"), json!({ "isMeta": true }))), None);
    assert_eq!(f::first_request_of(&u("fix login")), None);
}

#[test]
fn a_first_prompt_drops_the_attached_files_list() {
    assert_eq!(f::first_prompt_of(&u("fix the tab name\n\nAttached files:\n- C:\\a.png (image/png, 2.0 KB)")).as_deref(), Some("fix the tab name"));
    assert_eq!(f::first_prompt_of(&u("\n\nAttached files:\n- C:\\a.png")), None, "a message with only files has no typed text");
}

#[test]
fn sent_command_of_reads_command_records_only() {
    assert_eq!(f::sent_command_of(&u("<command-name>/advisor</command-name>\n<command-args>opus</command-args>")).as_deref(), Some("/advisor opus"));
    assert_eq!(f::sent_command_of(&u("<command-name>context</command-name>")).as_deref(), Some("/context"));
    assert_eq!(f::sent_command_of(&user_rec(json!("<command-name>/x</command-name>"), json!({ "isMeta": true }))), None);
    assert_eq!(f::sent_command_of(&u("<local-command-stdout>done</local-command-stdout>")), None);
    assert_eq!(f::sent_command_of(&u("typed <command-name>/x</command-name>")), None);
    assert_eq!(f::first_prompt_of(&u("<command-name>/x</command-name>")), None);
}

#[test]
fn head_prompt_of_first_line() {
    assert_eq!(f::head_prompt_of(&(line(&u("Do the task")) + &line(&u("later")))), "Do the task");
    assert_eq!(f::head_prompt_of(&line(&u(&"y".repeat(5000)))), "y".repeat(4000) + "\n…");
    assert_eq!(f::head_prompt_of(&serde_json::to_string(&u("no newline")).unwrap()), "");
    assert_eq!(f::head_prompt_of(&("\n".to_string() + &line(&u("second line only")))), "");
    assert_eq!(f::head_prompt_of("garbage\n"), "");
    assert_eq!(f::head_prompt_of("null\n"), "");
    assert_eq!(f::head_prompt_of(&line(&json!({ "type": "assistant", "message": { "content": [] } }))), "");
    assert_eq!(f::head_prompt_of(""), "");
}
// ─────────────────────────────────────────────────────────

// ───── Subagent spawn ────────────────────────────────────────────────────
#[test]
fn spawn_of_agent_and_task_calls() {
    let input = json!({ "subagent_type": "Explore", "description": "Find it", "prompt": "Look for X" });
    let want = json!({ "agentType": "Explore", "label": "Find it", "prompt": "Look for X" });
    assert_eq!(f::spawn_of(&tool_use("Agent", input.clone(), "tu1")), Some(want.clone()));
    assert_eq!(f::spawn_of(&tool_use("Task", input, "tu1")), Some(want));
    assert_eq!(f::spawn_of(&tool_use("Task", json!({ "name": "helper" }), "tu1")), Some(json!({ "agentType": "general-purpose", "label": "helper", "prompt": "" })));
    assert_eq!(f::spawn_of(&json!({ "type": "tool_use", "id": "x", "name": "Agent" })), Some(json!({ "agentType": "general-purpose", "label": "", "prompt": "" })));
    assert_eq!(f::spawn_of(&tool_use("Agent", json!({ "prompt": 42 }), "tu1")).unwrap()["prompt"], json!(""));
    assert_eq!(f::spawn_of(&tool_use("Bash", json!({ "command": "ls" }), "tu1")), None);
    assert_eq!(f::spawn_of(&json!({ "type": "text", "name": "Agent", "text": "x" })), None);
    assert_eq!(f::spawn_of(&Value::Null), None);
    assert!(f::is_spawn_tool("Agent") && f::is_spawn_tool("Task") && !f::is_spawn_tool("SendMessage"));
}

#[test]
fn spawn_prompt_cuts_4000_on_the_spawn_6000_in_the_pane() {
    let prompt = "p".repeat(7000);
    assert_eq!(f::spawn_of(&tool_use("Agent", json!({ "prompt": prompt }), "tu1")).unwrap()["prompt"], json!("p".repeat(4000) + "\n…"));
    assert_eq!(f::pane_prompt_of(&json!({ "prompt": prompt })), "p".repeat(6000) + "\n…");
    assert_eq!(f::pane_prompt_of(&json!({})), "");
    assert_eq!(f::pane_prompt_of(&Value::Null), "");
    for name in ["Agent", "Task"] {
        let mut sess = new_session_state();
        let id = format!("id-{name}");
        interpret(&mut sess, "main", &json!({ "type": "assistant", "message": { "content": [tool_use(name, json!({ "subagent_type": "qa", "prompt": prompt }), &id)] } }), &classify);
        assert_eq!(sess.spawns.get(&id).unwrap()["prompt"].as_str().unwrap().chars().count(), 4000 + 2);
        let v = view_of(name, &json!({ "subagent_type": "qa", "description": "d", "prompt": prompt }));
        assert_eq!(v["title"], json!("qa · d"));
        assert_eq!(v["text"].as_str().unwrap().chars().count(), 6000 + 2);
    }
}

#[test]
fn interpret_a_typed_prompt_rides_on_its_event_cut_to_4000() {
    let out = interpret(&mut new_session_state(), "a1", &u(&"q".repeat(4500)), &classify);
    assert_eq!(out[0]["prompt"], json!(true));
    assert_eq!(out[0]["text"], json!("q".repeat(4000) + "\n…"));
}
// ─────────────────────────────────────────────────────────

// ───── Background tasks ────────────────────────────────────────────────────
const AGENT_LAUNCH: &str = "Async agent launched successfully. (This tool result is internal metadata.)\nagentId: a1b8022b1d792c2aa (internal ID - do not mention to user.)";
const BASH_LAUNCH: &str = "Command running in background with ID: bb5z7xg0p. Output is being written to: C:\\Temp\\x.output";
const RESUME: &str = r#"{"success":true,"message":"Resuming agent bantu-flutter","resumedAgentId":"a33d72c3e645336ba","pin":{"id":"a33d72c3e645336ba","name":"bantu-flutter"}}"#;
const FLOW_LAUNCH: &str = "Workflow launched in background. Task ID: wegjzox2n\nSummary: audit";
fn note(id: &str, status: &str) -> String {
    format!("<task-notification>\n<task-id>{id}</task-id>\n<output-file>C:/Temp/{id}.output</output-file>\n<status>{status}</status>\n<summary>done</summary>\n</task-notification>")
}

#[test]
fn background_id_of_each_launch() {
    assert_eq!(f::background_id_of(AGENT_LAUNCH).as_deref(), Some("a1b8022b1d792c2aa"));
    assert_eq!(f::background_id_of(BASH_LAUNCH).as_deref(), Some("bb5z7xg0p"));
    assert_eq!(f::background_id_of(FLOW_LAUNCH).as_deref(), Some("wegjzox2n"));
    assert_eq!(f::background_id_of(RESUME).as_deref(), Some("a33d72c3e645336ba"));
    assert_eq!(f::background_id_of(r#"{"success":true,"message":"Message queued for delivery to bantu-qa","pin":{"id":"a1"}}"#), None, "still running, not started again");
    assert_eq!(f::background_id_of(r#"the log says "resumedAgentId":"a1""#), None);
    assert_eq!(f::background_id_of("Agent finished. agentId: abc"), None);
    assert_eq!(f::background_id_of(""), None);
}

#[test]
fn stopped_task_id_of_a_task_stop_result() {
    let stop = r#"{"message":"Successfully stopped task: b5tn0oqok (cd \"C:/x\" && dotnet run)","task_id":"b5tn0oqok","task_type":"local_bash"}"#;
    assert_eq!(f::stopped_task_id_of(stop).as_deref(), Some("b5tn0oqok"));
    assert_eq!(f::stopped_task_id_of(r#"{"message":"Successfully stopped task: a18f733ca4da2285e (Find)"}"#).as_deref(), Some("a18f733ca4da2285e"));
    assert_eq!(f::stopped_task_id_of(r#"the log says {"message":"Successfully stopped task: x"}"#), None);
    assert_eq!(f::stopped_task_id_of(BASH_LAUNCH), None);
    assert_eq!(f::stopped_task_id_of(""), None);
}

#[test]
fn interpret_ends_a_background_task_on_its_task_stop_result() {
    let mut sess = new_session_state();
    let result = |id: &str, content: &str| json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": content }] } });
    interpret(&mut sess, "main", &result("t1", BASH_LAUNCH), &classify);
    assert_eq!(sess.bg.len(), 1);
    interpret(&mut sess, "main", &result("k1", r#"{"message":"Successfully stopped task: bb5z7xg0p (x)","task_id":"bb5z7xg0p"}"#), &classify);
    assert_eq!(sess.bg.len(), 0);
}

#[test]
fn task_notification_id_of_reports() {
    assert_eq!(f::task_notification_id_of(&note("a1b8022b1d792c2aa", "completed")).as_deref(), Some("a1b8022b1d792c2aa"));
    assert_eq!(f::task_notification_id_of(&note("bb5z7xg0p", "killed")).as_deref(), Some("bb5z7xg0p"));
    assert_eq!(f::task_notification_id_of("please read <task-id>x</task-id>"), None);
    assert_eq!(f::task_notification_id_of(""), None);
}

const STOPPED_TWO: &str = "<task-notification>\n<task-id>a1b8022b1d792c2aa</task-id>\n<task-id>bb5z7xg0p</task-id>\n<status>stopped</status>\n<summary>2 background tasks didn't finish before the previous session ended</summary>\n</task-notification>";

#[test]
fn task_notification_ids_of_names_every_task() {
    assert_eq!(f::task_notification_ids_of(STOPPED_TWO), vec!["a1b8022b1d792c2aa", "bb5z7xg0p"]);
    assert_eq!(f::task_notification_ids_of(&note("bb5z7xg0p", "completed")), vec!["bb5z7xg0p"]);
    let quoting = format!("{}\n<result>it wrote <task-id>zzz</task-id></result>", note("a1", "completed"));
    assert_eq!(f::task_notification_ids_of(&quoting), vec!["a1"], "ids in the report are not its own");
    assert!(f::task_notification_ids_of("please read <task-id>x</task-id>").is_empty());
}

#[test]
fn interpret_counts_a_resumed_agent_and_ends_every_task_a_notification_names() {
    let mut sess = new_session_state();
    let result = |id: &str, content: &str| json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": content }] } });
    interpret(&mut sess, "main", &result("t1", RESUME), &classify);
    assert_eq!(sess.bg.len(), 1);
    interpret(&mut sess, "main", &u(&note("a33d72c3e645336ba", "completed")), &classify);
    assert_eq!(sess.bg.len(), 0);
    interpret(&mut sess, "main", &result("t2", AGENT_LAUNCH), &classify);
    interpret(&mut sess, "main", &result("t3", BASH_LAUNCH), &classify);
    assert_eq!(sess.bg.len(), 2);
    interpret(&mut sess, "main", &u(STOPPED_TWO), &classify);
    assert_eq!(sess.bg.len(), 0);
}

#[test]
fn interpret_a_main_turn_end_carries_background_tasks_still_running() {
    let mut sess = new_session_state();
    let result = |id: &str, content: Value| json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": content }] } });
    let end = |sess: &mut dt_logic::interpret::SessionState, text: &str| {
        interpret(sess, "main", &json!({ "type": "assistant", "message": { "stop_reason": "end_turn", "content": [{ "type": "text", "text": text }] } }), &classify)[0].clone()
    };
    interpret(
        &mut sess,
        "main",
        &json!({ "type": "assistant", "message": { "content": [tool_use("Agent", json!({ "prompt": "a", "run_in_background": true }), "t1"), tool_use("Bash", json!({ "command": "x" }), "t2")] } }),
        &classify,
    );
    interpret(&mut sess, "main", &result("t1", json!([{ "type": "text", "text": AGENT_LAUNCH }])), &classify);
    interpret(&mut sess, "main", &result("t2", json!(BASH_LAUNCH)), &classify);
    assert_eq!(end(&mut sess, "Waiting on two.")["pending"], json!(2));
    interpret(&mut sess, "main", &u(&note("a1b8022b1d792c2aa", "completed")), &classify);
    assert_eq!(end(&mut sess, "One left.")["pending"], json!(1));
    interpret(&mut sess, "main", &u(&note("bb5z7xg0p", "failed")), &classify);
    let last = end(&mut sess, "All done.");
    assert_eq!(last["state"], json!("done"));
    assert_eq!(last["pending"], json!(0));
}

#[test]
fn interpret_a_subagent_neither_counts_background_tasks_nor_carries_pending() {
    let mut sess = new_session_state();
    interpret(&mut sess, "a1", &json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": BASH_LAUNCH }] } }), &classify);
    assert_eq!(sess.bg.len(), 0);
    let ch = interpret(&mut sess, "a1", &json!({ "type": "assistant", "message": { "stop_reason": "end_turn", "content": [{ "type": "text", "text": "ok" }] } }), &classify);
    assert!(ch[0].get("pending").is_none());
}

#[test]
fn interpret_a_task_notification_queued_mid_turn_as_an_attachment_ends_its_task() {
    let mut sess = new_session_state();
    interpret(&mut sess, "main", &json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1", "content": FLOW_LAUNCH }] } }), &classify);
    assert_eq!(sess.bg.len(), 1);
    let out = interpret(&mut sess, "main", &json!({ "type": "attachment", "attachment": { "type": "queued_command", "prompt": note("wegjzox2n", "completed") } }), &classify);
    assert!(out.is_empty());
    assert_eq!(sess.bg.len(), 0);
}
// ─────────────────────────────────────────────────────────

// ───── From test/watcher.test.js ────────────────────────────────────────────────────
#[test]
fn session_state_stays_bounded() {
    let mut sess = new_session_state();
    let use_ = |id: &str, name: &str, input: Value| json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": name, "input": input }] } });
    let result = |id: &str| json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": "ok" }] } });
    interpret(&mut sess, "main", &use_("a", "Bash", json!({ "command": "ls" })), &classify);
    assert_eq!(sess.tools.len(), 1);
    assert_eq!(sess.owner.len(), 0, "only Agent calls record an owner");
    interpret(&mut sess, "main", &result("a"), &classify);
    assert_eq!(sess.tools.len(), 0, "a result removes its call");
    interpret(&mut sess, "main", &use_("ag", "Agent", json!({ "subagent_type": "Explore", "prompt": "look" })), &classify);
    assert_eq!(sess.owner.get("ag").map(String::as_str), Some("main"));
    assert!(sess.spawns.get("ag").is_some());
    for i in 0..STATE_MAX + 50 {
        interpret(&mut sess, "main", &use_(&format!("u{i}"), "Bash", json!({ "command": "ls" })), &classify);
    }
    assert_eq!(sess.tools.len(), STATE_MAX);
    assert!(!sess.tools.contains_key("u0"), "oldest dropped first");
    assert!(sess.tools.contains_key(&format!("u{}", STATE_MAX + 49)));
}
// ─────────────────────────────────────────────────────────

// ───── From test/approvals.test.js (sigOf) ────────────────────────────────────────────────────
#[test]
fn sig_of_is_the_name_and_the_sorted_input() {
    use dt_logic::interpret::sig_of;
    assert_eq!(sig_of("Bash", &json!({ "command": "ls" })), "Bash|{\"command\":\"ls\"}");
    assert_eq!(sig_of("Edit", &json!({ "b": 1, "a": [true, null, { "z": 1.5, "y": "q" }] })), "Edit|{\"a\":[true,null,{\"y\":\"q\",\"z\":1.5}],\"b\":1}");
    assert_eq!(sig_of("X", &Value::Null), "X|{}");
    assert_eq!(sig_of("Edit", &json!({ "file_path": "x" })), sig_of("Edit", &serde_json::from_str("{\"file_path\":\"x\"}").unwrap()));
}
// ─────────────────────────────────────────────────────────
