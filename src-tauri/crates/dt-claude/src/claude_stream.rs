//! The Claude Agent SDK's query() without the SDK: claude.exe driven over its stream-json stdio protocol,
//! as @anthropic-ai/claude-agent-sdk 0.3.284 (sdk.mjs: ProcessTransport `aA`, Query `uh`, query() `bA`)
//! does it for the options claude.rs passes. Same command line, same environment additions, same
//! control_request payloads, the same post-processing of each answer, and the same error strings.
//!
//! One `Query` is one claude.exe. Messages the CLI prints come out of `messages()` (control traffic,
//! keep_alive and transcript_mirror are consumed here, as in the SDK); user turns go in through the
//! prompt channel (claude.js's Queue: `Input`). The `initialize` request is the first line written, so
//! everything after it (requests and turns) is ordered behind it, as the SDK's initializeWritten gate does.
use futures_util::future::BoxFuture;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use tokio_util::sync::CancellationToken;

/// The SDK version this port mirrors; the CLI is told it in CLAUDE_AGENT_SDK_VERSION.
pub const SDK_VERSION: &str = "0.3.284";
/// cA(): what every request still waiting gets when the query closes.
pub const CLOSED: &str = "Query closed before response received";
/// lh: with a canUseTool callback, a run whose result came but no 'idle' state ends after this.
const RUN_END_CEILING_MS: u64 = 600_000;
/// HFe and the win32 grace in ProcessTransport.close(): stdin is closed, then the process is killed if it
/// is still running 2 + 5 seconds later.
const CLOSE_GRACE_MS: u64 = 2000;
const KILL_GRACE_MS: u64 = 5000;
/// oA: the stderr tail kept for exit errors.
const STDERR_TAIL: usize = 2048;
/// eW: requests for the machine serving the session's tools; the SDK leaves them unanswered.
const REMOTE_SUBTYPES: &[&str] = &["remote_tool_call", "remote_plumbing_call", "remote_tools_probe", "remote_tools_reannounce"];

// ───── Options ────────────────────────────────────────────────────
/// What canUseTool receives besides the tool name and input (the SDK's third argument).
#[derive(Clone, Debug)]
pub struct ToolPermissionContext {
    /// Aborted when the CLI cancels the prompt (control_cancel_request) or the query closes.
    pub signal: CancellationToken,
    pub suggestions: Option<Value>,
    pub blocked_path: Option<Value>,
    pub decision_reason: Option<Value>,
    pub title: Option<Value>,
    pub display_name: Option<Value>,
    pub description: Option<Value>,
    pub tool_use_id: Option<Value>,
    pub agent_id: Option<Value>,
    pub request_id: String,
    /// The session id from the CLI's system/init, read in stdout order, so it is set even when the
    /// message consumer has not handled init yet.
    pub session_id: Option<String>,
    /// The whole can_use_tool request, for the fields not lifted out above.
    pub request: Value,
}

/// canUseTool: resolves with the PermissionResult ({behavior:'allow', updatedInput} / {behavior:'deny',
/// message}); Err is a thrown Error (answered to the CLI as an error control_response).
pub type CanUseTool = Arc<dyn Fn(String, Value, ToolPermissionContext) -> BoxFuture<'static, Result<Value, String>> + Send + Sync>;

/// The query() options claude.rs uses. Unset = not passed.
#[derive(Clone, Default)]
pub struct QueryOptions {
    pub cwd: PathBuf,
    /// The child's whole environment (options.env); None = this process's.
    pub env: Option<Vec<(String, String)>>,
    pub path_to_claude_code_executable: PathBuf,
    pub setting_sources: Option<Vec<String>>,
    /// None = 'default', as the SDK fills it in.
    pub permission_mode: Option<String>,
    pub allow_dangerously_skip_permissions: bool,
    pub can_use_tool: Option<CanUseTool>,
    pub include_partial_messages: bool,
    /// `--replay-user-messages`: each stdin user message comes back (isReplay) when the CLI reads it, so a
    /// prompt steered into a running turn is known to be taken, mid-turn or as the turn after.
    pub replay_user_messages: bool,
    pub model: Option<String>,
    pub effort: Option<String>,
    /// options.settings as an object (sent as JSON) — claude.js passes { ultracode: true }.
    pub settings: Option<Value>,
    pub resume: Option<String>,
    pub strict_mcp_config: bool,
    /// options.mcpServers as `--mcp-config` ({ mcpServers: { … } }): the app's peer tools.
    pub mcp_config: Option<Value>,
    /// `--append-system-prompt`: text added to the end of the CLI's own system prompt (the chat's graph rule).
    pub append_system_prompt: Option<String>,
    /// `--chrome`: turns on Claude in Chrome. The CLI's "Enabled by default" setting does not reach
    /// stream-json sessions, so a chat has to ask for it.
    pub chrome: bool,
}

/// rA(): `--name value`, or `--name=value` when the value itself looks like a flag.
fn push_flag(args: &mut Vec<String>, name: &str, value: &str) {
    if value.len() > 1 && value.starts_with('-') {
        args.push(format!("--{name}={value}"));
    } else {
        args.push(format!("--{name}"));
        args.push(value.to_string());
    }
}

/// The CLI arguments ProcessTransport.initialize() builds, in its order, for the options above.
pub fn build_args(o: &QueryOptions) -> Vec<String> {
    let mut a: Vec<String> = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"].map(String::from).to_vec();
    if let Some(e) = o.effort.as_deref().filter(|e| !e.is_empty()) {
        a.extend(["--effort".into(), e.to_string()]);
    }
    if let Some(m) = o.model.as_deref().filter(|m| !m.is_empty()) {
        a.extend(["--model".into(), m.to_string()]);
    }
    if let Some(p) = o.append_system_prompt.as_deref().filter(|p| !p.is_empty()) {
        push_flag(&mut a, "append-system-prompt", p);
    }
    if o.can_use_tool.is_some() {
        a.extend(["--permission-prompt-tool".into(), "stdio".into()]);
    }
    if let Some(r) = o.resume.as_deref().filter(|r| !r.is_empty()) {
        a.push(format!("--resume={r}"));
    }
    if let Some(s) = &o.setting_sources {
        a.push(format!("--setting-sources={}", s.join(",")));
    }
    if let Some(m) = &o.mcp_config {
        a.extend(["--mcp-config".into(), m.to_string()]);
    }
    if o.strict_mcp_config {
        a.push("--strict-mcp-config".into());
    }
    let mode = o.permission_mode.clone().filter(|m| !m.is_empty()).unwrap_or_else(|| "default".into());
    a.extend(["--permission-mode".into(), mode]);
    if o.allow_dangerously_skip_permissions {
        a.push("--allow-dangerously-skip-permissions".into());
    }
    if o.include_partial_messages {
        a.push("--include-partial-messages".into());
    }
    if o.replay_user_messages {
        a.push("--replay-user-messages".into());
    }
    if o.chrome {
        a.push("--chrome".into());
    }
    if let Some(s) = &o.settings {
        let text = match s {
            Value::String(t) => t.clone(),
            other => other.to_string(),
        };
        push_flag(&mut a, "settings", &text);
    }
    a
}

/// The environment the CLI gets: options.env (or this process's) plus what query() and the transport add.
/// process.env.NoDefaultCurrentDirectoryInExePath is set by the SDK when it loads, so every copy of
/// process.env carries it.
pub fn build_env(env: Option<&[(String, String)]>) -> Vec<(String, String)> {
    let mut e: Vec<(String, String)> = match env {
        Some(v) => v.to_vec(),
        None => {
            let mut v: Vec<(String, String)> = std::env::vars().collect();
            if !v.iter().any(|(k, _)| k == "NoDefaultCurrentDirectoryInExePath") {
                v.push(("NoDefaultCurrentDirectoryInExePath".into(), "1".into()));
            }
            v
        }
    };
    let has = |e: &Vec<(String, String)>, k: &str| e.iter().any(|(x, v)| x == k && !v.is_empty());
    if !has(&e, "CLAUDE_CODE_ENTRYPOINT") {
        e.retain(|(k, _)| k != "CLAUDE_CODE_ENTRYPOINT");
        e.push(("CLAUDE_CODE_ENTRYPOINT".into(), "sdk-ts".into()));
    }
    if !has(&e, "CLAUDE_AGENT_SDK_VERSION") {
        e.retain(|(k, _)| k != "CLAUDE_AGENT_SDK_VERSION");
        e.push(("CLAUDE_AGENT_SDK_VERSION".into(), SDK_VERSION.into()));
    }
    if !e.iter().any(|(k, _)| k.eq_ignore_ascii_case("CLAUDE_CODE_SDK_READS_SESSION_STATE")) {
        e.push(("CLAUDE_CODE_SDK_READS_SESSION_STATE".into(), "1".into()));
    }
    e.retain(|(k, _)| k != "NODE_OPTIONS");
    let debug = e.iter().find(|(k, _)| k == "DEBUG_CLAUDE_AGENT_SDK").map(|(_, v)| truthy(v)).unwrap_or(false);
    e.retain(|(k, _)| k != "DEBUG");
    if debug {
        e.push(("DEBUG".into(), "1".into()));
    }
    e
}

/// Ae(): an environment flag that is on.
fn truthy(v: &str) -> bool {
    matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on")
}
// ─────────────────────────────────────────────────────────

// ───── Prompt input ────────────────────────────────────────────────────
/// claude.js's Queue: the SDK's streaming input. push() a user message, end() when there are no more.
pub struct Input {
    tx: Mutex<Option<mpsc::UnboundedSender<Value>>>,
}

impl Input {
    pub fn new() -> (Arc<Input>, mpsc::UnboundedReceiver<Value>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (Arc::new(Input { tx: Mutex::new(Some(tx)) }), rx)
    }
    pub fn push(&self, v: Value) {
        if let Some(tx) = lock(&self.tx).as_ref() {
            let _ = tx.send(v);
        }
    }
    pub fn end(&self) {
        lock(&self.tx).take();
    }
}

/// A poisoned lock still holds usable state here; never panic on it.
pub(crate) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
// ─────────────────────────────────────────────────────────

// ───── Query ────────────────────────────────────────────────────
/// The messages of one query, in order. Err is the error the SDK's iterator throws; the stream ends after it.
pub struct Messages(mpsc::UnboundedReceiver<Result<Value, String>>);

impl Messages {
    pub async fn next(&mut self) -> Option<Result<Value, String>> {
        self.0.recv().await
    }
}

enum Write {
    Line(String),
    End,
}

#[derive(Default)]
struct RunState {
    ended: bool,
    result_received: bool,
    session_state: Option<String>,
    ceiling: Option<tokio::task::AbortHandle>,
    last_error_result: Option<String>,
}

pub struct Query {
    writer: mpsc::UnboundedSender<Write>,
    stdin_ended: AtomicBool,
    exited: Arc<AtomicBool>,
    closed: AtomicBool,
    pending: Mutex<HashMap<String, oneshot::Sender<Result<Value, String>>>>,
    cancels: Mutex<HashMap<String, CancellationToken>>,
    out: Mutex<Option<mpsc::UnboundedSender<Result<Value, String>>>>,
    messages: Mutex<Option<Messages>>,
    init: watch::Sender<Option<Result<Value, String>>>,
    latest_commands: Mutex<Option<Value>>,
    session_id: Mutex<Option<String>>,
    run: Mutex<RunState>,
    run_notify: Notify,
    can_use_tool: Option<CanUseTool>,
    kill: Mutex<Option<oneshot::Sender<()>>>,
    pid: Option<u32>,
    /// A spawn failure: every read and write fails with it.
    spawn_error: Option<String>,
}

fn random_id() -> String {
    // Math.random().toString(36).substring(2, 15)
    use rand::Rng;
    let mut r = rand::rng();
    let n = r.random_range(10..=12);
    (0..n).map(|_| char::from_digit(r.random_range(0..36), 36).unwrap_or('0')).collect()
}

/// TypeError text for reading a field of an undefined answer, as V8 words it.
fn undefined_read(field: &str) -> String {
    format!("Cannot read properties of undefined (reading '{field}')")
}

/// `x.field` where x is an answer that may be undefined (Value::Null stands in for undefined).
fn field(v: &Value, name: &str) -> Result<Value, String> {
    if v.is_null() {
        return Err(undefined_read(name));
    }
    Ok(v.get(name).cloned().unwrap_or(Value::Null))
}

impl Query {
    /// query({ prompt, options }): starts claude.exe now and writes `initialize` first.
    pub fn spawn(prompt: mpsc::UnboundedReceiver<Value>, options: QueryOptions) -> Arc<Query> {
        let (wtx, wrx) = mpsc::unbounded_channel::<Write>();
        let (otx, orx) = mpsc::unbounded_channel();
        let (init, _) = watch::channel(None);
        let exe = options.path_to_claude_code_executable.clone();
        let mut cmd = dt_core::proc::command(&exe);
        cmd.args(build_args(&options))
            .current_dir(&options.cwd)
            .env_clear()
            .envs(build_env(options.env.as_deref()))
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let spawned = cmd.spawn();
        let (child, spawn_error) = match spawned {
            Ok(c) => (Some(c), None),
            Err(e) => (None, Some(spawn_error_message(&exe, &e))),
        };
        let (ktx, krx) = oneshot::channel();
        let q = Arc::new(Query {
            writer: wtx,
            stdin_ended: AtomicBool::new(false),
            exited: Arc::new(AtomicBool::new(child.is_none())),
            closed: AtomicBool::new(false),
            pending: Mutex::new(HashMap::new()),
            cancels: Mutex::new(HashMap::new()),
            out: Mutex::new(Some(otx)),
            messages: Mutex::new(Some(Messages(orx))),
            init,
            latest_commands: Mutex::new(None),
            session_id: Mutex::new(None),
            run: Mutex::new(RunState::default()),
            run_notify: Notify::new(),
            can_use_tool: options.can_use_tool.clone(),
            kill: Mutex::new(Some(ktx)),
            pid: child.as_ref().and_then(|c| c.id()),
            spawn_error,
        });
        // initialize(): the first line on stdin; its answer is the initialization result.
        {
            let q2 = q.clone();
            let rx = q.request_rx(json!({ "subtype": "initialize", "systemPrompt": [""] }));
            tokio::spawn(async move {
                let r = match rx {
                    Ok(rx) => rx.await.unwrap_or_else(|_| Err(CLOSED.into())).map(|h| h.get("response").cloned().unwrap_or(Value::Null)),
                    Err(e) => Err(e),
                };
                q2.init.send_replace(Some(r));
            });
        }
        match child {
            Some(mut child) => {
                let stdin = child.stdin.take();
                let stdout = child.stdout.take();
                let stderr = child.stderr.take();
                let tail = Arc::new(Mutex::new(String::new()));
                if let Some(mut err) = stderr {
                    let tail = tail.clone();
                    tokio::spawn(async move {
                        let mut buf = vec![0u8; 4096];
                        while let Ok(n) = err.read(&mut buf).await {
                            if n == 0 {
                                break;
                            }
                            let mut t = lock(&tail);
                            t.push_str(&String::from_utf8_lossy(&buf[..n]));
                            if t.chars().count() > 2 * STDERR_TAIL {
                                let keep: String = t.chars().rev().take(STDERR_TAIL).collect::<Vec<_>>().into_iter().rev().collect();
                                *t = keep;
                            }
                        }
                    });
                }
                // The process: its exit status, or a kill from close()'s grace timer.
                let (stx, srx) = watch::channel::<Option<Option<i32>>>(None);
                let exited = q.exited.clone();
                tokio::spawn(async move {
                    let status = tokio::select! {
                        s = child.wait() => s,
                        _ = krx => { let _ = child.start_kill(); child.wait().await }
                    };
                    exited.store(true, Ordering::SeqCst);
                    stx.send_replace(Some(status.ok().and_then(|s| s.code())));
                });
                tokio::spawn(writer_task(stdin, wrx));
                if let Some(stdout) = stdout {
                    tokio::spawn(read_task(q.clone(), stdout, srx, tail));
                }
            }
            None => {
                drop(wrx);
                let q2 = q.clone();
                tokio::spawn(async move {
                    let e = q2.spawn_error.clone().unwrap_or_default();
                    q2.cleanup(Some(e));
                });
            }
        }
        tokio::spawn(stream_input(q.clone(), prompt));
        q
    }

    /// The process id, for diagnostics and orphan checks.
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// The message stream; it can be taken once ("Stream can only be iterated once").
    pub fn messages(&self) -> Option<Messages> {
        lock(&self.messages).take()
    }

    /// Reads and drops every message (claude.js's `for await (const _ of q) {}`), returning when it ends.
    pub async fn drain(&self) {
        if let Some(mut m) = self.messages() {
            while let Some(r) = m.next().await {
                if r.is_err() {
                    break;
                }
            }
        }
    }

    // ───── Writing ────────────────────────────────────────────────────
    /// transport.write(): fails when the process is gone; a write after stdin was ended is dropped.
    fn write(&self, line: String) -> Result<(), String> {
        if let Some(e) = &self.spawn_error {
            return Err(e.clone());
        }
        if self.exited.load(Ordering::SeqCst) {
            return Err("ProcessTransport is not ready for writing".into());
        }
        if self.stdin_ended.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.writer.send(Write::Line(line)).map_err(|_| "ProcessTransport is not ready for writing".to_string())
    }

    fn end_input(&self) {
        if !self.stdin_ended.swap(true, Ordering::SeqCst) {
            let _ = self.writer.send(Write::End);
        }
    }

    /// request(): one control_request; resolves with the success response object (subtype, request_id,
    /// response), or the CLI's error text.
    fn request_rx(&self, request: Value) -> Result<oneshot::Receiver<Result<Value, String>>, String> {
        if self.is_closed() {
            return Err(CLOSED.into());
        }
        let id = random_id();
        let (tx, rx) = oneshot::channel();
        lock(&self.pending).insert(id.clone(), tx);
        let line = json!({ "request_id": id, "type": "control_request", "request": request }).to_string();
        if let Err(e) = self.write(line) {
            lock(&self.pending).remove(&id);
            return Err(e);
        }
        Ok(rx)
    }

    pub async fn request(&self, request: Value) -> Result<Value, String> {
        let rx = self.request_rx(request)?;
        rx.await.unwrap_or_else(|_| Err(CLOSED.into()))
    }

    async fn response_of(&self, request: Value) -> Result<Value, String> {
        Ok(self.request(request).await?.get("response").cloned().unwrap_or(Value::Null))
    }
    // ─────────────────────────────────────────────────────────

    // ───── Query methods (the ones claude.rs calls) ────────────────────────────────────────────────────
    pub async fn initialization_result(&self) -> Result<Value, String> {
        let mut rx = self.init.subscribe();
        let r = rx.wait_for(|v| v.is_some()).await.map_err(|_| CLOSED.to_string())?;
        r.clone().unwrap_or_else(|| Err(CLOSED.into()))
    }

    /// The latest commands_changed list, else the initialize answer's commands.
    pub async fn supported_commands(&self) -> Result<Value, String> {
        let init = self.initialization_result().await?;
        if let Some(c) = lock(&self.latest_commands).clone() {
            return Ok(c);
        }
        field(&init, "commands")
    }
    pub async fn supported_models(&self) -> Result<Value, String> {
        field(&self.initialization_result().await?, "models")
    }
    pub async fn supported_agents(&self) -> Result<Value, String> {
        field(&self.initialization_result().await?, "agents")
    }
    pub async fn account_info(&self) -> Result<Value, String> {
        field(&self.initialization_result().await?, "account")
    }

    /// interrupt(): undefined (Null) unless the CLI reports still-queued messages.
    pub async fn interrupt(&self) -> Result<Value, String> {
        let t = self.request(json!({ "subtype": "interrupt" })).await?;
        let r = t.get("response").cloned().unwrap_or(Value::Null);
        let Some(still) = r.get("still_queued").and_then(Value::as_array) else { return Ok(Value::Null) };
        let strings = |a: &Vec<Value>| Value::Array(a.iter().filter(|x| x.is_string()).cloned().collect());
        let mut o = Map::new();
        o.insert("still_queued".into(), strings(still));
        if let Some(c) = r.get("cancelled").and_then(Value::as_array) {
            o.insert("cancelled".into(), strings(c));
        }
        Ok(Value::Object(o))
    }
    /// Takes back a user message the CLI has not read yet, by the uuid it was sent with. False: it was
    /// already read (or is just being read), so it runs.
    pub async fn cancel_async_message(&self, uuid: &str) -> Result<bool, String> {
        let r = self.response_of(json!({ "subtype": "cancel_async_message", "message_uuid": uuid })).await?;
        Ok(r.get("cancelled").and_then(Value::as_bool).unwrap_or(false))
    }
    /// Cuts the conversation back to just before a prompt, by its transcript uuid: that prompt and all after
    /// it are forgotten. Files stay as they are. Answers { rewound, reason, error, … }.
    pub async fn rewind_conversation(&self, uuid: &str) -> Result<Value, String> {
        self.response_of(json!({ "subtype": "rewind_conversation", "target_message_uuid": uuid })).await
    }
    pub async fn set_permission_mode(&self, mode: &str) -> Result<(), String> {
        self.request(json!({ "subtype": "set_permission_mode", "mode": mode })).await.map(|_| ())
    }
    /// setModel(undefined) sends no model: the CLI goes back to its default.
    pub async fn set_model(&self, model: Option<&str>) -> Result<(), String> {
        let mut r = json!({ "subtype": "set_model" });
        if let Some(m) = model {
            r["model"] = json!(m);
        }
        self.request(r).await.map(|_| ())
    }
    pub async fn apply_flag_settings(&self, settings: Value) -> Result<(), String> {
        self.request(json!({ "subtype": "apply_flag_settings", "settings": settings })).await.map(|_| ())
    }
    pub async fn mcp_server_status(&self) -> Result<Value, String> {
        field(&self.response_of(json!({ "subtype": "mcp_status" })).await?, "mcpServers")
    }
    pub async fn reconnect_mcp_server(&self, name: &str) -> Result<(), String> {
        self.request(json!({ "subtype": "mcp_reconnect", "serverName": name })).await.map(|_| ())
    }
    pub async fn toggle_mcp_server(&self, name: &str, enabled: bool) -> Result<(), String> {
        self.request(json!({ "subtype": "mcp_toggle", "serverName": name, "enabled": enabled })).await.map(|_| ())
    }
    pub async fn get_context_usage(&self) -> Result<Value, String> {
        self.response_of(json!({ "subtype": "get_context_usage" })).await
    }
    /// usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors }).
    pub async fn usage(&self, skip_behaviors: bool) -> Result<Value, String> {
        let mut r = json!({ "subtype": "get_usage" });
        if skip_behaviors {
            r["skip_behaviors"] = json!(true);
        }
        self.response_of(r).await
    }
    pub async fn get_status(&self) -> Result<Value, String> {
        self.response_of(json!({ "subtype": "get_status" })).await
    }
    pub async fn get_skills_dialog(&self) -> Result<Value, String> {
        self.response_of(json!({ "subtype": "get_skills_dialog" })).await
    }
    pub async fn get_memory_dialog(&self) -> Result<Value, String> {
        self.response_of(json!({ "subtype": "get_memory_dialog" })).await
    }
    pub async fn get_hooks_listing(&self) -> Result<Value, String> {
        self.response_of(json!({ "subtype": "get_hooks_listing" })).await
    }
    pub async fn list_permission_rules(&self) -> Result<Value, String> {
        self.response_of(json!({ "subtype": "list_permission_rules" })).await
    }
    pub async fn reload_skills(&self) -> Result<Value, String> {
        self.response_of(json!({ "subtype": "reload_skills" })).await
    }
    /// reloadPlugins({ holdOnCacheImpact }).
    pub async fn reload_plugins(&self, hold_on_cache_impact: bool) -> Result<Value, String> {
        let mut r = json!({ "subtype": "reload_plugins" });
        if hold_on_cache_impact {
            r["hold_on_cache_impact"] = json!(true);
        }
        self.response_of(r).await
    }

    /// close(): ends the query. Requests still waiting fail with CLOSED, the message stream ends
    /// without an error, stdin is closed and the process is killed if it has not exited 7 s later.
    pub fn close(&self) {
        self.cleanup(None);
    }
    // ─────────────────────────────────────────────────────────

    // ───── Cleanup ────────────────────────────────────────────────────
    fn cleanup(&self, err: Option<String>) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(h) = lock(&self.run).ceiling.take() {
            h.abort();
        }
        for (_, t) in lock(&self.cancels).drain() {
            t.cancel();
        }
        // transport.close()
        self.end_input();
        if !self.exited.load(Ordering::SeqCst) {
            if let Some(kill) = lock(&self.kill).take() {
                let exited = self.exited.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(CLOSE_GRACE_MS)).await;
                    if exited.load(Ordering::SeqCst) {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(KILL_GRACE_MS)).await;
                    if !exited.load(Ordering::SeqCst) {
                        let _ = kill.send(());
                    }
                });
            }
        }
        let e = err.clone().unwrap_or_else(|| CLOSED.into());
        for (_, tx) in lock(&self.pending).drain() {
            let _ = tx.send(Err(e.clone()));
        }
        if self.init.borrow().is_none() {
            self.init.send_replace(Some(Err(e)));
        }
        if let Some(out) = lock(&self.out).take() {
            if let Some(err) = err {
                let _ = out.send(Err(err));
            }
        }
        self.run_notify.notify_waiters();
    }
    // ─────────────────────────────────────────────────────────

    // ───── Run end (streamInput waits for it before closing stdin) ────────────────────────────────────────────────────
    fn bidirectional(&self) -> bool {
        self.can_use_tool.is_some()
    }

    fn end_run(&self, run: &mut RunState) {
        if run.ended {
            return;
        }
        run.ended = true;
        if let Some(h) = run.ceiling.take() {
            h.abort();
        }
        self.run_notify.notify_waiters();
    }

    fn arm_ceiling(self: &Arc<Self>, run: &mut RunState) {
        if let Some(h) = run.ceiling.take() {
            h.abort();
        }
        if run.ended || self.is_closed() {
            return;
        }
        let q = self.clone();
        run.ceiling = Some(
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(RUN_END_CEILING_MS)).await;
                let mut run = lock(&q.run);
                run.ceiling = None;
                q.end_run(&mut run);
            })
            .abort_handle(),
        );
    }

    async fn wait_for_run_end(&self) {
        loop {
            let n = self.run_notify.notified();
            tokio::pin!(n);
            n.as_mut().enable();
            if lock(&self.run).ended || self.is_closed() {
                return;
            }
            n.await;
        }
    }
    // ─────────────────────────────────────────────────────────

    fn enqueue(&self, v: Value) {
        if let Some(out) = lock(&self.out).as_ref() {
            let _ = out.send(Ok(v));
        }
    }

    // ───── Reading ────────────────────────────────────────────────────
    /// readMessages(): one stdout line.
    fn on_line(self: &Arc<Self>, e: Value) {
        let ty = e.get("type").and_then(Value::as_str).unwrap_or("").to_string();
        let subtype = e.get("subtype").and_then(Value::as_str).unwrap_or("").to_string();
        match ty.as_str() {
            "control_response" => {
                let r = e.get("response").cloned().unwrap_or(Value::Null);
                let id = r.get("request_id").and_then(Value::as_str).unwrap_or("").to_string();
                if let Some(tx) = lock(&self.pending).remove(&id) {
                    let out = if r.get("subtype").and_then(Value::as_str) == Some("success") {
                        let mut r = r;
                        if let Some(o) = r.as_object_mut() {
                            o.remove("pending_permission_requests");
                            o.remove("pending_user_dialog_requests");
                        }
                        Ok(r)
                    } else {
                        Err(js_string(r.get("error")))
                    };
                    let _ = tx.send(out);
                }
                return;
            }
            "control_request" => {
                self.handle_control_request(e);
                return;
            }
            "control_cancel_request" => {
                if let Some(id) = e.get("request_id").and_then(Value::as_str) {
                    if let Some(t) = lock(&self.cancels).remove(id) {
                        t.cancel();
                    }
                }
                return;
            }
            "keep_alive" | "transcript_mirror" => return,
            _ => {}
        }
        if ty == "system" && subtype == "init" {
            if let Some(sid) = e.get("session_id").and_then(Value::as_str) {
                *lock(&self.session_id) = Some(sid.to_string());
            }
        }
        if ty == "system" && subtype == "commands_changed" && e.get("commands").is_some_and(Value::is_array) {
            *lock(&self.latest_commands) = e.get("commands").cloned();
        }
        if (ty == "system" && matches!(subtype.as_str(), "post_turn_summary" | "task_summary" | "session_metadata"))
            || ty == "active_goal"
            || ty == "autocompact_state"
        {
            self.enqueue(e);
            return;
        }
        let mut run = lock(&self.run);
        if ty == "result" {
            let is_error = e.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let text = if !is_error {
                None
            } else if subtype == "success" {
                e.get("result").and_then(Value::as_str).map(String::from)
            } else {
                let errs = e.get("errors").and_then(Value::as_array).cloned().unwrap_or_default();
                Some(errs.iter().map(|x| js_string(Some(x)).trim().to_string()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join("; "))
            };
            run.last_error_result = text.filter(|t| !t.is_empty());
            run.result_received = true;
            if run.session_state.is_none() || run.session_state.as_deref() == Some("idle") || !self.bidirectional() {
                self.end_run(&mut run);
            } else {
                self.arm_ceiling(&mut run);
            }
        } else if ty == "system" && subtype == "session_state_changed" {
            let state = e.get("state").and_then(Value::as_str).map(String::from);
            run.session_state = state.clone();
            if state.as_deref() == Some("idle") {
                if run.result_received {
                    self.end_run(&mut run);
                }
            } else {
                run.ended = false;
                if state.as_deref() == Some("requires_action") {
                    if let Some(h) = run.ceiling.take() {
                        h.abort();
                    }
                } else if run.result_received {
                    self.arm_ceiling(&mut run);
                }
            }
            if e.get("sdk_host_only") == Some(&Value::Bool(true)) {
                return;
            }
        } else {
            run.last_error_result = None;
            if (ty == "assistant" || ty == "stream_event") && e.get("parent_tool_use_id") == Some(&Value::Null) {
                run.ended = false;
                if let Some(h) = run.ceiling.take() {
                    h.abort();
                }
            }
        }
        drop(run);
        self.enqueue(e);
    }

    /// handleControlRequest(): a request from the CLI (a permission prompt, mostly), answered on stdin.
    fn handle_control_request(self: &Arc<Self>, e: Value) {
        if self.is_closed() {
            return;
        }
        let id = e.get("request_id").and_then(Value::as_str).unwrap_or("").to_string();
        let token = CancellationToken::new();
        {
            let mut c = lock(&self.cancels);
            if c.contains_key(&id) {
                return; // a duplicate delivery of a request still being answered
            }
            c.insert(id.clone(), token.clone());
        }
        let q = self.clone();
        tokio::spawn(async move {
            let r = q.process_control_request(&e, &id, token.clone()).await;
            if !q.is_closed() {
                let line = match r {
                    Ok(None) => None,
                    Ok(Some(v)) => Some(json!({ "type": "control_response", "response": { "subtype": "success", "request_id": id, "response": v } })),
                    Err(m) => Some(json!({ "type": "control_response", "response": { "subtype": "error", "request_id": id, "error": m } })),
                };
                if let Some(line) = line {
                    let _ = q.write(line.to_string());
                }
            }
            // Ours unless it was cancelled: only a cancel (or cleanup) removes an entry early, and a new
            // request under the same id can only be registered after that.
            if !token.is_cancelled() {
                lock(&q.cancels).remove(&id);
            }
        });
    }

    /// processControlRequest(): Ok(None) = no answer at all (the SDK's suppressControlResponse).
    async fn process_control_request(&self, e: &Value, id: &str, signal: CancellationToken) -> Result<Option<Value>, String> {
        let req = e.get("request").cloned().unwrap_or(Value::Null);
        let subtype = req.get("subtype").and_then(Value::as_str).unwrap_or("");
        let shown = |v: Option<&Value>| js_string(v);
        if REMOTE_SUBTYPES.contains(&subtype) {
            return Ok(None);
        }
        match subtype {
            "can_use_tool" => {
                let Some(cb) = self.can_use_tool.clone() else { return Err("canUseTool callback is not provided.".into()) };
                let opt = |k: &str| req.get(k).filter(|v| !v.is_null()).cloned();
                let ctx = ToolPermissionContext {
                    signal,
                    suggestions: opt("permission_suggestions"),
                    blocked_path: opt("blocked_path"),
                    decision_reason: opt("decision_reason"),
                    title: opt("title"),
                    display_name: opt("display_name"),
                    description: opt("description"),
                    tool_use_id: opt("tool_use_id"),
                    agent_id: opt("agent_id"),
                    request_id: id.to_string(),
                    session_id: lock(&self.session_id).clone(),
                    request: req.clone(),
                };
                let tool = req.get("tool_name").and_then(Value::as_str).unwrap_or("").to_string();
                let input = req.get("input").cloned().unwrap_or(Value::Null);
                let mut r = cb(tool, input, ctx).await?;
                if r.is_null() {
                    return Ok(None);
                }
                if let Some(o) = r.as_object_mut() {
                    match req.get("tool_use_id") {
                        Some(t) if !t.is_null() => {
                            o.insert("toolUseID".into(), t.clone());
                        }
                        _ => {
                            o.remove("toolUseID");
                        }
                    }
                }
                Ok(Some(r))
            }
            "hook_callback" => Err(format!("No hook callback found for ID: {}", shown(req.get("callback_id")))),
            "mcp_message" => Err(format!("SDK MCP server not found: {}", shown(req.get("server_name")))),
            "elicitation" => Ok(Some(json!({ "action": "decline" }))),
            "request_user_dialog" => Ok(None),
            "oauth_token_refresh" => Err("getOAuthToken callback is not provided.".into()),
            "host_auth_token_refresh" => Err("getHostAuthToken callback is not provided.".into()),
            "remote_control_work_secret" => Err("refreshWorkSecret callback is not provided.".into()),
            other => Err(format!("Unsupported control request subtype: {}", if req.get("subtype").is_some() { other.to_string() } else { "undefined".into() })),
        }
    }
    // ─────────────────────────────────────────────────────────
}

/// `${x}` of a JSON value: strings as they are, undefined as "undefined", the rest as JSON text.
fn js_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

/// VFe() and the generic spawn failure.
fn spawn_error_message(exe: &std::path::Path, e: &std::io::Error) -> String {
    let p = exe.display();
    let launchable = matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied);
    if launchable {
        if exe.exists() {
            return format!("Claude Code native binary at {p} exists but failed to launch. This usually means the binary does not match this system's libc — e.g. spawning a musl-linked binary on a glibc Linux host fails because the musl dynamic loader (/lib/ld-musl-*) is missing. Specify a matching binary with options.pathToClaudeCodeExecutable.");
        }
        return format!("Claude Code native binary not found at {p}. Please ensure Claude Code is installed via native installer or specify a valid path with options.pathToClaudeCodeExecutable.");
    }
    format!("Failed to spawn Claude Code process: {e}")
}

async fn writer_task(stdin: Option<tokio::process::ChildStdin>, mut rx: mpsc::UnboundedReceiver<Write>) {
    let Some(mut stdin) = stdin else { return };
    while let Some(w) = rx.recv().await {
        match w {
            Write::Line(mut l) => {
                l.push('\n');
                if stdin.write_all(l.as_bytes()).await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
            Write::End => break,
        }
    }
    let _ = stdin.shutdown().await;
}

async fn read_task(q: Arc<Query>, stdout: tokio::process::ChildStdout, mut status: watch::Receiver<Option<Option<i32>>>, tail: Arc<Mutex<String>>) {
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        q.on_line(v);
    }
    // waitForExit(): a non-zero exit is the stream's error.
    let code = match status.wait_for(|s| s.is_some()).await {
        Ok(s) => s.flatten(),
        Err(_) => None,
    };
    let mut err = match code {
        Some(0) | None => None,
        Some(c) => {
            let t = lock(&tail).trim().to_string();
            let t: String = t.chars().rev().take(STDERR_TAIL).collect::<Vec<_>>().into_iter().rev().collect();
            Some(format!("Claude Code process exited with code {c}{}", if t.trim().is_empty() { String::new() } else { format!(". stderr: {}", t.trim()) }))
        }
    };
    if err.is_some() {
        if let Some(text) = lock(&q.run).last_error_result.clone() {
            err = Some(format!("Claude Code returned an error result: {text}"));
        }
    }
    q.cleanup(err);
}

/// streamInput(): every prompt message goes to stdin as it arrives. When the prompt ends, stdin is closed
/// — after the run ends if a canUseTool callback may still have to answer.
async fn stream_input(q: Arc<Query>, mut prompt: mpsc::UnboundedReceiver<Value>) {
    let mut n = 0usize;
    loop {
        let m = tokio::select! {
            m = prompt.recv() => m,
            _ = wait_closed(&q) => None,
        };
        let Some(m) = m else { break };
        if q.is_closed() {
            break;
        }
        n += 1;
        {
            let mut run = lock(&q.run);
            run.ended = false;
            run.result_received = false;
            if let Some(h) = run.ceiling.take() {
                h.abort();
            }
        }
        if q.write(m.to_string()).is_err() {
            return;
        }
    }
    if n > 0 && q.bidirectional() {
        q.wait_for_run_end().await;
    }
    q.end_input();
}

async fn wait_closed(q: &Query) {
    loop {
        let n = q.run_notify.notified();
        tokio::pin!(n);
        n.as_mut().enable();
        if q.is_closed() {
            return;
        }
        n.await;
    }
}
// ─────────────────────────────────────────────────────────
