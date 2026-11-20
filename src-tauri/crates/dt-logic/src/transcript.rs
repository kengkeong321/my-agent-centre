//! A session transcript as the activity pane shows it: JSONL bytes in,
//! items, plans and SQL out. Pure: no fs. The watcher feeds each file's new bytes as it grows; tests
//! feed fixtures.
//!
//! JS shares item objects between a transcript's list and the session's `tools` map (a tool result
//! marks its call done in place, a subagent's items hang under the call that started it), so here an
//! item is an `Arc<Mutex<ItemData>>` held by both.
use crate::classify::Classify;
use crate::interpret::{clean_reply, cut, prompt_of, text_of, tool_results_of, view_of, PROSE_RESULTS};
use crate::js;
use crate::jsregex::JsRegex;
use crate::record_facts::{command_of, re};
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};

// ───── Items ────────────────────────────────────────────────────
/// One pane item: its fields exactly as the JS object holds them (key order included), plus the
/// subagent items view() hangs under an Agent call.
#[derive(Debug, Default)]
pub struct ItemData {
    pub obj: Map<String, Value>,
    pub children: Option<Vec<Item>>,
}

pub type Item = Arc<Mutex<ItemData>>;

/// tool_use id (js::map_key) -> its item, shared by every file of one session so a result finds its call
/// and a nested subagent finds the Agent call that started it.
pub type Tools = HashMap<String, Item>;

pub fn lock(it: &Item) -> MutexGuard<'_, ItemData> {
    match it.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    }
}

fn new_item(obj: Map<String, Value>) -> Item {
    Arc::new(Mutex::new(ItemData { obj, children: None }))
}

/// An item as the page receives it, children nested. A child that is already being written further up
/// (a subagent whose call sits inside its own transcript) is left out rather than recursing forever.
pub fn item_value(it: &Item) -> Value {
    let mut stack = Vec::new();
    item_value_in(it, &mut stack)
}

fn item_value_in(it: &Item, stack: &mut Vec<*const Mutex<ItemData>>) -> Value {
    let ptr = Arc::as_ptr(it);
    let (mut obj, children) = {
        let g = lock(it);
        (g.obj.clone(), g.children.clone())
    };
    if let Some(children) = children {
        stack.push(ptr);
        let mut list: Vec<Value> = Vec::with_capacity(children.len());
        for c in &children {
            if !stack.contains(&Arc::as_ptr(c)) {
                list.push(item_value_in(c, stack));
            }
        }
        stack.pop();
        obj.insert("children".into(), Value::Array(list));
    }
    Value::Object(obj)
}

fn str_field(o: &Map<String, Value>, k: &str) -> Option<String> {
    o.get(k).map(js::value_to_string)
}
// ─────────────────────────────────────────────────────────

// ───── Transcript ────────────────────────────────────────────────────
static MODEL_RE: LazyLock<Regex> = LazyLock::new(|| re(r#""model":"(claude-[^"]+)""#));
static ANSI: LazyLock<Regex> = LazyLock::new(|| re(r"\x1b\[[0-9;?]*[A-Za-z]"));
static SQL_BLOCK: LazyLock<Regex> = LazyLock::new(|| re(r"(?s)```[sS][qQ][lL][^\n]*\n(.*?)```"));
static PLAN_TITLE: LazyLock<Option<JsRegex>> = LazyLock::new(|| JsRegex::new(r"^#\s+(.+)$", "m").ok());

/// One file's transcript. rest holds the bytes after the last newline, kept undecoded so a read that
/// ends inside a multi-byte character is finished by the next one.
#[derive(Debug, Default)]
pub struct Transcript {
    pub items: Vec<Item>,
    pub rest: Vec<u8>,
    pub model: Option<String>,
}

pub fn new_transcript() -> Transcript {
    Transcript::default()
}

impl Transcript {
    /// The plan files this transcript's tool calls wrote, first-seen order, each once.
    pub fn plan_paths(&self) -> Vec<String> {
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for it in &self.items {
            let g = lock(it);
            if let Some(Value::String(p)) = g.obj.get("planPath") {
                if !p.is_empty() && seen.insert(p.clone()) {
                    out.push(p.clone());
                }
            }
        }
        out
    }

    /// The items as the page receives them.
    pub fn items_value(&self) -> Vec<Value> {
        self.items.iter().map(item_value).collect()
    }
}

fn parse_line(line: &str) -> Option<Value> {
    if js::trim(line).is_empty() {
        return None;
    }
    js::parse(line)
}

/// Feeds a file's next bytes.
pub fn feed<'t>(t: &'t mut Transcript, bytes: &[u8], tools: &mut Tools, classify: &dyn Classify) -> &'t mut Transcript {
    let mut buf = std::mem::take(&mut t.rest);
    buf.extend_from_slice(bytes);
    let end = buf.iter().rposition(|b| *b == b'\n').map(|p| p + 1).unwrap_or(0);
    let mut lines: Vec<String> = String::from_utf8_lossy(&buf[..end]).split('\n').map(str::to_string).collect();
    t.rest = buf[end..].to_vec();
    // A last line not yet ended by a newline counts once it parses: a record is a JSON object, so a
    // cut-off one never does. The newline that follows it later is then an empty line.
    if !t.rest.is_empty() {
        let tail = String::from_utf8_lossy(&t.rest).into_owned();
        if parse_line(&tail).is_some() {
            lines.push(tail);
            t.rest.clear();
        }
    }
    for line in &lines {
        let Some(o) = parse_line(line) else { continue };
        if let Some(m) = MODEL_RE.captures_iter(line).last() {
            t.model = m.get(1).map(|g| g.as_str().to_string());
        }
        apply(&mut t.items, &o, tools, classify);
    }
    t
}

/// What a local command printed (<local-command-stdout> / <local-command-stderr>): (text, error).
fn command_output(text: &str) -> Option<(String, bool)> {
    // /<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/
    let mut from = 0;
    while let Some(off) = text[from..].find("<local-command-") {
        let at = from + off;
        let rest = &text[at + "<local-command-".len()..];
        for kind in ["stdout", "stderr"] {
            if let Some(body) = rest.strip_prefix(kind).and_then(|r| r.strip_prefix('>')) {
                let close = format!("</local-command-{kind}>");
                if let Some(e) = body.find(&close) {
                    let out = ANSI.replace_all(&body[..e], "");
                    let out = js::trim(&out);
                    return if out.is_empty() { None } else { Some((cut(out, 8000), kind == "stderr")) };
                }
            }
        }
        from = at + 1;
    }
    None
}

fn obj(pairs: Vec<(&str, Value)>) -> Map<String, Value> {
    pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

fn is_plan_file(p: &str) -> bool {
    // /[\\/]\.claude[\\/]plans[\\/][^\\/]+\.md$/i
    static PLAN_FILE: LazyLock<Regex> = LazyLock::new(|| re(r"[\\/]\.claude[\\/]plans[\\/][^\\/]+\.md$"));
    PLAN_FILE.is_match(&p.to_ascii_lowercase())
}

fn apply(items: &mut Vec<Item>, o: &Value, tools: &mut Tools, classify: &dyn Classify) {
    if !o.is_object() {
        return;
    }
    let otype = o.get("type").and_then(|t| t.as_str());
    let c = if js::truthy(o.get("message")) { js::get(o.get("message"), "content") } else { o.get("message") };
    let ts = o
        .get("timestamp")
        .and_then(|t| t.as_str())
        .and_then(js::date_parse)
        .filter(|t| *t != 0.0)
        .map(js::num)
        .unwrap_or(Value::Null);
    // Newer Claude writes a local command's output as its own system record.
    if otype == Some("system") && o.get("subtype").and_then(|s| s.as_str()) == Some("local_command") {
        let text = match o.get("content") {
            Some(Value::String(s)) => s.clone(),
            other => text_of(other),
        };
        if let Some((text, error)) = command_output(&text) {
            items.push(new_item(obj(vec![("role", json!("command-output")), ("text", json!(text)), ("error", json!(error)), ("ts", ts)])));
        }
        return;
    }
    // A prompt sent while a turn runs: Claude takes it in at the next tool result and records it there as
    // a queued_command attachment, not a user record. It reads as the user record it stands for. Queued
    // task-notifications are not prompts.
    if otype == Some("attachment") {
        let a = o.get("attachment");
        if js::get(a, "type").and_then(|t| t.as_str()) == Some("queued_command") && js::get(a, "commandMode").and_then(|m| m.as_str()) != Some("task-notification") {
            let prompt = js::get(a, "prompt").cloned().unwrap_or(Value::Null);
            let rec = json!({ "type": "user", "message": { "role": "user", "content": prompt }, "timestamp": o.get("timestamp").cloned().unwrap_or(Value::Null) });
            apply(items, &rec, tools, classify);
        }
        return;
    }
    if otype == Some("user") && !js::truthy(o.get("isMeta")) {
        let results = tool_results_of(o);
        if !results.is_empty() {
            for b in results {
                let t = tools.get(&js::map_key(b.get("tool_use_id"))).cloned();
                let is_error = js::truthy(b.get("is_error"));
                let prose = match &t {
                    Some(t) => !is_error && lock(t).obj.get("tool").and_then(|v| v.as_str()).map(|n| PROSE_RESULTS.contains(&n)).unwrap_or(false),
                    None => false,
                };
                let body_text = text_of(b.get("content"));
                let body = js::trim(&body_text);
                let text = if prose { cut(js::trim(&clean_reply(body)), 8000) } else { cut(body, 1500) };
                match t {
                    Some(t) => {
                        let mut g = lock(&t);
                        g.obj.insert("done".into(), json!(true));
                        g.obj.insert("error".into(), json!(is_error));
                        g.obj.insert("result".into(), json!(text));
                        g.obj.insert("resultMd".into(), json!(prose));
                    }
                    None if is_error => items.push(new_item(obj(vec![("role", json!("error")), ("text", json!(text)), ("ts", ts.clone())]))),
                    None => {}
                }
            }
        } else if let Some(t) = prompt_of(o) {
            items.push(new_item(obj(vec![("role", json!("user")), ("text", json!(t)), ("ts", ts)])));
        } else {
            let raw_text = text_of(c);
            let raw = js::trim(&raw_text);
            if let Some(cmd) = command_of(raw) {
                items.push(new_item(obj(vec![("role", json!("user")), ("text", json!(cmd)), ("ts", ts), ("command", json!(true))])));
            } else if let Some((text, error)) = command_output(raw) {
                items.push(new_item(obj(vec![("role", json!("command-output")), ("text", json!(text)), ("error", json!(error)), ("ts", ts)])));
            }
        }
    } else if otype == Some("assistant") {
        let Some(Value::Array(blocks)) = c else { return };
        for b in blocks {
            let btype = js::get(Some(b), "type").and_then(|t| t.as_str());
            if btype == Some("text") && !js::trim(&js::str_or_empty(b.get("text"))).is_empty() {
                let mut o = Map::new();
                o.insert("role".into(), json!("assistant"));
                o.insert("text".into(), b["text"].clone());
                o.insert("ts".into(), ts.clone());
                items.push(new_item(o));
            } else if btype == Some("thinking") && !js::trim(&js::str_or_empty(b.get("thinking"))).is_empty() {
                let t = js::str_or_empty(b.get("thinking"));
                items.push(new_item(obj(vec![("role", json!("thinking")), ("text", json!(cut(js::trim(&t), 2000))), ("ts", ts.clone())])));
            } else if btype == Some("tool_use") {
                let name = js::to_string(b.get("name"));
                let raw_input = b.get("input").cloned().unwrap_or(Value::Null);
                let r = classify.classify(&name, &raw_input);
                let input = if js::truthy(Some(&raw_input)) { raw_input.clone() } else { json!({}) };
                let desc = match input.get("description") {
                    Some(Value::String(d)) => cut(js::trim(d), 300),
                    _ => String::new(),
                };
                let mut t = Map::new();
                t.insert("role".into(), json!("tool"));
                if let Some(id) = b.get("id") {
                    t.insert("id".into(), id.clone());
                }
                if let Some(n) = b.get("name") {
                    t.insert("tool".into(), n.clone());
                }
                t.insert("state".into(), json!(r.state));
                t.insert("text".into(), json!(r.detail));
                t.insert("desc".into(), json!(desc));
                t.insert("view".into(), view_of(&name, &raw_input));
                t.insert("done".into(), json!(false));
                t.insert("error".into(), json!(false));
                t.insert("result".into(), json!(""));
                t.insert("resultMd".into(), json!(false));
                t.insert("ts".into(), ts.clone());
                if name == "ExitPlanMode" && js::truthy(input.get("plan")) {
                    t.insert("plan".into(), json!(js::to_string(input.get("plan"))));
                }
                if ["Write", "Edit", "MultiEdit"].contains(&name.as_str()) && is_plan_file(&js::str_or_empty(input.get("file_path"))) {
                    if let Some(p) = input.get("file_path") {
                        t.insert("planPath".into(), p.clone());
                    }
                }
                let item = new_item(t);
                tools.insert(js::map_key(b.get("id")), item.clone());
                items.push(item);
            }
        }
    }
}
// ─────────────────────────────────────────────────────────

// ───── SQL and plans ────────────────────────────────────────────────────
/// The SQL shown in the chat, oldest first: every sql code block in a reply, subagent replies included.
pub fn sql_of(items: &[Item]) -> Vec<Value> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut stack = Vec::new();
    walk_sql(items, "Main agent", &mut out, &mut seen, &mut stack);
    out
}

fn walk_sql(list: &[Item], agent: &str, out: &mut Vec<Value>, seen: &mut HashSet<String>, stack: &mut Vec<*const Mutex<ItemData>>) {
    for (i, it) in list.iter().enumerate() {
        let (role, text, ts, children, title) = {
            let g = lock(it);
            let title = g.obj.get("view").and_then(|v| v.get("title")).filter(|t| js::truthy(Some(t))).map(js::value_to_string);
            (str_field(&g.obj, "role"), g.obj.get("text").cloned(), g.obj.get("ts").cloned(), g.children.clone(), title)
        };
        if role.as_deref() == Some("assistant") {
            let text = text.map(|t| js::value_to_string(&t)).unwrap_or_else(|| "undefined".into());
            for (n, m) in SQL_BLOCK.captures_iter(&text).enumerate() {
                let sql = js::trim_end(m.get(1).map(|g| g.as_str()).unwrap_or("")).to_string();
                let key = js::trim(&sql).to_string();
                if key.is_empty() || seen.contains(&key) {
                    continue;
                }
                seen.insert(key);
                let mut e = Map::new();
                e.insert("id".into(), json!(format!("{agent}|{i}|{n}")));
                e.insert("kind".into(), json!("proposed"));
                e.insert("sql".into(), json!(sql));
                if let Some(ts) = &ts {
                    e.insert("ts".into(), ts.clone());
                }
                e.insert("agent".into(), json!(agent));
                out.push(Value::Object(e));
            }
        } else if role.as_deref() == Some("tool") {
            if let Some(children) = children {
                let ptr = Arc::as_ptr(it);
                if stack.contains(&ptr) {
                    continue;
                }
                stack.push(ptr);
                walk_sql(&children, title.as_deref().unwrap_or("subagent"), out, seen, stack);
                stack.pop();
            }
        }
    }
}

/// The session's plans, oldest first: each plan put up for approval, then any plan file whose current
/// text was never put up (a draft still being written, or edited after approval). read_plan(path)
/// returns the file's text, or None when it cannot or should not be read.
pub fn plans_of(items: &[Item], read_plan: &dyn Fn(&str) -> Option<String>) -> Vec<Value> {
    let mut plans: Vec<Map<String, Value>> = Vec::new();
    let mut seen = HashSet::new();
    let mut files: js::OrderedMap<Value> = js::OrderedMap::new();
    for it in items {
        let g = lock(it);
        if str_field(&g.obj, "role").as_deref() != Some("tool") {
            continue;
        }
        if let Some(Value::String(plan)) = g.obj.get("plan") {
            if !plan.is_empty() && !seen.contains(js::trim(plan)) {
                seen.insert(js::trim(plan).to_string());
                let done = js::truthy(g.obj.get("done"));
                let status = if !done {
                    "Awaiting approval"
                } else if js::truthy(g.obj.get("error")) {
                    "Not approved"
                } else {
                    "Approved"
                };
                let mut p = Map::new();
                if let Some(id) = g.obj.get("id") {
                    p.insert("id".into(), id.clone());
                }
                p.insert("text".into(), json!(plan));
                p.insert("ts".into(), g.obj.get("ts").cloned().unwrap_or(Value::Null));
                p.insert("kind".into(), json!("plan"));
                p.insert("status".into(), json!(status));
                plans.push(p);
            }
        }
        if let Some(Value::String(path)) = g.obj.get("planPath") {
            if !path.is_empty() {
                files.set(path.clone(), g.obj.get("ts").cloned().unwrap_or(Value::Null));
            }
        }
    }
    for (file, ts) in files.iter() {
        let Some(text) = read_plan(file) else { continue };
        if js::trim(&text).is_empty() || seen.contains(js::trim(&text)) {
            continue;
        }
        let mut p = Map::new();
        p.insert("id".into(), json!(format!("file:{file}")));
        p.insert("text".into(), json!(text));
        p.insert("ts".into(), ts.clone());
        p.insert("kind".into(), json!("draft"));
        p.insert("status".into(), json!("Draft"));
        p.insert("path".into(), json!(file));
        plans.push(p);
    }
    for p in &mut plans {
        let text = p.get("text").and_then(|t| t.as_str()).unwrap_or("").to_string();
        let title = PLAN_TITLE
            .as_ref()
            .and_then(|re| re.exec_at(&text, 0))
            .and_then(|m| m.groups.first().copied().flatten())
            .filter(|(a, b)| b > a)
            .map(|(a, b)| js::trim(&text[a..b]).to_string())
            .unwrap_or_else(|| "Plan".into());
        p.insert("title".into(), json!(title));
    }
    plans.into_iter().map(Value::Object).collect()
}
// ─────────────────────────────────────────────────────────

// ───── View ────────────────────────────────────────────────────
/// `list.slice(-limit)`'s start index, JS rules (limit 0 keeps everything).
fn tail_start(len: usize, limit: i64) -> usize {
    let start = -(limit as i128);
    if start < 0 {
        (len as i128 + start).max(0) as usize
    } else {
        (start as usize).min(len)
    }
}

/// The pane's payload: the main file's items with each subagent's items nested under the Agent call
/// that started it. subs: (toolUseId, transcript). Attached after every file is fed, so a subagent
/// spawned by another subagent still finds its parent. Answers { items, truncated, plans, sql, model }.
pub fn view(main: &Transcript, subs: &[(Option<String>, &Transcript)], tools: &Tools, read_plan: &dyn Fn(&str) -> Option<String>, limit: i64) -> Value {
    for (id, sub) in subs {
        let Some(id) = id.as_deref().filter(|s| !s.is_empty()) else { continue };
        if let Some(parent) = tools.get(id) {
            let children = sub.items[tail_start(sub.items.len(), limit)..].to_vec();
            lock(parent).children = Some(children);
        }
    }
    let items = &main.items;
    let shown: Vec<Value> = items[tail_start(items.len(), limit)..].iter().map(item_value).collect();
    json!({
        "items": shown,
        "truncated": (items.len() as i128) > limit as i128,
        "plans": plans_of(items, read_plan),
        "sql": sql_of(items),
        "model": main.model,
    })
}
// ─────────────────────────────────────────────────────────
