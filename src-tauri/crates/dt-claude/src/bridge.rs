//! Approvals bridge: prompts raised by VS Code and terminal sessions, answered
//! from this app.
//!
//! Claude Code's PermissionRequest hook of type "http" POSTs every permission prompt (plan approval,
//! AskUserQuestion, tool permissions) of the session that raised it to this server, and the HTTP response
//! is the answer. Each request is held in Approvals (approvals.rs), so the page shows the same cards and
//! buttons it shows for chats this app runs; reply() ends the response with the decision, "release" ends
//! it with {} so the host carries on with its own prompt. The host runs the hook and its own prompt side
//! by side and takes the first answer; a prompt answered in the host is dropped here once the transcript
//! shows its tool result (on_tool_result). With the app closed the POST fails and the host prompts as usual.
//!
//! The hook lives in ~/.claude/settings.json; install()/uninstall() add and remove exactly that entry.
//! Events: 'status'. The app calls on_tool_result / on_interrupted from the watcher's events.
use crate::approvals::{plan_auto_allow, plan_auto_allow_on, truthy, Approvals, HoldReq};
use crate::claude::Chats;
use crate::claude_stream::lock;
use crate::logic::sig_of;
use bytes::Bytes;
use dt_core::{CallResult, Emitter};
use http_body_util::{combinators::BoxBody, BodyExt, Full, StreamBody};
use hyper::body::{Frame, Incoming};
use hyper::{Request, Response};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

pub const ASK_PATH: &str = "/dev-tool/ask";
pub const HEALTH_PATH: &str = "/dev-tool/health";
/// Hook URLs written by the app under its old names (Claude Agent Stage, Claude Dev Tool); still recognised as
/// ours, so the stale-entry reinstall after the server starts rewrites them to ASK_PATH.
const LEGACY_ASK_PATHS: [&str; 2] = ["/claude-agent-stage/ask", "/claude-dev-tool/ask"];
const BODY_MAX: usize = 4 * 1024 * 1024;
const DEFAULT_PORT: u16 = 47811;
const DEFAULT_HOOK_TIMEOUT: u64 = 3600;
const STATUS_MESSAGE: &str = "Waiting for your answer in Dev Tool";
/// Prompts held at once. Past this a prompt goes back to its host, so a flood of posts cannot pile up cards.
pub const MAX_HOLDS: usize = 200;
/// How long a client may take to send its headers / its whole request. A held response is never cut.
pub const HEADERS_TIMEOUT_MS: u64 = 15 * 1000;
pub const REQUEST_TIMEOUT_MS: u64 = 60 * 1000;

/// CLAUDE_CODE_ENTRYPOINT as the hook forwards it: claude-vscode, cli, sdk-ts, sdk-cli, …
pub fn host_of(entrypoint: &str) -> &'static str {
    match entrypoint {
        "claude-vscode" => "vscode",
        "cli" => "cli",
        e if e.starts_with("sdk") => "sdk",
        _ => "other",
    }
}

// ───── ownerOnly ────────────────────────────────────────────────────
/// Runs a command with a time limit (execFileSync's timeout); its stdout on success.
fn run_quiet(cmd: &mut std::process::Command, timeout: Duration) -> Option<String> {
    let mut child = cmd.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null()).spawn().ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut s = Vec::new();
        let _ = std::io::Read::read_to_end(&mut out, &mut s);
        s
    });
    let end = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) if std::time::Instant::now() < end => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    let bytes = reader.join().ok()?;
    status.success().then(|| String::from_utf8_lossy(&bytes).to_string())
}

/// bridge.json holds the bearer token. A new file takes its folder's ACL, which can list other local
/// accounts, so it is limited to this user. settings.json holds the same token but keeps its ACL: Claude
/// Code must read it. Dropping inheritance keeps explicit entries, and a file created in a folder that
/// passes nothing down gets the creating token's default DACL as explicit entries (SYSTEM, Administrators,
/// sandbox groups), so every entry other than this user's is removed by name afterwards. Non-fatal.
pub fn owner_only(file: &Path) {
    #[cfg(not(windows))]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(windows)]
    {
        let me = std::env::var("USERNAME").unwrap_or_default().to_lowercase();
        if me.is_empty() {
            return;
        }
        let f = file.display().to_string();
        let icacls = |args: &[&str]| run_quiet(dt_core::proc::std_command("icacls").arg(&f).args(args), Duration::from_secs(5));
        if icacls(&["/inheritance:r", "/grant:r", &format!("{me}:F")]).is_none() {
            return;
        }
        let Some(listing) = icacls(&[]) else { return };
        // icacls <file> prints "<file> <principal>:(<rights>)" and then one indented "<principal>:(<rights>)" per entry.
        let principals: Vec<String> = listing
            .split('\n')
            .map(|l| l.strip_suffix('\r').unwrap_or(l))
            .enumerate()
            .map(|(i, line)| if i == 0 && line.starts_with(&f) { &line[f.len()..] } else { line }.trim().to_string())
            .filter(|line| line.contains(":("))
            .map(|line| line[..line.find(":(").unwrap_or(0)].to_string())
            .collect();
        let sid = regex::Regex::new(r"(?i)^S-1-[\d-]+$").ok();
        for p in principals {
            let name = p.to_lowercase();
            if name == me || name.ends_with(&format!("\\{me}")) {
                continue;
            }
            let target = if sid.as_ref().is_some_and(|r| r.is_match(&p)) { format!("*{p}") } else { p.clone() };
            let _ = icacls(&["/remove", &target]); // keep going with the rest
        }
    }
}
// ─────────────────────────────────────────────────────────

type HttpBody = BoxBody<Bytes, Infallible>;

fn full(code: u16, body: impl Into<Bytes>) -> Response<HttpBody> {
    let mut r = Response::new(Full::new(body.into()).boxed());
    *r.status_mut() = hyper::StatusCode::from_u16(code).unwrap_or(hyper::StatusCode::OK);
    let h = r.headers_mut();
    h.insert("content-type", hyper::header::HeaderValue::from_static("application/json"));
    h.insert("cache-control", hyper::header::HeaderValue::from_static("no-store"));
    h.insert("connection", hyper::header::HeaderValue::from_static("close"));
    r
}

/// What ask() answers: a body now, or a held response whose body arrives on `rx` (keep-alive spaces,
/// then the JSON; the channel closing ends it).
pub enum Reply {
    Now(String),
    Held { req_id: String, rx: mpsc::UnboundedReceiver<Bytes> },
}

struct Hold {
    tx: Option<mpsc::UnboundedSender<Bytes>>,
    done: bool,
    timers: Vec<AbortHandle>,
}

struct Server {
    accept: AbortHandle,
    gen: u64,
}

struct Inner {
    emitter: Emitter,
    approvals: Arc<Approvals>,
    has_session: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    get_config: Arc<dyn Fn() -> Value + Send + Sync>,
    version: String,
    settings_path: Mutex<PathBuf>,
    state_path: PathBuf,
    server: Mutex<Option<Server>>,
    server_gen: AtomicU64,
    port: Mutex<Option<u16>>,
    token: Mutex<Option<String>>,
    error: Mutex<Option<String>>,
    holds: Mutex<HashMap<String, Hold>>,
}

/// Bridge construction: user_dir holds bridge.json (port + token); has_session = a chat this app runs
/// owns the session (left to canUseTool); approvals hold the prompts; get_config gives the "bridge" block;
/// version is reported by /health.
pub struct BridgeOpts {
    pub emitter: Emitter,
    pub user_dir: PathBuf,
    pub approvals: Arc<Approvals>,
    pub has_session: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    pub get_config: Arc<dyn Fn() -> Value + Send + Sync>,
    pub version: String,
}

#[derive(Clone)]
pub struct Bridge {
    inner: Arc<Inner>,
}

/// The bridge block of the config over its defaults.
fn cfg_of(config: &Value) -> Map<String, Value> {
    let mut c: Map<String, Value> = json!({ "port": DEFAULT_PORT, "hosts": ["vscode", "cli"], "holdSeconds": 0, "hookTimeoutSeconds": DEFAULT_HOOK_TIMEOUT, "keepAliveMs": 20000 }).as_object().cloned().unwrap_or_default();
    if let Some(b) = config.get("bridge").and_then(Value::as_object) {
        for (k, v) in b {
            c.insert(k.clone(), v.clone());
        }
    }
    c
}

fn as_f64(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => s.trim().parse().unwrap_or(f64::NAN),
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        _ => f64::NAN,
    }
}

impl Bridge {
    pub fn new(o: BridgeOpts) -> Bridge {
        Bridge {
            inner: Arc::new(Inner {
                emitter: o.emitter,
                approvals: o.approvals,
                has_session: o.has_session,
                get_config: o.get_config,
                version: o.version,
                settings_path: Mutex::new(dt_core::dirs::claude_dir().join("settings.json")),
                state_path: o.user_dir.join("bridge.json"),
                server: Mutex::new(None),
                server_gen: AtomicU64::new(0),
                port: Mutex::new(None),
                token: Mutex::new(None),
                error: Mutex::new(None),
                holds: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// As the app builds it: the chats' approvals, and their sessions left to canUseTool.
    pub fn for_chats(emitter: Emitter, user_dir: PathBuf, chats: &Chats, get_config: Arc<dyn Fn() -> Value + Send + Sync>, version: &str) -> Bridge {
        let c = chats.clone();
        Bridge::new(BridgeOpts { emitter, user_dir, approvals: chats.approvals(), has_session: Arc::new(move |s| c.has_session(s)), get_config, version: version.to_string() })
    }

    /// Test aid: the settings.json the hook is written to.
    #[doc(hidden)]
    pub fn set_settings_path(&self, p: PathBuf) {
        *lock(&self.inner.settings_path) = p;
    }
    #[doc(hidden)]
    pub fn set_token(&self, t: &str) {
        *lock(&self.inner.token) = Some(t.to_string());
    }

    pub fn port(&self) -> Option<u16> {
        *lock(&self.inner.port)
    }

    pub fn holds(&self) -> usize {
        lock(&self.inner.holds).len()
    }

    fn cfg(&self) -> Map<String, Value> {
        cfg_of(&(self.inner.get_config)())
    }

    fn hook_url(port: u16) -> String {
        format!("http://127.0.0.1:{port}{ASK_PATH}")
    }

    fn settings_path(&self) -> PathBuf {
        lock(&self.inner.settings_path).clone()
    }

    // ───── Lifecycle ────────────────────────────────────────────────────
    fn load_state(&self) -> Value {
        std::fs::read_to_string(&self.inner.state_path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(json!({}))
    }

    fn save_state(&self) {
        let v = json!({ "token": *lock(&self.inner.token), "port": *lock(&self.inner.port), "pid": std::process::id(), "version": self.inner.version });
        if let Ok(t) = serde_json::to_string_pretty(&v) {
            let _ = std::fs::write(&self.inner.state_path, t);
        }
    }

    /// Listens on the configured port (or the next free one of ten) and reuses the stored token, so the
    /// hook written into settings.json stays valid across restarts.
    pub async fn start(&self) {
        let st = self.load_state();
        let token = st.get("token").and_then(Value::as_str).filter(|t| t.chars().count() >= 32).map(String::from).unwrap_or_else(|| {
            use rand::Rng;
            let b: [u8; 24] = rand::rng().random();
            b.iter().map(|x| format!("{x:02x}")).collect()
        });
        *lock(&self.inner.token) = Some(token);
        let cfg = self.cfg();
        let want_f = as_f64(cfg.get("port"));
        let want = if want_f.is_finite() && want_f != 0.0 { want_f.trunc() as i64 } else { i64::from(DEFAULT_PORT) };
        *lock(&self.inner.error) = None;
        for p in want..want + 10 {
            match self.listen(p).await {
                Ok(port) => {
                    *lock(&self.inner.port) = Some(port);
                    break;
                }
                Err((in_use, msg)) => {
                    if !in_use {
                        *lock(&self.inner.error) = Some(msg);
                        break;
                    }
                }
            }
        }
        if lock(&self.inner.port).is_none() && lock(&self.inner.error).is_none() {
            *lock(&self.inner.error) = Some(format!("Ports {}–{} are all in use or reserved by Windows.", want, want + 9));
        }
        self.save_state();
        owner_only(&self.inner.state_path);
        // An installed hook that names another port or an older token is rewritten.
        if self.port().is_some() {
            let s = self.status();
            if s["enabled"] == json!(true) && s["stale"] == json!(true) {
                if let Err(e) = self.install() {
                    *lock(&self.inner.error) = Some(e);
                }
            }
        }
        self.inner.emitter.emit("status", self.status());
    }

    /// Binds 127.0.0.1:port (0 = any free one) and serves. Err((in use or reserved: try the next, message)).
    pub async fn listen(&self, port: i64) -> Result<u16, (bool, String)> {
        if !(0..65536).contains(&port) {
            return Err((false, format!("options.port should be >= 0 and < 65536. Received type number ({port}).")));
        }
        let listener = match tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port as u16))).await {
            Ok(l) => l,
            Err(e) => {
                let in_use = e.kind() == std::io::ErrorKind::AddrInUse || e.raw_os_error() == Some(10048);
                // WSAEACCES: a port inside a range Windows reserves (Hyper-V, WinNAT, Docker) refuses the bind
                // instead of reporting it in use; start() moves on to the next port for it just the same.
                let reserved = cfg!(windows) && e.raw_os_error() == Some(10013);
                let msg = if in_use { format!("listen EADDRINUSE: address already in use 127.0.0.1:{port}") } else { e.to_string() };
                return Err((in_use || reserved, msg));
            }
        };
        let bound = listener.local_addr().map(|a| a.port()).unwrap_or(port as u16);
        let gen = self.inner.server_gen.fetch_add(1, Ordering::SeqCst) + 1;
        let weak = Arc::downgrade(&self.inner);
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, remote)) = listener.accept().await else { break };
                let Some(inner) = weak.upgrade() else { break };
                let me = Bridge { inner };
                tokio::spawn(async move {
                    let io = hyper_util::rt::TokioIo::new(stream);
                    let svc = hyper::service::service_fn(move |req| {
                        let me = me.clone();
                        async move { Ok::<_, Infallible>(me.handle(req, remote).await) }
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .timer(hyper_util::rt::TokioTimer::new())
                        .header_read_timeout(Duration::from_millis(HEADERS_TIMEOUT_MS))
                        .keep_alive(false)
                        .serve_connection(io, svc)
                        .await;
                });
            }
            // The listener ended without stop(): hooks keep posting here, so the page is told.
            if let Some(inner) = weak.upgrade() {
                Bridge { inner }.server_gone(gen);
            }
        });
        *lock(&self.inner.server) = Some(Server { accept: task.abort_handle(), gen });
        // An abort (the test's stand-in for a server that closed on its own) also reports.
        let weak = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            if task.await.is_err() {
                if let Some(inner) = weak.upgrade() {
                    Bridge { inner }.server_gone(gen);
                }
            }
        });
        Ok(bound)
    }

    fn server_gone(&self, gen: u64) {
        {
            let mut s = lock(&self.inner.server);
            if s.as_ref().is_none_or(|s| s.gen != gen) {
                return; // stop() dropped it first
            }
            *s = None;
        }
        *lock(&self.inner.port) = None;
        let mut e = lock(&self.inner.error);
        if e.is_none() {
            *e = Some("The approvals bridge stopped listening.".into());
        }
        drop(e);
        self.inner.emitter.emit("status", self.status());
    }

    /// Test aid: the listener closes as if the OS closed it (not through stop()).
    #[doc(hidden)]
    pub fn crash_listener(&self) {
        if let Some(s) = lock(&self.inner.server).as_ref() {
            s.accept.abort();
        }
    }

    /// Every held prompt goes back to its host, then the server closes. A bridge that never started
    /// leaves bridge.json alone: that file is the running app's.
    pub fn stop(&self) {
        let ids: Vec<String> = lock(&self.inner.holds).keys().cloned().collect();
        for id in ids {
            self.finish(&id, None);
            self.inner.approvals.cancel(&id);
        }
        if let Some(s) = lock(&self.inner.server).take() {
            s.accept.abort();
        }
        *lock(&self.inner.port) = None;
        if lock(&self.inner.token).is_some() {
            self.save_state();
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Requests ────────────────────────────────────────────────────
    async fn handle(&self, req: Request<Incoming>, remote: SocketAddr) -> Response<HttpBody> {
        let u = req.uri().path().to_string();
        if !remote.ip().is_loopback() {
            return full(403, "{}");
        }
        let auth = req.headers().get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        if !self.authorized(&auth) {
            return full(401, "{}");
        }
        let get = req.method() == hyper::Method::GET;
        if get && u == HEALTH_PATH {
            return full(200, json!({ "ok": true, "version": self.inner.version, "port": self.port() }).to_string());
        }
        if req.method() != hyper::Method::POST || u != ASK_PATH {
            return full(404, "{}");
        }
        let header = |n: &str| req.headers().get(n).and_then(|v| v.to_str().ok()).map(String::from);
        let (entry, dev) = (header("x-claude-entrypoint"), header("x-dev-tool"));
        let legacy = header("x-claude-dev-tool").filter(|d| !d.is_empty()).or_else(|| header("x-claude-agent-stage"));
        // The body is kept as bytes and decoded once: a chunk can end inside a multi-byte character, and
        // decoding each chunk alone would never match the transcript's signature.
        let mut body = req.into_body();
        let mut buf: Vec<u8> = Vec::new();
        let read = async {
            while let Some(frame) = body.frame().await {
                let Ok(frame) = frame else { return Err(400) };
                if let Ok(data) = frame.into_data() {
                    if buf.len() + data.len() > BODY_MAX {
                        return Err(413);
                    }
                    buf.extend_from_slice(&data);
                }
            }
            Ok(())
        };
        match tokio::time::timeout(Duration::from_millis(REQUEST_TIMEOUT_MS), read).await {
            Ok(Ok(())) => {}
            Ok(Err(code)) => return full(code, "{}"),
            Err(_) => return full(408, "{}"),
        }
        let Ok(p) = serde_json::from_slice::<Value>(&buf) else { return full(400, "{}") };
        let p = if p.is_object() { p } else { json!({}) };
        let dev = dev.filter(|d| !d.is_empty()).or(legacy).unwrap_or_default();
        match self.ask(entry.as_deref(), &dev, &p) {
            Reply::Now(b) => full(200, b),
            Reply::Held { rx, .. } => {
                let stream = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|b| (Ok::<_, Infallible>(Frame::data(b)), rx)) });
                let mut r = full(200, "");
                *r.body_mut() = StreamBody::new(stream).boxed();
                r
            }
        }
    }

    /// Bearer token, compared in constant time.
    fn authorized(&self, header: &str) -> bool {
        let given = header.strip_prefix("Bearer ").unwrap_or("").as_bytes();
        let want = lock(&self.inner.token).clone().unwrap_or_default();
        let want = want.as_bytes();
        !given.is_empty() && given.len() == want.len() && given.iter().zip(want).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
    }

    /// Holds one prompt. {} straight away means "no answer from here": chats this app runs (the SDK's
    /// canUseTool shows those), hosts the config leaves alone, and anything that is not a permission prompt.
    /// entrypoint: the X-Claude-Entrypoint header; dev_tool: X-Dev-Tool (or the legacy header).
    pub fn ask(&self, entrypoint: Option<&str>, dev_tool: &str, p: &Value) -> Reply {
        let none = || Reply::Now("{}".into());
        if p.get("hook_event_name").and_then(Value::as_str) != Some("PermissionRequest") || !p.get("tool_name").is_some_and(Value::is_string) {
            return none();
        }
        if dev_tool == "1" {
            return none();
        }
        let s = |k: &str| p.get(k).filter(|v| truthy(v)).map(|v| crate::approvals::js_str(Some(v))).unwrap_or_default();
        let session_id = s("session_id");
        if !session_id.is_empty() && (self.inner.has_session)(&session_id) {
            return none();
        }
        let host = host_of(entrypoint.unwrap_or(""));
        let cfg = self.cfg();
        if !cfg.get("hosts").and_then(Value::as_array).is_some_and(|h| h.contains(&json!(host))) {
            return none();
        }
        let tool = p["tool_name"].as_str().unwrap_or("").to_string();
        let input = p.get("tool_input").filter(|v| v.is_object()).cloned().unwrap_or(json!({}));
        let opt = |k: &str| p.get(k).filter(|v| truthy(v)).cloned().unwrap_or(Value::Null);
        let mut meta = Map::new();
        meta.insert("bridge".into(), json!(true));
        meta.insert("host".into(), json!(host));
        meta.insert("cwd".into(), json!(s("cwd")));
        meta.insert("agentId".into(), opt("agent_id"));
        meta.insert("agentType".into(), opt("agent_type"));
        // A session in plan mode runs every read (files, web, MCP lookups, read-only shell) without a
        // card; with approvals.planAutoAllow on, every tool except the plan approval and questions.
        let mode = p.get("permission_mode").and_then(Value::as_str);
        if plan_auto_allow(mode, &tool, plan_auto_allow_on(&(self.inner.get_config)()), &input) {
            self.inner.approvals.auto_allowed(None, Some(&session_id), &tool, &input, meta);
            return Reply::Now(json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": { "behavior": "allow" } } }).to_string());
        }
        // The same prompt posted again (the host retried) replaces the one still held.
        for (old, _) in self.inner.approvals.bridge_asks(Some(&session_id), Some(&[sig_of(&tool, &input)])) {
            self.release(&old);
        }
        if self.holds() >= MAX_HOLDS {
            return none();
        }
        let suggestions: Vec<Value> = p.get("permission_suggestions").and_then(Value::as_array).map(|a| a.iter().filter(|s| s.get("type").is_some_and(Value::is_string)).cloned().collect()).unwrap_or_default();
        meta.insert("permissionMode".into(), opt("permission_mode"));
        let (tx, rx) = mpsc::unbounded_channel::<Bytes>();
        let id_cell: Arc<OnceLock<String>> = Arc::new(OnceLock::new());
        let (w1, w2) = (Arc::downgrade(&self.inner), Arc::downgrade(&self.inner));
        let (c1, c2) = (id_cell.clone(), id_cell.clone());
        let finish_by = |w: Weak<Inner>, c: Arc<OnceLock<String>>, r: Option<Value>| {
            if let (Some(inner), Some(id)) = (w.upgrade(), c.get()) {
                Bridge { inner }.finish(id, r);
            }
        };
        // resolve/release find their reqId through id_cell, set as soon as hold() returns it.
        let req_id = self.inner.approvals.hold(HoldReq {
            chat_id: None,
            session_id: Some(session_id.clone()),
            tool,
            input,
            suggestions: Some(Value::Array(suggestions)),
            title: None,
            description: None,
            resolve: Some(Box::new(move |r| finish_by(w1, c1, Some(r)))),
            release: Some(Box::new(move || finish_by(w2, c2, None))),
            meta,
        });
        let _ = id_cell.set(req_id.clone());
        let mut hold = Hold { tx: Some(tx.clone()), done: false, timers: vec![] };
        // A space every so often keeps the host's HTTP client from giving up on a long wait; whitespace
        // before the JSON is still valid JSON.
        let keep = as_f64(cfg.get("keepAliveMs"));
        if keep > 0.0 {
            let t2 = tx.clone();
            hold.timers.push(
                tokio::spawn(async move {
                    let every = Duration::from_millis(keep as u64);
                    let mut iv = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
                    loop {
                        iv.tick().await;
                        if t2.send(Bytes::from_static(b" ")).is_err() {
                            break;
                        }
                    }
                })
                .abort_handle(),
            );
        }
        let hold_s = as_f64(cfg.get("holdSeconds"));
        let hook_s = as_f64(cfg.get("hookTimeoutSeconds"));
        let hook_s = if hook_s.is_finite() && hook_s != 0.0 { hook_s } else { DEFAULT_HOOK_TIMEOUT as f64 };
        let limit = (if hold_s > 0.0 { hold_s } else { f64::INFINITY }).min(30f64.max(hook_s - 15.0));
        if limit.is_finite() {
            let (w, id) = (Arc::downgrade(&self.inner), req_id.clone());
            hold.timers.push(
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs_f64(limit.max(0.0))).await;
                    if let Some(inner) = w.upgrade() {
                        Bridge { inner }.release(&id);
                    }
                })
                .abort_handle(),
            );
        }
        // The host dropped the request (interrupted, exited, or its hook timeout hit): nothing to answer.
        {
            let (w, id) = (Arc::downgrade(&self.inner), req_id.clone());
            hold.timers.push(
                tokio::spawn(async move {
                    tx.closed().await;
                    let Some(inner) = w.upgrade() else { return };
                    let me = Bridge { inner };
                    let gone = {
                        let mut holds = lock(&me.inner.holds);
                        match holds.get_mut(&id) {
                            Some(h) if !h.done => {
                                h.done = true;
                                let h = holds.remove(&id);
                                Some(h)
                            }
                            _ => None,
                        }
                    };
                    if let Some(Some(h)) = gone {
                        // This task is one of the timers; abort the others only.
                        for t in h.timers.iter().take(h.timers.len().saturating_sub(1)) {
                            t.abort();
                        }
                        me.inner.approvals.cancel(&id);
                    }
                })
                .abort_handle(),
            );
        }
        lock(&self.inner.holds).insert(req_id.clone(), hold);
        Reply::Held { req_id, rx }
    }

    /// Ends the held response: with the decision, or with {} so the host shows its own prompt.
    pub fn finish(&self, req_id: &str, result: Option<Value>) {
        let h = {
            let mut holds = lock(&self.inner.holds);
            match holds.get(req_id) {
                Some(h) if !h.done => holds.remove(req_id),
                _ => None,
            }
        };
        let Some(mut h) = h else { return };
        h.done = true;
        for t in h.timers.drain(..) {
            t.abort();
        }
        let body = match result {
            Some(r) => json!({ "hookSpecificOutput": { "hookEventName": "PermissionRequest", "decision": r } }).to_string(),
            None => "{}".into(),
        };
        if let Some(tx) = h.tx.take() {
            let _ = tx.send(Bytes::from(body));
        }
    }

    pub fn release(&self, req_id: &str) {
        self.inner.approvals.release(req_id);
    }

    /// The transcript showed the prompt's tool running (answered in the host).
    pub fn on_tool_result(&self, session_id: &str, sigs: &[String]) {
        for (id, _) in self.inner.approvals.bridge_asks(Some(session_id), Some(sigs)) {
            self.finish(&id, None);
            self.inner.approvals.cancel(&id);
        }
    }

    /// The transcript showed the turn interrupted.
    pub fn on_interrupted(&self, session_id: &str) {
        for (id, _) in self.inner.approvals.bridge_asks(Some(session_id), None) {
            self.finish(&id, None);
            self.inner.approvals.cancel(&id);
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── ~/.claude/settings.json ────────────────────────────────────────────────────
    /// (object, missing). Err = the file exists but cannot be read or is not a JSON object.
    fn read_settings(&self) -> Result<(Map<String, Value>, bool), String> {
        let path = self.settings_path();
        let raw = match std::fs::read_to_string(&path) {
            Ok(r) => r,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((Map::new(), true)),
            Err(e) => return Err(e.to_string()),
        };
        let v: Value = serde_json::from_str(raw.strip_prefix('\u{feff}').unwrap_or(&raw)).map_err(|e| e.to_string())?;
        match v {
            Value::Object(o) => Ok((o, false)),
            _ => Err("settings.json is not a JSON object".into()),
        }
    }

    /// Whole-file rewrite, 2-space JSON like Claude Code's own writes; a one-time backup sits beside it.
    fn write_settings(&self, obj: &Map<String, Value>) -> Result<(), String> {
        let path = self.settings_path();
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let backup = PathBuf::from(format!("{}.dt-backup", path.display()));
        if path.exists() && !backup.exists() {
            std::fs::copy(&path, &backup).map_err(|e| e.to_string())?;
        }
        let tmp = PathBuf::from(format!("{}.dt-tmp", path.display()));
        let text = serde_json::to_string_pretty(obj).map_err(|e| e.to_string())?;
        std::fs::write(&tmp, format!("{text}\n")).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
    }

    fn is_ours(h: &Value) -> bool {
        let url = h.get("url").map(|u| crate::approvals::js_str(Some(u))).unwrap_or_default().to_lowercase();
        h.get("type").and_then(Value::as_str) == Some("http") && (url.ends_with(ASK_PATH) || LEGACY_ASK_PATHS.iter().any(|p| url.ends_with(p)))
    }

    fn entry(&self) -> Value {
        let port = self.port().unwrap_or(0);
        let token = lock(&self.inner.token).clone().unwrap_or_default();
        let timeout = self.cfg().get("hookTimeoutSeconds").filter(|v| truthy(v)).cloned().unwrap_or(json!(DEFAULT_HOOK_TIMEOUT));
        json!({
            "type": "http",
            "url": Self::hook_url(port),
            "timeout": timeout,
            "headers": {
                "Authorization": format!("Bearer {token}"),
                "X-Claude-Entrypoint": "$CLAUDE_CODE_ENTRYPOINT",
                "X-Dev-Tool": "$DEV_TOOL",
            },
            "allowedEnvVars": ["CLAUDE_CODE_ENTRYPOINT", "DEV_TOOL"],
            "statusMessage": STATUS_MESSAGE,
        })
    }

    fn groups(obj: &Map<String, Value>) -> Vec<Value> {
        obj.get("hooks").and_then(|h| h.get("PermissionRequest")).and_then(Value::as_array).cloned().unwrap_or_default()
    }

    fn mine(obj: &Map<String, Value>) -> Vec<Value> {
        let mut out = vec![];
        for g in Self::groups(obj) {
            for h in g.get("hooks").and_then(Value::as_array).cloned().unwrap_or_default() {
                if Self::is_ours(&h) {
                    out.push(h);
                }
            }
        }
        out
    }

    /// Adds the hook (no matcher: every tool), replacing an older copy of it; everything else in the file
    /// stays as it is. Nothing is written when the file already has exactly this entry.
    pub fn install(&self) -> Result<(), String> {
        if self.port().is_none() {
            return Err(lock(&self.inner.error).clone().unwrap_or_else(|| "The bridge is not running.".into()));
        }
        let (mut obj, _) = self.read_settings()?;
        let before = Value::Object(obj.clone()).to_string();
        let ours = self.entry();
        if !obj.get("hooks").is_some_and(Value::is_object) {
            obj.insert("hooks".into(), json!({}));
        }
        let hooks = obj.get_mut("hooks").and_then(Value::as_object_mut).ok_or("settings.json hooks is not an object")?;
        if !hooks.get("PermissionRequest").is_some_and(Value::is_array) {
            hooks.insert("PermissionRequest".into(), json!([]));
        }
        let groups = hooks.get_mut("PermissionRequest").and_then(Value::as_array_mut).ok_or("PermissionRequest is not a list")?;
        let mut placed = false;
        for g in groups.iter_mut() {
            let Some(list) = g.get_mut("hooks").and_then(Value::as_array_mut) else { continue };
            let mut next = vec![];
            for h in list.drain(..) {
                if !Self::is_ours(&h) {
                    next.push(h);
                } else if !placed {
                    placed = true;
                    next.push(ours.clone());
                }
            }
            *list = next;
        }
        if !placed {
            groups.push(json!({ "hooks": [ours] }));
        }
        let after = Value::Object(obj.clone()).to_string();
        if after != before {
            self.write_settings(&obj)?;
        }
        Ok(())
    }

    pub fn uninstall(&self) -> Result<(), String> {
        let (mut obj, missing) = self.read_settings()?;
        if missing {
            return Ok(());
        }
        let before = Value::Object(obj.clone()).to_string();
        if !Self::groups(&obj).is_empty() {
            if let Some(hooks) = obj.get_mut("hooks").and_then(Value::as_object_mut) {
                let groups: Vec<Value> = hooks.get("PermissionRequest").and_then(Value::as_array).cloned().unwrap_or_default();
                let kept: Vec<Value> = groups
                    .into_iter()
                    .map(|mut g| {
                        if let Some(list) = g.get_mut("hooks").and_then(Value::as_array_mut) {
                            list.retain(|h| !Self::is_ours(h));
                        }
                        g
                    })
                    .filter(|g| !g.get("hooks").and_then(Value::as_array).is_some_and(|l| l.is_empty()))
                    .collect();
                if kept.is_empty() {
                    hooks.remove("PermissionRequest");
                } else {
                    hooks.insert("PermissionRequest".into(), Value::Array(kept));
                }
                if hooks.is_empty() {
                    obj.remove("hooks");
                }
            }
        }
        let after = Value::Object(obj.clone()).to_string();
        if after != before {
            self.write_settings(&obj)?;
        }
        Ok(())
    }

    /// enabled: the hook is in settings.json; stale: it names another port or token than this run's.
    pub fn status(&self) -> Value {
        let port = self.port();
        let url = port.map(Self::hook_url);
        let running = lock(&self.inner.server).is_some();
        let mut error = lock(&self.inner.error).clone();
        let (mut enabled, mut stale) = (false, false);
        match self.read_settings() {
            Ok((obj, _)) => {
                let mine = Self::mine(&obj);
                let token = lock(&self.inner.token).clone().unwrap_or_default();
                enabled = !mine.is_empty();
                stale = mine.iter().any(|h| {
                    h.get("url").and_then(Value::as_str) != url.as_deref() || h.get("headers").and_then(|x| x.get("Authorization")).and_then(Value::as_str) != Some(format!("Bearer {token}").as_str())
                });
            }
            Err(e) => {
                if error.is_none() {
                    error = Some(format!("settings.json could not be read: {e}"));
                }
            }
        }
        json!({ "running": running, "port": port, "url": url, "enabled": enabled, "stale": stale, "hosts": self.cfg().get("hosts").cloned().unwrap_or(Value::Null), "settingsPath": self.settings_path().display().to_string(), "error": error })
    }

    pub fn set_enabled(&self, on: bool) -> Value {
        let r = if on { self.install() } else { self.uninstall() };
        let mut out = json!({ "ok": r.is_ok() });
        if let (Some(o), Value::Object(s)) = (out.as_object_mut(), self.status()) {
            o.extend(s);
        }
        if let Err(e) = r {
            out["error"] = json!(e);
        }
        self.inner.emitter.emit("status", self.status());
        out
    }
    // ─────────────────────────────────────────────────────────

    /// IPC: bridge:status, bridge:enable (on !== false).
    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> CallResult {
        match name {
            "bridge:status" => Ok(self.status()),
            "bridge:enable" => Ok(self.set_enabled(args.first() != Some(&Value::Bool(false)))),
            _ => Err(format!("No handler registered for '{name}'")),
        }
    }
}

#[cfg(test)]
mod tests;
