//! Live MCP servers on this computer, for the title-bar meter: every claude.exe
//! (VS Code tabs, terminals, chats run by this app) starts its stdio MCP servers as direct child
//! processes. A child counts as an MCP server only when its command line matches a configured stdio
//! server (user / project / plugin config), so a long-running Bash command is never listed or stopped.
//! Remote connectors (claude.ai, http, sse) have no local process; remote() reads them from the chats
//! this app runs. Windows only.
//!
//! Event (to every window): `update` with the meter state.
use crate::js;
use dt_core::{CallResult, Emitter};
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::sync::watch;
use tokio::task::JoinHandle;

const POLL_MS: u64 = 20 * 1000;
const FOCUS_RECHECK_MS: i64 = 5 * 1000;
const CREATED_SLACK_MS: f64 = 1000.0;
#[cfg(not(test))]
const PS_TIMEOUT: Duration = Duration::from_millis(20000);
/// The real-powershell tests share a cold CI runner, where the first Get-CimInstance can take well over 20 s
/// while WMI starts up. A timeout there is the runner, not the code, so the tests get a longer budget.
#[cfg(test)]
const PS_TIMEOUT: Duration = Duration::from_millis(120_000);
const PS_MAX_BUFFER: usize = 16 * 1024 * 1024;

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
/// listProcesses(): every claude.exe, its parent and its children.
pub type ListFn = Arc<dyn Fn() -> BoxFuture<Result<Vec<Value>, String>> + Send + Sync>;
/// readProcess(pid): one process now, or None.
pub type ReadFn = Arc<dyn Fn(i64) -> BoxFuture<Result<Option<Value>, String>> + Send + Sync>;

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).unwrap_or_else(|_| Regex::new("$^").expect("empty regex")))
}

// ───── Configured servers ────────────────────────────────────────────────────
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct McpConfig {
    pub name: String,
    pub scope: String,
    pub command: String,
    pub args: Vec<String>,
}

fn read_json(file: &Path) -> Option<Value> {
    serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()
}

/// ${VAR} and ${VAR:-default}, from the given vars then the environment.
pub fn expand(s: &str, vars: &[(&str, String)]) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    re(&RE, r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")
        .replace_all(s, |c: &regex::Captures| {
            let k = &c[1];
            if let Some((_, v)) = vars.iter().find(|(n, _)| *n == k) {
                return v.clone();
            }
            if let Some(v) = std::env::var_os(k) {
                return v.to_string_lossy().into_owned();
            }
            c.get(2).map(|d| d.as_str().to_string()).unwrap_or_default()
        })
        .into_owned()
}

/// Object.entries for an object or an array.
fn entries(v: &Value) -> Vec<(String, &Value)> {
    match v {
        Value::Object(m) => m.iter().map(|(k, v)| (k.clone(), v)).collect(),
        Value::Array(a) => a.iter().enumerate().map(|(i, v)| (i.to_string(), v)).collect(),
        _ => Vec::new(),
    }
}

fn is_object(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Object(_)) | Some(Value::Array(_)))
}

/// A config file's servers: { mcpServers: {...} } or the servers at the top level.
pub fn servers_in(json: Option<&Value>, scope: &str, prefix: &str, vars: &[(&str, String)]) -> Vec<McpConfig> {
    let Some(j) = json.filter(|j| is_object(Some(j))) else { return Vec::new() };
    let block = match j.get("mcpServers") {
        Some(m) if js::truthy(Some(m)) && is_object(Some(m)) => m,
        _ => j,
    };
    let mut out = Vec::new();
    for (name, c) in entries(block) {
        if !is_object(Some(c)) || !js::truthy(c.get("command")) {
            continue;
        }
        if js::truthy(c.get("type")) && c.get("type") != Some(&json!("stdio")) {
            continue;
        }
        let args = match c.get("args") {
            Some(Value::Array(a)) => a.iter().map(|x| expand(&js::string(Some(x)), vars)).collect(),
            _ => Vec::new(),
        };
        out.push(McpConfig {
            name: if prefix.is_empty() { name } else { format!("{prefix}:{name}") },
            scope: scope.to_string(),
            command: expand(&js::string(c.get("command")), vars),
            args,
        });
    }
    out
}

fn dirs(p: &Path) -> Vec<String> {
    let Ok(rd) = std::fs::read_dir(p) else { return Vec::new() };
    rd.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())).map(|e| e.file_name().to_string_lossy().into_owned()).collect()
}

/// Every stdio server configured anywhere Claude Code reads: ~/.claude.json (user, and each project's
/// local servers), each known project's .mcp.json, and every installed plugin version's .mcp.json.
pub fn read_configs(home: &Path) -> Vec<McpConfig> {
    let mut out = Vec::new();
    let main = read_json(&home.join(".claude.json")).filter(|v| js::truthy(Some(v))).unwrap_or_else(|| json!({}));
    let wrap = |v: Option<&Value>| json!({ "mcpServers": v.filter(|x| js::truthy(Some(x))).cloned().unwrap_or_else(|| json!({})) });
    out.extend(servers_in(Some(&wrap(main.get("mcpServers"))), "user", "", &[]));
    if let Some(projects) = main.get("projects").filter(|p| js::truthy(Some(p))) {
        for (proj, v) in entries(projects) {
            let local = if js::truthy(Some(v)) { v.get("mcpServers") } else { None };
            out.extend(servers_in(Some(&wrap(local)), "local", "", &[]));
            out.extend(servers_in(read_json(&PathBuf::from(&proj).join(".mcp.json")).as_ref(), "project", "", &[]));
        }
    }
    let cache = home.join(".claude").join("plugins").join("cache");
    for owner in dirs(&cache) {
        for plugin in dirs(&cache.join(&owner)) {
            for ver in dirs(&cache.join(&owner).join(&plugin)) {
                let root = cache.join(&owner).join(&plugin).join(&ver);
                let vars = [("CLAUDE_PLUGIN_ROOT", root.to_string_lossy().into_owned())];
                out.extend(servers_in(read_json(&root.join(".mcp.json")).as_ref(), "plugin", &format!("plugin:{plugin}"), &vars));
            }
        }
    }
    out
}
// ─────────────────────────────────────────────────────────

// ───── Matching ────────────────────────────────────────────────────
/// Quotes and their escapes differ between a config and the command line Windows reports.
fn norm(s: &str) -> String {
    s.replace("\\\"", "\"").replace('"', "").to_lowercase()
}

/// path.win32.basename without .exe / .cmd / .bat, lower case.
fn exe_base(s: &str) -> String {
    let t = s.replace('\\', "/");
    let mut t = t.trim_end_matches('/');
    if t.len() >= 2 && t.as_bytes()[1] == b':' && t.as_bytes()[0].is_ascii_alphabetic() {
        t = &t[2..];
    }
    let base = t.rsplit('/').next().unwrap_or("");
    static RE: OnceLock<Regex> = OnceLock::new();
    re(&RE, r"(?i)\.(exe|cmd|bat)$").replace(base, "").to_lowercase()
}

/// The configured server a command line runs, or None. With several matches the most specific wins.
pub fn match_config<'a>(cmd: &str, configs: &'a [McpConfig]) -> Option<&'a McpConfig> {
    let c = norm(cmd);
    let first = exe_base(c.split(|ch: char| ch.is_whitespace()).next().unwrap_or(""));
    let mut best = None;
    let mut best_len: i64 = -1;
    for cfg in configs {
        let base = exe_base(&cfg.command);
        if base.is_empty() || !c.contains(&base) {
            continue;
        }
        let args: Vec<&String> = cfg.args.iter().filter(|a| !a.trim().is_empty()).collect();
        if args.is_empty() && first != base {
            continue;
        }
        if !args.iter().all(|a| c.contains(&norm(a))) {
            continue;
        }
        let len = js::utf16_len(&args.iter().map(|a| a.as_str()).collect::<Vec<_>>().join(" ")) as i64;
        if len > best_len {
            best = Some(cfg);
            best_len = len;
        }
    }
    best
}

/// Who started a claude.exe, from its parent process.
pub fn session_label(parent: Option<&Value>, ppid: Option<&Value>, self_pid: i64) -> &'static str {
    static VSCODE: OnceLock<Regex> = OnceLock::new();
    static CODE: OnceLock<Regex> = OnceLock::new();
    static DT: OnceLock<Regex> = OnceLock::new();
    static WORKER: OnceLock<Regex> = OnceLock::new();
    static CLAUDE: OnceLock<Regex> = OnceLock::new();
    if ppid.and_then(Value::as_f64) == Some(self_pid as f64) {
        return "This app";
    }
    let Some(parent) = parent.filter(|p| js::truthy(Some(p))) else { return "No parent (left behind)" };
    let cmd = js::string_or_empty(parent.get("cmd"));
    let name = js::string_or_empty(parent.get("name"));
    if re(&VSCODE, r"(?i)\\\.vscode(-insiders)?\\extensions\\").is_match(&cmd) || re(&CODE, r"(?i)^code(\s-\sinsiders)?\.exe$").is_match(&name) {
        return "VS Code";
    }
    if re(&DT, r"(?i)^(claude )?dev tool\.exe$").is_match(&name) {
        return "Dev Tool";
    }
    if re(&WORKER, r"(?i)worker-service").is_match(&cmd) {
        return "claude-mem worker";
    }
    if re(&CLAUDE, r"(?i)^claude\.exe$").is_match(&name) {
        return "Claude subprocess";
    }
    "Terminal"
}

fn or_zero(v: Option<&Value>) -> Value {
    v.filter(|x| js::truthy(Some(x))).cloned().unwrap_or_else(|| json!(0))
}

/// Sessions (claude.exe) with the MCP servers they run. procs: [{ pid, ppid, name, created, cmd, mem }].
/// Pure, so the tests can call it.
pub fn classify(procs: &[Value], configs: &[McpConfig], self_pid: i64) -> Value {
    static CLAUDE: OnceLock<Regex> = OnceLock::new();
    static CONHOST: OnceLock<Regex> = OnceLock::new();
    let claude = re(&CLAUDE, r"(?i)^claude\.exe$");
    let conhost = re(&CONHOST, r"(?i)^conhost\.exe$");
    let list: Vec<&Value> = procs.iter().filter(|p| js::truthy(Some(p)) && js::is_integer(p.get("pid"))).collect();
    let pid = |p: &Value| p.get("pid").and_then(Value::as_f64).unwrap_or(f64::NAN);
    let by_pid = |n: Option<&Value>| -> Option<&Value> {
        let n = n.and_then(Value::as_f64)?;
        list.iter().rev().find(|p| pid(p) == n).copied()
    };
    let mut sessions: Vec<(f64, Value)> = Vec::new();
    for s in list.iter().filter(|p| claude.is_match(&js::string_or_empty(p.get("name")))) {
        let mut servers: Vec<(String, Value)> = Vec::new();
        for ch in &list {
            if ch.get("ppid").and_then(Value::as_f64) != Some(pid(s)) || conhost.is_match(&js::string_or_empty(ch.get("name"))) {
                continue;
            }
            let Some(cfg) = match_config(&js::string_or_empty(ch.get("cmd")), configs) else { continue };
            let mut o = Map::new();
            o.insert("pid".into(), ch["pid"].clone());
            o.insert("name".into(), json!(cfg.name));
            o.insert("scope".into(), json!(cfg.scope));
            if let Some(exe) = ch.get("name") {
                o.insert("exe".into(), exe.clone());
            }
            o.insert("created".into(), or_zero(ch.get("created")));
            o.insert("mem".into(), or_zero(ch.get("mem")));
            o.insert("cmd".into(), ch.get("cmd").filter(|x| js::truthy(Some(x))).cloned().unwrap_or_else(|| json!("")));
            o.insert("sessionPid".into(), s["pid"].clone());
            servers.push((cfg.name.clone(), Value::Object(o)));
        }
        if servers.is_empty() {
            continue;
        }
        servers.sort_by(|a, b| js::locale_compare(&a.0, &b.0));
        let created = or_zero(s.get("created"));
        let order = js::number(Some(&created));
        sessions.push((
            if order.is_nan() { 0.0 } else { order },
            json!({
                "pid": s["pid"],
                "label": session_label(by_pid(s.get("ppid")), s.get("ppid"), self_pid),
                "created": created,
                "servers": servers.into_iter().map(|x| x.1).collect::<Vec<_>>(),
            }),
        ));
    }
    sessions.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let total: usize = sessions.iter().map(|s| s.1["servers"].as_array().map_or(0, Vec::len)).sum();
    json!({ "sessions": sessions.into_iter().map(|s| s.1).collect::<Vec<_>>(), "total": total })
}
// ─────────────────────────────────────────────────────────

// ───── Processes ────────────────────────────────────────────────────
const PS_ROW: &str = "[pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = $_.Name; created = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(); cmd = $_.CommandLine; mem = [double]$_.WorkingSetSize }";

/// execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]) with a timeout and an
/// output cap. The errors are shown to the user, so they say what went wrong and never repeat the script.
pub(crate) async fn run_ps(script: &str, max_buffer: usize) -> Result<String, String> {
    let mut child = dt_core::proc::command("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("spawn powershell.exe {e}"))?;
    let mut out = child.stdout.take();
    let mut err = child.stderr.take();
    let work = async {
        let mut o = Vec::new();
        let mut e = Vec::new();
        let read_o = async {
            if let Some(s) = out.as_mut() {
                let mut buf = vec![0u8; 64 * 1024];
                while let Ok(n) = s.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    o.extend_from_slice(&buf[..n]);
                    if o.len() > max_buffer {
                        return false;
                    }
                }
            }
            true
        };
        let read_e = async {
            if let Some(s) = err.as_mut() {
                let _ = s.read_to_end(&mut e).await;
            }
        };
        let (fits, _) = tokio::join!(read_o, read_e);
        (fits, o, e)
    };
    let (fits, o, e) = match tokio::time::timeout(PS_TIMEOUT, work).await {
        Ok(r) => r,
        Err(_) => {
            let _ = child.start_kill();
            return Err(format!("Windows did not answer within {} seconds. The PC may be busy; try again in a moment.", PS_TIMEOUT.as_secs()));
        }
    };
    if !fits {
        let _ = child.start_kill();
        return Err("stdout maxBuffer length exceeded".into());
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    if !status.success() {
        let e = String::from_utf8_lossy(&e);
        let why = e.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("no reason given");
        return Err(format!("PowerShell failed: {why}"));
    }
    Ok(String::from_utf8_lossy(&o).into_owned())
}

/// `[].concat(JSON.parse(out.trim()))`, empty output being [].
fn rows(out: &str) -> Result<Vec<Value>, String> {
    let t = out.trim();
    if t.is_empty() {
        return Ok(Vec::new());
    }
    match serde_json::from_str::<Value>(t).map_err(|e| e.to_string())? {
        Value::Array(a) => Ok(a),
        v => Ok(vec![v]),
    }
}

/// Every claude.exe, its parent and its children, in one query.
pub async fn list_processes() -> Result<Vec<Value>, String> {
    let script = [
        "$all = @(Get-CimInstance Win32_Process);".to_string(),
        "$c = @{}; foreach ($x in $all) { if ($x.Name -eq 'claude.exe') { $c[[int]$x.ProcessId] = [int]$x.ParentProcessId } }".to_string(),
        "$sel = @($all | Where-Object { $c.ContainsKey([int]$_.ProcessId) -or $c.ContainsKey([int]$_.ParentProcessId) -or $c.ContainsValue([int]$_.ProcessId) });".to_string(),
        format!("ConvertTo-Json -Compress -Depth 3 -InputObject @($sel | ForEach-Object {{ {PS_ROW} }})"),
    ]
    .join("\n");
    rows(&run_ps(&script, PS_MAX_BUFFER).await?)
}

/// One process now (pid is an integer, checked by the caller), or None.
pub async fn read_process(pid: i64) -> Result<Option<Value>, String> {
    let script = format!("ConvertTo-Json -Compress -Depth 3 -InputObject @(Get-CimInstance Win32_Process -Filter \"ProcessId={pid}\" | ForEach-Object {{ {PS_ROW} }})");
    Ok(rows(&run_ps(&script, PS_MAX_BUFFER).await?)?.into_iter().next())
}

/// taskkill /T /F; None on success, else taskkill's message.
pub async fn taskkill(pid: i64) -> Option<String> {
    let out = dt_core::proc::command("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).output().await;
    match out {
        Ok(o) if o.status.success() => None,
        Ok(o) => {
            let e = String::from_utf8_lossy(&o.stderr).trim().to_string();
            Some(if e.is_empty() { format!("Command failed: taskkill /PID {pid} /T /F") } else { e })
        }
        Err(e) => Some(e.to_string()),
    }
}
// ─────────────────────────────────────────────────────────

// ───── Meter state ────────────────────────────────────────────────────
/// The parts of Chats that remote() reads, injected by the app (dt-claude owns them).
/// `state`: the live chats ([{ chatId, sessionId, cwd }]); `control`: chats.control(req).
#[derive(Clone)]
pub struct ChatsHandle {
    pub state: Arc<dyn Fn() -> BoxFuture<Vec<Value>> + Send + Sync>,
    pub control: Arc<dyn Fn(Value) -> BoxFuture<CallResult> + Send + Sync>,
}

/// What a scan reads; the tests swap them.
#[derive(Clone)]
pub struct McpDeps {
    pub list_processes: ListFn,
    pub read_process: ReadFn,
    pub taskkill: Arc<dyn Fn(i64) -> BoxFuture<Option<String>> + Send + Sync>,
    pub read_configs: Arc<dyn Fn() -> Vec<McpConfig> + Send + Sync>,
    pub self_pid: i64,
    pub available: bool,
}

impl Default for McpDeps {
    fn default() -> Self {
        McpDeps {
            list_processes: Arc::new(|| Box::pin(list_processes())),
            read_process: Arc::new(|pid| Box::pin(read_process(pid))),
            taskkill: Arc::new(|pid| Box::pin(taskkill(pid))),
            read_configs: Arc::new(|| read_configs(&dt_core::dirs::home())),
            self_pid: std::process::id() as i64,
            available: cfg!(windows),
        }
    }
}

struct Inner {
    chats: Option<ChatsHandle>,
    deps: Mutex<McpDeps>,
    emitter: Emitter,
    state: Mutex<Value>,
    busy: Mutex<Option<watch::Receiver<bool>>>,
    timer: Mutex<Option<JoinHandle<()>>>,
}

#[derive(Clone)]
pub struct McpLive {
    inner: Arc<Inner>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

impl McpLive {
    pub fn new(chats: Option<ChatsHandle>, emitter: Emitter) -> Self {
        Self::with_deps(chats, emitter, McpDeps::default())
    }

    pub fn with_deps(chats: Option<ChatsHandle>, emitter: Emitter, deps: McpDeps) -> Self {
        let a = deps.available;
        let state = json!({ "available": a, "loading": a, "at": 0, "error": null, "total": 0, "sessions": [] });
        McpLive {
            inner: Arc::new(Inner { chats, deps: Mutex::new(deps), emitter, state: Mutex::new(state), busy: Mutex::new(None), timer: Mutex::new(None) }),
        }
    }

    fn deps(&self) -> McpDeps {
        self.inner.deps.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Swaps one dependency mid-test (the JS tests assign m.read).
    pub fn set_deps(&self, f: impl FnOnce(&mut McpDeps)) {
        f(&mut self.inner.deps.lock().unwrap_or_else(|e| e.into_inner()));
    }

    fn state_mut(&self) -> MutexGuard<'_, Value> {
        self.inner.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn get(&self) -> Value {
        self.state_mut().clone()
    }

    /// One scan at a time: a call during a scan waits for that scan's result.
    pub async fn scan(&self) -> Value {
        if !self.deps().available {
            return self.get();
        }
        let lead = {
            let mut busy = self.inner.busy.lock().unwrap_or_else(|e| e.into_inner());
            match busy.clone() {
                Some(rx) => Err(rx),
                None => {
                    let (tx, rx) = watch::channel(false);
                    *busy = Some(rx);
                    Ok(tx)
                }
            }
        };
        let tx = match lead {
            Ok(tx) => tx,
            Err(mut rx) => {
                let _ = rx.wait_for(|done| *done).await;
                return self.get();
            }
        };
        let this = self.clone();
        // Spawned, so a caller that gives up cannot leave the scan half done and `busy` set.
        let job = tokio::spawn(async move {
            let d = this.deps();
            let r = (d.list_processes)().await;
            {
                let mut st = this.state_mut();
                match r {
                    Ok(procs) => {
                        let c = classify(&procs, &(d.read_configs)(), d.self_pid);
                        *st = json!({ "available": true, "loading": false, "at": now_ms(), "error": null, "sessions": c["sessions"], "total": c["total"] });
                    }
                    Err(e) => {
                        st["loading"] = json!(false);
                        st["error"] = json!(if e.is_empty() { "Could not read processes.".to_string() } else { e });
                    }
                }
            }
            let s = this.get();
            this.inner.emitter.emit("update", s.clone());
            *this.inner.busy.lock().unwrap_or_else(|e| e.into_inner()) = None;
            let _ = tx.send(true);
            s
        });
        job.await.unwrap_or_else(|_| self.get())
    }

    /// Scans now and every 20 s. Needs a Tokio runtime.
    pub fn start(&self) {
        if !self.deps().available {
            return;
        }
        let this = self.clone();
        let h = tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(POLL_MS));
            loop {
                tick.tick().await;
                let t = this.clone();
                tokio::spawn(async move { t.scan().await });
            }
        });
        if let Some(old) = self.inner.timer.lock().unwrap_or_else(|e| e.into_inner()).replace(h) {
            old.abort();
        }
    }

    /// A window got focus: re-read when the last scan is more than 5 s old. Needs a Tokio runtime.
    pub fn on_focus(&self) {
        let at = self.get()["at"].as_i64().unwrap_or(0);
        if self.deps().available && now_ms() - at > FOCUS_RECHECK_MS {
            let t = self.clone();
            tokio::spawn(async move { t.scan().await });
        }
    }

    pub fn stop(&self) {
        if let Some(h) = self.inner.timer.lock().unwrap_or_else(|e| e.into_inner()).take() {
            h.abort();
        }
    }

    /// Stops one server listed by the last scan, after checking the pid still belongs to that same process.
    pub async fn stop_server(&self, pid: Option<&Value>) -> Value {
        let n = js::number(pid);
        if !(n.is_finite() && n.fract() == 0.0) {
            return json!({ "ok": false, "error": "Not a process id." });
        }
        let srv = {
            let st = self.state_mut();
            st["sessions"]
                .as_array()
                .into_iter()
                .flatten()
                .flat_map(|s| s["servers"].as_array().cloned().unwrap_or_default())
                .find(|x| x["pid"].as_f64() == Some(n))
        };
        let Some(srv) = srv else {
            return json!({ "ok": false, "error": "That MCP server is not in the current list. Refresh and try again." });
        };
        let pid = n as i64;
        let d = self.deps();
        let now = match (d.read_process)(pid).await {
            Ok(v) => v,
            Err(e) => return json!({ "ok": false, "error": format!("Could not check the process: {e}") }),
        };
        let Some(now) = now.filter(|v| js::truthy(Some(v))) else {
            self.scan().await;
            return json!({ "ok": true, "gone": true });
        };
        let created = js::number(Some(&or_zero(now.get("created"))));
        let was = js::number(srv.get("created"));
        if now.get("ppid").and_then(Value::as_f64) != srv["sessionPid"].as_f64() || (created - was).abs() > CREATED_SLACK_MS {
            self.scan().await;
            return json!({ "ok": false, "error": "That process id now belongs to another program, so nothing was stopped." });
        }
        let err = (d.taskkill)(pid).await;
        self.scan().await;
        let name = js::string(srv.get("name"));
        match err {
            Some(e) => json!({ "ok": false, "error": format!("Could not stop {name}: {e}") }),
            None => json!({ "ok": true, "name": name }),
        }
    }

    /// Remote MCP servers (claude.ai connectors, http, sse) connected in the chats this app runs.
    pub async fn remote(&self) -> CallResult {
        let mut out = Vec::new();
        let Some(chats) = self.inner.chats.clone() else { return Ok(json!(out)) };
        for c in (chats.state)().await {
            let mut req = Map::new();
            if let Some(id) = c.get("chatId") {
                req.insert("chatId".into(), id.clone());
            }
            req.insert("kind".into(), json!("mcp"));
            let r = (chats.control)(Value::Object(req)).await?;
            let Some(Value::Array(data)) = r.get("data").filter(|_| js::truthy(r.get("ok"))) else { continue };
            let servers: Vec<Value> = data
                .iter()
                .filter(|m| {
                    let cfg = m.get("config").filter(|x| js::truthy(Some(x)));
                    let local = cfg.is_some_and(|c| c.get("type") == Some(&json!("stdio")) || (!js::truthy(c.get("type")) && js::truthy(c.get("command"))));
                    js::truthy(Some(m)) && m.get("status") == Some(&json!("connected")) && !local
                })
                .map(|m| {
                    let mut o = Map::new();
                    if let Some(n) = m.get("name") {
                        o.insert("name".into(), n.clone());
                    }
                    let t = m.get("config").and_then(|c| c.get("type")).filter(|t| js::truthy(Some(t))).cloned().unwrap_or_else(|| json!("remote"));
                    o.insert("type".into(), t);
                    Value::Object(o)
                })
                .collect();
            if servers.is_empty() {
                continue;
            }
            let mut o = Map::new();
            for k in ["chatId", "sessionId"] {
                if let Some(v) = c.get(k) {
                    o.insert(k.into(), v.clone());
                }
            }
            o.insert("cwd".into(), c.get("cwd").filter(|x| js::truthy(Some(x))).cloned().unwrap_or_else(|| json!("")));
            o.insert("servers".into(), json!(servers));
            out.push(Value::Object(o));
        }
        Ok(json!(out))
    }

    // ───── IPC ────────────────────────────────────────────────────
    /// mcplive:get, mcplive:scan, mcplive:stop (pid), mcplive:remote.
    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> CallResult {
        let m = name.strip_prefix("mcplive:").unwrap_or(name);
        match m {
            "get" => Ok(self.get()),
            "scan" => Ok(self.scan().await),
            "stop" => Ok(self.stop_server(args.first()).await),
            "remote" => self.remote().await,
            _ => Err(format!("No handler registered for '{name}'")),
        }
    }
    // ─────────────────────────────────────────────────────────
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use dt_core::Recorder;

    const SCRIPT: &str = "const f=require('fs');require('claude-mem/mcp-server.cjs')";
    const SELF: i64 = 9000;

    fn configs() -> Vec<McpConfig> {
        vec![
            McpConfig { name: "plugin:claude-mem:mcp-search".into(), scope: "plugin".into(), command: "node".into(), args: vec!["-e".into(), SCRIPT.into()] },
            McpConfig { name: "github".into(), scope: "user".into(), command: "npx".into(), args: vec!["-y".into(), "@modelcontextprotocol/server-github".into()] },
        ]
    }

    fn procs() -> Vec<Value> {
        vec![
            json!({ "pid": 100, "ppid": 1, "name": "Code.exe", "cmd": "\"C:\\Program Files\\Microsoft VS Code\\Code.exe\"" }),
            json!({ "pid": 200, "ppid": 100, "name": "claude.exe", "created": 1000, "cmd": "C:\\Users\\u\\.vscode\\extensions\\anthropic.claude-code-2.1.312-win32-x64\\resources\\native-binary\\claude.exe" }),
            json!({ "pid": 201, "ppid": 200, "name": "conhost.exe", "cmd": "conhost.exe 0x4" }),
            json!({ "pid": 202, "ppid": 200, "name": "node.exe", "created": 2000, "mem": 1024, "cmd": format!("node -e \"{SCRIPT}\"") }),
            json!({ "pid": 203, "ppid": 200, "name": "bash.exe", "created": 3000, "cmd": "bash -c \"npm run dev\"" }),
            json!({ "pid": 300, "ppid": SELF, "name": "claude.exe", "created": 5000, "cmd": "claude.exe --input-format stream-json" }),
            json!({ "pid": 301, "ppid": 300, "name": "cmd.exe", "created": 5100, "cmd": "C:\\WINDOWS\\system32\\cmd.exe /d /s /c \"npx -y @modelcontextprotocol/server-github\"" }),
            json!({ "pid": 400, "ppid": 77, "name": "claude.exe", "created": 6000, "cmd": "claude.exe" }),
        ]
    }

    #[test]
    fn classify_lists_configured_servers_per_session() {
        let r = classify(&procs(), &configs(), SELF);
        assert_eq!(r["total"], 2);
        let got: Vec<Value> = r["sessions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| json!([s["pid"], s["label"], s["servers"].as_array().unwrap().iter().map(|x| json!([x["pid"], x["name"]])).collect::<Vec<_>>()]))
            .collect();
        assert_eq!(got, vec![json!([300, "This app", [[301, "github"]]]), json!([200, "VS Code", [[202, "plugin:claude-mem:mcp-search"]]])]);
        let s = &r["sessions"][1]["servers"][0];
        assert_eq!(s, &json!({ "pid": 202, "name": "plugin:claude-mem:mcp-search", "scope": "plugin", "exe": "node.exe", "created": 2000, "mem": 1024, "cmd": format!("node -e \"{SCRIPT}\""), "sessionPid": 200 }));
    }

    #[test]
    fn match_config_ignores_quotes_and_case() {
        let c = configs();
        assert_eq!(match_config(&format!("NODE.EXE -e \"{SCRIPT}\""), &c).unwrap().name, "plugin:claude-mem:mcp-search");
        assert!(match_config("node -e \"console.log(1)\"", &c).is_none());
    }

    #[test]
    fn session_label_names_the_starter() {
        assert_eq!(session_label(None, Some(&json!(SELF)), SELF), "This app");
        assert_eq!(session_label(None, Some(&json!(5)), SELF), "No parent (left behind)");
        assert_eq!(session_label(Some(&json!({ "name": "Dev Tool.exe", "cmd": "" })), Some(&json!(5)), SELF), "Dev Tool");
        assert_eq!(session_label(Some(&json!({ "name": "Claude Dev Tool.exe", "cmd": "" })), Some(&json!(5)), SELF), "Dev Tool");
        assert_eq!(session_label(Some(&json!({ "name": "bun.exe", "cmd": "bun worker-service.cjs --daemon" })), Some(&json!(5)), SELF), "claude-mem worker");
        assert_eq!(session_label(Some(&json!({ "name": "powershell.exe", "cmd": "powershell" })), Some(&json!(5)), SELF), "Terminal");
    }

    #[test]
    fn read_configs_user_local_project_and_plugin() {
        let home = tempfile::tempdir().unwrap();
        let proj = home.path().join("proj");
        std::fs::create_dir(&proj).unwrap();
        std::fs::write(proj.join(".mcp.json"), json!({ "mcpServers": { "db": { "command": "python", "args": ["-m", "db_mcp"] } } }).to_string()).unwrap();
        let mut projects = Map::new();
        projects.insert(proj.to_string_lossy().into_owned(), json!({ "mcpServers": { "loc": { "command": "uvx", "args": ["loc"] } } }));
        std::fs::write(
            home.path().join(".claude.json"),
            json!({ "mcpServers": { "gh": { "command": "npx", "args": ["gh"] }, "web": { "type": "http", "url": "https://x" } }, "projects": projects }).to_string(),
        )
        .unwrap();
        let root = home.path().join(".claude").join("plugins").join("cache").join("owner").join("mem").join("1.0.0");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join(".mcp.json"), json!({ "search": { "command": "node", "args": ["${CLAUDE_PLUGIN_ROOT}/server.js"] } }).to_string()).unwrap();
        let got = read_configs(home.path());
        let mut names: Vec<(String, String)> = got.iter().map(|c| (c.name.clone(), c.scope.clone())).collect();
        names.sort();
        let want: Vec<(String, String)> = [("db", "project"), ("gh", "user"), ("loc", "local"), ("plugin:mem:search", "plugin")].iter().map(|(a, b)| (a.to_string(), b.to_string())).collect();
        assert_eq!(names, want);
        assert_eq!(got.iter().find(|c| c.name == "plugin:mem:search").unwrap().args[0], format!("{}/server.js", root.to_string_lossy()));
    }

    #[test]
    fn expand_vars_env_and_defaults() {
        assert_eq!(expand("${A}/${NOPE_DT_X:-d}/${NOPE_DT_Y}", &[("A", "a".into())]), "a/d/");
    }

    fn live(available: bool) -> (McpLive, Arc<Mutex<Vec<i64>>>) {
        let killed = Arc::new(Mutex::new(Vec::new()));
        let k = killed.clone();
        let deps = McpDeps {
            list_processes: Arc::new(|| Box::pin(async { Ok(procs()) })),
            read_process: Arc::new(|pid| Box::pin(async move { Ok(procs().into_iter().find(|p| p["pid"] == pid)) })),
            taskkill: Arc::new(move |pid| {
                k.lock().unwrap().push(pid);
                Box::pin(async { None })
            }),
            read_configs: Arc::new(configs),
            self_pid: SELF,
            available,
        };
        (McpLive::with_deps(None, Recorder::new(), deps), killed)
    }

    #[tokio::test]
    async fn stop_server_stops_a_listed_server_after_rechecking() {
        let (m, killed) = live(true);
        m.scan().await;
        let r = m.stop_server(Some(&json!(202))).await;
        assert_eq!(r, json!({ "ok": true, "name": "plugin:claude-mem:mcp-search" }));
        assert_eq!(*killed.lock().unwrap(), vec![202]);
    }

    #[tokio::test]
    async fn stop_server_refuses_unlisted_and_reused_pids() {
        let (m, killed) = live(true);
        m.scan().await;
        assert_eq!(m.stop_server(Some(&json!(203))).await["ok"], false);
        assert_eq!(m.stop_server(Some(&json!(4))).await["ok"], false);
        assert_eq!(m.stop_server(Some(&json!("x"))).await, json!({ "ok": false, "error": "Not a process id." }));
        m.set_deps(|d| d.read_process = Arc::new(|_| Box::pin(async { Ok(Some(json!({ "pid": 202, "ppid": 200, "created": 99999 }))) })));
        assert_eq!(
            m.stop_server(Some(&json!(202))).await,
            json!({ "ok": false, "error": "That process id now belongs to another program, so nothing was stopped." })
        );
        assert!(killed.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn scan_not_available_off_windows() {
        let (m, _) = live(false);
        assert_eq!(m.scan().await["available"], false);
    }

    #[tokio::test]
    async fn concurrent_scans_share_one_read_and_emit_update() {
        let rec = Recorder::new();
        let calls = Arc::new(Mutex::new(0));
        let c = calls.clone();
        let deps = McpDeps {
            list_processes: Arc::new(move || {
                *c.lock().unwrap() += 1;
                Box::pin(async {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    Err(String::new())
                })
            }),
            read_configs: Arc::new(configs),
            available: true,
            ..McpDeps::default()
        };
        let m = McpLive::with_deps(None, rec.clone(), deps);
        let (a, b) = tokio::join!(m.scan(), m.scan());
        assert_eq!(*calls.lock().unwrap(), 1);
        assert_eq!(a, b);
        assert_eq!(a["error"], "Could not read processes.");
        assert_eq!(a["loading"], false);
        assert_eq!(rec.named("update").len(), 1);
    }

    #[tokio::test]
    async fn remote_lists_connected_non_stdio_servers() {
        let chats = ChatsHandle {
            state: Arc::new(|| Box::pin(async { vec![json!({ "chatId": "c1", "sessionId": "s1", "cwd": "C:\\x" }), json!({ "chatId": "c2", "sessionId": "s2" })] })),
            control: Arc::new(|req| {
                Box::pin(async move {
                    if req["chatId"] == "c2" {
                        return Ok(json!({ "ok": false }));
                    }
                    Ok(json!({ "ok": true, "data": [
                        { "name": "claude.ai Gmail", "status": "connected", "config": { "type": "claudeai-proxy" } },
                        { "name": "web", "status": "connected", "config": { "type": "http" } },
                        { "name": "local", "status": "connected", "config": { "command": "node" } },
                        { "name": "std", "status": "connected", "config": { "type": "stdio", "command": "x" } },
                        { "name": "odd", "status": "connected" },
                        { "name": "down", "status": "failed", "config": { "type": "sse" } },
                    ] }))
                })
            }),
        };
        let m = McpLive::with_deps(Some(chats), Recorder::new(), McpDeps { available: true, ..McpDeps::default() });
        assert_eq!(
            m.call("mcplive:remote", &[], "w").await.unwrap(),
            json!([{ "chatId": "c1", "sessionId": "s1", "cwd": "C:\\x", "servers": [
                { "name": "claude.ai Gmail", "type": "claudeai-proxy" }, { "name": "web", "type": "http" }, { "name": "odd", "type": "remote" },
            ] }])
        );
    }

    /// Real powershell: the query runs and parses (whatever claude.exe processes exist right now).
    #[tokio::test]
    async fn real_process_query_parses() {
        let rows = list_processes().await.unwrap();
        assert!(rows.iter().all(|r| r.get("pid").is_some()));
        assert!(read_process(i64::from(u32::MAX) - 7).await.unwrap().is_none());
    }
}
