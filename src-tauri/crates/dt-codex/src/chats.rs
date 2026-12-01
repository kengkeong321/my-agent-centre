//! Codex chats driven from the app through `codex app-server` (rpc.rs), one process per chat. The page
//! sees the same 'chat' events the Claude driver sends (dt-claude claude.rs pump), each with
//! `engine: "codex"`, and the same permission cards (approvals.rs on top of dt-claude's Approvals).
//!
//! A chat's sessionId is its Codex thread id. Start: initialize → initialized → account/read →
//! thread/start (or thread/resume with a threadId) → turn/start. A message sent while a turn runs is
//! steered into it (turn/steer).
//!
//! Events: 'chat' (the page's chat:event), 'permission', 'permission-done', 'auto-allowed' (Approvals, when
//! this module owns them), 'rate-limit' ({ engine: 'codex', rows }: account/rateLimits/updated).
use crate::approvals as cards;
use crate::history;
use crate::limits;
use crate::rpc::{Incoming, Rpc};
use dt_claude::approvals::{now_ms, truthy, Approvals, HoldReq};
use dt_claude::claude::{chats_config, pick_evictions, LiveChat, Runtime};
use dt_core::{chat_rules, dirs, CallResult, Emitter};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::task::AbortHandle;

pub const NOT_INSTALLED: &str = "Codex is not installed. Open Get started to install it.";
pub const UPDATING: &str = "Codex is updating. Send again in a moment.";
pub const NOT_SIGNED_IN: &str = "Codex is not signed in. Open Get started to sign in.";
/// Codex's config key for the Windows sandbox implementation (elevated | unelevated | mxc).
pub const WINDOWS_SANDBOX_KEY: &str = "windows.sandbox";
/// The value passed for engines.rs sandbox_mode() == "legacy". "native" passes nothing (Codex picks).
/// "unelevated" needs no administrator setup step, which a new user's PC may not allow ("elevated" does).
pub const LEGACY_SANDBOX: &str = "unelevated";
pub const SANDBOX_TOO_OLD: &str = "This Windows build is too old for Codex's sandbox. Update Windows.";
const DELTA_MS: u64 = 30;
const VERSION_MS: u64 = 20_000;
const HANDSHAKE_MS: u64 = 30_000;
const LIMITS_FRESH_MS: u64 = 60_000;
const CLIENT_NAME: &str = "dev_tool";

pub type ConfigFn = dt_claude::claude::ConfigFn;
pub type Resolver = dt_claude::claude::Resolver;
/// version → whether this app speaks its protocol (default: engines::codex_supported).
pub type Gate = Arc<dyn Fn(&str) -> bool + Send + Sync>;
/// cwd → a thread/start config override to add for chats that may call the other engine (peer tools).
pub type PeerConfig = Arc<dyn Fn(&str, &str) -> Option<Value> + Send + Sync>;

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn js_str(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(o) => o.to_string(),
    }
}

fn opt_str(v: Option<&Value>) -> Option<String> {
    v.filter(|x| truthy(x)).map(|x| js_str(Some(x)))
}

// ───── Rules ────────────────────────────────────────────────────
/// The composer's permission mode as Codex's approval policy, thread sandbox and turn sandbox policy.
pub fn policy(mode: &str) -> (&'static str, &'static str, Value) {
    match mode {
        "plan" => ("on-request", "read-only", json!({ "type": "readOnly" })),
        "bypassPermissions" => ("never", "danger-full-access", json!({ "type": "dangerFullAccess" })),
        _ => ("on-request", "workspace-write", json!({ "type": "workspaceWrite" })),
    }
}

/// thread/start's config: the Windows sandbox for this build, then peer tools, then the caller's own
/// overrides (dotted keys, as `codex -c`), later ones winning.
pub fn thread_config(sandbox: &str, peer: Option<Value>, extra: Option<&Value>) -> Option<Value> {
    let mut o = Map::new();
    if sandbox == "legacy" {
        o.insert(WINDOWS_SANDBOX_KEY.into(), json!(LEGACY_SANDBOX));
    }
    for v in [peer.as_ref(), extra].into_iter().flatten() {
        if let Some(m) = v.as_object() {
            o.extend(m.clone());
        }
    }
    (!o.is_empty()).then_some(Value::Object(o))
}

const IMAGES: &[&str] = &["image/png", "image/jpeg", "image/gif", "image/webp"];

/// The user's message as turn/start input: images go inline (localImage), every file is listed by path.
pub fn user_input(text: &str, attachments: &Value) -> Vec<Value> {
    let files: Vec<&Value> =
        attachments.as_array().map(|a| a.iter().filter(|a| a.get("path").is_some_and(truthy) && Path::new(&js_str(a.get("path"))).exists()).take(20).collect()).unwrap_or_default();
    if files.is_empty() {
        return vec![json!({ "type": "text", "text": text, "text_elements": [] })];
    }
    let list: Vec<String> = files
        .iter()
        .map(|a| {
            let ty = js_str(a.get("type"));
            format!("- {} ({})", js_str(a.get("path")), if ty.is_empty() { "file".into() } else { ty })
        })
        .collect();
    let mut input = vec![json!({ "type": "text", "text": format!("{text}\n\nAttached files:\n{}", list.join("\n")), "text_elements": [] })];
    for a in files.iter().filter(|a| IMAGES.contains(&js_str(a.get("type")).as_str())) {
        input.push(json!({ "type": "localImage", "path": js_str(a.get("path")) }));
    }
    input
}

/// "Codex 0.167.0 is not supported. Update it in Updates."
/// On a Windows build without Codex's native sandbox, a sandbox failure becomes the plain advice to update.
pub fn sandbox_hint(error: &str, sandbox: &str) -> Option<String> {
    (sandbox == "legacy" && error.to_lowercase().contains("sandbox")).then(|| format!("{SANDBOX_TOO_OLD} ({error})"))
}

pub fn unsupported(version: &str) -> String {
    format!("Codex {} is not supported. Update it in Updates.", if version.is_empty() { "(unknown version)" } else { version })
}

/// The Windows build's sandbox decision (engines.rs sandbox_mode on this PC's build and UBR).
fn this_pc_sandbox() -> String {
    let (mut build, mut ubr) = (0u32, 0u32);
    #[cfg(windows)]
    {
        if let Ok(o) = dt_core::proc::std_command("reg").args(["query", r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion"]).output() {
            let t = String::from_utf8_lossy(&o.stdout).to_string();
            let get = |k: &str| -> u32 {
                t.lines()
                    .find(|l| l.split_whitespace().next() == Some(k))
                    .and_then(|l| l.split_whitespace().last())
                    .and_then(|v| v.strip_prefix("0x").map_or_else(|| v.parse().ok(), |h| u32::from_str_radix(h, 16).ok()))
                    .unwrap_or(0)
            };
            build = get("CurrentBuildNumber");
            ubr = get("UBR");
        }
    }
    if !cfg!(windows) {
        return "native".into();
    }
    dt_claude::engines::sandbox_mode(build, ubr).to_string()
}
// ─────────────────────────────────────────────────────────

// ───── Chats ────────────────────────────────────────────────────
type Waiter = oneshot::Sender<Result<String, String>>;

struct ChatState {
    thread_id: Option<String>,
    cwd: String,
    closed: bool,
    busy: bool,
    timer: Option<AbortHandle>,
    model: Option<String>,
    effort: Option<String>,
    mode: String,
    /// The mode changed since the last turn: the next turn/start carries the new policy.
    policy_dirty: bool,
    turn_id: Option<String>,
    last_done: Option<String>,
    interrupt_pending: bool,
    stream_id: Option<String>,
    buf: Vec<(String, Map<String, Value>)>,
    flush_timer: Option<AbortHandle>,
    /// item/started items by id (a file change approval names only the item).
    items: HashMap<String, Value>,
    answer: String,
    turn_error: Option<String>,
    waiters: Vec<Waiter>,
    /// Open cards: (server request id, reqId), so serverRequest/resolved can drop one.
    cards: Vec<(Value, String)>,
    last_used: u64,
}

struct Chat {
    id: String,
    rpc: Arc<Rpc>,
    version: String,
    /// A headless helper run (ask()): no 'chat' events, not in state().
    quiet: bool,
    s: Mutex<ChatState>,
}

impl Chat {
    fn st(&self) -> std::sync::MutexGuard<'_, ChatState> {
        lock(&self.s)
    }
    fn closed(&self) -> bool {
        self.st().closed
    }
}

#[derive(Default, Clone)]
struct Settings {
    model: Option<Option<String>>,
    effort: Option<String>,
    mode: Option<String>,
}

impl Settings {
    fn from(req: &Value) -> Settings {
        Settings {
            model: req.get("model").map(|m| opt_str(Some(m))),
            effort: req.get("effort").and_then(Value::as_str).filter(|e| !e.is_empty()).map(String::from),
            mode: req.get("mode").and_then(Value::as_str).filter(|m| chat_rules::CYCLE.contains(m)).map(String::from),
        }
    }
}

struct Inner {
    emitter: Emitter,
    get_config: ConfigFn,
    approvals: Mutex<Arc<Approvals>>,
    seq: AtomicU64,
    chats: Mutex<Vec<Arc<Chat>>>,
    resolver: Mutex<Resolver>,
    gate: Mutex<Gate>,
    extra_env: Mutex<Vec<(String, String)>>,
    peer: Mutex<Option<PeerConfig>>,
    /// Helper chat id → the chat (either engine) whose peer call started it.
    owners: Mutex<HashMap<String, String>>,
    sandbox: Mutex<Option<String>>,
    limits: Mutex<(Map<String, Value>, u64)>,
    /// Codex is being updated: no new app-server starts until the update ends (dt_claude::engines).
    paused: AtomicBool,
}

#[derive(Clone)]
pub struct CodexChats {
    inner: Arc<Inner>,
}

impl CodexChats {
    /// get_config: () => the app config (its "chats" block sets the idle close and maxLive limits).
    pub fn new(emitter: Emitter, get_config: ConfigFn) -> CodexChats {
        let approvals = Arc::new(Approvals::new(emitter.clone(), None, None));
        CodexChats {
            inner: Arc::new(Inner {
                emitter,
                get_config,
                approvals: Mutex::new(approvals),
                seq: AtomicU64::new(0),
                chats: Mutex::new(vec![]),
                resolver: Mutex::new(Arc::new(dt_claude::engines::resolve_codex)),
                gate: Mutex::new(Arc::new(dt_claude::engines::codex_supported)),
                extra_env: Mutex::new(vec![]),
                peer: Mutex::new(None),
                owners: Mutex::new(HashMap::new()),
                sandbox: Mutex::new(None),
                limits: Mutex::new((Map::new(), 0)),
                paused: AtomicBool::new(false),
            }),
        }
    }

    /// Cards through the Claude chats' Approvals (Chats::approvals()), so the page's chat:reply reaches
    /// them and reqIds never collide. Without this the module keeps its own.
    pub fn set_approvals(&self, a: Arc<Approvals>) {
        *lock(&self.inner.approvals) = a;
    }

    pub fn approvals(&self) -> Arc<Approvals> {
        self.inner.approvals()
    }

    /// The thread/start override that gives a chat the peer tools (Step 7); ask(no_peer) skips it.
    pub fn set_peer_config(&self, f: Option<PeerConfig>) {
        *lock(&self.inner.peer) = f;
    }

    /// "native" | "legacy" (engines.rs sandbox_mode); unset = read from this PC's Windows build.
    pub fn set_sandbox_mode(&self, mode: &str) {
        *lock(&self.inner.sandbox) = Some(mode.to_string());
    }

    /// Test aid: where codex.exe comes from.
    #[doc(hidden)]
    pub fn set_resolver(&self, r: Resolver) {
        *lock(&self.inner.resolver) = r;
    }
    /// Test aid (and fixture recording with a pre-release build): which versions are let through.
    #[doc(hidden)]
    pub fn set_gate(&self, g: Gate) {
        *lock(&self.inner.gate) = g;
    }
    #[doc(hidden)]
    pub fn set_extra_env(&self, env: Vec<(String, String)>) {
        *lock(&self.inner.extra_env) = env;
    }

    pub async fn send(&self, req: &Value) -> Value {
        match self.inner.send(req).await {
            Ok(v) => v,
            Err(e) => json!({ "ok": false, "error": e, "engine": "codex" }),
        }
    }

    pub async fn interrupt(&self, req: &Value) -> Value {
        self.inner.interrupt(req).await
    }

    pub fn state(&self) -> Value {
        self.inner.state()
    }

    pub fn close(&self, chat_id: &str) {
        self.inner.close(chat_id, false, None);
    }

    pub fn close_all(&self) {
        let ids: Vec<String> = lock(&self.inner.chats).iter().map(|c| c.id.clone()).collect();
        for id in ids {
            self.inner.close(&id, false, None);
        }
    }

    /// A chat of this module is in a turn (peer and headless asks included).
    pub fn any_busy(&self) -> bool {
        lock(&self.inner.chats).iter().any(|c| c.st().busy)
    }

    /// Codex update: on = every idle chat's app-server closes the way the idle timeout closes it (its next
    /// message resumes the thread on the new codex.exe) and no new app-server starts until off. Busy chats
    /// are left running.
    pub fn pause_for_update(&self, on: bool) {
        self.inner.paused.store(on, Ordering::SeqCst);
        if !on {
            return;
        }
        let idle: Vec<String> = lock(&self.inner.chats).iter().filter(|c| !c.st().busy).map(|c| c.id.clone()).collect();
        for id in idle {
            self.inner.close(&id, false, Some("idle"));
        }
    }

    /// A live chat of this module runs that thread.
    pub fn has_thread(&self, thread_id: &str) -> bool {
        self.inner.by_thread(thread_id).is_some()
    }

    /// A headless run for the peer tools: starts (or continues, with thread_id) a thread in `cwd`, sends
    /// `prompt` and answers with the turn's last agent message and the thread id. Sends no 'chat' events;
    /// its approvals still raise cards. no_peer: the thread gets no peer tools (depth 1).
    pub async fn ask(&self, prompt: &str, cwd: &str, thread_id: Option<String>, no_peer: bool) -> Result<(String, String), String> {
        self.inner.ask(prompt, cwd, thread_id, no_peer, None).await
    }

    /// ask() for a peer call: owner is the calling chat's id, so this helper's cards show in its panel.
    pub async fn ask_for(&self, prompt: &str, cwd: &str, thread_id: Option<String>, owner: Option<String>) -> Result<(String, String), String> {
        self.inner.ask(prompt, cwd, thread_id, true, owner).await
    }

    /// Codex plan usage as meter rows (dt-claude usage_rows shape, plus engine: 'codex').
    /// Any app-server request (thread/list, thread/read, …) for history.rs.
    pub async fn server_call(&self, method: &str, params: Value) -> Result<Value, String> {
        self.inner.server_call(method, params).await
    }

    pub async fn rate_limits(&self) -> Value {
        self.inner.rate_limits().await
    }

    /// IPC: codex:send | codex:interrupt | codex:state | codex:close.
    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> CallResult {
        let req = args.first().filter(|a| truthy(a)).cloned().unwrap_or(json!({}));
        Ok(match name {
            "codex:send" => self.send(&req).await,
            "codex:interrupt" => self.interrupt(&req).await,
            "codex:state" => self.state(),
            "codex:close" => match self.inner.find(&req) {
                Some(c) => {
                    self.inner.close(&c.id, false, None);
                    json!({ "ok": true })
                }
                None => json!({ "ok": false }),
            },
            _ => return Err(format!("No handler registered for '{name}'")),
        })
    }
}

impl Inner {
    fn approvals(&self) -> Arc<Approvals> {
        lock(&self.approvals).clone()
    }

    fn get(&self, id: &str) -> Option<Arc<Chat>> {
        lock(&self.chats).iter().find(|c| c.id == id).cloned()
    }

    fn by_thread(&self, thread_id: &str) -> Option<Arc<Chat>> {
        let chats = lock(&self.chats).clone();
        chats.into_iter().find(|c| {
            let s = c.st();
            !s.closed && s.thread_id.as_deref() == Some(thread_id)
        })
    }

    /// chatId, else threadId / sessionId (the page's name for it).
    fn find(&self, req: &Value) -> Option<Arc<Chat>> {
        let s = |k: &str| req.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(String::from);
        s("chatId").and_then(|id| self.get(&id)).or_else(|| s("threadId").or_else(|| s("sessionId")).and_then(|t| self.by_thread(&t)))
    }

    fn ids(chat: &Chat) -> (String, Option<String>) {
        (chat.id.clone(), chat.st().thread_id.clone())
    }

    /// A chat event to the page: chatId, sessionId and engine added.
    fn out(&self, chat: &Chat, ty: &str, extra: Value) {
        if chat.quiet {
            return;
        }
        let (id, sid) = Self::ids(chat);
        let mut ev = Map::new();
        ev.insert("type".into(), json!(ty));
        ev.insert("chatId".into(), json!(id));
        ev.insert("sessionId".into(), json!(sid));
        if let Some(o) = extra.as_object() {
            ev.extend(o.clone());
        }
        ev.insert("engine".into(), json!("codex"));
        if let Some(e) = ev.get("error").and_then(Value::as_str) {
            if let Some(hint) = sandbox_hint(e, &self.sandbox()) {
                ev.insert("error".into(), json!(hint));
            }
        }
        self.emitter.emit("chat", Value::Object(ev));
    }

    fn env(&self) -> Vec<(String, String)> {
        let mut e: Vec<(String, String)> = std::env::vars().filter(|(k, _)| k != "DEV_TOOL").collect();
        e.push(("DEV_TOOL".into(), "1".into()));
        for (k, v) in lock(&self.extra_env).iter() {
            e.retain(|(x, _)| x != k);
            e.push((k.clone(), v.clone()));
        }
        e
    }

    fn sandbox(&self) -> String {
        let mut s = lock(&self.sandbox);
        s.get_or_insert_with(this_pc_sandbox).clone()
    }

    // ───── Runtime ────────────────────────────────────────────────────
    /// The binary and its version, or the error the page shows. The version gate runs before anything starts.
    async fn runtime(&self) -> Result<Runtime, String> {
        if self.paused.load(Ordering::SeqCst) {
            return Err(UPDATING.into());
        }
        let r = lock(&self.resolver).clone();
        let Some(mut rt) = r() else { return Err(NOT_INSTALLED.into()) };
        if rt.version.is_empty() {
            let mut c = dt_core::proc::command(&rt.path);
            c.arg("--version").envs(self.env()).stdin(std::process::Stdio::null());
            if let Ok(Ok(o)) = tokio::time::timeout(Duration::from_millis(VERSION_MS), c.output()).await {
                let text = format!("{}{}", String::from_utf8_lossy(&o.stdout), String::from_utf8_lossy(&o.stderr));
                rt.version = dt_claude::engines::parse_version(&text).unwrap_or_default();
            }
        }
        let gate = lock(&self.gate).clone();
        if !gate(&rt.version) {
            return Err(unsupported(&rt.version));
        }
        Ok(rt)
    }

    /// A started and signed-in app-server: initialize → initialized → account/read.
    async fn connect(&self, rt: &Runtime, cwd: &Path) -> Result<(Arc<Rpc>, mpsc::UnboundedReceiver<Incoming>), String> {
        let (rpc, rx) = Rpc::spawn(&rt.path, &["app-server"], &self.env(), cwd)?;
        let r: Result<(), String> = async {
            let info = json!({ "clientInfo": { "name": CLIENT_NAME, "title": "Dev Tool", "version": env!("CARGO_PKG_VERSION") } });
            rpc.request_for("initialize", info, HANDSHAKE_MS).await?;
            rpc.notify("initialized", None)?;
            let acct = rpc.request_for("account/read", json!({ "refreshToken": false }), HANDSHAKE_MS).await?;
            if acct.get("account").is_none_or(Value::is_null) && acct.get("requiresOpenaiAuth") != Some(&json!(false)) {
                return Err(NOT_SIGNED_IN.into());
            }
            Ok(())
        }
        .await;
        match r {
            Ok(()) => Ok((rpc, rx)),
            Err(e) => {
                let tail = rpc.stderr_tail();
                rpc.close();
                if e == "Codex stopped." && !tail.is_empty() {
                    return Err(format!("Codex stopped: {}", tail.lines().next_back().unwrap_or("")));
                }
                Err(e)
            }
        }
    }
    // ─────────────────────────────────────────────────────────

    /// Room for one more chat process under chats.maxLive: closes the least recently used idle chats.
    fn make_room(&self) -> Result<(), String> {
        let max_live = chats_config(&(self.get_config)()).max_live;
        let live: Vec<LiveChat> = lock(&self.chats)
            .iter()
            .filter_map(|c| {
                let s = c.st();
                (!s.closed).then(|| LiveChat { id: c.id.clone(), busy: s.busy, last_used: s.last_used })
            })
            .collect();
        let Some(ids) = pick_evictions(&live, max_live) else {
            return Err(format!("{} Codex chats are working right now, the most this app runs at once (chats.maxLive in config.json). Stop one or wait for one to finish.", live.len()));
        };
        for id in ids {
            self.close(&id, false, Some("limit"));
        }
        Ok(())
    }

    /// A new chat: its process, signed in, on a started or resumed thread.
    async fn open(self: &Arc<Self>, cwd: &str, thread_id: Option<String>, s: &Settings, extra: Option<&Value>, quiet: bool, no_peer: bool) -> Result<Arc<Chat>, String> {
        let rt = self.runtime().await?;
        if !Path::new(cwd).is_dir() {
            return Err(format!("Folder not found: {cwd}"));
        }
        self.make_room()?;
        let (rpc, rx) = self.connect(&rt, Path::new(cwd)).await?;
        let mode = s.mode.clone().unwrap_or_else(|| "default".into());
        let (approval, sandbox, _) = policy(&mode);
        let id = format!("x{}", self.seq.fetch_add(1, Ordering::SeqCst) + 1);
        let peer = if no_peer { None } else { lock(&self.peer).clone().and_then(|f| f(cwd, &id)) };
        let mut p = Map::new();
        p.insert("cwd".into(), json!(cwd));
        p.insert("approvalPolicy".into(), json!(approval));
        p.insert("sandbox".into(), json!(sandbox));
        if let Some(Some(m)) = &s.model {
            p.insert("model".into(), json!(m));
        }
        if let Some(c) = thread_config(&self.sandbox(), peer, extra) {
            p.insert("config".into(), c);
        }
        // A chat the user sees learns the graph blocks the chat draws (start and resume both take it);
        // a quiet one (another engine asking through the peer tools) does not.
        if !quiet {
            p.insert("developerInstructions".into(), json!(dt_core::chat_rules::GRAPH_RULE));
        }
        let method = match &thread_id {
            Some(t) => {
                p.insert("threadId".into(), json!(t));
                "thread/resume"
            }
            None => "thread/start",
        };
        let r = match rpc.request(method, Value::Object(p)).await {
            Ok(r) => r,
            Err(e) => {
                rpc.close();
                return Err(e);
            }
        };
        let tid = r["thread"]["id"].as_str().map(String::from).or(thread_id);
        let model = r.get("model").and_then(Value::as_str).map(String::from).or_else(|| s.model.clone().flatten());
        let effort = s.effort.clone().or_else(|| r.get("reasoningEffort").and_then(Value::as_str).map(String::from));
        let chat = Arc::new(Chat {
            id,
            rpc,
            version: rt.version.clone(),
            quiet,
            s: Mutex::new(ChatState {
                thread_id: tid,
                cwd: cwd.to_string(),
                closed: false,
                busy: false,
                timer: None,
                model: model.clone(),
                effort,
                mode: mode.clone(),
                policy_dirty: false,
                turn_id: None,
                last_done: None,
                interrupt_pending: false,
                stream_id: None,
                buf: vec![],
                flush_timer: None,
                items: HashMap::new(),
                answer: String::new(),
                turn_error: None,
                waiters: vec![],
                cards: vec![],
                last_used: now_ms(),
            }),
        });
        lock(&self.chats).push(chat.clone());
        self.out(&chat, "init", json!({ "cwd": cwd, "model": model, "mode": mode, "version": rt.version }));
        let (me, c) = (self.clone(), chat.clone());
        tokio::spawn(async move { me.pump(c, rx).await });
        Ok(chat)
    }

    fn apply(chat: &Chat, s: &Settings) {
        let mut cs = chat.st();
        if let Some(m) = &s.model {
            cs.model = m.clone();
        }
        if let Some(e) = &s.effort {
            cs.effort = Some(e.clone());
        }
        if let Some(m) = &s.mode {
            if *m != cs.mode {
                cs.mode = m.clone();
                cs.policy_dirty = true;
            }
        }
    }

    /// turn/start, or turn/steer into the running turn.
    async fn turn(self: &Arc<Self>, chat: &Arc<Chat>, input: Vec<Value>, fresh: bool) -> Result<(), String> {
        let (tid, busy, turn_id) = {
            let cs = chat.st();
            (cs.thread_id.clone().unwrap_or_default(), cs.busy, cs.turn_id.clone())
        };
        if busy {
            let Some(turn_id) = turn_id else { return Err("Codex is still starting the last message. Send again in a moment.".into()) };
            chat.rpc.request("turn/steer", json!({ "threadId": tid, "expectedTurnId": turn_id, "input": input })).await?;
            return Ok(());
        }
        let mut p = Map::new();
        p.insert("threadId".into(), json!(tid));
        p.insert("input".into(), Value::Array(input));
        {
            let mut cs = chat.st();
            if let Some(m) = cs.model.clone().filter(|_| !fresh) {
                p.insert("model".into(), json!(m));
            }
            if let Some(e) = &cs.effort {
                p.insert("effort".into(), json!(e));
            }
            if std::mem::replace(&mut cs.policy_dirty, false) {
                let (approval, _, sandbox) = policy(&cs.mode);
                p.insert("approvalPolicy".into(), json!(approval));
                p.insert("sandboxPolicy".into(), sandbox);
            }
            cs.answer.clear();
            cs.turn_error = None;
        }
        self.touch(chat, true);
        match chat.rpc.request("turn/start", Value::Object(p)).await {
            Ok(r) => {
                let id = r["turn"]["id"].as_str().map(String::from);
                let interrupt = {
                    let mut cs = chat.st();
                    // A turn that already completed (a fast answer) is not running any more.
                    if cs.busy && id.is_some() && cs.last_done != id {
                        cs.turn_id = id;
                    }
                    cs.busy && cs.turn_id.is_some() && std::mem::replace(&mut cs.interrupt_pending, false)
                };
                if interrupt {
                    self.send_interrupt(chat).await;
                }
                Ok(())
            }
            Err(e) => {
                self.touch(chat, false);
                Err(e)
            }
        }
    }

    async fn send(self: &Arc<Self>, req: &Value) -> Result<Value, String> {
        let mut text = js_str(req.get("prompt")).trim().to_string();
        let attachments = req.get("attachments").cloned().unwrap_or(Value::Null);
        if text.is_empty() && attachments.as_array().is_some_and(|a| !a.is_empty()) {
            text = "See the attached files.".into();
        }
        if text.is_empty() {
            return Ok(json!({ "ok": false, "error": "Nothing to send.", "engine": "codex" }));
        }
        let input = user_input(&text, &attachments);
        let settings = Settings::from(req);
        let (chat, fresh) = match self.find(req).filter(|c| !c.closed()) {
            Some(c) => {
                Self::apply(&c, &settings);
                (c, false)
            }
            None => {
                let cwd = opt_str(req.get("cwd")).ok_or("Folder not found: (none)")?;
                let tid = opt_str(req.get("threadId")).or_else(|| opt_str(req.get("sessionId")));
                (self.open(&cwd, tid, &settings, req.get("config").filter(|c| c.is_object()), false, false).await?, true)
            }
        };
        self.turn(&chat, input, fresh).await?;
        let sid = chat.st().thread_id.clone();
        Ok(json!({ "ok": true, "chatId": chat.id, "sessionId": sid, "engine": "codex", "runtime": { "version": chat.version, "from": "Codex" } }))
    }

    async fn ask(self: &Arc<Self>, prompt: &str, cwd: &str, thread_id: Option<String>, no_peer: bool, owner: Option<String>) -> Result<(String, String), String> {
        let prompt = prompt.trim();
        if prompt.is_empty() {
            return Err("Nothing to send.".into());
        }
        let chat = match thread_id.as_deref().and_then(|t| self.by_thread(t)) {
            Some(c) if c.st().busy => return Err("That Codex thread is still working on another request.".into()),
            Some(c) => c,
            None => self.open(cwd, thread_id, &Settings::default(), None, true, no_peer).await?,
        };
        if let Some(o) = owner {
            lock(&self.owners).insert(chat.id.clone(), o);
        }
        let (tx, rx) = oneshot::channel();
        chat.st().waiters.push(tx);
        self.turn(&chat, user_input(prompt, &Value::Null), false).await?;
        let answer = rx.await.unwrap_or_else(|_| Err("Codex stopped.".into()))?;
        let tid = chat.st().thread_id.clone().unwrap_or_default();
        Ok((answer, tid))
    }

    // ───── Live streaming ────────────────────────────────────────────────────
    // Agent message and reasoning text as it arrives, batched per chat for DELTA_MS, in the Claude
    // driver's shape: stream-start / delta { index, kind, text } / stream-end per message.
    fn begin_stream(&self, chat: &Chat, item_id: &str) {
        if chat.st().stream_id.as_deref() == Some(item_id) {
            return;
        }
        self.end_stream(chat);
        chat.st().stream_id = Some(item_id.to_string());
        self.out(chat, "stream-start", json!({ "messageId": item_id }));
    }

    fn end_stream(&self, chat: &Chat) {
        self.flush(chat);
        let Some(mid) = chat.st().stream_id.take() else { return };
        self.out(chat, "stream-end", json!({ "messageId": mid }));
    }

    fn buffer(self: &Arc<Self>, chat: &Arc<Chat>, kind: &str, text: &str) {
        if text.is_empty() {
            return;
        }
        let mut cs = chat.st();
        let k = format!("0|{kind}");
        match cs.buf.iter_mut().find(|(key, _)| *key == k) {
            Some((_, b)) => {
                let t = format!("{}{text}", b.get("text").and_then(Value::as_str).unwrap_or(""));
                b.insert("text".into(), json!(t));
            }
            None => {
                let mut b = Map::new();
                b.insert("index".into(), json!(0));
                b.insert("kind".into(), json!(kind));
                b.insert("text".into(), json!(text));
                cs.buf.push((k, b));
            }
        }
        if cs.flush_timer.is_none() {
            let (me, c) = (self.clone(), chat.clone());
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
        let (bufs, mid) = {
            let mut cs = chat.st();
            if let Some(t) = cs.flush_timer.take() {
                t.abort();
            }
            if cs.buf.is_empty() {
                return;
            }
            (std::mem::take(&mut cs.buf), cs.stream_id.clone())
        };
        for (_, b) in bufs {
            let mut ev = Map::new();
            ev.insert("messageId".into(), json!(mid));
            ev.extend(b);
            self.out(chat, "delta", Value::Object(ev));
        }
    }
    // ─────────────────────────────────────────────────────────

    async fn pump(self: Arc<Self>, chat: Arc<Chat>, mut rx: mpsc::UnboundedReceiver<Incoming>) {
        while let Some(m) = rx.recv().await {
            match m {
                Incoming::Notification { method, params } => self.on_note(&chat, &method, &params).await,
                Incoming::Request { id, method, params } => self.on_request(&chat, id, &method, params),
            }
        }
        self.end_stream(&chat);
        let waiters = std::mem::take(&mut chat.st().waiters);
        for w in waiters {
            let _ = w.send(Err("Codex stopped.".into()));
        }
        if !chat.closed() {
            let tail = chat.rpc.stderr_tail();
            let last = tail.lines().next_back().unwrap_or("").trim().to_string();
            let error = if last.is_empty() { "Codex stopped.".to_string() } else { format!("Codex stopped: {last}") };
            if chat.st().busy {
                self.out(&chat, "error", json!({ "error": error }));
            }
            self.close(&chat.id, true, None);
        }
    }

    async fn on_note(self: &Arc<Self>, chat: &Arc<Chat>, method: &str, p: &Value) {
        let item_id = || p["itemId"].as_str().unwrap_or("").to_string();
        match method {
            "item/agentMessage/delta" => {
                self.begin_stream(chat, &item_id());
                self.buffer(chat, "text", p["delta"].as_str().unwrap_or(""));
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                if chat.st().stream_id.is_none() {
                    self.begin_stream(chat, &item_id());
                }
                self.buffer(chat, "thinking", p["delta"].as_str().unwrap_or(""));
            }
            "item/started" => {
                let item = &p["item"];
                let (ty, id) = (item["type"].as_str().unwrap_or(""), item["id"].as_str().unwrap_or("").to_string());
                chat.st().items.insert(id.clone(), item.clone());
                if ty == "agentMessage" {
                    self.begin_stream(chat, &id);
                } else {
                    self.flush(chat);
                    // A live row from the item's start: "Thinking…" for reasoning (its summary may never
                    // come), a running tool row for a command, file change or tool call. item/completed
                    // ends that stream; the page drops the row once the transcript has the item.
                    if ty == "reasoning" {
                        self.begin_stream(chat, &id);
                        self.out(chat, "delta", json!({ "messageId": id, "index": 0, "kind": "thinking", "text": "" }));
                    } else if let Some((tool, input)) = history::tool_of(item) {
                        self.begin_stream(chat, &id);
                        let text = history::detail_of(&tool, &input);
                        self.out(chat, "delta", json!({ "messageId": id, "index": 0, "kind": "tool", "toolName": tool, "toolId": id, "text": text }));
                    }
                    self.out(chat, "activity", json!({ "itemType": ty, "phase": "started" }));
                }
            }
            "item/completed" => {
                self.flush(chat);
                let item = &p["item"];
                let (ty, id) = (item["type"].as_str().unwrap_or(""), item["id"].as_str().unwrap_or("").to_string());
                chat.st().items.remove(&id);
                if chat.st().stream_id.as_deref() == Some(id.as_str()) || (ty == "agentMessage" && chat.st().stream_id.is_some()) {
                    self.end_stream(chat);
                }
                if ty == "agentMessage" {
                    let text = item["text"].as_str().unwrap_or("").to_string();
                    chat.st().answer = text.clone();
                    self.out(chat, "assistant", json!({ "messageId": id, "text": text }));
                }
                self.out(chat, "activity", json!({ "itemType": ty, "phase": "completed" }));
            }
            "turn/started" => {
                let id = p["turn"]["id"].as_str().map(String::from);
                let interrupt = {
                    let mut cs = chat.st();
                    if cs.busy {
                        cs.turn_id = id;
                    }
                    cs.turn_id.is_some() && std::mem::replace(&mut cs.interrupt_pending, false)
                };
                if interrupt {
                    self.send_interrupt(chat).await;
                }
                self.out(chat, "activity", json!({}));
            }
            "error" => {
                if !p["willRetry"].as_bool().unwrap_or(false) {
                    chat.st().turn_error = p["error"]["message"].as_str().map(String::from);
                }
                self.out(chat, "activity", json!({}));
            }
            "turn/completed" => self.on_turn_done(chat, &p["turn"]),
            "account/rateLimits/updated" => {
                let rows = {
                    let mut l = lock(&self.limits);
                    limits::merge(&mut l.0, &p["rateLimits"]);
                    l.1 = now_ms();
                    limits::rows(&l.0)
                };
                self.emitter.emit("rate-limit", json!({ "engine": "codex", "rows": rows }));
                self.out(chat, "activity", json!({}));
            }
            "serverRequest/resolved" => {
                let rid = p.get("requestId").cloned().unwrap_or(Value::Null);
                let req_id = {
                    let mut cs = chat.st();
                    let i = cs.cards.iter().position(|(id, _)| *id == rid);
                    i.map(|i| cs.cards.remove(i).1)
                };
                if let Some(r) = req_id {
                    self.approvals().cancel(&r);
                }
            }
            "thread/started" => {
                if let Some(t) = p["thread"]["id"].as_str() {
                    chat.st().thread_id.get_or_insert_with(|| t.to_string());
                }
            }
            _ => {}
        }
    }

    fn on_turn_done(self: &Arc<Self>, chat: &Arc<Chat>, turn: &Value) {
        self.end_stream(chat);
        let status = turn["status"].as_str().unwrap_or("completed").to_string();
        let (answer, error, waiters) = {
            let mut cs = chat.st();
            cs.last_done = turn["id"].as_str().map(String::from);
            cs.turn_id = None;
            cs.interrupt_pending = false;
            let error = if status == "failed" { turn["error"]["message"].as_str().map(String::from).or(cs.turn_error.take()).or(Some("The Codex turn failed.".into())) } else { None };
            cs.turn_error = None;
            (std::mem::take(&mut cs.answer), error, std::mem::take(&mut cs.waiters))
        };
        self.touch(chat, false);
        let mut ev = json!({ "error": error, "status": status });
        if status == "interrupted" {
            ev["interrupted"] = json!(true);
        }
        self.out(chat, "result", ev);
        for w in waiters {
            let _ = w.send(match (&error, status.as_str()) {
                (Some(e), _) => Err(e.clone()),
                (None, "interrupted") => Err("The Codex turn was interrupted.".into()),
                _ => Ok(answer.clone()),
            });
        }
    }

    /// An approval request becomes a card; anything else Codex asks of a client is refused.
    fn on_request(self: &Arc<Self>, chat: &Arc<Chat>, id: Value, method: &str, params: Value) {
        if !cards::is_approval(method) {
            let _ = chat.rpc.respond_error(id, -32601, &format!("Dev Tool does not handle {method}."));
            return;
        }
        let item = params["itemId"].as_str().and_then(|i| chat.st().items.get(i).cloned());
        let card = cards::card(method, &params, item.as_ref());
        let (mode, sid) = {
            let cs = chat.st();
            (cs.mode.clone(), cs.thread_id.clone())
        };
        let approvals = self.approvals();
        // acceptEdits: file changes go through without a card, as Claude's edits do in that mode.
        if mode == "acceptEdits" && method == cards::FILE_CHANGE {
            let mut meta = Map::new();
            meta.insert("engine".into(), json!("codex"));
            approvals.auto_allowed(Some(&chat.id), sid.as_deref(), &card.tool, &card.input, meta);
            let _ = chat.rpc.respond(id, cards::response(method, &params, "allow"));
            return;
        }
        let (tx, rx) = oneshot::channel::<Value>();
        let mut meta = Map::new();
        meta.insert("engine".into(), json!("codex"));
        if chat.quiet {
            meta.insert("helper".into(), json!("codex"));
        }
        if let Some(o) = lock(&self.owners).get(&chat.id) {
            meta.insert("ownerChatId".into(), json!(o));
        }
        let req_id = approvals.hold(HoldReq {
            chat_id: Some(chat.id.clone()),
            session_id: sid,
            tool: card.tool,
            input: card.input,
            suggestions: Some(cards::suggestions()),
            title: Some(card.title),
            description: Some(card.description),
            resolve: Some(Box::new(move |v| {
                let _ = tx.send(v);
            })),
            release: None,
            meta,
        });
        chat.st().cards.push((id.clone(), req_id.clone()));
        let (c, method) = (chat.clone(), method.to_string());
        tokio::spawn(async move {
            // Dropped unanswered (Codex resolved it itself): nothing to send.
            let Ok(result) = rx.await else { return };
            c.st().cards.retain(|(_, r)| *r != req_id);
            let _ = c.rpc.respond(id, cards::response(&method, &params, cards::answer_of(&result)));
        });
    }

    fn touch(self: &Arc<Self>, chat: &Arc<Chat>, busy: bool) {
        {
            let mut cs = chat.st();
            cs.busy = busy;
            cs.last_used = now_ms();
        }
        self.out(chat, if busy { "busy" } else { "idle" }, json!({}));
        let mut cs = chat.st();
        if let Some(t) = cs.timer.take() {
            t.abort();
        }
        if !busy {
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

    async fn send_interrupt(&self, chat: &Chat) {
        let (tid, turn) = {
            let cs = chat.st();
            (cs.thread_id.clone(), cs.turn_id.clone())
        };
        if let (Some(t), Some(u)) = (tid, turn) {
            let _ = chat.rpc.request("turn/interrupt", json!({ "threadId": t, "turnId": u })).await;
        }
    }

    async fn interrupt(&self, req: &Value) -> Value {
        let Some(chat) = self.find(req).filter(|c| !c.closed()) else { return json!({ "ok": false }) };
        self.approvals().deny_chat(&chat.id);
        let known = {
            let mut cs = chat.st();
            if cs.busy && cs.turn_id.is_none() {
                cs.interrupt_pending = true; // turn/start has not answered yet
            }
            cs.turn_id.is_some()
        };
        if known {
            self.send_interrupt(&chat).await;
        }
        json!({ "ok": true })
    }

    /// reason (on the 'closed' event): 'idle' = idle timeout, 'limit' = closed to stay under chats.maxLive.
    fn close(&self, chat_id: &str, ended: bool, reason: Option<&str>) {
        let Some(chat) = self.get(chat_id) else { return };
        let waiters = {
            let mut cs = chat.st();
            if cs.closed {
                return;
            }
            cs.closed = true;
            if let Some(t) = cs.timer.take() {
                t.abort();
            }
            std::mem::take(&mut cs.waiters)
        };
        for w in waiters {
            let _ = w.send(Err("The Codex chat was closed.".into()));
        }
        self.end_stream(&chat);
        self.approvals().deny_chat(&chat.id);
        if !ended {
            chat.rpc.close();
        }
        lock(&self.chats).retain(|c| c.id != chat_id);
        let mut ev = json!({});
        if let Some(r) = reason {
            ev["reason"] = json!(r);
        }
        self.out(&chat, "closed", ev);
    }

    fn state(&self) -> Value {
        let chats = lock(&self.chats).clone();
        Value::Array(
            chats
                .iter()
                .filter(|c| !c.quiet)
                .map(|c| {
                    let s = c.st();
                    json!({ "chatId": c.id, "sessionId": s.thread_id, "cwd": s.cwd, "busy": s.busy, "model": s.model, "effort": s.effort, "mode": s.mode, "engine": "codex" })
                })
                .collect(),
        )
    }

    // ───── Usage ────────────────────────────────────────────────────
    /// Fresh rows from the last minute's notifications, else one account/rateLimits/read (through a live
    /// chat's process when there is one, otherwise a short-lived app-server). [] when Codex can't answer.
    /// One app-server request through a live chat's process, else a short-lived app-server in the home folder.
    async fn server_call(&self, method: &str, params: Value) -> Result<Value, String> {
        let live = lock(&self.chats).iter().find(|c| !c.closed()).map(|c| c.rpc.clone());
        if let Some(rpc) = live {
            return rpc.request(method, params).await;
        }
        let rt = self.runtime().await?;
        let home: PathBuf = dirs::home();
        let (rpc, _rx) = Rpc::spawn(&rt.path, &["app-server"], &self.env(), &home)?;
        let info = json!({ "clientInfo": { "name": CLIENT_NAME, "title": "Dev Tool", "version": env!("CARGO_PKG_VERSION") } });
        let r = async {
            rpc.request_for("initialize", info, HANDSHAKE_MS).await?;
            rpc.notify("initialized", None)?;
            rpc.request_for(method, params, HANDSHAKE_MS).await
        }
        .await;
        rpc.close();
        r
    }

    async fn rate_limits(&self) -> Value {
        {
            let l = lock(&self.limits);
            if !l.0.is_empty() && l.1 + LIMITS_FRESH_MS > now_ms() {
                return limits::rows(&l.0);
            }
        }
        let live = lock(&self.chats).iter().find(|c| !c.closed()).map(|c| c.rpc.clone());
        let read = match live {
            Some(rpc) => rpc.request("account/rateLimits/read", Value::Null).await,
            None => {
                let r: Result<Value, String> = async {
                    let rt = self.runtime().await?;
                    let home: PathBuf = dirs::home();
                    let (rpc, _rx) = Rpc::spawn(&rt.path, &["app-server"], &self.env(), &home)?;
                    let info = json!({ "clientInfo": { "name": CLIENT_NAME, "title": "Dev Tool", "version": env!("CARGO_PKG_VERSION") } });
                    let r = async {
                        rpc.request_for("initialize", info, HANDSHAKE_MS).await?;
                        rpc.notify("initialized", None)?;
                        rpc.request_for("account/rateLimits/read", Value::Null, HANDSHAKE_MS).await
                    }
                    .await;
                    rpc.close();
                    r
                }
                .await;
                r
            }
        };
        let mut l = lock(&self.limits);
        if let Ok(r) = read {
            limits::merge_read(&mut l.0, &r);
            l.1 = now_ms();
        }
        limits::rows(&l.0)
    }
    // ─────────────────────────────────────────────────────────
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_map_to_codex_policies() {
        assert_eq!(policy("default").0, "on-request");
        assert_eq!(policy("default").1, "workspace-write");
        assert_eq!(policy("plan").1, "read-only");
        assert_eq!(policy("bypassPermissions"), ("never", "danger-full-access", json!({ "type": "dangerFullAccess" })));
    }

    #[test]
    fn thread_config_layers_sandbox_peer_and_caller() {
        assert_eq!(thread_config("native", None, None), None);
        assert_eq!(thread_config("legacy", None, None), Some(json!({ "windows.sandbox": "unelevated" })));
        let peer = json!({ "mcp_servers.dt_peer.url": "http://127.0.0.1:1/mcp" });
        let extra = json!({ "windows.sandbox": "mxc", "model_reasoning_summary": "concise" });
        let c = thread_config("legacy", Some(peer), Some(&extra)).unwrap();
        assert_eq!(c["windows.sandbox"], "mxc");
        assert_eq!(c["mcp_servers.dt_peer.url"], "http://127.0.0.1:1/mcp");
    }

    #[test]
    fn a_sandbox_failure_on_an_old_build_says_to_update_windows() {
        assert_eq!(sandbox_hint("windows sandbox: setup failed", "native"), None);
        assert_eq!(sandbox_hint("model not supported", "legacy"), None);
        assert!(sandbox_hint("Windows Sandbox: setup failed", "legacy").unwrap().starts_with(SANDBOX_TOO_OLD));
    }

    #[test]
    fn unsupported_names_the_version() {
        assert_eq!(unsupported("0.167.0-alpha.3.2"), "Codex 0.167.0-alpha.3.2 is not supported. Update it in Updates.");
        assert!(unsupported("").contains("(unknown version)"));
    }
}
