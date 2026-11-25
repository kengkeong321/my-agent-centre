//! test/watcher.test.js: the watcher's history: transcripts older than the lookback window are listed
//! as dormant sessions, promoted to live when they change or are opened, cached in the history index,
//! and parked again when a live one goes quiet.
use super::*;
use dt_core::Recorder;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

const PROJECT: &str = "C--work-demo";
const CWD: &str = "C:\\work\\demo";
const HOUR: f64 = 3600e3;

fn classifier() -> Classifier {
    dt_logic::classify::make_classifier(&json!({ "stateRules": [{ "match": { "tool": "Bash" }, "state": "running" }], "fallbackState": "reading" }))
}

/// A current-thread loop with a LocalSet, as the watcher thread runs.
fn run<F: Future<Output = ()>>(f: F) {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    tokio::task::LocalSet::new().block_on(&rt, f);
}

/// Waits for something the watcher does on its own timers. A fixed sleep loses that race on a loaded
/// machine; on a timeout this just returns, and the assert after it reports the miss.
async fn until(cond: impl Fn() -> bool) {
    let end = std::time::Instant::now() + Duration::from_secs(10);
    while !cond() && std::time::Instant::now() < end {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

static N: AtomicUsize = AtomicUsize::new(0);
fn uuid() -> String {
    format!("00000000-0000-4000-8000-{:012}", N.fetch_add(1, Ordering::SeqCst) + 1)
}
fn iso(ms: f64) -> String {
    chrono::DateTime::from_timestamp_millis(ms as i64).unwrap().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()
}
fn line(o: Value) -> String {
    format!("{o}\n")
}
fn user_line(text: &str, ms: f64) -> String {
    line(json!({ "type": "user", "cwd": CWD, "entrypoint": "cli", "timestamp": iso(ms), "message": { "role": "user", "content": text } }))
}
fn bash_line(id: &str, ms: f64) -> String {
    line(json!({ "type": "assistant", "cwd": CWD, "timestamp": iso(ms), "message": { "model": "claude-opus-5-5", "content": [{ "type": "tool_use", "id": id, "name": "Bash", "input": { "command": "ls" } }] } }))
}
fn title_line(t: &str) -> String {
    line(json!({ "type": "ai-title", "aiTitle": t }))
}
fn custom_line(t: &str) -> String {
    line(json!({ "type": "custom-title", "customTitle": t }))
}

fn temp_root() -> (tempfile::TempDir, String) {
    let d = tempfile::tempdir().unwrap();
    let root = node::realpath(&d.path().to_string_lossy()).unwrap();
    std::fs::create_dir(node::join(&[&root, PROJECT])).unwrap();
    (d, root)
}

fn set_age(file: &str, age_ms: f64) {
    let t = std::time::SystemTime::now() - Duration::from_millis(age_ms as u64);
    std::fs::File::options().write(true).open(file).unwrap().set_modified(t).unwrap();
}

/// A main transcript whose mtime is `age_ms` in the past.
fn write_session(root: &str, body: &str, age_ms: f64) -> (String, String) {
    let id = uuid();
    let file = node::join(&[root, PROJECT, &format!("{id}.jsonl")]);
    std::fs::write(&file, body).unwrap();
    set_age(&file, age_ms);
    (id, file)
}

fn append(file: &str, s: &str) {
    use std::io::Write;
    std::fs::OpenOptions::new().append(true).open(file).unwrap().write_all(s.as_bytes()).unwrap();
}

fn make_watcher(root: &str, watcher: Value, index_file: Option<PathBuf>) -> (Rc<Core>, Arc<Recorder>) {
    let mut w = json!({ "lookbackHours": 12, "sources": ["vscode", "cli", "sdk"] });
    for (k, v) in watcher.as_object().cloned().unwrap_or_default() {
        w[k] = v;
    }
    let rec = Recorder::new();
    let core = Core::new(json!({ "watcher": w }), classifier(), root, index_file, rec.clone());
    (core, rec)
}

fn events(rec: &Recorder) -> Vec<Value> {
    rec.named("event")
}
fn mtime(file: &str) -> f64 {
    node::mtime_ms(&std::fs::metadata(file).unwrap())
}

#[test]
fn an_old_transcript_is_listed_as_a_dormant_finished_session() {
    run(async {
        let (_d, root) = temp_root();
        let old = node::now_ms() - 48.0 * HOUR;
        // Padding pushes the late custom title past the 256 KB head, so only the tail read finds it.
        let pad = line(json!({ "type": "system", "content": "x".repeat(300_000) }));
        let body = title_line("Early title") + &user_line("fix the\nlogin page", old) + &bash_line("t1", old) + &pad + &custom_line("Renamed late");
        let (id, file) = write_session(&root, &body, 48.0 * HOUR);
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        w.idle().await;
        let sess: Vec<Value> = events(&rec).into_iter().filter(|e| e["kind"] == "session" && e["sessionId"] == id.as_str()).collect();
        assert_eq!(sess.len(), 1);
        let ev = &sess[0];
        assert_eq!(ev["dormant"], true);
        assert_eq!(ev["replay"], true);
        assert_eq!(ev["state"], "idle");
        assert_eq!(ev["source"], "cli");
        assert_eq!(ev["projectKey"], PROJECT);
        assert_eq!(ev["project"], CWD);
        assert_eq!(ev["title"], "Renamed late");
        assert_eq!(ev["firstPrompt"], "fix the login page");
        assert_eq!(ev["ts"].as_f64().unwrap().round(), mtime(&file).round());
        assert!(!events(&rec).iter().any(|e| e["kind"] == "agent"), "no agent events: nothing was tailed");
        assert_eq!(w.live_count(), 0, "dormant files are not polled");
        assert!(w.has_dormant(&file));
        w.stop();
    });
}

#[test]
fn history_all_false_keeps_the_old_behaviour() {
    run(async {
        let (_d, root) = temp_root();
        write_session(&root, &user_line("hello", node::now_ms() - 48.0 * HOUR), 48.0 * HOUR);
        let (w, rec) = make_watcher(&root, json!({ "historyAll": false }), None);
        w.scan().await;
        w.idle().await;
        assert_eq!(events(&rec).len(), 0);
        assert_eq!(w.dormant_count(), 0);
        w.stop();
    });
}

#[test]
fn a_dormant_transcript_that_changes_is_promoted_to_live() {
    run(async {
        let (_d, root) = temp_root();
        let old = node::now_ms() - 48.0 * HOUR;
        let (id, file) = write_session(&root, &user_line("hello", old), 48.0 * HOUR);
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        w.idle().await;
        append(&file, &bash_line("t2", node::now_ms()));
        w.scan().await;
        assert!(w.has_live(&file), "promoted file is tailed");
        assert!(!w.has_dormant(&file));
        assert!(events(&rec).iter().any(|e| e["kind"] == "agent" && e["sessionId"] == id.as_str() && e["tool"] == "Bash"));
        w.stop();
    });
}

#[test]
fn opening_a_dormant_session_promotes_it_and_its_whole_transcript_is_readable() {
    run(async {
        let (_d, root) = temp_root();
        let old = node::now_ms() - 48.0 * HOUR;
        let (id, file) = write_session(&root, &(user_line("first prompt", old) + &bash_line("t3", old)), 48.0 * HOUR);
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        w.idle().await;
        let v = w.transcript(PROJECT, &id, 400).await;
        assert!(v.get("error").is_none(), "{v}");
        assert!(!v["items"].as_array().unwrap().is_empty(), "transcript items read from offset 0");
        assert!(w.has_live(&file));
        assert!(events(&rec).iter().any(|e| e["kind"] == "agent" && e["sessionId"] == id.as_str()));
        // Shown in the activity pane, so it is not parked again while it stays in the view cache.
        w.scan().await;
        assert!(w.has_live(&file));
        w.stop();
    });
}

#[test]
fn the_history_index_is_reused_and_a_corrupt_index_is_tolerated() {
    run(async {
        let (_d, root) = temp_root();
        let index_file = PathBuf::from(node::join(&[&root, "userdata", "history-index.json"]));
        let old = node::now_ms() - 48.0 * HOUR;
        write_session(&root, &(title_line("Cached title") + &user_line("a", old)), 48.0 * HOUR);
        write_session(&root, &(title_line("Another") + &user_line("b", old)), 72.0 * HOUR);

        let (a, _) = make_watcher(&root, json!({}), Some(index_file.clone()));
        a.scan().await;
        a.idle().await;
        assert_eq!(a.stats().head_reads, 2);
        a.stop(); // flushes the debounced write
        assert!(index_file.exists());
        let tmps = std::fs::read_dir(index_file.parent().unwrap()).unwrap().filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().ends_with(".tmp")).count();
        assert_eq!(tmps, 0);

        let (b, brec) = make_watcher(&root, json!({}), Some(index_file.clone()));
        b.scan().await;
        b.idle().await;
        assert_eq!(b.stats().head_reads, 0);
        assert_eq!(b.stats().cache_hits, 2);
        let mut titles: Vec<String> = events(&brec).iter().map(|e| e["title"].as_str().unwrap().to_string()).collect();
        titles.sort();
        assert_eq!(titles, ["Another", "Cached title"]);
        b.stop();

        std::fs::write(&index_file, "{ not json").unwrap();
        let (c, crec) = make_watcher(&root, json!({}), Some(index_file.clone()));
        c.scan().await;
        c.idle().await;
        assert_eq!(c.stats().head_reads, 2);
        assert_eq!(events(&crec).len(), 2);
        c.stop();
    });
}

#[test]
fn a_changed_file_invalidates_its_index_entry() {
    run(async {
        let (_d, root) = temp_root();
        let index_file = PathBuf::from(node::join(&[&root, "history-index.json"]));
        let (_, file) = write_session(&root, &(title_line("Before") + &user_line("a", node::now_ms() - 48.0 * HOUR)), 48.0 * HOUR);
        let (a, _) = make_watcher(&root, json!({}), Some(index_file.clone()));
        a.scan().await;
        a.idle().await;
        a.stop();
        append(&file, &custom_line("After"));
        set_age(&file, 40.0 * HOUR);
        let (b, brec) = make_watcher(&root, json!({}), Some(index_file));
        b.scan().await;
        b.idle().await;
        assert_eq!(b.stats().head_reads, 1);
        assert_eq!(events(&brec)[0]["title"], "After");
        b.stop();
    });
}

#[test]
fn a_live_file_gone_quiet_is_parked_and_resumes_from_its_offset() {
    run(async {
        let (_d, root) = temp_root();
        let now = node::now_ms();
        let (id, file) = write_session(&root, &(user_line("hello", now) + &bash_line("t4", now)), 60e3);
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        assert!(w.has_live(&file), "recent file is live");
        set_age(&file, 48.0 * HOUR);
        w.scan().await;
        assert!(!w.has_live(&file), "pruned from poll()");
        assert!(w.dormant_is_parked(&file), "parked with its read state");
        rec.clear();
        append(&file, &bash_line("t5", node::now_ms()));
        w.scan().await; // mtime moved: promoted back, the new line is read by the kicked poll
        assert!(w.has_live(&file));
        let live = || events(&rec).into_iter().filter(|e| e["kind"] == "agent" && e["sessionId"] == id.as_str()).collect::<Vec<_>>();
        until(|| !live().is_empty()).await;
        assert!(!live().is_empty());
        assert!(live().iter().all(|e| e["replay"] == false), "lines added after parking are live, not replay");
        w.stop();
    });
}

#[test]
fn a_live_untitled_session_carries_its_first_prompt() {
    run(async {
        let (_d, root) = temp_root();
        let now = node::now_ms();
        let (id, _) = write_session(&root, &(user_line("fix the\nsignup form", now) + &user_line("second", now) + &bash_line("t6", now)), 1000.0);
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        let live = || events(&rec).into_iter().filter(|e| e["kind"] == "agent" && e["sessionId"] == id.as_str()).collect::<Vec<_>>();
        until(|| live().iter().any(|e| e["tool"] == "Bash")).await;
        assert!(!live().is_empty());
        assert!(live().iter().all(|e| e["title"].is_null()), "no ai-title yet");
        assert!(live().iter().all(|e| e["firstPrompt"] == "fix the signup form"), "{:?}", live());
        w.stop();
    });
}

#[test]
fn a_new_session_that_opens_with_a_local_command_is_announced() {
    run(async {
        let (_d, root) = temp_root();
        let now = node::now_ms();
        let t = iso(now);
        // The three lines Claude Code writes for `/advisor opus` sent as a chat's first message.
        let body = line(json!({ "type": "user", "isMeta": true, "cwd": CWD, "entrypoint": "sdk-ts", "timestamp": t, "message": { "role": "user", "content": "<local-command-caveat>Caveat</local-command-caveat>" } }))
            + &line(json!({ "type": "user", "cwd": CWD, "entrypoint": "sdk-ts", "timestamp": t, "message": { "role": "user", "content": "<command-name>/advisor</command-name>\n<command-message>advisor</command-message>\n<command-args>opus</command-args>" } }))
            + &line(json!({ "type": "system", "subtype": "local_command", "cwd": CWD, "entrypoint": "sdk-ts", "timestamp": t, "content": "<local-command-stdout>Advisor set to Opus 5.5</local-command-stdout>" }));
        let (id, _) = write_session(&root, &body, 1000.0);
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        let sess = || events(&rec).into_iter().filter(|e| e["kind"] == "session" && e["sessionId"] == id.as_str() && e["dormant"].is_null()).collect::<Vec<_>>();
        until(|| !sess().is_empty()).await;
        assert_eq!(sess().len(), 1, "{:?}", sess());
        assert_eq!(sess()[0]["project"], CWD);
        assert_eq!(sess()[0]["source"], "sdk");
        assert_eq!(sess()[0]["firstPrompt"], "/advisor opus", "the command names the chat until a prompt is typed");
        assert!(events(&rec).iter().all(|e| e["kind"] != "agent" || e["sessionId"] != id.as_str()), "a command is not a prompt");
        w.stop();
    });
}

#[test]
fn a_session_opened_with_a_skill_command_is_named_after_its_request() {
    run(async {
        let (_d, root) = temp_root();
        let now = node::now_ms();
        let cmd = "<command-message>agent-skills:interview-me</command-message>
<command-name>/agent-skills:interview-me</command-name>
<command-args>Issues / Before Changes</command-args>";
        let answer = line(json!({ "type": "user", "cwd": CWD, "entrypoint": "cli", "timestamp": iso(now), "message": { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "t8", "content": "Option A" }] } }));
        let (id, file) = write_session(&root, &(user_line(cmd, now) + &bash_line("t8", now) + &answer), 1000.0);
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        let live = || events(&rec).into_iter().filter(|e| e["kind"] == "agent" && e["sessionId"] == id.as_str()).collect::<Vec<_>>();
        until(|| live().iter().any(|e| e["tool"] == "Bash")).await;
        assert!(live().iter().all(|e| e["firstPrompt"] == "Issues / Before Changes"), "{:?}", live());
        // An answer typed later (the interview's "3") does not rename it.
        append(&file, &(user_line("3", now) + &bash_line("t9", now)));
        w.poll().await;
        let n = live().len();
        assert!(events(&rec).iter().any(|e| e["kind"] == "agent" && e["sessionId"] == id.as_str() && e["prompt"] == "3"), "the reply was read");
        assert!(live().iter().all(|e| e["firstPrompt"] == "Issues / Before Changes"), "{:?}", live());
        assert!(n > 0);
        w.stop();
    });
}

#[test]
fn a_live_session_keeps_the_first_name_the_ai_gave_it() {
    run(async {
        let (_d, root) = temp_root();
        let now = node::now_ms();
        let (id, file) = write_session(&root, &(user_line("fix login", now) + &bash_line("a1", now)), 1000.0);
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        let titles = || events(&rec).into_iter().filter(|e| e["sessionId"] == id.as_str() && e["title"].is_string()).map(|e| e["title"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        until(|| events(&rec).iter().any(|e| e["sessionId"] == id.as_str())).await;
        append(&file, &(title_line("Login fix") + &bash_line("a2", now)));
        w.poll().await;
        assert_eq!(titles().last().map(String::as_str), Some("Login fix"), "{:?}", titles());
        let n = titles().len();
        append(&file, &(title_line("Something else") + &bash_line("a3", now)));
        w.poll().await;
        assert!(titles().len() > n, "the later lines were read");
        assert!(titles().iter().all(|t| t == "Login fix"), "{:?}", titles());
        // A rename by the user still wins.
        append(&file, &(custom_line("Mine") + &bash_line("a4", now)));
        w.poll().await;
        assert_eq!(titles().last().map(String::as_str), Some("Mine"), "{:?}", titles());
        w.stop();
    });
}

#[test]
fn a_dormant_session_named_after_its_command_takes_the_prompt_typed_when_it_resumes() {
    run(async {
        let (_d, root) = temp_root();
        let old = node::now_ms() - 48.0 * HOUR;
        let cmd = "<command-name>/advisor</command-name>
<command-args>opus</command-args>";
        let (id, file) = write_session(&root, &user_line(cmd, old), 48.0 * HOUR);
        let (w, rec) = make_watcher(&root, json!({ "scanMs": 3600e3, "fullScanMs": 3600e3 }), None);
        w.start();
        if let Some(s) = w.scanning() {
            s.await;
        }
        w.idle().await;
        let named = |p: &str| events(&rec).iter().any(|e| e["sessionId"] == id.as_str() && e["firstPrompt"] == p);
        until(|| named("/advisor opus")).await;
        let now = node::now_ms();
        append(&file, &(user_line("[Request interrupted by user]", now) + &user_line("fix login", now) + &bash_line("d1", now)));
        until(|| named("fix login")).await;
        assert!(!named("[Request interrupted by user]"), "an interrupt is not a prompt");
        w.stop();
    });
}

#[test]
fn a_live_session_tailed_past_its_first_prompt_reads_it_from_the_head() {
    run(async {
        let (_d, root) = temp_root();
        let now = node::now_ms();
        let pad = line(json!({ "type": "system", "content": "x".repeat(5000) }));
        let body = user_line("first ask", now) + &pad + &user_line("later ask", now) + &bash_line("t7", now);
        let (id, _) = write_session(&root, &body, 1000.0);
        let (w, rec) = make_watcher(&root, json!({ "tailBytes": 1000 }), None);
        w.scan().await;
        let live = || events(&rec).into_iter().filter(|e| e["kind"] == "agent" && e["sessionId"] == id.as_str()).collect::<Vec<_>>();
        until(|| live().iter().any(|e| e["tool"] == "Bash")).await;
        assert!(!live().is_empty());
        assert!(live().iter().all(|e| e["firstPrompt"] == "first ask"), "{:?}", live());
        w.stop();
    });
}

#[test]
fn a_cold_start_with_many_dormant_transcripts_is_emitted_in_chunks() {
    run(async {
        let (_d, root) = temp_root();
        let old = node::now_ms() - 48.0 * HOUR;
        for i in 0..60 {
            write_session(&root, &(title_line(&format!("S{i}")) + &user_line("p", old)), 48.0 * HOUR + i as f64 * 1000.0);
        }
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        assert_eq!(events(&rec).len(), 0, "scan() itself only queues");
        w.idle().await;
        assert!(w.stats().chunks > 1, "heads are read in more than one chunk ({})", w.stats().chunks);
        assert_eq!(events(&rec).len(), 60);
        assert_eq!(events(&rec)[0]["title"], "S0", "newest first");
        w.stop();
    });
}

#[test]
fn a_transcript_larger_than_one_read_chunk_is_fed_whole() {
    run(async {
        let (_d, root) = temp_root();
        let old = node::now_ms() - 48.0 * HOUR;
        // 2 MiB is READ_CHUNK: pad so a '€' (3 bytes) straddles the first chunk boundary.
        let head = user_line("first", old);
        let filler = line(json!({ "type": "system", "content": "x".repeat(2 * 1024 * 1024 - head.len() - 40) }));
        let euro = user_line("price €€€€ ok", old);
        let (id, _) = write_session(&root, &(head + &filler + &euro + &bash_line("big1", old)), 48.0 * HOUR);
        let (w, _) = make_watcher(&root, json!({}), None);
        w.scan().await;
        w.idle().await;
        let v = w.transcript(PROJECT, &id, 400).await;
        let items = v["items"].as_array().unwrap();
        let prompts: Vec<&Value> = items.iter().filter(|it| it["role"] == "user").map(|it| &it["text"]).collect();
        assert_eq!(prompts, [&json!("first"), &json!("price €€€€ ok")]);
        assert!(items.iter().any(|it| it["role"] == "tool" && it["id"] == "big1"));
        w.stop();
    });
}

#[test]
fn transcript_calls_for_one_session_made_together_share_the_reads_and_agree() {
    run(async {
        let (_d, root) = temp_root();
        let now = node::now_ms();
        let (id, _) = write_session(&root, &(user_line("hi", now) + &bash_line("c1", now)), 1000.0);
        let (w, _) = make_watcher(&root, json!({}), None);
        let (a, b, c) = (w.transcript(PROJECT, &id, 400), w.transcript(PROJECT, &id, 400), w.transcript(PROJECT, &id, 400));
        let all = futures_util::future::join3(a, b, c).await;
        for v in [all.0, all.1, all.2] {
            assert_eq!(v["items"].as_array().unwrap().iter().filter(|it| it["role"] == "tool").count(), 1, "no line fed twice");
        }
        assert_eq!(w.view_loads(), 0, "nothing left queued");
        w.stop();
    });
}

#[test]
fn the_folder_watcher_finds_new_and_changed_transcripts_without_a_sweep() {
    run(async {
        let (_d, root) = temp_root();
        let old = node::now_ms() - 48.0 * HOUR;
        let (old_id, old_file) = write_session(&root, &user_line("old", old), 48.0 * HOUR);
        let (w, rec) = make_watcher(&root, json!({ "scanMs": 3600e3, "fullScanMs": 3600e3 }), None);
        w.start();
        if let Some(s) = w.scanning() {
            s.await;
        }
        w.idle().await;
        assert!(w.has_root_watcher(), "recursive watch on the projects folder");
        assert!(w.has_dormant(&old_file));
        let sweeps = w.last_sweep();
        let now = node::now_ms();
        let (new_id, new_file) = write_session(&root, &(user_line("new", now) + &bash_line("n1", now)), 0.0);
        append(&old_file, &bash_line("o1", node::now_ms()));
        until(|| w.has_live(&new_file) && w.has_live(&old_file)).await;
        assert!(w.has_live(&new_file), "new transcript is live");
        assert!(w.has_live(&old_file), "changed dormant transcript is promoted");
        assert_eq!(w.last_sweep(), sweeps, "no full sweep ran");
        let saw_bash = |sid: &str| events(&rec).iter().any(|e| e["kind"] == "agent" && e["sessionId"] == sid && e["tool"] == "Bash");
        until(|| saw_bash(&new_id) && saw_bash(&old_id)).await;
        assert!(saw_bash(&new_id));
        assert!(saw_bash(&old_id));
        w.stop();
        assert!(!w.has_root_watcher());
    });
}

#[test]
fn a_subagent_carries_its_task_parent_and_type_from_meta_and_the_agent_call() {
    run(async {
        let (_d, root) = temp_root();
        let now = node::now_ms();
        let spawn = line(json!({ "type": "assistant", "cwd": CWD, "entrypoint": "cli", "timestamp": iso(now), "message": { "content": [{ "type": "tool_use", "id": "ag1", "name": "Agent", "input": { "subagent_type": "Explore", "description": "scan", "prompt": "look around" } }] } }));
        let (id, _) = write_session(&root, &(user_line("go", now) + &spawn), 1000.0);
        let sdir = node::join(&[&root, PROJECT, &id, "subagents"]);
        std::fs::create_dir_all(&sdir).unwrap();
        std::fs::write(node::join(&[&sdir, "agent-x1.meta.json"]), json!({ "toolUseId": "ag1", "agentType": "Explore" }).to_string()).unwrap();
        std::fs::write(node::join(&[&sdir, "agent-x1.jsonl"]), bash_line("s1", now)).unwrap();
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        let sub: Vec<Value> = events(&rec).into_iter().filter(|e| e["agentId"] == "x1").collect();
        assert!(!sub.is_empty(), "{:?}", events(&rec));
        assert_eq!(sub[0]["parentId"], "main");
        assert_eq!(sub[0]["agentType"], "Explore");
        assert_eq!(sub[0]["prompt"], "look around", "the Agent call's prompt rides on the first change");
        w.stop();
    });
}

#[test]
fn a_transcript_lists_a_background_agent_until_it_reports_back() {
    run(async {
        let (_d, root) = temp_root();
        let now = node::now_ms();
        let spawn = line(json!({ "type": "assistant", "cwd": CWD, "timestamp": iso(now), "message": { "content": [{ "type": "tool_use", "id": "ag1", "name": "Agent", "input": { "subagent_type": "Explore", "description": "scan", "prompt": "look around" } }] } }));
        let launch = line(json!({ "type": "user", "cwd": CWD, "timestamp": iso(now + 1.0), "message": { "content": [{ "type": "tool_result", "tool_use_id": "ag1", "content": "Async agent launched successfully.\nagentId: x1 (internal ID)" }] } }));
        let (id, file) = write_session(&root, &(user_line("go", now) + &spawn + &launch), 1000.0);
        let sdir = node::join(&[&root, PROJECT, &id, "subagents"]);
        std::fs::create_dir_all(&sdir).unwrap();
        std::fs::write(node::join(&[&sdir, "agent-x1.meta.json"]), json!({ "toolUseId": "ag1", "agentType": "Explore", "description": "scan the repo" }).to_string()).unwrap();
        std::fs::write(node::join(&[&sdir, "agent-x1.jsonl"]), bash_line("s1", now + 2.0)).unwrap();
        let (w, _) = make_watcher(&root, json!({}), None);
        w.scan().await;
        let v = w.transcript(PROJECT, &id, 400).await;
        let r = &v["running"][0];
        assert_eq!((&r["id"], &r["call"], &r["type"], &r["desc"], &r["items"][0]["id"]), (&json!("x1"), &json!("ag1"), &json!("Explore"), &json!("scan the repo"), &json!("s1")));
        append(&file, &user_line("<task-notification>\n<task-id>x1</task-id>\n<status>completed</status>\n</task-notification>", now + 9.0));
        let v = w.transcript(PROJECT, &id, 400).await;
        assert_eq!(v["running"], json!([]));
        w.stop();
    });
}

#[test]
fn a_tool_result_and_an_interrupt_reach_the_bridge() {
    run(async {
        let (_d, root) = temp_root();
        let now = node::now_ms();
        let (_, file) = write_session(&root, &(user_line("go", now) + &bash_line("tr1", now)), 1000.0);
        let (w, rec) = make_watcher(&root, json!({}), None);
        w.scan().await;
        assert!(rec.named("tool-result").is_empty(), "replayed lines are not answers");
        append(&file, &line(json!({ "type": "user", "timestamp": iso(now), "message": { "content": [{ "type": "tool_result", "tool_use_id": "tr1", "content": "ok" }] } })));
        append(&file, &user_line("[Request interrupted by user]", now));
        w.poll().await;
        let tr = rec.named("tool-result");
        assert_eq!(tr.len(), 1);
        assert!(!tr[0]["sigs"].as_array().unwrap().is_empty());
        assert_eq!(rec.named("interrupted").len(), 1);
        w.stop();
    });
}

#[test]
fn the_handle_forwards_calls_to_its_thread() {
    let (_d, root) = temp_root();
    let now = node::now_ms();
    let (id, _) = write_session(&root, &(user_line("hi", now) + &bash_line("h1", now)), 1000.0);
    let rec = Recorder::new();
    let w = Watcher::new(json!({ "watcher": { "sources": ["cli"] } }), classifier(), PathBuf::from(&root), None, rec.clone());
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    rt.block_on(async {
        w.scan().await;
        assert!(rec.named("event").iter().any(|e| e["kind"] == "agent" && e["tool"] == "Bash"));
        let v = w.call("transcript", &[json!({ "projectKey": PROJECT, "sessionId": id })], "main").await.unwrap();
        assert!(v["items"].as_array().unwrap().iter().any(|it| it["id"] == "h1"));
        assert!(w.call("transcript", &[Value::Null], "main").await.is_err());
        let missing = w.call("transcript", &[json!({ "projectKey": PROJECT, "sessionId": "nope" })], "main").await.unwrap();
        assert!(missing["error"].as_str().unwrap().starts_with("ENOENT: no such file or directory, stat"), "{missing}");
        assert!(!w.promote_session("nope").await);
    });
    w.stop();
}

#[test]
fn whole_utf8_never_decodes_a_cut_character() {
    let s = "a—b🚀c";
    let buf = s.as_bytes();
    for a in 0..=buf.len() {
        for e in a..=buf.len() {
            let out = whole_utf8(&buf[a..e], a > 0);
            assert!(!out.contains('\u{fffd}'), "window {a}..{e} gave {out:?}");
            assert!(s.contains(&out), "window {a}..{e} gave {out:?}");
        }
    }
    assert_eq!(whole_utf8(buf, false), s);
    assert_eq!(whole_utf8(&buf[2..], true), "b🚀c"); // starts inside —
    assert_eq!(whole_utf8(&buf[..7], false), "a—b"); // ends inside 🚀
}

#[test]
fn ignore_regex_is_case_blind_and_tolerates_a_bad_pattern() {
    assert!(ignore_regex(&json!({ "watcher": { "ignoreProjectRegex": "^c--tmp" } })).unwrap().test("C--TMP-x"));
    assert!(ignore_regex(&json!({ "watcher": { "ignoreProjectRegex": "(" } })).is_none());
    assert!(ignore_regex(&json!({})).is_none());
}
