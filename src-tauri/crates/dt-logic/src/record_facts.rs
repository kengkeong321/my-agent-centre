//! Facts pulled out of one transcript line or record: title, folder
//! (cwd), entrypoint / source, the prompt a person typed, and a subagent spawn (an Agent / Task tool call
//! with its prompt). Pure: no fs. Every rule for these facts lives here, used by the watcher, the folder
//! list, the live interpreter and the activity pane.
//!
//! Two ways in, one definition of each pattern:
//!   - string probes (titles_in, cwd_in, entrypoint_in, first_prompt_in, head_prompt_of) scan raw JSONL
//!     text with a cheap regex or a substring test, for heads and tails of big files read without
//!     parsing every line;
//!   - record readers (title_of, cwd_of, entrypoint_of, prompt_of, spawn_of, ...) read a parsed record.
use crate::js;
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;

// ───── Prompt lengths ────────────────────────────────────────────────────
// Different consumers, deliberately not one number:
/// A prompt / subagent task riding on an agent event (the office pop-up).
pub const AGENT_PROMPT_MAX: usize = 4000;
/// An Agent / Task call's prompt as the activity pane shows it.
pub const PANE_PROMPT_MAX: usize = 6000;
/// A session's first prompt in the session list, on one line.
pub const FIRST_PROMPT_MAX: usize = 200;
// ─────────────────────────────────────────────────────────

// ───── Patterns ────────────────────────────────────────────────────
// JS `.` stops at \n \r \u2028 \u2029; the classes below spell that out.
static TITLE_RE: LazyLock<Regex> = LazyLock::new(|| {
    re(r#""type":"(ai-title|custom-title)"[^\n\r\x{2028}\x{2029}]*?"(?:aiTitle|customTitle)":"((?:[^"\\]|\\[^\n\r\x{2028}\x{2029}])*)""#)
});
static CWD_RE: LazyLock<Regex> = LazyLock::new(|| re(r#""cwd":"((?:[^"\\]|\\[^\n\r\x{2028}\x{2029}])*)""#));
static ENTRY_RE: LazyLock<Regex> = LazyLock::new(|| re(r#""entrypoint":"([^"]+)""#));
const USER_PROBE: &str = "\"type\":\"user\"";
static COMMAND_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"<command-name>([^<]*)</command-name>"));
static COMMAND_ARGS: LazyLock<Regex> = LazyLock::new(|| re(r"(?s)<command-args>(.*?)</command-args>"));
pub const SPAWN_TOOLS: [&str; 2] = ["Agent", "Task"];

pub(crate) fn re(src: &str) -> Regex {
    match Regex::new(src) {
        Ok(r) => r,
        Err(e) => panic!("built-in pattern {src}: {e}"),
    }
}
// ─────────────────────────────────────────────────────────

// ───── Text helpers ────────────────────────────────────────────────────
/// Readable body for a tool call or prompt: at most n characters (UTF-16 units), with a marker when cut.
/// Line breaks are kept (unlike classify's clip) so diffs and file bodies stay readable.
pub fn cut(s: &str, n: usize) -> String {
    if js::len16(s) > n {
        format!("{}\n…", js::slice16(s, 0, n))
    } else {
        s.to_string()
    }
}

/// `cut(v, n)` for any value: `String(v || '')` first.
pub fn cut_value(v: Option<&Value>, n: usize) -> String {
    cut(&js::str_or_empty(v), n)
}

/// A message's text: the string itself, or an array's text blocks joined with a space.
pub fn text_of(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a
            .iter()
            .map(|c| {
                if js::get(Some(c), "type").and_then(|t| t.as_str()) == Some("text") {
                    match c.get("text") {
                        None | Some(Value::Null) => String::new(),
                        Some(t) => js::value_to_string(t),
                    }
                } else {
                    String::new()
                }
            })
            .collect::<Vec<_>>()
            .join(" "),
        _ => String::new(),
    }
}

/// A JSON string body as matched by a regex (still escaped) -> its value. Lenient: an undecodable body
/// comes back as it was; strict: None.
pub fn unescape_json(s: &str, strict: bool) -> Option<String> {
    match js::parse_string_body(s) {
        Some(v) => Some(v),
        None if strict => None,
        None => Some(s.to_string()),
    }
}
// ─────────────────────────────────────────────────────────

// ───── String probes (raw JSONL text) ────────────────────────────────────────────────────
/// `{ aiTitle, customTitle }`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Titles {
    pub ai_title: Option<String>,
    pub custom_title: Option<String>,
}

impl Titles {
    pub fn to_value(&self) -> Value {
        json!({ "aiTitle": self.ai_title, "customTitle": self.custom_title })
    }
}

/// Titles in file order, merged into `into`. The first ai-title wins and is never replaced (a
/// session keeps the name the AI gave it); a later custom-title (/rename) wins.
pub fn titles_in(text: &str, mut into: Titles) -> Titles {
    for m in TITLE_RE.captures_iter(text) {
        let v = unescape_json(m.get(2).map(|g| g.as_str()).unwrap_or(""), false);
        if m.get(1).map(|g| g.as_str()) == Some("custom-title") {
            into.custom_title = v;
        } else if into.ai_title.as_deref().map_or(true, str::is_empty) {
            into.ai_title = v;
        }
    }
    into
}

/// The first (default) or last cwd in the text, decoded; None when there is none. strict: an
/// undecodable value is None instead of its raw text.
pub fn cwd_in(text: &str, last: bool, strict: bool) -> Option<String> {
    let raw = if last { CWD_RE.captures_iter(text).last() } else { CWD_RE.captures(text) };
    let raw = raw?.get(1)?.as_str().to_string();
    unescape_json(&raw, strict)
}

/// The first entrypoint in the text (as written, not decoded), or None.
pub fn entrypoint_in(text: &str) -> Option<String> {
    ENTRY_RE.captures(text).and_then(|m| m.get(1)).map(|g| g.as_str().to_string())
}

/// The first prompt the user typed, on one line, from the complete lines of a head; when none was
/// typed, the first slash command sent ("/name args"). See first_label_in.
pub fn first_prompt_in(head: &str) -> Option<String> {
    first_label_in(head).map(|(t, _)| t)
}

/// A session's name from the complete lines of a head, as (text, is_command): the first typed prompt
/// or skill request (first_request_of) wins; a chat that opened with a bare or local slash command and
/// has no typed prompt yet is named after the command.
pub fn first_label_in(head: &str) -> Option<(String, bool)> {
    let mut lines: Vec<&str> = head.split('\n').collect();
    lines.pop(); // the last one may be cut off
    let mut command = None;
    for line in lines {
        if !line.contains(USER_PROBE) {
            continue;
        }
        let Some(o) = js::parse(line) else { continue };
        if let Some(t) = first_prompt_of(&o).or_else(|| first_request_of(&o)) {
            return Some((t, false));
        }
        if command.is_none() {
            command = first_command_of(&o);
        }
    }
    command.map(|c| (c, true))
}

/// A record's prompt the way a session's first prompt is kept: on one line, cut to FIRST_PROMPT_MAX.
/// None when the record is not a prompt the user typed.
/// An interrupt marker ("[Request interrupted by user]") is not a prompt.
pub fn first_prompt_of(rec: &Value) -> Option<String> {
    prompt_of(rec).filter(|t| !crate::interpret::is_interrupted(t)).and_then(|t| one_line(&t))
}

/// A record's slash command kept the same way as a first prompt. None when the record is not a
/// command the user sent.
pub fn first_command_of(rec: &Value) -> Option<String> {
    one_line(&sent_command_of(rec)?)
}

/// What the user asked a skill command for: the args of a command that runs as a prompt, kept the
/// same way as a first prompt. A skill's record opens with <command-message>, a local command's
/// (/advisor opus, /model default) with <command-name>; a local command's args are a setting, not a
/// request, so it is None, as is a skill sent without args.
pub fn first_request_of(rec: &Value) -> Option<String> {
    sent_command_of(rec)?;
    let content = if js::truthy(rec.get("message")) { js::get(rec.get("message"), "content") } else { None };
    let text = text_of(content);
    let t = js::trim(&text);
    if !t.starts_with("<command-message>") {
        return None;
    }
    one_line(COMMAND_ARGS.captures(t)?.get(1)?.as_str())
}

/// The text the user typed, without the "Attached files:" list the app adds to a sent message (a
/// message with only files is trimmed to start with it).
fn without_attachments(t: &str) -> &str {
    if t.starts_with("Attached files:\n") {
        return "";
    }
    t.find("\n\nAttached files:\n").map_or(t, |i| &t[..i])
}

fn one_line(t: &str) -> Option<String> {
    let one = js::collapse_space(without_attachments(t));
    let t = js::slice16(js::trim(&one), 0, FIRST_PROMPT_MAX);
    (!t.is_empty()).then_some(t)
}

/// A subagent's task: the prompt on its transcript's first line, cut for an agent event; '' when the
/// first line is incomplete, unparseable or not a prompt.
pub fn head_prompt_of(head: &str) -> String {
    let Some(nl) = head.find('\n') else { return String::new() };
    if nl == 0 {
        return String::new();
    }
    let Some(o) = js::parse(&head[..nl]) else { return String::new() };
    if !o.is_object() {
        // promptOf(null) throws in JS and the catch answers ''.
        return String::new();
    }
    prompt_of(&o).map(|t| cut(&t, AGENT_PROMPT_MAX)).unwrap_or_default()
}
// ─────────────────────────────────────────────────────────

// ───── Record readers (one parsed record) ────────────────────────────────────────────────────
/// An ai-title / custom-title record's title as (key: "aiTitle" | "customTitle", text), else None.
pub fn title_of(rec: &Value) -> Option<(&'static str, String)> {
    let t = rec.get("type").and_then(|t| t.as_str());
    if t == Some("ai-title") && js::truthy(rec.get("aiTitle")) {
        return Some(("aiTitle", js::to_string(rec.get("aiTitle"))));
    }
    if t == Some("custom-title") && js::truthy(rec.get("customTitle")) {
        return Some(("customTitle", js::to_string(rec.get("customTitle"))));
    }
    None
}

/// `{ key, text }` as titleOf returns it, or null.
pub fn title_of_value(rec: &Value) -> Value {
    match title_of(rec) {
        Some((key, text)) => json!({ "key": key, "text": text }),
        None => Value::Null,
    }
}

/// A record's cwd as written; None when missing or empty.
pub fn cwd_of(rec: &Value) -> Option<String> {
    let v = rec.get("cwd");
    js::truthy(v).then(|| js::to_string(v))
}

/// A record's entrypoint; None when missing or empty.
pub fn entrypoint_of(rec: &Value) -> Option<String> {
    let v = rec.get("entrypoint");
    js::truthy(v).then(|| js::to_string(v))
}

/// Which host a session runs in, from its entrypoint: 'vscode', 'cli', or 'sdk' for any other one.
pub fn source_of(entrypoint: Option<&str>) -> &'static str {
    match entrypoint {
        Some("claude-vscode") => "vscode",
        Some("cli") => "cli",
        Some(e) if !e.is_empty() => "sdk",
        _ => "cli",
    }
}

/// The tool results a user record carries.
pub fn tool_results_of(rec: &Value) -> Vec<&Value> {
    match js::get(rec.get("message"), "content") {
        Some(Value::Array(a)) => a.iter().filter(|b| js::get(Some(b), "type").and_then(|t| t.as_str()) == Some("tool_result")).collect(),
        _ => Vec::new(),
    }
}

/// A user record's prompt text when it is a prompt the person actually typed (not meta, not a tool
/// result, not a <command> wrapper), else None.
pub fn prompt_of(rec: &Value) -> Option<String> {
    if rec.get("type").and_then(|t| t.as_str()) != Some("user") || js::truthy(rec.get("isMeta")) || !tool_results_of(rec).is_empty() {
        return None;
    }
    let content = if js::truthy(rec.get("message")) { js::get(rec.get("message"), "content") } else { None };
    let text = text_of(content);
    let t = js::trim(&text);
    (!t.is_empty() && !t.starts_with('<')).then(|| t.to_string())
}

/// A slash command as typed ("/context", "/b2u-spec arg"), from the text of the record Claude writes for it.
pub fn command_of(text: &str) -> Option<String> {
    let m = COMMAND_NAME.captures(text)?;
    let name = js::trim(m.get(1).map(|g| g.as_str()).unwrap_or("")).to_string();
    let args = COMMAND_ARGS.captures(text).and_then(|a| a.get(1)).map(|g| js::trim(g.as_str()).to_string()).filter(|a| !a.is_empty());
    let name = if name.starts_with('/') { name } else { format!("/{name}") };
    Some(match args {
        Some(a) => format!("{name} {a}"),
        None => name,
    })
}

/// A user record's slash command ("/name args") when it is a command the person sent (not meta, not
/// a tool result), else None.
pub fn sent_command_of(rec: &Value) -> Option<String> {
    if rec.get("type").and_then(|t| t.as_str()) != Some("user") || js::truthy(rec.get("isMeta")) || !tool_results_of(rec).is_empty() {
        return None;
    }
    let content = if js::truthy(rec.get("message")) { js::get(rec.get("message"), "content") } else { None };
    let text = text_of(content);
    let t = js::trim(&text);
    if t.starts_with('<') { command_of(t) } else { None }
}

pub fn is_spawn_tool(name: &str) -> bool {
    SPAWN_TOOLS.contains(&name)
}

/// A tool_use block that starts a subagent -> `{ agentType, label, prompt }`, its prompt cut for an
/// agent event; None for any other block.
pub fn spawn_of(block: &Value) -> Option<Value> {
    if js::get(Some(block), "type").and_then(|t| t.as_str()) != Some("tool_use") {
        return None;
    }
    if !block.get("name").and_then(|n| n.as_str()).map(is_spawn_tool).unwrap_or(false) {
        return None;
    }
    let empty = json!({});
    let input = if js::truthy(block.get("input")) { &block["input"] } else { &empty };
    let agent_type = js::or(input.get("subagent_type"), None).cloned().unwrap_or_else(|| json!("general-purpose"));
    let label = js::or(input.get("description"), input.get("name")).filter(|v| js::truthy(Some(v))).cloned().unwrap_or_else(|| json!(""));
    let prompt = match input.get("prompt") {
        Some(Value::String(p)) => cut(p, AGENT_PROMPT_MAX),
        _ => String::new(),
    };
    Some(json!({ "agentType": agent_type, "label": label, "prompt": prompt }))
}

/// An Agent / Task call's prompt as the activity pane shows it.
pub fn pane_prompt_of(input: &Value) -> String {
    cut_value(js::get(Some(input), "prompt"), PANE_PROMPT_MAX)
}
// ─────────────────────────────────────────────────────────

// ───── Background tasks ────────────────────────────────────────────────────
// A tool call run in the background (Agent, Bash, Workflow) answers at once with a task id; so does a
// SendMessage that resumes a finished agent. The task's end comes back later as a <task-notification>
// prompt naming the same id. Between the two the session still has work running, so its turn ends are
// not the task's end.
// (`\w` is ASCII in JS; `\b` an ASCII word boundary; `\s` the JS whitespace set.)
static BG_LAUNCH_RE: LazyLock<[Regex; 4]> = LazyLock::new(|| {
    let s = js::SPACE_CLASS;
    [
        re(&format!(r"^[{s}]*Async agent launched successfully(?s:.)*?(?-u:\b)agentId:[{s}]*([0-9A-Za-z_-]+)")),
        re(&format!(r"^[{s}]*Command running in background with ID:[{s}]*([0-9A-Za-z_-]+)")),
        re(&format!(r"^[{s}]*Workflow launched in background\. Task ID:[{s}]*([0-9A-Za-z_-]+)")),
        re(&format!(r#"^[{s}]*\{{"success":true,(?s:.)*?"resumedAgentId":"([0-9A-Za-z_-]+)""#)),
    ]
});
static TASK_NOTE_RE: LazyLock<Regex> = LazyLock::new(|| {
    let s = js::SPACE_CLASS;
    re(&format!(r"^[{s}]*<task-notification>(?s:.)*?<task-id>[{s}]*([0-9A-Za-z_-]+)[{s}]*</task-id>"))
});

/// A tool result's text -> the background task id it launched, or None.
pub fn background_id_of(text: &str) -> Option<String> {
    BG_LAUNCH_RE.iter().find_map(|r| r.captures(text).and_then(|m| m.get(1)).map(|g| g.as_str().to_string()))
}

static TASK_ID_RE: LazyLock<Regex> = LazyLock::new(|| {
    let s = js::SPACE_CLASS;
    re(&format!(r"^[{s}]*<task-id>[{s}]*([0-9A-Za-z_-]+)[{s}]*</task-id>"))
});

/// A user record's text -> every task id a <task-notification> reports finished. Several when a resumed
/// session says which tasks the process before it left unfinished.
pub fn task_notification_ids_of(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = text;
    let mut m = TASK_NOTE_RE.captures(rest);
    while let Some((all, id)) = m.as_ref().and_then(|m| Some((m.get(0)?, m.get(1)?))) {
        out.push(id.as_str().to_string());
        rest = &rest[all.end()..];
        m = TASK_ID_RE.captures(rest);
    }
    out
}

// A task stopped with TaskStop writes no <task-notification>: the stop's own tool result is its end.
static TASK_STOP_RE: LazyLock<Regex> = LazyLock::new(|| {
    let s = js::SPACE_CLASS;
    re(&format!(r#"^[{s}]*\{{"message":"Successfully stopped task:[{s}]*([0-9A-Za-z_-]+)"#))
});

/// A tool result's text -> the background task id a TaskStop call stopped, or None.
pub fn stopped_task_id_of(text: &str) -> Option<String> {
    TASK_STOP_RE.captures(text).and_then(|m| m.get(1)).map(|g| g.as_str().to_string())
}

/// A user record's text -> the (first) task id a <task-notification> reports finished, or None.
pub fn task_notification_id_of(text: &str) -> Option<String> {
    TASK_NOTE_RE.captures(text).and_then(|m| m.get(1)).map(|g| g.as_str().to_string())
}
// ─────────────────────────────────────────────────────────
