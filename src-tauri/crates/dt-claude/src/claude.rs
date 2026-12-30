//! Chats driven from the app through claude.exe (the Agent SDK's protocol,
//! claude_stream.rs). The Claude binary is the native Claude CLI (%USERPROFILE%/.local/bin), looked up on
//! every session start, so a `claude update` is picked up without a restart.
//!
//! Events (all windows): 'chat' (the page's chat:event), 'permission', 'permission-done', 'auto-allowed'
//! (approvals.rs, re-emitted under the same names), 'rate-limit' (usage.rs re-reads /usage) and 'cut-off'
//! (a working chat was cut off, and whether it was continued; see "Cut-off chats").
use crate::approvals::{js_str, now_ms, plan_auto_allow, plan_auto_allow_on, truthy, Approvals, HoldReq};
use crate::claude_stream::{lock, CanUseTool, Input, Query, QueryOptions, ToolPermissionContext};
use crate::logic::detail_of;
use crate::unfinished::{self, Unfinished};
use dt_core::{chat_rules, dirs, file_types, CallResult, Emitter};
use futures_util::future::BoxFuture;
use futures_util::FutureExt;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::task::AbortHandle;

/// The composer's permission-mode ids, in menu order (ChatRules.CYCLE), and its efforts.
pub const MODES: &[&str] = chat_rules::CYCLE;
pub const EFFORTS: &[&str] = chat_rules::EFFORTS;
const PROBE_MS: u64 = 2 * 60 * 1000;
/// A prewarmed process nobody claimed is closed after this.
const SPARE_MS: u64 = 5 * 60 * 1000;
/// Streamed text is batched this long per chat before it crosses IPC.
const DELTA_MS: u64 = 30;
const LIST_TIMEOUT_MS: u64 = 30000;
/// Before a chat whose process died is continued, and between tries while Claude Code updates.
const CONTINUE_WAIT_MS: u64 = 2000;
/// How long a continue waits for a Claude Code update to end.
const UPDATE_WAIT_MS: u64 = 10 * 60 * 1000;
/// A page that loads this long after a cut-off is not told about it any more.
const CUT_OFF_NEWS_MS: u64 = 10 * 60 * 1000;
const TOOL_BLOCKS: &[&str] = &["tool_use", "server_tool_use", "mcp_tool_use"];

/// path.resolve(): absolute, '.' and '..' folded, separators made native.
fn resolve_path(p: &str) -> PathBuf {
    let p = Path::new(p);
    let abs = if p.is_absolute() { p.to_path_buf() } else { std::env::current_dir().unwrap_or_default().join(p) };
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Same folder, however the page spelled it. Deliberately not Paths.same (renderer/lib/paths.js): this
/// resolves relative paths and '..', folds case only on Windows, and an empty side never matches.
pub fn same_dir(a: &str, b: &str) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    let n = |p: &str| {
        let r = resolve_path(p).display().to_string();
        if cfg!(windows) {
            r.to_lowercase()
        } else {
            r
        }
    };
    n(a) == n(b)
}

/// The catalog key: a CLI upgraded in place (PATH binaries carry no version) changes path or mtime.
fn catalog_key(rt: &Runtime, cwd: &str) -> String {
    let mtime = std::fs::metadata(&rt.path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}|{}|{}|{}", rt.path.display(), mtime, rt.version, cwd)
}

// ───── Process limits ────────────────────────────────────────────────────
// Every live chat is one claude.exe with its own MCP servers (and so its own database connections).
// config.json "chats": idleCloseMinutes = an idle chat's process is closed after this (the chat resumes
// on its next message), maxLive = most chat processes at once; opening one more closes the oldest idle.
// A chat whose background tasks still run is not idle for this: they report back only to a live process.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ChatsConfig {
    pub idle_close_ms: u64,
    pub max_live: usize,
    /// Continue a chat that was cut off while it worked; off, the page only says so.
    pub auto_continue: bool,
}

/// Number(v) for the config values a person writes (numbers, numeric strings, booleans); None = NaN.
fn js_number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok().filter(|f| f.is_finite())
            }
        }
        _ => None,
    }
}

pub fn chats_config(cfg: &Value) -> ChatsConfig {
    let c = cfg.get("chats").cloned().unwrap_or(Value::Null);
    let num = |v: Option<&Value>, d: f64, lo: f64, hi: f64| -> f64 {
        match v {
            Some(v) if !v.is_null() && v.as_str() != Some("") => match js_number(v) {
                Some(n) => hi.min(lo.max((n + 0.5).floor())),
                None => d,
            },
            _ => d,
        }
    };
    let idle = num(c.get("idleCloseMinutes"), 10.0, 1.0, 240.0);
    ChatsConfig { idle_close_ms: (idle as u64) * 60 * 1000, max_live: num(c.get("maxLive"), 6.0, 1.0, 50.0) as usize, auto_continue: c.get("autoContinue") != Some(&Value::Bool(false)) }
}

/// A live chat as pick_evictions sees it.
#[derive(Clone, Debug)]
pub struct LiveChat {
    pub id: String,
    pub busy: bool,
    pub last_used: u64,
}

/// Ids of the chats to close so one more fits under maxLive: idle ones, least recently used first.
/// None = not enough idle chats (every other one is busy).
pub fn pick_evictions(live: &[LiveChat], max_live: usize) -> Option<Vec<String>> {
    let over = live.len() as i64 - max_live as i64 + 1;
    if over <= 0 {
        return Some(vec![]);
    }
    let mut idle: Vec<&LiveChat> = live.iter().filter(|c| !c.busy).collect();
    idle.sort_by_key(|c| c.last_used);
    if (idle.len() as i64) < over {
        return None;
    }
    Some(idle.into_iter().take(over as usize).map(|c| c.id.clone()).collect())
}
// ─────────────────────────────────────────────────────────

/// The promise is raced against the clock; nothing is left pending once it settles.
async fn with_timeout<T>(f: impl std::future::Future<Output = Result<T, String>>, ms: u64, what: &str) -> Result<T, String> {
    match tokio::time::timeout(Duration::from_millis(ms), f).await {
        Ok(r) => r,
        Err(_) => Err(format!("Claude did not answer{} within {} seconds.", if what.is_empty() { String::new() } else { format!(" {what}") }, ms / 1000)),
    }
}

// ───── Claude binary ────────────────────────────────────────────────────
/// Where claude.exe was found.
#[derive(Clone, Debug, PartialEq)]
pub struct Runtime {
    pub path: PathBuf,
    /// '' for a PATH or native-install binary.
    pub version: String,
    pub from: String,
}

impl Runtime {
    pub fn to_json(&self) -> Value {
        json!({ "path": self.path.display().to_string(), "version": self.version, "from": self.from })
    }
}

pub fn cmp_version(a: &str, b: &str) -> i64 {
    let part = |s: &str, i: usize| -> i64 { s.split('.').nth(i).and_then(|x| x.trim().parse::<i64>().ok()).unwrap_or(0) };
    for i in 0..3 {
        let (x, y) = (part(a, i), part(b, i));
        if x != y {
            return x - y;
        }
    }
    0
}

pub fn from_extensions() -> Option<Runtime> {
    from_extensions_in(&dirs::home())
}

fn from_extensions_in(home: &Path) -> Option<Runtime> {
    let exe = if cfg!(windows) { "claude.exe" } else { "claude" };
    let re = regex::Regex::new(r"^anthropic\.claude-code-(\d+\.\d+\.\d+)").ok()?;
    let mut best: Option<Runtime> = None;
    for root in [".vscode", ".vscode-insiders"].map(|d| home.join(d).join("extensions")) {
        let Ok(dirs) = std::fs::read_dir(&root) else { continue };
        let mut names: Vec<String> = dirs.filter_map(|d| d.ok()).map(|d| d.file_name().to_string_lossy().to_string()).collect();
        names.sort();
        for d in names {
            let Some(m) = re.captures(&d) else { continue };
            let bin = root.join(&d).join("resources").join("native-binary").join(exe);
            if !bin.exists() {
                continue;
            }
            let v = m[1].to_string();
            if best.as_ref().is_none_or(|b| cmp_version(&v, &b.version) > 0) {
                best = Some(Runtime { path: bin, version: v, from: "VS Code extension".into() });
            }
        }
    }
    best
}

/// Where Anthropic's native installer puts the CLI (%USERPROFILE%\.local\bin), checked by absolute path:
/// the app keeps the PATH it started with, so a CLI installed while it runs is not on it.
fn from_local_bin_in(home: &Path) -> Option<Runtime> {
    let bin = home.join(".local").join("bin").join(if cfg!(windows) { "claude.exe" } else { "claude" });
    bin.is_file().then(|| Runtime { path: bin, version: String::new(), from: "Claude CLI".into() })
}

/// The one binary chats run: the native Claude CLI. The VS Code extension's copy and any other `claude` on
/// PATH are not used (from_extensions only reports the extension's version for the Updates window).
fn resolve_in(home: &Path) -> Option<Runtime> {
    from_local_bin_in(home)
}

pub fn resolve_claude() -> Option<Runtime> {
    resolve_in(&dirs::home())
}

const NOT_FOUND: &str = "Claude is not installed. Open Get started to install it.";
const UPDATING: &str = "Claude Code is updating. Send again in a moment.";

/// What "Default" means for a folder: model and effort from user, then project, then local settings.
pub fn defaults(cwd: Option<&str>) -> Value {
    defaults_in(&dirs::home(), cwd)
}

fn defaults_in(home: &Path, cwd: Option<&str>) -> Value {
    let mut files = vec![home.join(".claude").join("settings.json")];
    if let Some(c) = cwd.filter(|c| !c.is_empty()) {
        files.push(Path::new(c).join(".claude").join("settings.json"));
        files.push(Path::new(c).join(".claude").join("settings.local.json"));
    }
    let (mut model, mut effort, mut ms) = (Value::Null, Value::Null, Map::new());
    for f in files {
        let Ok(text) = std::fs::read_to_string(&f) else { continue };
        let Ok(s) = serde_json::from_str::<Value>(&text) else { continue };
        if let Some(m) = s.get("model").filter(|v| v.is_string()) {
            model = m.clone();
        }
        if let Some(e) = s.get("effortLevel").filter(|v| v.is_string()) {
            effort = e.clone();
        }
        if let Some(o) = s.get("modelSettings").and_then(Value::as_object) {
            for (k, v) in o {
                ms.insert(k.clone(), v.clone());
            }
        }
    }
    json!({ "model": model, "effortLevel": effort, "modelSettings": ms })
}
// ─────────────────────────────────────────────────────────

// ───── Messages ────────────────────────────────────────────────────
/// Launched from a VS Code terminal the app inherits VS Code's entrypoint, which would file its sessions
/// under VS Code; pin it so they always show as SDK sessions. DEV_TOOL marks chats this app runs,
/// so the approvals bridge hook (bridge.rs) leaves their prompts to canUseTool.
pub fn child_env() -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| k != "CLAUDECODE" && k != "CLAUDE_CODE_ENTRYPOINT" && k != "DEV_TOOL").collect();
    // The SDK sets this on process.env when it loads, so every copy of it carries the flag.
    if !env.iter().any(|(k, _)| k == "NoDefaultCurrentDirectoryInExePath") {
        env.push(("NoDefaultCurrentDirectoryInExePath".into(), "1".into()));
    }
    env.push(("CLAUDE_CODE_ENTRYPOINT".into(), "sdk-ts".into()));
    env.push(("DEV_TOOL".into(), "1".into()));
    env
}

pub fn user_message(content: Value) -> Value {
    json!({ "type": "user", "message": { "role": "user", "content": content }, "parent_tool_use_id": null })
}

/// Why the CLI would not take a prompt back, for the page.
fn rewind_error(r: &Value) -> String {
    let s = |k: &str| r.get(k).and_then(Value::as_str).filter(|s| !s.is_empty());
    if s("reason") == Some("stale_target") {
        return "Claude can no longer take this message back.".into();
    }
    format!("Claude could not take the message back: {}", s("error").or(s("reason")).unwrap_or("no reason given"))
}

/// A prompt steered into a running turn: the uuid it was sent with (how unsend() names it) and its words.
#[derive(Debug, Clone, PartialEq)]
struct Steer {
    id: String,
    text: String,
}

/// A user message's words (a string, or its text blocks joined): how a replayed message is matched to
/// the steered prompt it echoes. Image blocks are left out, as the CLI may re-encode them.
pub fn content_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("text")).filter_map(|b| b.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n"),
        _ => String::new(),
    }
}

/// How long after a turn ends without its steered prompts they may still start the next turn (they
/// do within about two seconds); after that they are taken as dropped and the chat goes idle.
const STEER_WAIT_MS: u64 = 15_000;

/// How long an edited prompt waits for the turn it stops to end.
const REWIND_WAIT_MS: u64 = 15_000;

/// A message with attachments: images and PDFs go inline (Claude sees / reads them), and every file is
/// listed by path at the end so Claude can also open it with its tools (a video, an archive, …).
const INLINE_IMAGE: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];
const IMAGE_MAX: u64 = 5 * 1024 * 1024;
const PDF_MAX: u64 = 32 * 1024 * 1024;

pub fn message_content(text: &str, attachments: &Value) -> Result<Value, String> {
    use base64::Engine;
    let files: Vec<&Value> = attachments
        .as_array()
        .map(|a| a.iter().filter(|a| a.get("path").is_some_and(truthy) && Path::new(&js_str(a.get("path"))).exists()).take(20).collect())
        .unwrap_or_default();
    if files.is_empty() {
        return Ok(json!(text));
    }
    let size = |p: &str| std::fs::metadata(p).map(|m| m.len()).map_err(|e| e.to_string());
    let read = |p: &str| std::fs::read(p).map_err(|e| e.to_string());
    let b64 = |d: Vec<u8>| base64::engine::general_purpose::STANDARD.encode(d);
    let mut blocks = vec![];
    for a in &files {
        let p = js_str(a.get("path"));
        let ty = js_str(a.get("type"));
        let n = size(&p)?;
        if INLINE_IMAGE.contains(&ty.as_str()) && n <= IMAGE_MAX {
            blocks.push(json!({ "type": "image", "source": { "type": "base64", "media_type": ty, "data": b64(read(&p)?) } }));
        } else if ty == "application/pdf" && n <= PDF_MAX {
            blocks.push(json!({ "type": "document", "source": { "type": "base64", "media_type": "application/pdf", "data": b64(read(&p)?) } }));
        }
    }
    let mut list = vec![];
    for a in &files {
        let p = js_str(a.get("path"));
        let ty = js_str(a.get("type"));
        list.push(format!("- {} ({}, {})", p, if ty.is_empty() { "file".into() } else { ty }, file_types::fmt_bytes(size(&p)?)));
    }
    blocks.push(json!({ "type": "text", "text": format!("{text}\n\nAttached files:\n{}", list.join("\n")) }));
    Ok(Value::Array(blocks))
}

/// String(x) as JavaScript writes it, for the panel arguments the page passes.
fn js_to_string(v: Option<&Value>) -> String {
    match v {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(a)) => a.iter().map(|x| if x.is_null() { String::new() } else { js_to_string(Some(x)) }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".into(),
        Some(other) => other.to_string(),
    }
}
// ─────────────────────────────────────────────────────────

// ───── Chats ────────────────────────────────────────────────────
const QUESTION_TOOL: &str = "AskUserQuestion";

/// The content blocks of an SDK user / assistant message.
fn content_blocks(m: &Value) -> impl Iterator<Item = &Value> {
    m["message"]["content"].as_array().into_iter().flatten()
}

pub type ConfigFn = Arc<dyn Fn() -> Value + Send + Sync>;
pub type Resolver = Arc<dyn Fn() -> Option<Runtime> + Send + Sync>;

struct ChatState {
    session_id: Option<String>,
    cwd: String,
    closed: bool,
    busy: bool,
    timer: Option<AbortHandle>,
    model: Option<String>,
    effort: Option<String>,
    mode: String,
    ultracode: bool,
    spare: bool,
    claimed: bool,
    held: Vec<Value>,
    slash: bool,
    stream_id: Option<String>,
    buf: Vec<(String, Map<String, Value>)>,
    flush_timer: Option<AbortHandle>,
    commands_sig: Option<String>,
    last_used: u64,
    /// Prompts steered into a running turn that the CLI has not read yet: while any wait, a turn's end is
    /// not the chat's end, as the CLI runs them as the next turn.
    steers: Vec<Steer>,
    /// Steers given up on (a Stop, or STEER_WAIT_MS): if the CLI reads one after all, it starts a turn.
    dropped: Vec<Steer>,
    /// Gives up on unread steers a while after a turn ended without them (see STEER_WAIT_MS).
    steer_timer: Option<AbortHandle>,
    /// Background tasks (commands, agents, monitors) still running, by the CLI's own list. The chat is not
    /// busy for them, but its process must stay open: closed, it never hears that they finished.
    tasks: usize,
    /// A helper chat (a peer call's): its caller asks again, so it is never continued.
    helper: bool,
    /// The user stopped the last turn: what still runs in the background is not a task to continue.
    stopped: bool,
    /// Times this chat was continued since it last finished a turn (unfinished::MAX_TRIES).
    tries: u64,
}

impl ChatState {
    /// In a turn, or waiting for a background task to report back.
    fn working(&self) -> bool {
        self.busy || self.tasks > 0
    }
}

/// Why a chat was cut off: what Claude is told, and what the user is.
#[derive(Clone, Copy)]
enum CutOff {
    AppClosed,
    ProcessDied,
}

impl CutOff {
    fn prompt(self) -> String {
        let why = match self {
            CutOff::AppClosed => "Dev Tool was closed or restarted while you were working",
            CutOff::ProcessDied => "Your Claude process ended while you were working",
        };
        format!("{why}, so you were cut off. Carry on from where you stopped. First check what already took effect, so nothing is done twice, and start again any background command or agent that was cut off and is still needed. If you were waiting for my answer or my OK, ask me again. If the task was already finished, just say so.")
    }
    fn reason(self) -> &'static str {
        match self {
            CutOff::AppClosed => "Dev Tool was closed or restarted.",
            CutOff::ProcessDied => "Its Claude process ended.",
        }
    }
}

/// One of Claude's questions, by its tool_use id. The CLI asks for an answer only once the tool calls before
/// it have finished, which can be long after the question is written, so its card is shown from the message.
enum Question {
    /// The card is up and the CLI has not asked yet; the answer waits in the channel until it does.
    Early { req_id: String, answer: tokio::sync::oneshot::Receiver<Value> },
    /// The CLI has asked: its message, read later, must not raise a second card.
    Asked,
}

pub(crate) struct Chat {
    id: String,
    input: Arc<Input>,
    q: OnceLock<Arc<Query>>,
    s: Mutex<ChatState>,
    questions: Mutex<HashMap<String, Question>>,
}

impl Chat {
    fn q(&self) -> Option<Arc<Query>> {
        self.q.get().cloned()
    }
    fn st(&self) -> std::sync::MutexGuard<'_, ChatState> {
        lock(&self.s)
    }
    fn closed(&self) -> bool {
        self.st().closed
    }
}

struct Catalog {
    models: Value,
    commands: Value,
    cwd: String,
}

struct Probe {
    q: Arc<Query>,
    input: Arc<Input>,
    keep: bool,
    timer: Option<AbortHandle>,
    gen: u64,
}

struct Spare {
    chat: Arc<Chat>,
    key: String,
    cwd: String,
    timer: AbortHandle,
}

#[derive(Default)]
struct State {
    chats: Vec<Arc<Chat>>, // chatId -> chat, in insertion order (a JS Map)
    catalog: HashMap<String, Catalog>,
    probes: HashMap<String, Probe>,
    spare: Option<Spare>,
    probe_gen: u64,
}

struct Inner {
    emitter: Emitter,
    get_config: ConfigFn,
    approvals: Arc<Approvals>,
    seq: Arc<AtomicU64>,
    st: Mutex<State>,
    resolver: Mutex<Resolver>,
    extra_env: Mutex<Vec<(String, String)>>,
    /// cwd → `--mcp-config` for chats that may call Codex (the peer tools); helper chats never get it.
    peer: Mutex<Option<PeerFn>>,
    /// Headless asks (Chats::ask) waiting on their chat's turn result: chat id → its answer.
    waiters: Mutex<HashMap<String, tokio::sync::oneshot::Sender<Result<String, String>>>>,
    /// Helper chat id → the chat (either engine) whose peer call started it; its cards show in that chat.
    owners: Mutex<HashMap<String, String>>,
    /// The Claude engine switch: off, no folder gets a prewarmed process.
    prewarm_on: AtomicBool,
    /// Claude Code is being updated: no new claude.exe starts until the update ends (engines.rs).
    paused: AtomicBool,
    /// The chats working right now, on disk (unfinished.rs).
    unfinished: Unfinished,
    /// This run's 'cut-off' notices, for a page that loads after they were sent.
    cut_offs: Mutex<Vec<Value>>,
}

/// (cwd, chat id) → the `--mcp-config` value ({ mcpServers }) giving a chat the peer tools, or None.
pub type PeerFn = Arc<dyn Fn(&str, &str) -> Option<Value> + Send + Sync>;
/// A peer call can run a whole helper turn; Claude's default MCP tool timeout would cut it off.
const PEER_TOOL_TIMEOUT_MS: &str = "1800000";
const ASK_DEADLINE: Duration = Duration::from_secs(30 * 60);

/// Fields of a send/open request (the page's chat:send).
#[derive(Default, Clone)]
struct Settings {
    /// None = not given (undefined); Some(None) = given but empty (null / '').
    model: Option<Option<String>>,
    effort: Option<String>,
    mode: Option<String>,
    ultracode: Option<bool>,
    /// A helper chat started by a peer call: no peer tools of its own (depth 1), no prewarmed process.
    helper: bool,
    /// The chat whose peer call started this helper.
    owner: Option<String>,
}

impl Settings {
    fn from(req: &Value) -> Settings {
        Settings {
            model: req.get("model").map(|m| if truthy(m) { Some(js_str(Some(m))) } else { None }),
            effort: req.get("effort").and_then(Value::as_str).map(String::from),
            mode: req.get("mode").and_then(Value::as_str).map(String::from),
            ultracode: req.get("ultracode").map(truthy),
            helper: req.get("helper").is_some_and(truthy),
            owner: req.get("owner").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from),
        }
    }
}

#[derive(Clone)]
pub struct Chats {
    inner: Arc<Inner>,
}

impl Chats {
    /// get_config: () => the app config (its "approvals" block decides plan-mode auto-allow, "chats" the
    /// process limits).
    pub fn new(emitter: Emitter, get_config: ConfigFn) -> Chats {
        let seq = Arc::new(AtomicU64::new(0));
        let inner = Arc::new_cyclic(|weak: &std::sync::Weak<Inner>| {
            let s2 = seq.clone();
            let w = weak.clone();
            // Permission prompts of these chats and of the hook bridge (bridge.rs). reqIds share seq with
            // chat ids, and a plan approval switches the chat's mode here.
            let approvals = Approvals::new(
                emitter.clone(),
                Some(Box::new(move || s2.fetch_add(1, Ordering::SeqCst) + 1)),
                Some(Box::new(move |chat_id: Option<&str>, mode: &str| {
                    if let (Some(inner), Some(id)) = (w.upgrade(), chat_id) {
                        if let Some(c) = inner.get(id) {
                            c.st().mode = mode.to_string();
                            inner.track(&c);
                        }
                    }
                })),
            );
            Inner {
                emitter,
                get_config,
                approvals: Arc::new(approvals),
                seq,
                st: Mutex::new(State::default()),
                resolver: Mutex::new(Arc::new(resolve_claude)),
                extra_env: Mutex::new(vec![]),
                peer: Mutex::new(None),
                waiters: Mutex::new(HashMap::new()),
                owners: Mutex::new(HashMap::new()),
                prewarm_on: AtomicBool::new(true),
                paused: AtomicBool::new(false),
                unfinished: Unfinished::default(),
                cut_offs: Mutex::new(vec![]),
            }
        });
        Chats { inner }
    }

    /// Gives new chats the peer tools (ask_codex): cwd → `--mcp-config` value. None turns them off.
    pub fn set_peer(&self, f: Option<PeerFn>) {
        *lock(&self.inner.peer) = f;
    }

    /// A headless helper turn for the peer tools: starts (or continues, with session_id) a chat in `cwd`
    /// with no peer tools of its own, and answers with the turn's final text and the session id. Its
    /// permission prompts still raise cards in the page.
    /// owner: the calling chat's id, so this helper's permission cards show in the caller's panel.
    pub async fn ask(&self, prompt: &str, cwd: &str, session_id: Option<String>, owner: Option<String>) -> Result<(String, String), String> {
        let req = json!({ "prompt": prompt, "cwd": cwd, "sessionId": session_id, "helper": true, "mode": "default", "owner": owner });
        let (tx, rx) = tokio::sync::oneshot::channel();
        let r = self.inner.send_with(&req, Some(tx)).await?;
        if r["ok"] != json!(true) {
            return Err(js_str(r.get("error")));
        }
        let id = js_str(r.get("chatId"));
        let answer = match tokio::time::timeout(ASK_DEADLINE, rx).await {
            Ok(Ok(a)) => a,
            Ok(Err(_)) => Err("Claude stopped before answering.".into()),
            Err(_) => {
                lock(&self.inner.waiters).remove(&id);
                Err("Claude did not answer within 30 minutes.".into())
            }
        }?;
        let sid = self.inner.get(&id).and_then(|c| c.st().session_id.clone()).unwrap_or_default();
        Ok((answer, sid))
    }

    /// The Approvals these chats and the bridge share.
    pub fn approvals(&self) -> Arc<Approvals> {
        self.inner.approvals.clone()
    }

    /// Test aid: where claude.exe comes from, and variables added to every child's environment.
    #[doc(hidden)]
    pub fn set_resolver(&self, r: Resolver) {
        *lock(&self.inner.resolver) = r;
    }
    #[doc(hidden)]
    pub fn set_extra_env(&self, env: Vec<(String, String)>) {
        *lock(&self.inner.extra_env) = env;
    }

    pub fn runtime(&self) -> Value {
        self.inner.runtime()
    }

    /// A live chat of this app runs that session (the bridge leaves its prompts to canUseTool).
    pub fn has_session(&self, session_id: &str) -> bool {
        self.inner.by_session(session_id).is_some()
    }

    pub async fn lists(&self, cwd: Option<&str>) -> Result<Value, String> {
        self.inner.lists(cwd).await
    }

    pub async fn reload_commands(&self, cwd: Option<&str>) -> Result<Value, String> {
        self.inner.reload_commands(cwd).await
    }

    /// Starts a new session (no sessionId) or continues one (sessionId, resumed if no live chat has it).
    /// Err = a thrown error (the IPC layer answers { ok: false, error }).
    pub async fn send(&self, req: &Value) -> Result<Value, String> {
        self.inner.send(req).await
    }

    pub async fn set_options(&self, req: &Value) -> Value {
        self.inner.set_options(req).await
    }

    pub async fn interrupt(&self, req: &Value) -> Value {
        self.inner.interrupt(req).await
    }

    pub async fn control(&self, req: &Value) -> Value {
        self.inner.control(req).await
    }

    /// The page's answer to a permission card (IPC chat:reply).
    pub fn reply(&self, req: &Value) -> Value {
        self.inner.approvals.reply(req)
    }

    /// Registers a permission prompt and shows it on the page as a card. Returns the reqId.
    pub fn hold(&self, h: HoldReq) -> String {
        self.inner.approvals.hold(h)
    }

    /// Drops a prompt without answering it: the host answered or abandoned it elsewhere.
    pub fn cancel(&self, req_id: &str) -> bool {
        self.inner.approvals.cancel(req_id)
    }

    /// Bridge prompts of a session as (reqId, ask) pairs (all, or those with one of the given sigs).
    pub fn bridge_asks(&self, session_id: Option<&str>, sigs: Option<&[String]>) -> Vec<(String, crate::approvals::AskInfo)> {
        self.inner.approvals.bridge_asks(session_id, sigs)
    }

    pub fn state(&self) -> Value {
        self.inner.state()
    }

    // ───── Adapters for the other crates ────────────────────────────────────────────────────
    /// send() as dt-fs SendQueue's SendFn takes it.
    #[allow(clippy::type_complexity)]
    pub fn send_fn(&self) -> Arc<dyn Fn(Value) -> BoxFuture<'static, Result<Value, String>> + Send + Sync> {
        let c = self.clone();
        Arc::new(move |req| {
            let c = c.clone();
            async move { c.send(&req).await }.boxed()
        })
    }

    /// state() as dt-proc ChatsHandle.state takes it.
    pub fn state_fn(&self) -> Arc<dyn Fn() -> BoxFuture<'static, Vec<Value>> + Send + Sync> {
        let c = self.clone();
        Arc::new(move || {
            let v = c.state().as_array().cloned().unwrap_or_default();
            async move { v }.boxed()
        })
    }

    /// control() as dt-proc ChatsHandle.control takes it.
    pub fn control_fn(&self) -> Arc<dyn Fn(Value) -> BoxFuture<'static, CallResult> + Send + Sync> {
        let c = self.clone();
        Arc::new(move |req| {
            let c = c.clone();
            async move { Ok(c.control(&req).await) }.boxed()
        })
    }
    // ─────────────────────────────────────────────────────────

    /// Saves the working chats to `file` from now on, and reads the ones the last run left there.
    pub fn keep_unfinished(&self, file: PathBuf) {
        self.inner.unfinished.open(file);
    }

    /// Continues every chat the last run left working. The app calls it once at start, after the last
    /// run's processes are gone. claude_on: the Claude engine switch.
    pub async fn continue_unfinished(&self, claude_on: bool) {
        for e in self.inner.unfinished.list() {
            self.inner.continue_chat(&e.session_id, CutOff::AppClosed, claude_on).await;
        }
    }

    /// The user signed out: the chats are over, not cut off.
    pub fn forget_unfinished(&self) {
        self.inner.unfinished.clear();
    }

    pub fn close(&self, chat_id: &str) {
        if let Some(sid) = self.inner.get(chat_id).and_then(|c| c.st().session_id.clone()) {
            self.inner.unfinished.remove(&sid);
        }
        self.inner.close(chat_id, false, None);
    }

    /// Every chat, probe and the prewarmed process are closed (the app quits).
    pub fn close_all(&self) {
        self.inner.close_all();
    }

    /// The Claude engine switch. Off: no prewarmed process, and the kept probes (the usage meter's) are
    /// closed. Live chats are left alone, so a session opened while Claude is off still runs.
    pub fn set_enabled(&self, on: bool) {
        self.inner.prewarm_on.store(on, Ordering::SeqCst);
        if !on {
            self.inner.drop_spare();
            self.drop_kept_probes();
        }
    }

    /// Closes the kept probes (the usage meter's). A process started while signed out keeps answering
    /// "no plan limits" after sign-in, so the app calls this when Claude becomes signed in.
    pub fn drop_kept_probes(&self) {
        let kept: Vec<String> = lock(&self.inner.st).probes.iter().filter(|(_, p)| p.keep).map(|(k, _)| k.clone()).collect();
        for k in kept {
            self.inner.drop_probe(&k);
        }
    }

    /// Closes the waiting prewarmed process, so the next chat starts with the tools in effect now.
    pub fn drop_prewarmed(&self) {
        self.inner.drop_spare();
    }

    /// A chat of this module is in a turn (headless asks included) or has a background task running.
    pub fn any_busy(&self) -> bool {
        lock(&self.inner.st).chats.iter().any(|c| c.st().working())
    }

    /// Claude Code update: on = every idle chat process closes the way the idle timeout closes it (its next
    /// message resumes the session on the new claude.exe), probes and the prewarmed process close, and no
    /// new process starts until off. Chats that work (a turn or a background task) are left running.
    pub fn pause_for_update(&self, on: bool) {
        self.inner.paused.store(on, Ordering::SeqCst);
        if !on {
            return;
        }
        let idle: Vec<String> = lock(&self.inner.st).chats.iter().filter(|c| !c.st().working()).map(|c| c.id.clone()).collect();
        for id in idle {
            self.inner.close(&id, false, Some("idle"));
        }
        let keys: Vec<String> = lock(&self.inner.st).probes.keys().cloned().collect();
        for k in keys {
            self.inner.drop_probe(&k);
        }
        self.inner.drop_spare();
    }

    /// IPC: the chat:* channels the app routes to this module (the send queue's chat:queue*
    /// channels belong to the send queue, which calls send()).
    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> CallResult {
        let arg = |i: usize| args.get(i).cloned().unwrap_or(Value::Null);
        let req = || {
            let r = arg(0);
            if truthy(&r) {
                r
            } else {
                json!({})
            }
        };
        let lists_reply = |r: Result<Value, String>| match r {
            Ok(v) => {
                let mut o = Map::new();
                o.insert("ok".into(), json!(true));
                if let Some(m) = v.as_object() {
                    o.extend(m.clone());
                }
                Value::Object(o)
            }
            Err(e) => json!({ "ok": false, "error": e, "models": [], "commands": [] }),
        };
        let cwd = arg(0);
        let cwd = if truthy(&cwd) { Some(js_str(Some(&cwd))) } else { None };
        Ok(match name {
            "chat:runtime" => self.runtime(),
            "chat:lists" => lists_reply(self.lists(cwd.as_deref()).await),
            "chat:send" => match self.send(&req()).await {
                Ok(v) => v,
                Err(e) => json!({ "ok": false, "error": e }),
            },
            "chat:options" => self.set_options(&req()).await,
            "chat:interrupt" => self.interrupt(&req()).await,
            "chat:unsend" => self.inner.unsend(&req()).await,
            "chat:reply" => self.reply(&req()),
            "chat:state" => self.state(),
            "chat:control" => self.control(&req()).await,
            "chat:cards" => Value::Array(self.inner.approvals.cards()),
            "chat:cutOffs" => Value::Array(lock(&self.inner.cut_offs).iter().filter(|e| now_ms().saturating_sub(e["at"].as_u64().unwrap_or(0)) < CUT_OFF_NEWS_MS).cloned().collect()),
            "chat:reloadCommands" => lists_reply(self.reload_commands(cwd.as_deref()).await),
            _ => return Err(format!("No handler registered for '{name}'")),
        })
    }
}

impl Inner {
    fn emit(&self, ev: Value) {
        self.emitter.emit("chat", ev);
    }

    /// The CLI to start a process with; None while an update runs (see `not_found`).
    fn resolve(&self) -> Option<Runtime> {
        if self.paused.load(Ordering::SeqCst) {
            return None;
        }
        self.resolve_any()
    }

    /// The CLI, update or not: for reading where it is, never for starting it.
    fn resolve_any(&self) -> Option<Runtime> {
        let r = lock(&self.resolver).clone();
        r()
    }

    fn not_found(&self) -> &'static str {
        if self.paused.load(Ordering::SeqCst) {
            UPDATING
        } else {
            NOT_FOUND
        }
    }

    fn runtime(&self) -> Value {
        match self.resolve_any() {
            Some(r) => {
                let mut o = json!({ "ok": true });
                if let (Some(o), Value::Object(m)) = (o.as_object_mut(), r.to_json()) {
                    o.extend(m);
                }
                o
            }
            None => json!({ "ok": false, "error": NOT_FOUND }),
        }
    }

    /// A helper's cards name the chat that called it, so the page shows them in that chat's panel.
    fn helper_meta(&self, chat_id: &str) -> Map<String, Value> {
        let mut m = Map::new();
        if let Some(o) = lock(&self.owners).get(chat_id) {
            m.insert("ownerChatId".into(), json!(o));
            m.insert("helper".into(), json!("claude"));
        }
        m
    }

    /// The peer tools for a new chat; a helper never gets them (depth 1).
    fn peer_config(&self, cwd: &str, chat_id: &str, helper: bool) -> Option<Value> {
        if helper {
            return None;
        }
        lock(&self.peer).clone().and_then(|f| f(cwd, chat_id))
    }

    fn env(&self) -> Vec<(String, String)> {
        let mut e = child_env();
        if lock(&self.peer).is_some() && !e.iter().any(|(k, _)| k == "MCP_TOOL_TIMEOUT") {
            e.push(("MCP_TOOL_TIMEOUT".into(), PEER_TOOL_TIMEOUT_MS.into()));
        }
        for (k, v) in lock(&self.extra_env).iter() {
            e.retain(|(x, _)| x != k);
            e.push((k.clone(), v.clone()));
        }
        e
    }

    fn get(&self, id: &str) -> Option<Arc<Chat>> {
        lock(&self.st).chats.iter().find(|c| c.id == id).cloned()
    }

    fn by_session(&self, session_id: &str) -> Option<Arc<Chat>> {
        let chats = lock(&self.st).chats.clone();
        chats.into_iter().find(|c| {
            let s = c.st();
            s.session_id.as_deref() == Some(session_id) && !s.closed
        })
    }

    fn live_in(&self, cwd: &str) -> Option<Arc<Chat>> {
        let chats = lock(&self.st).chats.clone();
        chats.into_iter().find(|c| {
            let s = c.st();
            !s.closed && same_dir(&s.cwd, cwd)
        })
    }

    /// (chatId && chats.get(chatId)) || (sessionId && bySession(sessionId))
    fn find(&self, req: &Value) -> Option<Arc<Chat>> {
        req.get("chatId").and_then(Value::as_str).filter(|s| !s.is_empty()).and_then(|id| self.get(id)).or_else(|| {
            req.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).and_then(|s| self.by_session(s))
        })
    }

    // ───── Lists ────────────────────────────────────────────────────
    /// Models and commands without sending anything. Read from a live chat in the folder when there is
    /// one; otherwise from the folder's prewarmed chat process (a streaming query that is never given a
    /// message still completes its handshake), which then waits for the folder's first send().
    async fn lists(self: &Arc<Self>, cwd: Option<&str>) -> Result<Value, String> {
        let Some(rt) = self.resolve() else { return Ok(json!({ "models": [], "commands": [], "defaults": defaults(cwd) })) };
        let k = catalog_key(&rt, cwd.unwrap_or(""));
        let v = cwd.filter(|c| !c.is_empty() && Path::new(c).exists());
        let live = v.and_then(|v| self.live_in(v));
        let cached = lock(&self.st).catalog.get(&k).map(|c| (c.models.clone(), c.commands.clone()));
        let warm = self.prewarm_on.load(Ordering::SeqCst);
        if let Some((models, commands)) = cached {
            if let (Some(v), None, true) = (v, &live, warm) {
                self.prewarm(v, &rt); // the first send just starts cold if this fails
            }
            return Ok(json!({ "models": models, "commands": commands, "defaults": defaults(cwd) }));
        }
        // Claude switched off: no process starts for the lists. A session that runs anyway answers through
        // its live chat once it is open.
        if !warm && live.is_none() {
            return Ok(json!({ "models": [], "commands": [], "defaults": defaults(cwd) }));
        }
        let q = match (&live, v) {
            (Some(l), _) => l.q(),
            (None, Some(v)) if warm => self.prewarm(v, &rt).q(),
            _ => None,
        };
        let Some(q) = q else { return self.lists_from(cwd, &rt, k).await };
        let (models, commands) = match with_timeout(async { tokio::try_join!(q.supported_models(), q.supported_commands()) }, LIST_TIMEOUT_MS, "the model and command lists").await {
            Ok(r) => r,
            // The chat or spare closed before its handshake answered (another folder's prewarm replaced
            // the spare, or the live chat was closed): a throwaway process in the folder answers instead.
            Err(e) if e == crate::claude_stream::CLOSED => return self.lists_from(cwd, &rt, k).await,
            Err(e) => return Err(e),
        };
        self.store_catalog(Some(&rt), cwd.unwrap_or(""), Some(models.clone()), &commands, false);
        Ok(json!({ "models": models, "commands": commands, "defaults": defaults(cwd) }))
    }

    /// A throwaway process answers: in the folder when it exists, else in the home folder. Used when no
    /// live chat or spare can answer, or when one closed before answering.
    async fn lists_from(self: &Arc<Self>, cwd: Option<&str>, rt: &Runtime, k: String) -> Result<Value, String> {
        let dir = cwd.filter(|c| !c.is_empty() && Path::new(c).exists()).map(PathBuf::from).unwrap_or_else(dirs::home);
        let (input, rx) = Input::new();
        let q = Query::spawn(
            rx,
            QueryOptions {
                cwd: dir,
                env: Some(self.env()),
                path_to_claude_code_executable: rt.path.clone(),
                setting_sources: Some(vec!["user".into(), "project".into(), "local".into()]),
                ..Default::default()
            },
        );
        let q2 = q.clone();
        tokio::spawn(async move { q2.drain().await });
        let r = with_timeout(async { tokio::try_join!(q.supported_models(), q.supported_commands()) }, LIST_TIMEOUT_MS, "the model and command lists").await;
        input.end();
        q.close();
        let (models, commands) = r?;
        lock(&self.st).catalog.insert(k, Catalog { models: models.clone(), commands: commands.clone(), cwd: cwd.unwrap_or("").to_string() });
        Ok(json!({ "models": models, "commands": commands, "defaults": defaults(cwd) }))
    }

    /// Caches a folder's lists. models None = keep the cached ones (a commands-only update). Emits
    /// {type:'commands', cwd, commands} when a cached list changed; returns whether it did.
    fn store_catalog(&self, rt: Option<&Runtime>, cwd: &str, models: Option<Value>, commands: &Value, quiet: bool) -> bool {
        let rt = match rt {
            Some(r) => r.clone(),
            None => match self.resolve_any() {
                Some(r) => r,
                None => return false,
            },
        };
        if !commands.is_array() {
            return false;
        }
        let k = catalog_key(&rt, cwd);
        let changed = {
            let mut st = lock(&self.st);
            let had = st.catalog.get(&k).map(|c| (c.models.clone(), c.commands.clone()));
            if models.is_none() && had.is_none() {
                return false;
            }
            let models = models.or_else(|| had.as_ref().map(|h| h.0.clone())).unwrap_or(Value::Null);
            st.catalog.insert(k, Catalog { models, commands: commands.clone(), cwd: cwd.to_string() });
            had.is_some_and(|h| h.1 != *commands)
        };
        if changed && !quiet {
            self.emit(json!({ "type": "commands", "cwd": cwd, "commands": commands }));
        }
        changed
    }

    /// Forgets a folder's cached lists, re-reads skills and plugins in its live chats, and answers with
    /// fresh lists. A prewarmed process for the folder is replaced, so it starts with what is on disk now.
    async fn reload_commands(self: &Arc<Self>, cwd: Option<&str>) -> Result<Value, String> {
        let c = cwd.unwrap_or("");
        let spare_here = {
            let mut st = lock(&self.st);
            st.catalog.retain(|_, e| !(same_dir(&e.cwd, c) || (c.is_empty() && e.cwd.is_empty())));
            st.spare.as_ref().is_some_and(|s| same_dir(&s.chat.st().cwd, c))
        };
        if spare_here {
            self.drop_spare();
        }
        let chats: Vec<Arc<Chat>> = lock(&self.st).chats.clone().into_iter().filter(|x| {
            let s = x.st();
            !s.closed && same_dir(&s.cwd, c)
        }).collect();
        for chat in chats {
            let Some(q) = chat.q() else { continue };
            let mut fresh: Option<Value> = None;
            let mut skills: Vec<Value> = vec![];
            if let Ok(r) = q.reload_skills().await {
                skills = r.get("skills").and_then(Value::as_array).cloned().unwrap_or_default();
            }
            // Held when applying would change the tool list under a cached prompt; the chat keeps its tools.
            if let Ok(r) = q.reload_plugins(true).await {
                if truthy(&r) && !r.get("held").is_some_and(truthy) && r.get("commands").is_some_and(Value::is_array) {
                    fresh = r.get("commands").cloned();
                }
            }
            let cmds = match fresh {
                Some(f) => Ok(f),
                None => q.supported_commands().await,
            };
            if let Ok(Value::Array(cmds)) = cmds {
                let have: Vec<Value> = cmds.iter().map(|x| x.get("name").cloned().unwrap_or(Value::Null)).collect();
                let mut all = cmds.clone();
                for s in skills {
                    if truthy(&s) && !have.contains(&s.get("name").cloned().unwrap_or(Value::Null)) {
                        all.push(s);
                    }
                }
                let (id, sid, ccwd) = {
                    let s = chat.st();
                    (chat.id.clone(), s.session_id.clone(), s.cwd.clone())
                };
                self.emit(json!({ "type": "commands", "chatId": id, "sessionId": sid, "cwd": ccwd, "commands": all }));
            }
        }
        let out = self.lists(cwd).await?;
        self.emit(json!({ "type": "commands", "cwd": cwd, "commands": out["commands"] }));
        Ok(out)
    }
    // ─────────────────────────────────────────────────────────

    // ───── Prewarm ────────────────────────────────────────────────────
    // One chat process started ahead of the folder's first message (when the page loads that folder's
    // lists), so the first prompt skips the process start and handshake. It is an ordinary chat with
    // default settings that is not registered yet: open() claims it when the folder and the Claude binary
    // match and no session is resumed, then applies model, effort, mode and ultracode through the same
    // control calls a live chat uses. At most one; closed after 5 minutes unclaimed.
    // open() starts the process synchronously here, so the JS `warming` promise that deduped two
    // prewarms racing the SDK import is not needed: the second call finds the spare already set.
    fn prewarm(self: &Arc<Self>, cwd: &str, rt: &Runtime) -> Arc<Chat> {
        let key = catalog_key(rt, ""); // the binary; the folder is matched with same_dir
        {
            let mut st = lock(&self.st);
            if let Some(s) = st.spare.as_mut() {
                if s.key == key && same_dir(&s.cwd, cwd) && !s.chat.closed() {
                    s.timer.abort();
                    s.timer = self.spare_timer();
                    return s.chat.clone();
                }
            }
        }
        self.drop_spare();
        let chat = self.open(None, cwd, Settings::default(), rt, true);
        self.drop_spare(); // another folder's spare started meanwhile: keep the newest only
        let timer = self.spare_timer();
        lock(&self.st).spare = Some(Spare { chat: chat.clone(), key, cwd: cwd.to_string(), timer });
        chat
    }

    fn spare_timer(self: &Arc<Self>) -> AbortHandle {
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(SPARE_MS)).await;
            me.drop_spare();
        })
        .abort_handle()
    }

    fn drop_spare(&self) {
        let Some(s) = lock(&self.st).spare.take() else { return };
        s.timer.abort();
        let chat = s.chat;
        {
            let mut cs = chat.st();
            if cs.closed {
                return;
            }
            cs.closed = true;
            if let Some(t) = cs.flush_timer.take() {
                t.abort();
            }
        }
        chat.input.end();
        if let Some(q) = chat.q() {
            q.close();
        }
    }

    /// The prewarmed chat for this folder and binary, now registered as a real chat; None if none fits.
    fn claim_spare(&self, cwd: &str, rt: &Runtime, session_id: Option<&str>) -> Option<Arc<Chat>> {
        let chat = {
            let mut st = lock(&self.st);
            let s = st.spare.as_ref()?;
            if session_id.is_some() || s.chat.closed() || s.key != catalog_key(rt, "") || !same_dir(&s.cwd, cwd) {
                return None;
            }
            let s = st.spare.take()?;
            s.timer.abort();
            st.chats.push(s.chat.clone());
            s.chat
        };
        let (held, sid) = {
            let mut cs = chat.st();
            cs.spare = false;
            (std::mem::take(&mut cs.held), cs.session_id.clone())
        };
        for mut ev in held {
            if !ev.get("sessionId").is_some_and(truthy) {
                ev["sessionId"] = json!(sid);
            }
            self.emit(ev);
        }
        Some(chat)
    }
    // ─────────────────────────────────────────────────────────

    async fn send(self: &Arc<Self>, req: &Value) -> Result<Value, String> {
        self.send_with(req, None).await
    }

    async fn send_with(self: &Arc<Self>, req: &Value, waiter: Option<tokio::sync::oneshot::Sender<Result<String, String>>>) -> Result<Value, String> {
        let mut text = if req.get("prompt").is_some_and(truthy) { js_str(req.get("prompt")) } else { String::new() }.trim().to_string();
        let attachments = req.get("attachments").cloned().unwrap_or(Value::Null);
        if text.is_empty() && attachments.as_array().is_some_and(|a| !a.is_empty()) {
            text = "See the attached files.".into();
        }
        if text.is_empty() {
            return Ok(json!({ "ok": false, "error": "Nothing to send." }));
        }
        let content = match message_content(&text, &attachments) {
            Ok(c) => c,
            Err(e) => return Ok(json!({ "ok": false, "error": format!("Could not read an attachment: {e}") })),
        };
        let settings = Settings::from(req);
        // Set by continue_chat() only; the user's own prompt starts the count over.
        let tries = req.get("tries").and_then(Value::as_u64).unwrap_or(0);
        let session_id = req.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from);
        // An edited prompt: the sent one it replaces, and its reply, are taken back first.
        let rewind_to = req.get("rewindTo").and_then(Value::as_str).filter(|s| !s.is_empty());
        if let Some(chat) = self.find(req).filter(|c| !c.closed()) {
            self.configure(&chat, &settings).await;
            if let Some(uuid) = rewind_to {
                if let Err(e) = self.rewind(&chat, uuid).await {
                    return Ok(json!({ "ok": false, "error": e }));
                }
            }
            if let Some(w) = waiter {
                lock(&self.waiters).insert(chat.id.clone(), w);
            }
            if let Some(o) = &settings.owner {
                lock(&self.owners).insert(chat.id.clone(), o.clone());
            }
            chat.st().tries = tries;
            // messageId: set for a steered prompt, so the page can take it back while it is unread (chat:unsend).
            let message_id = self.push_text(&chat, &text, content);
            self.touch(&chat, true);
            let mut r = json!({ "ok": true, "chatId": chat.id });
            if let Some(id) = message_id {
                r["messageId"] = json!(id);
            }
            return Ok(r);
        }
        let Some(rt) = self.resolve() else { return Ok(json!({ "ok": false, "error": self.not_found() })) };
        let cwd = req.get("cwd").filter(|c| truthy(c)).map(|c| js_str(Some(c)));
        let Some(v) = cwd.clone().filter(|c| Path::new(c).exists()) else {
            return Ok(json!({ "ok": false, "error": format!("Folder not found: {}", cwd.unwrap_or_else(|| "(none)".into())) }));
        };
        let room = self.make_room();
        if room["ok"] != json!(true) {
            return Ok(room);
        }
        let spare = if settings.helper { None } else { self.claim_spare(&v, &rt, session_id.as_deref()) };
        let owner = settings.owner.clone();
        let chat = match spare {
            Some(c) => {
                self.configure(&c, &settings).await;
                c
            }
            None => self.open(session_id, &v, settings, &rt, false),
        };
        if let Some(uuid) = rewind_to {
            if let Err(e) = self.rewind(&chat, uuid).await {
                self.touch(&chat, false); // open with nothing to do: its idle timer starts
                return Ok(json!({ "ok": false, "error": e }));
            }
        }
        if let Some(w) = waiter {
            lock(&self.waiters).insert(chat.id.clone(), w);
        }
        if let Some(o) = owner {
            lock(&self.owners).insert(chat.id.clone(), o);
        }
        chat.st().tries = tries;
        self.push_text(&chat, &text, content);
        self.touch(&chat, true);
        let claimed = chat.st().claimed;
        Ok(json!({ "ok": true, "chatId": chat.id, "runtime": rt.to_json(), "prewarmed": claimed }))
    }

    /// Room for one more chat process under chats.maxLive: closes the least recently used idle chats. One
    /// with a background task is closed only when the others are not enough, as a task that never ends
    /// (a dev server) would otherwise keep new chats out for good.
    fn make_room(&self) -> Value {
        let max_live = chats_config(&(self.get_config)()).max_live;
        let live = |keep_tasks: bool| -> Vec<LiveChat> {
            lock(&self.st)
                .chats
                .iter()
                .filter_map(|c| {
                    let s = c.st();
                    let busy = if keep_tasks { s.working() } else { s.busy };
                    (!s.closed).then(|| LiveChat { id: c.id.clone(), busy, last_used: s.last_used })
                })
                .collect()
        };
        let mut ids = pick_evictions(&live(true), max_live);
        if ids.is_none() {
            // Every idle chat without a task goes first, then those with one.
            let (plain, all) = (live(true), live(false));
            let first: Vec<String> = plain.iter().filter(|c| !c.busy).map(|c| c.id.clone()).collect();
            let rest: Vec<LiveChat> = all.into_iter().filter(|c| !first.contains(&c.id)).collect();
            ids = pick_evictions(&rest, max_live).map(|more| first.into_iter().chain(more).collect());
        }
        let Some(ids) = ids else {
            let live = live(false);
            return json!({ "ok": false, "error": format!("{} chats are working right now, the most this app runs at once (chats.maxLive in config.json). Stop one or wait for one to finish.", live.len()) });
        };
        for id in ids {
            let Some(chat) = self.get(&id) else { continue };
            // Its background task ends with it. Continued, it would only push another chat out.
            let cut = self.unfinished_of(&chat);
            self.close(&id, false, Some("limit"));
            if let Some(e) = cut {
                self.unfinished.remove(&e.session_id);
                self.cut_off(&e.session_id, &e.cwd, false, "It was closed to make room for another chat while its background task still ran (chats.maxLive in config.json).");
            }
        }
        json!({ "ok": true })
    }

    /// A prompt starting with '/' runs a command; its turn's result text is passed on (see pump()).
    /// A prompt sent while the chat works is steered: the CLI reads it at the turn's next step, or runs
    /// it as the next turn. It leaves the running turn's slash flag alone and is tracked until replayed.
    /// Returns a steered prompt's message id (unsend() takes it back by it).
    fn push_text(&self, chat: &Chat, text: &str, content: Value) -> Option<String> {
        let id = {
            let mut s = chat.st();
            if s.busy && !text.starts_with('/') {
                let id = uuid::Uuid::new_v4().to_string();
                s.steers.push(Steer { id: id.clone(), text: content_text(&content) });
                Some(id)
            } else {
                s.slash = text.starts_with('/');
                None
            }
        };
        let mut m = user_message(content);
        if let Some(id) = &id {
            m["uuid"] = json!(id);
        }
        chat.input.push(m);
        id
    }

    /// Takes a sent prompt and everything after it out of the conversation, so an edited one can be sent in
    /// its place. A running turn is stopped first. Files the old reply changed stay changed.
    async fn rewind(self: &Arc<Self>, chat: &Arc<Chat>, uuid: &str) -> Result<(), String> {
        let Some(q) = chat.q() else { return Err("This chat is still starting.".into()) };
        q.initialization_result().await?;
        if chat.st().busy {
            self.approvals.deny_chat(&chat.id);
            let _ = q.interrupt().await; // already idle
        }
        // The stopped turn takes a moment to end; the CLI refuses with turn_running until it has.
        let end = tokio::time::Instant::now() + Duration::from_millis(REWIND_WAIT_MS);
        loop {
            if chat.closed() {
                return Err("This chat is no longer running.".into());
            }
            if !chat.st().busy {
                let r = q.rewind_conversation(uuid).await?;
                if r.get("rewound").and_then(Value::as_bool) == Some(true) {
                    return Ok(());
                }
                if r.get("reason").and_then(Value::as_str) != Some("turn_running") {
                    return Err(rewind_error(&r));
                }
            }
            if tokio::time::Instant::now() >= end {
                return Err("Claude did not stop in time, so the message was not changed. Try again.".into());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// Takes a steered prompt back before the CLI reads it, so the page can put it back in its text box.
    /// cancelled false: Claude already has it and it runs.
    async fn unsend(self: &Arc<Self>, req: &Value) -> Value {
        let id = req.get("messageId").and_then(Value::as_str).unwrap_or("");
        let chat = req.get("chatId").and_then(Value::as_str).and_then(|c| self.get(c)).filter(|c| !c.closed());
        let (Some(chat), false) = (chat, id.is_empty()) else { return json!({ "ok": false, "error": "This chat is no longer running." }) };
        let Some(q) = chat.q() else { return json!({ "ok": false, "error": "This chat is still starting." }) };
        match q.cancel_async_message(id).await {
            Ok(cancelled) => {
                if cancelled {
                    self.forget_steer(&chat, id);
                }
                json!({ "ok": true, "cancelled": cancelled })
            }
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }

    /// A steer was taken back and will never be replayed. If its turn had already ended and the chat only
    /// stayed busy for it, the chat is idle now.
    fn forget_steer(self: &Arc<Self>, chat: &Arc<Chat>, id: &str) {
        let idle = {
            let mut s = chat.st();
            s.dropped.retain(|x| x.id != id);
            s.steers.retain(|x| x.id != id);
            let timer = if s.steers.is_empty() { s.steer_timer.take() } else { None };
            if let Some(t) = &timer {
                t.abort();
            }
            timer.is_some() && s.busy && !s.closed
        };
        if idle {
            self.end_held_turn(chat);
        }
    }

    /// A user message the CLI replayed as it read it. A steered one is taken now. A dropped one (a steer
    /// the CLI runs after a Stop, or after STEER_WAIT_MS gave up on it) starts a turn while the chat is
    /// idle. Any other replay (every prompt, a /command, a resume) changes nothing.
    fn on_replay(self: &Arc<Self>, chat: &Arc<Chat>, m: &Value) {
        let text = m.get("message").and_then(|x| x.get("content")).map(content_text).unwrap_or_default();
        let uuid = m.get("uuid").and_then(Value::as_str).unwrap_or("");
        // By its uuid, else by its words (a CLI that does not echo the uuid).
        let find = |l: &[Steer]| l.iter().position(|t| t.id == uuid).or_else(|| l.iter().position(|t| t.text == text));
        let restart = {
            let mut s = chat.st();
            if let Some(i) = find(&s.steers) {
                s.steers.remove(i);
                // A turn runs with it, so that turn's end decides again about any steer still unread.
                if let Some(t) = s.steer_timer.take() {
                    t.abort();
                }
                false
            } else if let Some(i) = find(&s.dropped) {
                s.dropped.remove(i);
                !s.busy && !s.closed && !s.spare
            } else {
                false
            }
        };
        if restart {
            self.touch(chat, true);
        }
    }

    /// A turn ended. True when steered prompts are still unread: the CLI runs them as the next turn, so
    /// the chat stays busy. A stopped turn drops them (their replay restarts the chat if the CLI runs them
    /// after all), and so does STEER_WAIT_MS if none comes.
    fn steers_after_turn(self: &Arc<Self>, chat: &Arc<Chat>, aborted: bool) -> bool {
        let mut s = chat.st();
        if let Some(t) = s.steer_timer.take() {
            t.abort();
        }
        s.dropped.clear();
        if aborted || s.steers.is_empty() {
            s.dropped = std::mem::take(&mut s.steers);
            return false;
        }
        let (me, c) = (self.clone(), chat.clone());
        s.steer_timer = Some(
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(STEER_WAIT_MS)).await;
                me.give_up_steers(&c);
            })
            .abort_handle(),
        );
        true
    }

    /// STEER_WAIT_MS passed after a turn's end and its steered prompts were never read: the chat is idle.
    fn give_up_steers(self: &Arc<Self>, chat: &Arc<Chat>) {
        let gone = {
            let mut cs = chat.st();
            cs.steer_timer = None;
            let gone = cs.busy && !cs.closed && !cs.steers.is_empty();
            if gone {
                cs.dropped = std::mem::take(&mut cs.steers);
            }
            gone
        };
        if gone {
            self.end_held_turn(chat);
        }
    }

    /// The turn end the page held back for a steer (result with more): the chat is idle, its queue goes on.
    fn end_held_turn(self: &Arc<Self>, chat: &Arc<Chat>) {
        self.touch(chat, false);
        let sid = chat.st().session_id.clone();
        self.out(chat, json!({ "type": "result", "chatId": chat.id, "sessionId": sid, "error": null, "aborted": false, "more": false }));
    }

    /// spare: started by prewarm(), not registered until claim_spare(); its events wait in `held`.
    fn open(self: &Arc<Self>, session_id: Option<String>, cwd: &str, s: Settings, rt: &Runtime, spare: bool) -> Arc<Chat> {
        let id = format!("c{}", self.seq.fetch_add(1, Ordering::SeqCst) + 1);
        let (input, rx) = Input::new();
        let model = s.model.flatten();
        let effort = s.effort.filter(|e| EFFORTS.contains(&e.as_str()));
        let mode = s.mode.filter(|m| MODES.contains(&m.as_str())).unwrap_or_else(|| "default".into());
        let ultracode = s.ultracode.unwrap_or(false);
        let mcp_config = self.peer_config(cwd, &id, s.helper);
        let helper = s.helper;
        let chat = Arc::new(Chat {
            id: id.clone(),
            input,
            q: OnceLock::new(),
            s: Mutex::new(ChatState {
                session_id: session_id.clone(),
                cwd: cwd.to_string(),
                closed: false,
                busy: false,
                timer: None,
                model: model.clone(),
                effort: effort.clone(),
                mode: mode.clone(),
                ultracode,
                spare,
                claimed: spare,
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
                helper,
                stopped: false,
                tries: 0,
            }),
            questions: Mutex::new(HashMap::new()),
        });
        let weak_chat = Arc::downgrade(&chat);
        let weak_me = Arc::downgrade(self);
        let can_use_tool: CanUseTool = Arc::new(move |tool, input, ctx| match (weak_me.upgrade(), weak_chat.upgrade()) {
            (Some(me), Some(chat)) => me.ask(&chat, tool, input, ctx),
            _ => async { Err::<Value, String>(crate::claude_stream::CLOSED.into()) }.boxed(),
        });
        let q = Query::spawn(
            rx,
            QueryOptions {
                cwd: PathBuf::from(cwd),
                env: Some(self.env()),
                path_to_claude_code_executable: rt.path.clone(),
                setting_sources: Some(vec!["user".into(), "project".into(), "local".into()]),
                permission_mode: Some(mode),
                allow_dangerously_skip_permissions: true,
                can_use_tool: Some(can_use_tool),
                include_partial_messages: true,
                replay_user_messages: true,
                model,
                effort,
                settings: ultracode.then(|| json!({ "ultracode": true })),
                resume: session_id,
                strict_mcp_config: false,
                mcp_config,
                append_system_prompt: Some(dt_core::chat_rules::GRAPH_RULE.into()),
                chrome: true,
            },
        );
        let _ = chat.q.set(q);
        if !spare {
            lock(&self.st).chats.push(chat.clone());
        }
        let me = self.clone();
        let c2 = chat.clone();
        tokio::spawn(async move { me.pump(c2).await });
        chat
    }

    /// A chat's event to the page; a prewarmed chat keeps its events until it is claimed.
    fn out(&self, chat: &Chat, ev: Value) {
        {
            let mut s = chat.st();
            if s.spare {
                s.held.push(ev);
                return;
            }
        }
        self.emit(ev);
    }

    // ───── Live streaming ────────────────────────────────────────────────────
    // Partial assistant output of the main thread (subagents are left to the transcript), batched per
    // chat for DELTA_MS: one 'delta' event per content block and kind with the text that arrived.
    fn on_stream(self: &Arc<Self>, chat: &Arc<Chat>, e: &Value) {
        let Some(ty) = e.get("type").and_then(Value::as_str).filter(|t| !t.is_empty()) else { return };
        let index = e.get("index").cloned().unwrap_or(Value::Null);
        let s = |v: Option<&Value>| v.and_then(Value::as_str).filter(|t| !t.is_empty()).map(String::from);
        match ty {
            "message_start" => {
                self.end_stream(chat); // a message that never got its message_stop
                // A turn the CLI started by itself (a background agent reported back): the chat works again,
                // so a prompt sent now is a steer. Its result makes the chat idle, as any turn's does.
                let woke = {
                    let cs = chat.st();
                    !cs.busy && !cs.closed && !cs.spare
                };
                if woke {
                    self.touch(chat, true);
                }
                let mid = e.get("message").and_then(|m| m.get("id")).filter(|v| truthy(v)).map(|v| js_str(Some(v)));
                let sid = {
                    let mut cs = chat.st();
                    cs.stream_id = mid.clone();
                    cs.session_id.clone()
                };
                self.out(chat, json!({ "type": "stream-start", "chatId": chat.id, "sessionId": sid, "messageId": mid }));
            }
            "content_block_start" => {
                let b = e.get("content_block").cloned().unwrap_or(json!({}));
                let bt = b.get("type").and_then(Value::as_str).unwrap_or("");
                if TOOL_BLOCKS.contains(&bt) {
                    let tool = (s(b.get("name")).unwrap_or_default(), s(b.get("id")).unwrap_or_default());
                    self.buffer(chat, index, "tool", "", Some(tool));
                } else if bt == "text" {
                    if let Some(t) = s(b.get("text")) {
                        self.buffer(chat, index, "text", &t, None);
                    }
                } else if bt == "thinking" {
                    // Buffered even when empty, so the page shows "Thinking…" from the block's start, not
                    // from its first text (a model that sends no thinking text would show nothing at all).
                    self.buffer(chat, index, "thinking", &s(b.get("thinking")).unwrap_or_default(), None);
                }
            }
            "content_block_delta" => {
                let d = e.get("delta").cloned().unwrap_or(json!({}));
                match d.get("type").and_then(Value::as_str) {
                    Some("text_delta") => {
                        if let Some(t) = s(d.get("text")) {
                            self.buffer(chat, index, "text", &t, None);
                        }
                    }
                    Some("thinking_delta") => {
                        if let Some(t) = s(d.get("thinking")) {
                            self.buffer(chat, index, "thinking", &t, None);
                        }
                    }
                    _ => {}
                }
            }
            "message_stop" => self.end_stream(chat),
            _ => {}
        }
    }

    /// Ends the message being streamed, if any. message_stop does this normally; an interrupt, an error or
    /// the process ending can leave a message without one, and the page would then keep its half-written
    /// bubble live forever. The turn's result, the pump's error and close() call this too.
    fn end_stream(&self, chat: &Chat) {
        self.flush(chat);
        let (mid, sid) = {
            let mut cs = chat.st();
            let Some(mid) = cs.stream_id.take() else { return };
            (mid, cs.session_id.clone())
        };
        self.out(chat, json!({ "type": "stream-end", "chatId": chat.id, "sessionId": sid, "messageId": mid }));
    }

    /// The finished input of each tool call in a main-thread message, as the transcript's row will name it.
    /// The transcript can get the call only once the whole message is written, after the tool has run, and
    /// the page's live row would say "Preparing…" until then.
    fn tool_inputs(&self, chat: &Chat, m: &Value) {
        for b in content_blocks(m).filter(|b| b["type"].as_str().is_some_and(|t| TOOL_BLOCKS.contains(&t))) {
            let (Some(id), Some(name)) = (b["id"].as_str(), b["name"].as_str()) else { continue };
            let desc = b["input"]["description"].as_str().map(str::trim).filter(|d| !d.is_empty());
            let text = desc.map(String::from).unwrap_or_else(|| detail_of(name, &b["input"], &(self.get_config)()));
            let sid = chat.st().session_id.clone();
            self.out(chat, json!({ "type": "tool-input", "chatId": chat.id, "sessionId": sid, "toolId": id, "text": text }));
        }
    }

    // tool: (name, tool_use id) for a tool block, so the page can match its live row to the transcript's.
    fn buffer(self: &Arc<Self>, chat: &Arc<Chat>, index: Value, kind: &str, text: &str, tool: Option<(String, String)>) {
        let k = format!("{}|{kind}", js_to_string(Some(&index)));
        let mut cs = chat.st();
        match cs.buf.iter_mut().find(|(key, _)| *key == k) {
            Some((_, b)) => {
                let t = format!("{}{text}", b.get("text").and_then(Value::as_str).unwrap_or(""));
                b.insert("text".into(), json!(t));
            }
            None => {
                let mut b = Map::new();
                b.insert("index".into(), index);
                b.insert("kind".into(), json!(kind));
                b.insert("text".into(), json!(text));
                if kind == "tool" {
                    let (name, id) = tool.unwrap_or_default();
                    b.insert("toolName".into(), json!(name));
                    b.insert("toolId".into(), json!(id));
                }
                cs.buf.push((k, b));
            }
        }
        if cs.flush_timer.is_none() {
            let me = self.clone();
            let c = chat.clone();
            cs.flush_timer = Some(
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(DELTA_MS)).await;
                    c.st().flush_timer = None;
                    me.flush(&c);
                })
                .abort_handle(),
            );
        }
    }

    fn flush(&self, chat: &Chat) {
        let (bufs, mid, sid) = {
            let mut cs = chat.st();
            if let Some(t) = cs.flush_timer.take() {
                t.abort();
            }
            if cs.buf.is_empty() {
                return;
            }
            (std::mem::take(&mut cs.buf), cs.stream_id.clone(), cs.session_id.clone())
        };
        for (_, b) in bufs {
            let mut ev = Map::new();
            ev.insert("type".into(), json!("delta"));
            ev.insert("chatId".into(), json!(chat.id));
            ev.insert("sessionId".into(), json!(sid));
            ev.insert("messageId".into(), json!(mid));
            ev.extend(b);
            self.out(chat, Value::Object(ev));
        }
    }
    // ─────────────────────────────────────────────────────────

    /// The chat's full command list (SlashCommand objects) to the page and the folder's catalog.
    async fn chat_commands(self: &Arc<Self>, chat: &Arc<Chat>, commands: Option<Value>) {
        let commands = match commands.filter(Value::is_array) {
            Some(c) => c,
            None => {
                let Some(q) = chat.q() else { return };
                match q.supported_commands().await {
                    Ok(c) => c,
                    Err(_) => return,
                }
            }
        };
        // The CLI repeats init every turn: pass the list on only when it changed.
        let sig = commands.to_string();
        let (sid, cwd) = {
            let mut cs = chat.st();
            if cs.commands_sig.as_deref() == Some(sig.as_str()) {
                return;
            }
            cs.commands_sig = Some(sig);
            (cs.session_id.clone(), cs.cwd.clone())
        };
        self.out(chat, json!({ "type": "commands", "chatId": chat.id, "sessionId": sid, "cwd": cwd, "commands": commands }));
        self.store_catalog(None, &cwd, None, &commands, true);
    }

    async fn pump(self: Arc<Self>, chat: Arc<Chat>) {
        let Some(q) = chat.q() else { return };
        let Some(mut msgs) = q.messages() else { return };
        let ids = |c: &Chat| (c.id.clone(), c.st().session_id.clone());
        while let Some(m) = msgs.next().await {
            let m = match m {
                Ok(m) => m,
                Err(e) => {
                    self.end_stream(&chat);
                    if let Some(w) = lock(&self.waiters).remove(&chat.id) {
                        let _ = w.send(Err(e.clone()));
                    }
                    let (id, sid) = ids(&chat);
                    self.out(&chat, json!({ "type": "error", "chatId": id, "sessionId": sid, "error": e }));
                    break;
                }
            };
            let ty = m.get("type").and_then(Value::as_str).unwrap_or("");
            let subtype = m.get("subtype").and_then(Value::as_str).unwrap_or("");
            if ty == "stream_event" {
                if !m.get("parent_tool_use_id").is_some_and(truthy) {
                    if let Some(e) = m.get("event") {
                        self.on_stream(&chat, e);
                    }
                }
                continue;
            }
            self.flush(&chat);
            if ty == "system" && subtype == "init" {
                let (sid, cwd, mode) = {
                    let mut cs = chat.st();
                    // A resume can come back under a new id: the old one is not a chat of its own to continue.
                    if let Some(old) = cs.session_id.take().filter(|o| m["session_id"] != json!(o)) {
                        self.unfinished.remove(&old);
                    }
                    cs.session_id = m.get("session_id").and_then(Value::as_str).map(String::from);
                    if let Some(pm) = m.get("permissionMode").filter(|v| truthy(v)) {
                        cs.mode = js_str(Some(pm));
                    }
                    (cs.session_id.clone(), cs.cwd.clone(), cs.mode.clone())
                };
                self.track(&chat);
                self.out(&chat, json!({ "type": "init", "chatId": chat.id, "sessionId": sid, "cwd": cwd, "model": m.get("model"), "mode": mode, "version": m.get("claude_code_version") }));
                // init lists only names (slash_commands, skills); the page wants the full rows.
                if m.get("slash_commands").is_some_and(Value::is_array) || m.get("skills").is_some_and(Value::is_array) {
                    let (me, c) = (self.clone(), chat.clone());
                    tokio::spawn(async move { me.chat_commands(&c, None).await });
                }
            } else if ty == "system" && subtype == "commands_changed" {
                let (me, c, cmds) = (self.clone(), chat.clone(), m.get("commands").cloned());
                if cmds.as_ref().is_some_and(Value::is_array) {
                    me.chat_commands(&c, cmds).await;
                } else {
                    tokio::spawn(async move { me.chat_commands(&c, cmds).await });
                }
            } else if ty == "system" && subtype == "background_tasks_changed" {
                self.on_tasks(&chat, m.get("tasks").and_then(Value::as_array).map_or(0, Vec::len));
                let (id, sid) = ids(&chat);
                self.out(&chat, json!({ "type": "activity", "chatId": id, "sessionId": sid }));
            } else if ty == "rate_limit_event" {
                // Plan usage moved (usage.rs re-reads /usage for the title-bar meter).
                self.emitter.emit("rate-limit", m.get("rate_limit_info").cloned().unwrap_or(Value::Null));
                let (id, sid) = ids(&chat);
                self.out(&chat, json!({ "type": "activity", "chatId": id, "sessionId": sid }));
            } else if ty == "user" && m.get("isReplay").is_some_and(truthy) {
                self.on_replay(&chat, &m);
            } else if ty == "result" {
                self.end_stream(&chat);
                self.drop_early_questions(&chat);
                let is_error = m.get("is_error").is_some_and(truthy);
                // A turn the user stopped (Stop, Esc, a mid-turn prompt) ends "aborted_streaming" / "aborted_tools":
                // the user's own action, not a failure, so no error banner.
                let aborted = m.get("terminal_reason").and_then(Value::as_str).is_some_and(|r| r.starts_with("aborted_"));
                // more: a steered prompt is still unread and runs as the next turn, so the chat stays busy.
                let more = self.steers_after_turn(&chat, aborted);
                {
                    let mut cs = chat.st();
                    cs.stopped = aborted;
                    cs.tries = 0;
                }
                if !more {
                    self.touch(&chat, false);
                }
                let error = if is_error && !aborted {
                    // The CLI's "[ede_diagnostic] result_type=… stop_reason=…" line is internal noise.
                    let joined = m.get("errors").and_then(Value::as_array).map(|e| e.iter().map(|x| js_str(Some(x))).filter(|s| !s.trim_start().starts_with("[ede_diagnostic]")).collect::<Vec<_>>().join("\n")).unwrap_or_default();
                    if !joined.is_empty() {
                        json!(joined)
                    } else if m.get("result").is_some_and(truthy) {
                        m["result"].clone()
                    } else {
                        m.get("subtype").cloned().unwrap_or(Value::Null)
                    }
                } else {
                    Value::Null
                };
                let (id, sid) = ids(&chat);
                if let Some(w) = lock(&self.waiters).remove(&id) {
                    let text = m.get("result").and_then(Value::as_str).unwrap_or("").to_string();
                    let _ = w.send(if is_error { Err(if error.is_string() { js_str(Some(&error)) } else { "Claude's turn failed.".to_string() }) } else { Ok(text) });
                }
                // aborted: the page pauses its held prompts after a stopped turn (chat-rules.js holdOnEnd).
                let mut ev = json!({ "type": "result", "chatId": id, "sessionId": sid, "error": error, "aborted": aborted, "more": more });
                // A command run by the CLI itself (/context, /cost, …) answers only here.
                let slash = std::mem::replace(&mut chat.st().slash, false);
                if let Some(r) = m.get("result").and_then(Value::as_str) {
                    if slash && !r.trim().is_empty() {
                        ev["text"] = json!(r);
                    }
                }
                self.out(&chat, ev);
            } else if ty == "assistant" && !m.get("parent_tool_use_id").is_some_and(truthy) {
                let (id, sid) = ids(&chat);
                let mid = m.get("message").and_then(|x| x.get("id")).filter(|v| truthy(v)).cloned().unwrap_or(Value::Null);
                self.out(&chat, json!({ "type": "assistant", "chatId": id, "sessionId": sid, "messageId": mid }));
                self.out(&chat, json!({ "type": "activity", "chatId": id, "sessionId": sid }));
                self.tool_inputs(&chat, &m);
                self.show_questions(&chat, &m);
            } else {
                if ty == "user" {
                    self.settle_questions(&chat, &m);
                }
                let (id, sid) = ids(&chat);
                self.out(&chat, json!({ "type": "activity", "chatId": id, "sessionId": sid }));
            }
        }
        self.end_stream(&chat);
        if chat.st().spare {
            // A prewarmed process that ended before anyone claimed it: forget it quietly.
            let mine = lock(&self.st).spare.as_ref().is_some_and(|s| Arc::ptr_eq(&s.chat, &chat));
            if mine {
                self.drop_spare();
            }
            chat.st().closed = true;
            return;
        }
        // The process ended by itself in the middle of its work: a crash, or a kill from outside.
        let cut = self.unfinished_of(&chat);
        self.close(&chat.id, true, None);
        if let Some(e) = cut {
            tokio::time::sleep(Duration::from_millis(CONTINUE_WAIT_MS)).await;
            self.continue_chat(&e.session_id, CutOff::ProcessDied, true).await;
        }
    }

    // ───── Cut-off chats ────────────────────────────────────────────────────
    // A chat that works is listed on disk until its work ends. One that is cut off (this app closed, or its
    // process died) is resumed as it was and told to carry on, and the page and a toast say so.
    /// The chat's entry in the saved list; None when it does not work, or its end is not a cut-off.
    fn unfinished_of(&self, chat: &Chat) -> Option<unfinished::Entry> {
        let s = chat.st();
        let work = s.busy || (s.tasks > 0 && !s.stopped);
        if !work || s.closed || s.spare || s.helper {
            return None;
        }
        Some(unfinished::Entry {
            session_id: s.session_id.clone()?,
            cwd: s.cwd.clone(),
            mode: s.mode.clone(),
            model: s.model.clone(),
            effort: s.effort.clone(),
            ultracode: s.ultracode,
            tries: s.tries,
        })
    }

    /// Lists the chat while it works, and takes it off once it does not. A closed chat keeps its last
    /// state: that is how a quit leaves the list for the next start.
    fn track(&self, chat: &Chat) {
        match self.unfinished_of(chat) {
            Some(e) => self.unfinished.put(e),
            None => {
                let sid = {
                    let s = chat.st();
                    if s.closed || s.spare || s.helper { None } else { s.session_id.clone() }
                };
                if let Some(sid) = sid {
                    self.unfinished.remove(&sid);
                }
            }
        }
    }

    fn cut_off(&self, session_id: &str, cwd: &str, continued: bool, reason: &str) {
        let ev = json!({ "sessionId": session_id, "cwd": cwd, "continued": continued, "reason": reason, "at": now_ms() });
        lock(&self.cut_offs).push(ev.clone());
        self.emitter.emit("cut-off", ev);
    }

    /// Resumes a cut-off chat with the settings it had. The entry stays listed until the chat runs again,
    /// with the try counted first, so a crash in between can neither lose it nor repeat it for ever.
    async fn continue_chat(self: &Arc<Self>, session_id: &str, why: CutOff, claude_on: bool) {
        // Gone: finished or forgotten since. Live: the user was quicker and wrote to it.
        let Some(mut e) = self.unfinished.get(session_id) else { return };
        if self.by_session(session_id).is_some() {
            return;
        }
        if unfinished::taken_over(&dirs::claude_dir().join("projects"), session_id) {
            self.unfinished.remove(session_id);
            return;
        }
        let refused = if !chats_config(&(self.get_config)()).auto_continue {
            Some("Continuing by itself is off (chats.autoContinue in config.json).")
        } else if !claude_on {
            Some("Claude is switched off in Settings.")
        } else if e.tries >= unfinished::MAX_TRIES {
            Some("It was continued several times and cut off each time.")
        } else {
            None
        };
        if let Some(r) = refused {
            self.unfinished.remove(session_id);
            self.cut_off(session_id, &e.cwd, false, r);
            return;
        }
        e.tries += 1;
        self.unfinished.put(e.clone());
        let mut req = json!({ "sessionId": e.session_id, "cwd": e.cwd, "mode": e.mode, "ultracode": e.ultracode, "prompt": why.prompt(), "tries": e.tries });
        if let Some(m) = &e.model {
            req["model"] = json!(m);
        }
        if let Some(x) = &e.effort {
            req["effort"] = json!(x);
        }
        let mut waited = 0;
        while self.paused.load(Ordering::SeqCst) && waited < UPDATE_WAIT_MS {
            tokio::time::sleep(Duration::from_millis(CONTINUE_WAIT_MS)).await;
            waited += CONTINUE_WAIT_MS;
        }
        if self.by_session(session_id).is_some() {
            return;
        }
        let r = self.send(&req).await.unwrap_or_else(|err| json!({ "ok": false, "error": err }));
        if r["ok"] == json!(true) {
            self.cut_off(session_id, &e.cwd, true, why.reason());
        } else {
            self.unfinished.remove(session_id);
            self.cut_off(session_id, &e.cwd, false, &js_str(r.get("error")));
        }
    }
    // ─────────────────────────────────────────────────────────

    async fn configure(&self, chat: &Chat, s: &Settings) {
        let Some(q) = chat.q() else { return };
        let r: Result<(), String> = async {
            if let Some(model) = &s.model {
                if *model != chat.st().model {
                    q.set_model(model.as_deref()).await?;
                    chat.st().model = model.clone();
                }
            }
            // Effort and ultracode go in one call: an effortLevel sent on its own switches ultracode off.
            let (cur_effort, cur_ultra, cur_mode) = {
                let cs = chat.st();
                (cs.effort.clone(), cs.ultracode, cs.mode.clone())
            };
            let mut flags = Map::new();
            if let Some(e) = s.effort.as_deref().filter(|e| EFFORTS.contains(e) && Some(*e) != cur_effort.as_deref()) {
                flags.insert("effortLevel".into(), json!(e));
            }
            if let Some(u) = s.ultracode.filter(|u| *u != cur_ultra) {
                flags.insert("ultracode".into(), json!(u));
            }
            if flags.contains_key("effortLevel") && !flags.contains_key("ultracode") && cur_ultra {
                flags.insert("ultracode".into(), json!(true));
            }
            if !flags.is_empty() {
                q.apply_flag_settings(Value::Object(flags.clone())).await?;
                let mut cs = chat.st();
                if let Some(e) = flags.get("effortLevel").and_then(Value::as_str) {
                    cs.effort = Some(e.to_string());
                }
                if let Some(u) = flags.get("ultracode").and_then(Value::as_bool) {
                    cs.ultracode = u;
                }
            }
            if let Some(m) = s.mode.as_deref().filter(|m| MODES.contains(m) && *m != cur_mode) {
                q.set_permission_mode(m).await?;
                chat.st().mode = m.to_string();
            }
            Ok(())
        }
        .await;
        if let Err(e) = r {
            let sid = chat.st().session_id.clone();
            self.emit(json!({ "type": "error", "chatId": chat.id, "sessionId": sid, "error": format!("Could not change settings: {e}") }));
        }
        self.track(chat);
    }

    async fn set_options(&self, req: &Value) -> Value {
        let Some(chat) = self.find(req).filter(|c| !c.closed()) else { return json!({ "ok": false }) };
        self.configure(&chat, &Settings::from(req)).await;
        let mode = chat.st().mode.clone();
        json!({ "ok": true, "mode": mode })
    }

    fn touch(self: &Arc<Self>, chat: &Arc<Chat>, busy: bool) {
        let sid = {
            let mut cs = chat.st();
            cs.busy = busy;
            cs.last_used = now_ms();
            if busy {
                cs.stopped = false;
            }
            cs.session_id.clone()
        };
        self.track(chat);
        self.emit(json!({ "type": if busy { "busy" } else { "idle" }, "chatId": chat.id, "sessionId": sid }));
        self.idle_timer(chat);
    }

    /// The CLI's list of running background tasks changed (it always sends the whole list).
    fn on_tasks(self: &Arc<Self>, chat: &Arc<Chat>, n: usize) {
        chat.st().tasks = n;
        self.track(chat);
        self.idle_timer(chat);
    }

    /// Starts the idle timeout over, or stops it while the chat works (see ChatState::working).
    fn idle_timer(self: &Arc<Self>, chat: &Arc<Chat>) {
        let mut cs = chat.st();
        if let Some(t) = cs.timer.take() {
            t.abort();
        }
        if !cs.working() && !cs.closed && !cs.spare {
            let ms = chats_config(&(self.get_config)()).idle_close_ms;
            let (me, id) = (self.clone(), chat.id.clone());
            cs.timer = Some(
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(ms)).await;
                    me.close(&id, false, Some("idle"));
                })
                .abort_handle(),
            );
        }
    }

    async fn interrupt(&self, req: &Value) -> Value {
        let Some(chat) = self.find(req).filter(|c| !c.closed()) else { return json!({ "ok": false }) };
        self.approvals.deny_chat(&chat.id);
        if let Some(q) = chat.q() {
            let _ = q.interrupt().await; // already idle
        }
        json!({ "ok": true })
    }

    /// reason (on the 'closed' event): 'idle' = idle timeout, 'limit' = closed to stay under chats.maxLive.
    fn close(&self, chat_id: &str, ended: bool, reason: Option<&str>) {
        let Some(chat) = self.get(chat_id) else { return };
        {
            let mut cs = chat.st();
            if cs.closed {
                return;
            }
            cs.closed = true;
            if let Some(t) = cs.timer.take() {
                t.abort();
            }
        }
        self.end_stream(&chat);
        self.approvals.deny_chat(&chat.id);
        chat.input.end();
        if !ended {
            if let Some(q) = chat.q() {
                q.close();
            }
        }
        lock(&self.st).chats.retain(|c| c.id != chat_id);
        let sid = chat.st().session_id.clone();
        let mut ev = json!({ "type": "closed", "chatId": chat_id, "sessionId": sid });
        if let Some(r) = reason {
            ev["reason"] = json!(r);
        }
        self.emit(ev);
    }

    fn close_all(&self) {
        let ids: Vec<String> = lock(&self.st).chats.iter().map(|c| c.id.clone()).collect();
        for id in ids {
            self.close(&id, false, None);
        }
        let keys: Vec<String> = lock(&self.st).probes.keys().cloned().collect();
        for k in keys {
            self.drop_probe(&k);
        }
        self.drop_spare();
    }

    // ───── Probes and panels ────────────────────────────────────────────────────
    /// A CLI that is never sent a message: the pop-ups read from it when no chat is live for a session.
    /// `resume` makes it load that session, so /context reports that session's numbers. Kept 2 minutes,
    /// or for the life of the app with `keep` (the title-bar usage meter polls it every 5 minutes).
    /// `lean` starts it with no MCP servers at all (--strict-mcp-config with none given): the usage meter
    /// needs none, and a process kept for the life of the app must not hold MCP or database connections.
    fn probe(self: &Arc<Self>, cwd: Option<&str>, resume: Option<&str>, keep: bool, lean: bool) -> Result<Arc<Query>, String> {
        let k = format!("{}|{}|{}", cwd.unwrap_or(""), resume.unwrap_or(""), if lean { "lean" } else { "" });
        {
            let mut st = lock(&self.st);
            if let Some(have) = st.probes.get_mut(&k) {
                if let Some(t) = have.timer.take() {
                    t.abort();
                }
                if keep {
                    have.keep = true;
                }
                if !have.keep {
                    have.timer = Some(self.probe_timer(&k));
                }
                return Ok(have.q.clone());
            }
        }
        let Some(rt) = self.resolve() else { return Err(self.not_found().into()) };
        let (input, rx) = Input::new();
        let dir = cwd.filter(|c| !c.is_empty() && Path::new(c).exists()).map(PathBuf::from).unwrap_or_else(dirs::home);
        let q = Query::spawn(
            rx,
            QueryOptions {
                cwd: dir,
                env: Some(self.env()),
                path_to_claude_code_executable: rt.path.clone(),
                setting_sources: Some(vec!["user".into(), "project".into(), "local".into()]),
                resume: resume.filter(|r| !r.is_empty()).map(String::from),
                strict_mcp_config: lean,
                ..Default::default()
            },
        );
        let gen = {
            let mut st = lock(&self.st);
            st.probe_gen += 1;
            let gen = st.probe_gen;
            let timer = if keep { None } else { Some(self.probe_timer(&k)) };
            st.probes.insert(k.clone(), Probe { q: q.clone(), input, keep, timer, gen });
            gen
        };
        // A probe whose process ended is forgotten, so the next call starts a fresh one.
        let (me, q2) = (self.clone(), q.clone());
        tokio::spawn(async move {
            q2.drain().await;
            let mine = lock(&me.st).probes.get(&k).is_some_and(|p| p.gen == gen);
            if mine {
                me.drop_probe(&k);
            }
        });
        Ok(q)
    }

    fn probe_timer(self: &Arc<Self>, k: &str) -> AbortHandle {
        let (me, k) = (self.clone(), k.to_string());
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(PROBE_MS)).await;
            me.drop_probe(&k);
        })
        .abort_handle()
    }

    fn drop_probe(&self, k: &str) {
        let Some(p) = lock(&self.st).probes.remove(k) else { return };
        if let Some(t) = p.timer {
            t.abort();
        }
        p.input.end();
        p.q.close();
    }

    /// Data behind the commands that open a dialog in VS Code (/usage, /mcp, /context, …).
    /// lean: a probe without MCP servers (see probe()); only for kinds that never read MCP state.
    async fn control(self: &Arc<Self>, req: &Value) -> Value {
        let live = self.find(req);
        let kind = js_str(req.get("kind"));
        const KINDS: &[&str] = &["usage", "mcp", "mcpReconnect", "mcpToggle", "context", "status", "skills", "memory", "hooks", "permissions", "agents"];
        if !KINDS.contains(&kind.as_str()) {
            return json!({ "ok": false, "error": format!("Unknown panel: {}", js_to_string(req.get("kind"))) });
        }
        let lean = req.get("lean").is_some_and(truthy);
        let r: Result<Value, String> = async {
            let q = match live.as_ref().filter(|c| !c.closed()).and_then(|c| c.q()) {
                Some(q) => q,
                // live: the composer's context ring reads the running chat only, never a probe CLI.
                None if req.get("live").is_some_and(truthy) => return Err("No chat is running here.".to_string()),
                None => {
                    let cwd = req.get("cwd").filter(|c| truthy(c)).map(|c| js_str(Some(c)));
                    let resume = if kind == "context" { req.get("sessionId").filter(|s| truthy(s)).map(|s| js_str(Some(s))) } else { None };
                    self.probe(cwd.as_deref(), resume.as_deref(), req.get("keep").is_some_and(truthy), lean && kind == "usage")?
                }
            };
            let arg = req.get("arg");
            let call = async {
                match kind.as_str() {
                    // The lean title-bar meter needs only the plan limits; the /usage popup also wants the
                    // "what's contributing to your limits" breakdown, which costs a 7-day transcript scan.
                    "usage" => q.usage(lean).await,
                    "mcp" => q.mcp_server_status().await,
                    "mcpReconnect" => q.reconnect_mcp_server(&js_to_string(arg)).await.map(|_| Value::Null),
                    "mcpToggle" => {
                        let name = js_to_string(Some(&arg.filter(|a| truthy(a)).and_then(|a| a.get("name").cloned()).unwrap_or_else(|| arg.cloned().unwrap_or(Value::Null))));
                        let name = if arg.is_some_and(truthy) { name } else { js_to_string(arg) };
                        let enabled = arg.is_some_and(|a| truthy(a) && a.get("enabled").is_some_and(truthy));
                        q.toggle_mcp_server(&name, enabled).await.map(|_| Value::Null)
                    }
                    "context" => q.get_context_usage().await,
                    "status" => {
                        let status = q.get_status().await?;
                        let account = q.account_info().await.unwrap_or(Value::Null);
                        Ok(json!({ "status": status, "account": account }))
                    }
                    "skills" => q.get_skills_dialog().await,
                    "memory" => q.get_memory_dialog().await,
                    "hooks" => q.get_hooks_listing().await,
                    "permissions" => q.list_permission_rules().await,
                    _ => q.supported_agents().await,
                }
            };
            with_timeout(call, 30000, "").await
        }
        .await;
        match r {
            Ok(data) => json!({ "ok": true, "data": data, "live": live.is_some_and(|c| !c.closed()) }),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }
    // ─────────────────────────────────────────────────────────

    /// The canUseTool of chats this app runs.
    fn ask(&self, chat: &Chat, tool: String, input: Value, ctx: ToolPermissionContext) -> BoxFuture<'static, Result<Value, String>> {
        // Plan mode: reads (files, web, MCP lookups, read-only shell) run without a prompt; with
        // approvals.planAutoAllow on, every tool does except the plan approval and questions (approvals.rs).
        let all = plan_auto_allow_on(&(self.get_config)());
        let (mode, sid) = {
            let cs = chat.st();
            // Control requests are handled as stdout is read, ahead of the message pump, so init may not
            // have reached the chat yet; the query has already seen it.
            (cs.mode.clone(), cs.session_id.clone().or_else(|| ctx.session_id.clone()))
        };
        if plan_auto_allow(Some(&mode), &tool, all, &input) {
            if all {
                self.approvals.auto_allowed(Some(&chat.id), sid.as_deref(), &tool, &input, Map::new());
            }
            return async move { Ok(json!({ "behavior": "allow", "updatedInput": input })) }.boxed();
        }
        // A question whose card is already up (show_questions): its answer is this request's answer.
        if tool == QUESTION_TOOL {
            if let Some(id) = ctx.tool_use_id.as_ref().and_then(Value::as_str) {
                let early = lock(&chat.questions).insert(id.to_string(), Question::Asked);
                if let Some(Question::Early { req_id, answer }) = early {
                    let wait = self.answer(req_id, answer, ctx.signal.clone());
                    return async move {
                        let mut r = wait.await?;
                        // The answers go on the input the CLI asked with (a hook may have changed it).
                        if let Some(answers) = r["updatedInput"].get("answers").cloned() {
                            let mut o = input.as_object().cloned().unwrap_or_default();
                            o.insert("answers".into(), answers);
                            r["updatedInput"] = Value::Object(o);
                        }
                        Ok(r)
                    }
                    .boxed();
                }
            }
        }
        let (tx, rx) = tokio::sync::oneshot::channel::<Value>();
        let text = |v: &Option<Value>| v.as_ref().filter(|x| truthy(x)).map(|x| js_str(Some(x)));
        let description = text(&ctx.description).or_else(|| text(&ctx.decision_reason));
        let req_id = self.approvals.hold(HoldReq {
            chat_id: Some(chat.id.clone()),
            session_id: sid,
            tool,
            input,
            suggestions: ctx.suggestions.clone(),
            title: text(&ctx.title),
            description,
            resolve: Some(Box::new(move |v| {
                let _ = tx.send(v);
            })),
            release: None,
            meta: self.helper_meta(&chat.id),
        });
        self.answer(req_id, rx, ctx.signal.clone())
    }

    /// A held card's answer; a request the CLI cancels is denied, which takes the card away.
    fn answer(&self, req_id: String, rx: tokio::sync::oneshot::Receiver<Value>, signal: tokio_util::sync::CancellationToken) -> BoxFuture<'static, Result<Value, String>> {
        let approvals = self.approvals.clone();
        async move {
            tokio::pin!(rx);
            let r = tokio::select! {
                r = &mut rx => r,
                _ = signal.cancelled() => {
                    approvals.reply(&json!({ "reqId": req_id, "decision": "deny" }));
                    rx.await
                }
            };
            match r {
                Ok(v) => Ok(v),
                // Dropped unanswered (cancel()): the SDK's promise would never settle either.
                Err(_) => futures_util::future::pending().await,
            }
        }
        .boxed()
    }

    // ───── Questions shown early ────────────────────────────────────────────────────
    /// Shows the card of every question in a main-thread message the CLI has not asked about yet.
    fn show_questions(&self, chat: &Chat, m: &Value) {
        for b in content_blocks(m).filter(|b| b["type"] == "tool_use" && b["name"] == QUESTION_TOOL) {
            let Some(id) = b["id"].as_str().filter(|i| !i.is_empty()) else { continue };
            if !b["input"]["questions"].as_array().is_some_and(|q| !q.is_empty()) || chat.closed() {
                continue;
            }
            let sid = chat.st().session_id.clone();
            // Locked until the card is registered, so a request arriving now waits and finds it.
            let mut questions = lock(&chat.questions);
            if questions.contains_key(id) {
                continue;
            }
            let (tx, answer) = tokio::sync::oneshot::channel::<Value>();
            let req_id = self.approvals.hold(HoldReq {
                chat_id: Some(chat.id.clone()),
                session_id: sid,
                tool: QUESTION_TOOL.into(),
                input: b["input"].clone(),
                resolve: Some(Box::new(move |v| {
                    let _ = tx.send(v);
                })),
                meta: self.helper_meta(&chat.id),
                ..Default::default()
            });
            questions.insert(id.to_string(), Question::Early { req_id, answer });
        }
    }

    /// Questions with a result are over. One the CLI never asked about (refused by a rule or a hook, or
    /// skipped after a failed call) still has its card up: it goes.
    fn settle_questions(&self, chat: &Chat, m: &Value) {
        for b in content_blocks(m).filter(|b| b["type"] == "tool_result") {
            let q = b["tool_use_id"].as_str().and_then(|id| lock(&chat.questions).remove(id));
            if let Some(Question::Early { req_id, .. }) = q {
                self.approvals.cancel(&req_id);
            }
        }
    }

    /// The turn ended: a question it never got to asking about will not be asked any more. Asked ones stay
    /// listed, as the next turn's request can be ahead of its message.
    fn drop_early_questions(&self, chat: &Chat) {
        let mut gone = vec![];
        lock(&chat.questions).retain(|_, q| match q {
            Question::Early { req_id, .. } => {
                gone.push(req_id.clone());
                false
            }
            Question::Asked => true,
        });
        for id in gone {
            self.approvals.cancel(&id);
        }
    }
    // ─────────────────────────────────────────────────────────

    fn state(&self) -> Value {
        let chats = lock(&self.st).chats.clone();
        Value::Array(
            chats
                .iter()
                .map(|c| {
                    let s = c.st();
                    json!({ "chatId": c.id, "sessionId": s.session_id, "cwd": s.cwd, "busy": s.busy, "model": s.model, "effort": s.effort, "mode": s.mode, "ultracode": s.ultracode })
                })
                .collect(),
        )
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests;
