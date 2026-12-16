//! The two chat engines' command lines, Claude Code and OpenAI Codex, on a PC that may have no VS Code:
//! where each CLI is, its version, whether it is signed in, the newest release, and a one-click install or
//! update. Sign-in runs the CLI's own login in a terminal tab (the page opens it with `login`'s command);
//! sign-out runs its logout quietly. The status names the signed-in account (email and plan).
//!
//! Install never runs an unsigned script. Claude: the steps of claude.ai/install.ps1 done here (latest
//! version, manifest checksum, download claude.exe, SHA-256 and an Anthropic Authenticode signature, then
//! `claude.exe install`). Codex: its install.ps1 is downloaded, must carry OpenAI's signature, then runs.
//!
//! Each engine can be switched off (Settings → Claude, Codex; saved in engines.json in the user folder).
//! A switched-off engine is not probed and its newest release is not looked up; its entry in the status is
//! { enabled: false }. One engine always stays on.
//!
//! Auto update (Settings → Auto update, per engine; config.json "engines.<engine>.autoUpdate", default on):
//! checked at launch and every 6 hours. A newer release installs by itself once no chat of that engine is in
//! a turn; its idle chat processes close first (each resumes on its next message) and no new one starts
//! until the install ends. A failed install, or one that leaves the version unchanged, waits an hour.
//!
//! What's new: every probe records each engine's version (engine-versions.json). A newer version than the
//! last one seen leaves a news entry { from, to, shown } the page pops up once, whoever updated the CLI
//! (this app, the CLI's own updater, or a manual update). Release notes: engine_news.
//!
//! Events: 'changed' (the status), 'progress' ({ engine, text }), 'news' ({ claude?, codex? }), 'download'
//! ({ text }, every tenth of a big download: the setup shows it, the page does not).
use crate::claude::{cmp_version, resolve_claude, Runtime};
use crate::engine_news::{self, Seen, Sources};
use crate::vscode::{http_client, installer_signature};
use dt_core::{dirs, CallResult, Emitter};
use serde_json::{json, Value};
use sha2::Digest;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::task::AbortHandle;

const CLAUDE_RELEASES: &str = "https://downloads.claude.ai/claude-code-releases";
const CODEX_INSTALL: &str = "https://chatgpt.com/codex/install.ps1";
const CODEX_DIST_TAGS: &str = "https://registry.npmjs.org/-/package/@openai/codex/dist-tags";
/// The oldest Codex whose app-server protocol the app speaks.
pub const CODEX_MIN: &str = "0.170.0";
/// Windows builds whose native sandbox Codex runs by default (older ones use the legacy sandbox).
const SANDBOX_MIN: [(u32, u32); 2] = [(26100, 9278), (26200, 9278)];
const PROBE_MS: u64 = 20_000;
const INSTALL_MS: u64 = 10 * 60 * 1000;
const POLL_MS: u64 = 6 * 60 * 60 * 1000;
const FOCUS_RECHECK_MS: u64 = 60 * 60 * 1000;
/// After a failed automatic install.
const AUTO_RETRY_MS: u64 = 60 * 60 * 1000;
/// While a chat is in a turn, or the other engine is installing.
const WAIT_MS: u64 = 2 * 60 * 1000;
const ENGINES: [&str; 2] = ["claude", "codex"];
/// How much of an install's output the status keeps (its last characters), for a page opened mid-install.
const LOG_CHARS: usize = 4000;

// ───── Codex binary ────────────────────────────────────────────────────
/// Codex's own install folder, then the standalone package, then PATH. The Codex desktop app's copy (a
/// hashed folder under %LOCALAPPDATA%\OpenAI\Codex\bin) is not used: it is an alpha that moves with the app.
pub fn resolve_codex_in(home: &Path, local_app_data: Option<&Path>, path: impl FnOnce() -> Option<PathBuf>) -> Option<Runtime> {
    let exe = if cfg!(windows) { "codex.exe" } else { "codex" };
    let mut fixed: Vec<PathBuf> = Vec::new();
    if let Some(l) = local_app_data {
        fixed.push(l.join("Programs").join("OpenAI").join("Codex").join("bin").join(exe));
    }
    fixed.push(home.join(".codex").join("packages").join("standalone").join("current").join("bin").join(exe));
    if let Some(p) = fixed.into_iter().find(|p| p.is_file()) {
        return Some(Runtime { path: p, version: String::new(), from: "Codex CLI".into() });
    }
    path().map(|p| Runtime { path: p, version: String::new(), from: "PATH".into() })
}

fn codex_on_path() -> Option<PathBuf> {
    let out = dt_core::proc::std_command(if cfg!(windows) { "where" } else { "which" }).arg("codex").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let found: Vec<&str> = text.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
    found.iter().find(|x| x.to_lowercase().ends_with(".exe")).or(found.first()).map(PathBuf::from)
}

pub fn resolve_codex() -> Option<Runtime> {
    let lad = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    resolve_codex_in(&dirs::home(), lad.as_deref(), codex_on_path)
}
// ─────────────────────────────────────────────────────────

// ───── Pure rules ────────────────────────────────────────────────────
/// "2.1.310 (Claude Code)" / "codex-cli 0.170.0" → the first x.y.z.
pub fn parse_version(text: &str) -> Option<String> {
    regex::Regex::new(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?").ok()?.find(text).map(|m| m.as_str().to_string())
}

/// Older than CODEX_MIN, or a pre-release of it, is refused; newer releases are let through.
pub fn codex_supported(version: &str) -> bool {
    let core = version.split('-').next().unwrap_or("");
    let c = cmp_version(core, CODEX_MIN);
    c > 0 || (c == 0 && !version.contains('-'))
}

/// "native" when this Windows build runs Codex's default sandbox, else "legacy".
pub fn sandbox_mode(build: u32, ubr: u32) -> &'static str {
    let ok = SANDBOX_MIN.iter().any(|&(b, u)| build == b && ubr >= u) || build > SANDBOX_MIN[1].0;
    if ok {
        "native"
    } else {
        "legacy"
    }
}

/// Valid Authenticode, and the certificate names the expected organisation.
pub fn signed_by(sig: &str, org: &str) -> bool {
    sig.starts_with("Valid|") && (sig.contains(&format!("O=\"{org}\"")) || sig.contains(&format!("O={org},")))
}

/// "max" → "Max", "plus" → "Plus"; empty → None.
fn plan_label(raw: Option<&str>) -> Option<String> {
    let r = raw?.trim();
    let mut c = r.chars();
    let first = c.next()?;
    Some(first.to_uppercase().chain(c).collect())
}

/// `claude auth status` stdout (JSON) → (signed in, account). None when the text is not that JSON.
/// The account is { email, plan } when signed in, else null.
pub fn claude_account(text: &str) -> Option<(bool, Value)> {
    let (a, b) = (text.find('{')?, text.rfind('}')?);
    let v: Value = serde_json::from_str(text.get(a..=b)?).ok()?;
    let signed = v.get("loggedIn")?.as_bool()?;
    if !signed {
        return Some((false, Value::Null));
    }
    let email = v["email"].as_str().filter(|s| !s.is_empty());
    let plan = plan_label(v["subscriptionType"].as_str()).or_else(|| v["authMethod"].as_str().is_some_and(|m| m.to_lowercase().contains("key")).then(|| "API key".to_string()));
    Some((true, json!({ "email": email, "plan": plan })))
}

/// Codex's auth.json → { email, plan }, read from the id_token's payload claims (no signature check, no
/// network; no token leaves this function). API-key sign-in → { email: null, plan: "API key" }.
/// None when the file holds neither (the caller then shows signed in with no account).
pub fn codex_account(auth_json: &str) -> Option<Value> {
    use base64::Engine as _;
    let v: Value = serde_json::from_str(auth_json).ok()?;
    let id_token = v["tokens"]["id_token"].as_str().filter(|s| !s.is_empty());
    let Some(t) = id_token else {
        let key = v["OPENAI_API_KEY"].as_str().is_some_and(|k| !k.is_empty());
        return (key || v["auth_mode"].as_str().is_some_and(|m| m.eq_ignore_ascii_case("apikey"))).then(|| json!({ "email": null, "plan": "API key" }));
    };
    let payload = t.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let c: Value = serde_json::from_slice(&bytes).ok()?;
    let email = c["email"].as_str().filter(|s| !s.is_empty());
    let plan = plan_label(c["https://api.openai.com/auth"]["chatgpt_plan_type"].as_str());
    (email.is_some() || plan.is_some()).then(|| json!({ "email": email, "plan": plan }))
}

/// What to show for a sign-in check. `answer`: what the CLI said, kept in `last`. None is no answer (the check
/// ran out of time on a busy PC, or could not start), which says nothing about the sign-in: the last answer
/// stands, or before the first one, whether the CLI's own sign-in file is there.
fn signed_or_last(answer: Option<(bool, Value)>, last: &mut Option<(bool, Value)>, has_file: impl FnOnce() -> bool) -> (bool, Value) {
    if answer.is_some() {
        *last = answer;
    }
    last.clone().unwrap_or_else(|| (has_file(), Value::Null))
}

fn codex_home() -> PathBuf {
    std::env::var_os("CODEX_HOME").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| dirs::home().join(".codex"))
}

/// PATH with Windows' own folder first. The Codex installer runs `tar`; Git's GNU tar (Git\usr\bin, on
/// PATH in a Git Bash session) reads "C:" in a path as a remote host and fails. Windows' bsdtar does not.
fn system_first_path() -> std::ffi::OsString {
    let sys = std::env::var_os("SystemRoot").map(|r| PathBuf::from(r).join("System32")).unwrap_or_else(|| PathBuf::from(r"C:\Windows\System32"));
    let rest = std::env::var_os("PATH").unwrap_or_default();
    std::env::join_paths(std::iter::once(sys).chain(std::env::split_paths(&rest))).unwrap_or(rest)
}

fn windows_build() -> (u32, u32) {
    #[cfg(windows)]
    {
        let out = dt_core::proc::std_command("reg").args(["query", r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion"]).output();
        if let Ok(o) = out {
            let t = String::from_utf8_lossy(&o.stdout).to_string();
            let get = |k: &str| -> u32 {
                t.lines()
                    .find(|l| l.split_whitespace().next() == Some(k))
                    .and_then(|l| l.split_whitespace().last())
                    .and_then(|v| v.strip_prefix("0x").map_or_else(|| v.parse().ok(), |h| u32::from_str_radix(h, 16).ok()))
                    .unwrap_or(0)
            };
            return (get("CurrentBuildNumber"), get("UBR"));
        }
    }
    (0, 0)
}
// ─────────────────────────────────────────────────────────

// ───── Auto update rule ────────────────────────────────────────────────────
#[derive(Debug, PartialEq, Eq)]
pub enum Auto {
    /// Nothing to do (off, not installed, up to date, Settings not read yet, or waiting after a failure).
    Skip,
    /// An update is due but a chat is in a turn or another install runs: look again in a few minutes.
    Wait,
    Install,
}

/// One engine's entry of the status → what the auto updater does now.
pub fn auto_step(entry: &Value, auto_on: bool, prefs_ready: bool, failed_at: u64, now: u64, install_busy: bool, chat_busy: bool) -> Auto {
    let t = |k: &str| entry[k] == json!(true);
    if !prefs_ready || !auto_on || !t("enabled") || !t("installed") || !t("available") || t("busy") {
        return Auto::Skip;
    }
    if failed_at > 0 && now.saturating_sub(failed_at) < AUTO_RETRY_MS {
        return Auto::Skip;
    }
    if install_busy || chat_busy {
        return Auto::Wait;
    }
    Auto::Install
}

/// The page's Settings over config.json "engines" → whether this engine updates by itself (default on).
pub fn auto_on(config: &Value, prefs: &Value, engine: &str) -> bool {
    let pick = |v: &Value| v[engine]["autoUpdate"].as_bool();
    pick(prefs).or_else(|| pick(config)).unwrap_or(true)
}
// ─────────────────────────────────────────────────────────

// ───── Engine switch ────────────────────────────────────────────────────
/// engines.json → which engines are on: [claude, codex]. Missing, unreadable, or both off → both on.
pub fn parse_switch(text: &str) -> [bool; 2] {
    let v: Value = serde_json::from_str(text).unwrap_or(Value::Null);
    let on = [v["claude"].as_bool().unwrap_or(true), v["codex"].as_bool().unwrap_or(true)];
    if on.iter().any(|b| *b) {
        on
    } else {
        [true, true]
    }
}

/// Switching `engine` (0 Claude, 1 Codex) to `on`: the new pair, or an error when it would leave no engine on.
pub fn switch_to(cur: [bool; 2], engine: usize, on: bool) -> Result<[bool; 2], String> {
    let mut next = cur;
    next[engine] = on;
    if next.iter().any(|b| *b) {
        Ok(next)
    } else {
        Err("One engine must stay on.".to_string())
    }
}
// ─────────────────────────────────────────────────────────

// ───── Status ────────────────────────────────────────────────────
struct State {
    busy: Option<String>, // the engine being installed or updated
    /// Each engine's install output so far (progress lines and the CLI's own), cleared when one starts.
    logs: [String; 2],
    latest: [Option<String>; 2],
    latest_at: [u64; 2],
    errors: [Option<String>; 2],
    /// Each CLI's last answer to the sign-in check (signed in, account); None until it answers once.
    signed: [Option<(bool, Value)>; 2],
    on: [bool; 2],
    /// engines.json; None until load() (the tests keep it in memory).
    file: Option<PathBuf>,
    /// The user folder (engine-versions.json, engine-notes-*.json); None until load().
    dir: Option<PathBuf>,
    seen: Seen,
    /// Settings → Auto update: { claude: { autoUpdate }, codex: { autoUpdate } }.
    prefs: Value,
    prefs_ready: bool,
    auto_failed_at: [u64; 2],
    checked_at: u64,
    timer: Option<AbortHandle>,
    retry: [Option<AbortHandle>; 2],
    /// The newest release an automatic install ran for that left the version unchanged.
    noop_latest: [Option<String>; 2],
    /// start() ran: automatic installs are allowed (never in tests or a screenshot run).
    auto_allowed: bool,
}

impl Default for State {
    fn default() -> Self {
        State {
            busy: None,
            logs: [String::new(), String::new()],
            latest: [None, None],
            latest_at: [0, 0],
            errors: [None, None],
            signed: [None, None],
            on: [true, true],
            file: None,
            dir: None,
            seen: Seen::default(),
            prefs: json!({}),
            prefs_ready: false,
            auto_failed_at: [0, 0],
            checked_at: 0,
            timer: None,
            retry: [None, None],
            noop_latest: [None, None],
            auto_allowed: false,
        }
    }
}

/// () => config.json "engines".
pub type ConfigFn = Arc<dyn Fn() -> Value + Send + Sync>;
/// (engine, on): pause that engine's chats for an update, or let them start again.
pub type PauseFn = Arc<dyn Fn(&str, bool) + Send + Sync>;

/// What the app lends the updater: whether an engine has a chat in a turn, and the pause that closes its idle
/// chat processes and keeps new ones from starting while its CLI is replaced (true), then lets them start (false).
pub struct Hooks {
    pub busy: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    pub pause: PauseFn,
}

struct Inner {
    emitter: Emitter,
    st: Mutex<State>,
    http: reqwest::Client,
    get_config: OnceLock<ConfigFn>,
    hooks: OnceLock<Hooks>,
    sources: Mutex<Sources>,
}

#[derive(Clone)]
pub struct Engines {
    inner: Arc<Inner>,
}

async fn run(exe: &Path, args: &[&str], ms: u64) -> Option<(bool, String)> {
    let mut c = dt_core::proc::command(exe);
    c.args(args).env("DEV_TOOL", "1").stdin(std::process::Stdio::null());
    let o = tokio::time::timeout(Duration::from_millis(ms), c.output()).await.ok()?.ok()?;
    let mut text = String::from_utf8_lossy(&o.stdout).to_string();
    text.push_str(&String::from_utf8_lossy(&o.stderr));
    Some((o.status.success(), text))
}

/// One output line as the page shows it: colour codes gone, and of a line redrawn with \r only its last state.
pub fn plain_line(line: &str) -> String {
    static ANSI: OnceLock<regex::Regex> = OnceLock::new();
    let re = ANSI.get_or_init(|| regex::Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07").unwrap());
    let clean = re.replace_all(line, "");
    clean.split('\r').map(str::trim_end).filter(|p| !p.trim().is_empty()).last().unwrap_or("").to_string()
}

/// The last few non-empty lines of an installer's output, for its error.
fn last_lines(text: &str) -> String {
    let lines: Vec<String> = text.lines().map(plain_line).filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(4)..].join("\n")
}

fn idx(engine: &str) -> Option<usize> {
    match engine {
        "claude" => Some(0),
        "codex" => Some(1),
        _ => None,
    }
}

impl Engines {
    pub fn new(emitter: Emitter) -> Self {
        Engines {
            inner: Arc::new(Inner {
                emitter,
                st: Mutex::new(State::default()),
                http: http_client(),
                get_config: OnceLock::new(),
                hooks: OnceLock::new(),
                sources: Mutex::new(Sources::default()),
            }),
        }
    }

    /// () => config.json "engines" ({ claude: { autoUpdate }, codex: { autoUpdate } }).
    pub fn set_config(&self, f: ConfigFn) {
        let _ = self.inner.get_config.set(f);
    }

    pub fn set_hooks(&self, h: Hooks) {
        let _ = self.inner.hooks.set(h);
    }

    /// Test aid: where release notes are read from.
    #[doc(hidden)]
    pub fn set_sources(&self, s: Sources) {
        *self.inner.sources.lock().unwrap() = s;
    }

    /// Reads engines.json and engine-versions.json in `dir` and keeps saving there. Called once at startup,
    /// before any poller starts.
    pub fn load(&self, dir: &Path) {
        let file = dir.join("engines.json");
        let on = parse_switch(&std::fs::read_to_string(&file).unwrap_or_default());
        let seen = Seen::parse(&std::fs::read_to_string(dir.join("engine-versions.json")).unwrap_or_default());
        let mut st = self.inner.st.lock().unwrap();
        st.on = on;
        st.file = Some(file);
        st.dir = Some(dir.to_path_buf());
        st.seen = seen;
    }

    /// Whether this engine is switched on ("claude" / "codex"; any other name is off).
    pub fn on(&self, engine: &str) -> bool {
        idx(engine).is_some_and(|i| self.inner.st.lock().unwrap().on[i])
    }

    /// Switches an engine on or off and saves it. Refuses to switch off the last engine that is on.
    pub fn set_on(&self, engine: &str, on: bool) -> Result<(), String> {
        let i = idx(engine).ok_or(format!("Unknown engine: {engine}"))?;
        let mut st = self.inner.st.lock().unwrap();
        let next = switch_to(st.on, i, on)?;
        if let Some(f) = &st.file {
            let text = serde_json::to_string_pretty(&json!({ "claude": next[0], "codex": next[1] })).unwrap_or_default();
            std::fs::write(f, text).map_err(|e| format!("Could not save the engine switch: {e}"))?;
        }
        st.on = next;
        Ok(())
    }

    /// The newest release of each engine that is on, cached 30 minutes per engine. An engine that is off
    /// gives None and is not looked up.
    async fn latest(&self, force: bool) -> [Option<String>; 2] {
        let want = {
            let st = self.inner.st.lock().unwrap();
            let now = crate::approvals::now_ms();
            let fresh = |i: usize| !force && st.latest[i].is_some() && st.latest_at[i] + 30 * 60 * 1000 > now;
            [st.on[0] && !fresh(0), st.on[1] && !fresh(1)]
        };
        let http = &self.inner.http;
        let claude = async {
            if !want[0] {
                return None;
            }
            let r = http.get(format!("{CLAUDE_RELEASES}/latest")).timeout(Duration::from_secs(15)).send().await.ok()?;
            parse_version(r.text().await.ok()?.trim())
        };
        let codex = async {
            if !want[1] {
                return None;
            }
            let r = http.get(CODEX_DIST_TAGS).timeout(Duration::from_secs(15)).send().await.ok()?;
            let v: Value = r.json().await.ok()?;
            v["latest"].as_str().map(str::to_string)
        };
        let (a, b) = tokio::join!(claude, codex);
        let mut st = self.inner.st.lock().unwrap();
        let now = crate::approvals::now_ms();
        for (i, got) in [a, b].into_iter().enumerate() {
            if want[i] {
                st.latest[i] = got;
                st.latest_at[i] = now;
            }
        }
        [0, 1].map(|i| if st.on[i] { st.latest[i].clone() } else { None })
    }

    async fn one(&self, engine: &str, rt: Option<Runtime>, latest: Option<String>) -> Value {
        let i = idx(engine).unwrap_or(0);
        let (busy, error, log) = {
            let st = self.inner.st.lock().unwrap();
            let busy = st.busy.as_deref() == Some(engine);
            (busy, st.errors[i].clone(), if busy { json!(st.logs[i]) } else { Value::Null })
        };
        let Some(mut rt) = rt else {
            return json!({ "installed": false, "signedIn": false, "latest": latest, "available": false, "busy": busy, "log": log, "error": error });
        };
        if rt.version.is_empty() {
            if let Some((_, t)) = run(&rt.path, &["--version"], PROBE_MS).await {
                rt.version = parse_version(&t).unwrap_or_default();
            }
        }
        let (answer, sign_file) = match engine {
            "claude" => {
                let r = run(&rt.path, &["auth", "status"], PROBE_MS).await;
                (r.map(|(ok, text)| claude_account(&text).unwrap_or((ok, Value::Null))), dirs::claude_dir().join(".credentials.json"))
            }
            _ => {
                let file = codex_home().join("auth.json");
                let r = run(&rt.path, &["login", "status"], PROBE_MS).await;
                let answer = r.map(|(ok, _)| {
                    let acct = if ok { std::fs::read_to_string(&file).ok().and_then(|t| codex_account(&t)) } else { None };
                    (ok, acct.unwrap_or(Value::Null))
                });
                (answer, file)
            }
        };
        let (signed, account) = signed_or_last(answer, &mut self.inner.st.lock().unwrap().signed[i], || sign_file.is_file());
        // The extension's copy is updated by VS Code (the Updates window's extension card), not here.
        let can_update = rt.from != "VS Code extension";
        let available = can_update && latest.as_deref().is_some_and(|l| !rt.version.is_empty() && cmp_version(l, &rt.version) > 0);
        let mut v = json!({
            "installed": true, "path": rt.path.display().to_string(), "version": rt.version, "from": rt.from,
            "signedIn": signed, "account": account, "latest": latest, "available": available, "canUpdate": can_update, "busy": busy, "log": log, "error": error,
        });
        if engine == "codex" {
            let supported = !rt.version.is_empty() && codex_supported(&rt.version);
            let (b, u) = windows_build();
            v["supported"] = json!(supported);
            v["minVersion"] = json!(CODEX_MIN);
            v["sandbox"] = json!(sandbox_mode(b, u));
        }
        v
    }

    /// An engine switched on is probed; one switched off is { enabled: false } and runs nothing.
    async fn entry(&self, engine: &str, latest: Option<String>) -> Value {
        if !self.on(engine) {
            return json!({ "enabled": false, "installed": false, "signedIn": false, "available": false, "busy": false });
        }
        let rt = if engine == "claude" { resolve_claude() } else { resolve_codex() };
        let mut v = self.one(engine, rt, latest).await;
        v["enabled"] = json!(true);
        v
    }

    pub async fn status(&self, force: bool) -> Value {
        let [lc, lx] = self.latest(force).await;
        let (claude, codex) = tokio::join!(self.entry("claude", lc), self.entry("codex", lx));
        let s = json!({ "claude": claude, "codex": codex });
        self.observe(&s);
        self.inner.emitter.emit("changed", s.clone());
        s
    }

    // ───── What's new ────────────────────────────────────────────────────
    /// Records each installed engine's version; a newer one than last seen leaves news and emits 'news'.
    fn observe(&self, s: &Value) {
        let news = {
            let mut st = self.inner.st.lock().unwrap();
            let mut changed = false;
            let mut fresh = false;
            for e in ENGINES {
                let v = s[e]["version"].as_str().unwrap_or("");
                if s[e]["installed"] != json!(true) || v.is_empty() {
                    continue;
                }
                changed |= st.seen.doc["seen"][e].as_str() != Some(v);
                fresh |= st.seen.observe(e, v).is_some();
            }
            if changed {
                Self::save_seen(&st);
            }
            fresh.then(|| Self::news_of(&st))
        };
        if let Some(n) = news {
            self.inner.emitter.emit("news", n);
        }
    }

    fn save_seen(st: &State) {
        if let Some(d) = &st.dir {
            let _ = std::fs::write(d.join("engine-versions.json"), serde_json::to_string_pretty(&st.seen.doc).unwrap_or_default());
        }
    }

    /// The news entries of the engines that are on: { claude?: { from, to, shown }, codex?: … }.
    fn news_of(st: &State) -> Value {
        let mut n = st.seen.news();
        if let Some(o) = n.as_object_mut() {
            for (i, e) in ENGINES.iter().enumerate() {
                if !st.on[i] {
                    o.remove(*e);
                }
            }
        }
        n
    }

    /// engines:newsShown → true for the one window that claims an unshown entry (it pops up there only).
    fn news_shown(&self, engine: &str) -> Value {
        let mut st = self.inner.st.lock().unwrap();
        let claimed = st.seen.mark_shown(engine);
        if claimed {
            Self::save_seen(&st);
        }
        json!(claimed)
    }

    /// engines:notes { engine } → the release notes of the engine's last change here (or of the version it
    /// runs, when it never changed here). The last success is kept on disk per engine.
    async fn notes(&self, engine: &str) -> Value {
        if idx(engine).is_none() {
            return json!({ "ok": false, "error": format!("Unknown engine: {engine}"), "versions": [] });
        }
        let (entry, current, dir) = {
            let st = self.inner.st.lock().unwrap();
            (st.seen.news()[engine].clone(), st.seen.doc["seen"][engine].as_str().map(String::from), st.dir.clone())
        };
        let (from, to) = match (entry["to"].as_str(), current) {
            (Some(t), _) => (entry["from"].as_str().map(String::from), t.to_string()),
            (None, Some(c)) => (None, c),
            (None, None) => {
                let url = engine_news::page_url(engine, "");
                return json!({ "ok": false, "engine": engine, "error": "No version seen yet.", "versions": [], "url": url });
            }
        };
        if let Some(v) = dir.as_deref().and_then(|d| engine_news::cached(d, engine, from.as_deref(), &to)) {
            return v;
        }
        let src = self.inner.sources.lock().unwrap().clone();
        let v = engine_news::fetch(&self.inner.http, &src, engine, from.as_deref(), &to).await;
        // Kept only once the notes name `to`: right after a release the changelog may not list it yet.
        let has_to = v["versions"].as_array().is_some_and(|a| a.iter().any(|x| x["version"].as_str() == Some(to.as_str())));
        if let (Some(d), true) = (dir, v["ok"] == json!(true) && has_to) {
            let _ = std::fs::write(engine_news::cache_file(&d, engine), v.to_string());
        }
        v
    }
    // ─────────────────────────────────────────────────────────

    // ───── Auto update ────────────────────────────────────────────────────
    /// A status, then whatever auto update is due. `force` asks for the newest releases again.
    pub async fn poll(&self, force: bool) -> Value {
        let s = self.status(force).await;
        self.inner.st.lock().unwrap().checked_at = crate::approvals::now_ms();
        self.maybe_auto(&s);
        s
    }

    fn chat_busy(&self, engine: &str) -> bool {
        self.inner.hooks.get().is_some_and(|h| (h.busy)(engine))
    }

    fn pause(&self, engine: &str, on: bool) {
        if let Some(h) = self.inner.hooks.get() {
            (h.pause)(engine, on);
        }
    }

    fn maybe_auto(&self, s: &Value) {
        let config = self.inner.get_config.get().map(|f| f()).unwrap_or(Value::Null);
        for (i, e) in ENGINES.iter().enumerate() {
            let chat_busy = self.chat_busy(e);
            let step = {
                let st = self.inner.st.lock().unwrap();
                let on = auto_on(&config, &st.prefs, e);
                let ready = st.prefs_ready && st.auto_allowed;
                // The installer already ran for this release and left the version as it was: wait for a newer one.
                if st.noop_latest[i].is_some() && s[*e]["latest"].as_str() == st.noop_latest[i].as_deref() {
                    continue;
                }
                auto_step(&s[*e], on, ready, st.auto_failed_at[i], crate::approvals::now_ms(), st.busy.is_some(), chat_busy)
            };
            match step {
                Auto::Skip => {}
                Auto::Wait => self.retry_later(i),
                Auto::Install => {
                    let (me, e) = (self.clone(), e.to_string());
                    tokio::spawn(async move { me.auto_install(&e).await });
                }
            }
        }
    }

    /// Looks again in WAIT_MS (one pending look per engine).
    fn retry_later(&self, i: usize) {
        let mut st = self.inner.st.lock().unwrap();
        if st.retry[i].is_some() {
            return;
        }
        let me = self.clone();
        st.retry[i] = Some(
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(WAIT_MS)).await;
                me.inner.st.lock().unwrap().retry[i] = None;
                me.poll(false).await;
            })
            .abort_handle(),
        );
    }

    /// Installs with the engine's chats paused. A failure waits AUTO_RETRY_MS; an install that leaves the
    /// version unchanged is not tried again until a newer release is out (a release feed ahead of the
    /// installer would otherwise close the engine's idle chats at every check).
    async fn auto_install(&self, engine: &str) {
        let Some(i) = idx(engine) else { return };
        let before = self.inner.st.lock().unwrap().seen.doc["seen"][engine].as_str().map(String::from);
        let r = self.guarded_install(engine).await;
        if r["retry"] == json!(true) {
            self.retry_later(i);
            return;
        }
        let after = r["status"][engine]["version"].as_str().map(String::from);
        let mut st = self.inner.st.lock().unwrap();
        if r["ok"] != json!(true) || after.is_none() {
            st.auto_failed_at[i] = crate::approvals::now_ms();
        } else if after == before {
            st.noop_latest[i] = r["status"][engine]["latest"].as_str().map(String::from);
        }
    }

    /// engines:update and the auto update. The install slot is taken first; then this engine's idle chat
    /// processes close and none start while its CLI is replaced. The pause is lifted before the slot is let
    /// go, so an install queued behind this one never has its own pause lifted. Another install running, or
    /// a chat that entered a turn meanwhile, puts it off ({ ok: false, retry: true }).
    async fn guarded_install(&self, engine: &str) -> Value {
        let i = match self.claim(engine) {
            Ok(i) => i,
            Err(v) => return v,
        };
        self.pause(engine, true);
        if self.chat_busy(engine) {
            self.pause(engine, false);
            self.inner.st.lock().unwrap().busy = None;
            return json!({ "ok": false, "retry": true, "error": "A chat is running. Update once it finishes." });
        }
        self.status(false).await;
        tokio::time::sleep(Duration::from_millis(800)).await; // closed processes let go of the exe
        let res = self.do_install(engine, true).await;
        self.pause(engine, false);
        self.finish(i, &res);
        self.answer(res).await
    }

    /// Settings → Auto update. The first call (the page has read its Settings) runs the first check, so a
    /// switched-off auto update is never overridden by the defaults at launch.
    pub fn set_prefs(&self, p: &Value) {
        let first = {
            let mut st = self.inner.st.lock().unwrap();
            st.prefs = if p.is_object() { p.clone() } else { json!({}) };
            let first = !st.prefs_ready;
            st.prefs_ready = true;
            first
        };
        let me = self.clone();
        tokio::spawn(async move {
            me.poll(first).await;
        });
    }

    /// The 6-hourly check. The first one runs when the page sends its Settings (set_prefs).
    pub fn start(&self) {
        let me = self.clone();
        let t = tokio::spawn(async move {
            let every = Duration::from_millis(POLL_MS);
            let mut iv = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
            loop {
                iv.tick().await;
                let m = me.clone();
                tokio::spawn(async move { m.poll(true).await });
            }
        });
        let mut st = self.inner.st.lock().unwrap();
        st.timer = Some(t.abort_handle());
        st.auto_allowed = true;
    }

    /// Re-checks when the last check is over an hour old (never before the first one: set_prefs runs that).
    pub fn on_focus(&self) {
        let (checked, ready) = {
            let st = self.inner.st.lock().unwrap();
            (st.checked_at, st.prefs_ready)
        };
        if ready && checked > 0 && crate::approvals::now_ms().saturating_sub(checked) > FOCUS_RECHECK_MS {
            let me = self.clone();
            tokio::spawn(async move { me.poll(true).await });
        }
    }

    pub fn stop(&self) {
        let mut st = self.inner.st.lock().unwrap();
        if let Some(t) = st.timer.take() {
            t.abort();
        }
        for r in st.retry.iter_mut() {
            if let Some(t) = r.take() {
                t.abort();
            }
        }
    }
    // ─────────────────────────────────────────────────────────

    fn progress(&self, engine: &str, text: &str) {
        if let Some(i) = idx(engine) {
            let mut st = self.inner.st.lock().unwrap();
            let log = &mut st.logs[i];
            log.push_str(text);
            log.push('\n');
            let n = log.chars().count();
            if n > LOG_CHARS {
                *log = log.chars().skip(n - LOG_CHARS).collect();
            }
        }
        self.inner.emitter.emit("progress", json!({ "engine": engine, "text": text }));
    }

    /// Runs an installer or `claude update` and sends each line it prints to the page as it comes. Ok holds
    /// (exit success, all output); Err(Some) is a start failure, Err(None) a run past `ms` (its tree is stopped).
    async fn run_live(&self, engine: &str, mut c: tokio::process::Command, ms: u64) -> Result<(bool, String), Option<String>> {
        use tokio::io::{AsyncBufReadExt, AsyncRead, BufReader};
        c.stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        let mut child = c.spawn().map_err(|e| Some(e.to_string()))?;
        let pid = child.id();
        let all = Arc::new(Mutex::new(String::new()));
        let pipes: [Option<Box<dyn AsyncRead + Unpin + Send>>; 2] =
            [child.stdout.take().map(|p| Box::new(p) as _), child.stderr.take().map(|p| Box::new(p) as _)];
        let mut readers = vec![];
        for pipe in pipes.into_iter().flatten() {
            let (me, engine, all) = (self.clone(), engine.to_string(), all.clone());
            readers.push(tokio::spawn(async move {
                let mut lines = BufReader::new(pipe).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    all.lock().unwrap().push_str(&format!("{line}\n"));
                    let shown = plain_line(&line);
                    if !shown.is_empty() {
                        me.progress(&engine, &shown);
                    }
                }
            }));
        }
        let status = match tokio::time::timeout(Duration::from_millis(ms), child.wait()).await {
            Err(_) => {
                if let Some(p) = pid {
                    dt_core::proc::kill_tree(p);
                }
                return Err(None);
            }
            Ok(Err(e)) => return Err(Some(e.to_string())),
            Ok(Ok(s)) => s,
        };
        for r in readers {
            let _ = r.await; // the pipes drain after the exit
        }
        let text = all.lock().unwrap().clone();
        Ok((status.success(), text))
    }

    fn temp_dir(tag: &str) -> Result<PathBuf, String> {
        let d = std::env::temp_dir().join(format!("dt-{tag}-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&d).map_err(|e| format!("Could not create a download folder: {e}"))?;
        Ok(d)
    }

    async fn download(&self, url: &str, to: &Path) -> Result<Vec<u8>, String> {
        // No limit on the whole: claude.exe is over 300 MB, more than 10 minutes on a slow line.
        let idle = Duration::from_secs(60);
        let stalled = |_| "The download stalled.".to_string();
        let mut r = tokio::time::timeout(idle, self.inner.http.get(url).send()).await.map_err(stalled)?.map_err(|e| format!("Download failed: {e}"))?;
        if !r.status().is_success() {
            return Err(format!("Download failed: HTTP {} for {url}", r.status().as_u16()));
        }
        let total = r.content_length().unwrap_or(0) as usize;
        let (mut bytes, mut tenths) = (Vec::new(), 0);
        while let Some(chunk) = tokio::time::timeout(idle, r.chunk()).await.map_err(stalled)?.map_err(|e| format!("Download failed: {e}"))? {
            bytes.extend_from_slice(&chunk);
            if total > 10_000_000 && bytes.len() * 10 / total > tenths {
                tenths = bytes.len() * 10 / total;
                self.inner.emitter.emit("download", json!({ "text": format!("{}% of {} MB", tenths * 10, total / 1_000_000) }));
            }
        }
        std::fs::write(to, &bytes).map_err(|e| format!("Could not save the download: {e}"))?;
        Ok(bytes)
    }

    async fn install_claude(&self) -> Result<(), String> {
        let http = &self.inner.http;
        self.progress("claude", "Finding the newest Claude Code.");
        let v = http.get(format!("{CLAUDE_RELEASES}/latest")).send().await.map_err(|e| e.to_string())?.text().await.map_err(|e| e.to_string())?;
        let version = parse_version(v.trim()).ok_or("downloads.claude.ai gave no version. It may be unreachable or not available in your region.")?;
        let platform = if std::env::var("PROCESSOR_ARCHITECTURE").as_deref() == Ok("ARM64") { "win32-arm64" } else { "win32-x64" };
        let manifest: Value = http.get(format!("{CLAUDE_RELEASES}/{version}/manifest.json")).send().await.map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
        let want = manifest["platforms"][platform]["checksum"].as_str().ok_or(format!("The Claude Code {version} manifest has no {platform} build."))?.to_lowercase();
        let dir = Self::temp_dir("claude-install")?;
        let exe = dir.join("claude.exe");
        self.progress("claude", &format!("Downloading Claude Code {version}."));
        let res = async {
            let bytes = self.download(&format!("{CLAUDE_RELEASES}/{version}/{platform}/claude.exe"), &exe).await?;
            if format!("{:x}", sha2::Sha256::digest(&bytes)) != want {
                return Err("The download did not match its checksum, so it was not run.".to_string());
            }
            if !signed_by(&installer_signature(exe.clone()).await, "Anthropic, PBC") {
                return Err("The download is not signed by Anthropic, so it was not run.".to_string());
            }
            self.progress("claude", "Installing.");
            let mut c = dt_core::proc::command(&exe);
            c.args(["install", "latest"]).env("DEV_TOOL", "1").stdin(std::process::Stdio::null());
            match self.run_live("claude", c, INSTALL_MS).await {
                Ok((true, _)) => Ok(()),
                Ok((false, t)) => Err(format!("Claude Code did not install: {}", last_lines(&t))),
                Err(Some(e)) => Err(format!("Claude Code's installer could not start: {e}")),
                Err(None) => Err("Claude Code's installer did not finish in 10 minutes.".into()),
            }
        }
        .await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let _ = std::fs::remove_dir_all(&dir);
        res
    }

    async fn install_codex(&self) -> Result<(), String> {
        let dir = Self::temp_dir("codex-install")?;
        let script = dir.join("install.ps1");
        self.progress("codex", "Downloading the Codex installer.");
        let res = async {
            self.download(CODEX_INSTALL, &script).await?;
            if !signed_by(&installer_signature(script.clone()).await, "OpenAI OpCo, LLC") {
                return Err("The Codex installer is not signed by OpenAI, so it was not run.".to_string());
            }
            self.progress("codex", "Installing.");
            let mut c = dt_core::proc::command("powershell");
            c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]).arg(&script).env("CODEX_NON_INTERACTIVE", "1").env("PATH", system_first_path()).stdin(std::process::Stdio::null());
            match self.run_live("codex", c, INSTALL_MS).await {
                Ok((true, _)) => Ok(()),
                Ok((false, t)) => Err(format!("Codex did not install: {}", last_lines(&t))),
                Err(Some(e)) => Err(format!("The Codex installer could not start: {e}")),
                Err(None) => Err("The Codex installer did not finish in 10 minutes.".into()),
            }
        }
        .await;
        let _ = std::fs::remove_dir_all(&dir);
        res
    }

    /// install and update share one path: Claude's `update` subcommand for an installed CLI, else a fresh
    /// install; Codex's installer is also its updater.
    async fn install(&self, engine: &str, update: bool) -> Value {
        let i = match self.claim(engine) {
            Ok(i) => i,
            Err(v) => return v,
        };
        self.status(false).await;
        let res = self.do_install(engine, update).await;
        self.finish(i, &res);
        self.answer(res).await
    }

    /// Takes the one install slot for `engine`, or gives the answer for when another install holds it.
    fn claim(&self, engine: &str) -> Result<usize, Value> {
        let Some(i) = idx(engine) else { return Err(json!({ "ok": false, "error": format!("Unknown engine: {engine}") })) };
        let mut st = self.inner.st.lock().unwrap();
        if st.busy.is_some() {
            return Err(json!({ "ok": false, "retry": true, "error": "Another install is running. Let it finish first." }));
        }
        st.busy = Some(engine.into());
        st.errors[i] = None;
        st.logs[i].clear();
        Ok(i)
    }

    /// Lets the install slot go and keeps the result's error for the status.
    fn finish(&self, i: usize, res: &Result<(), String>) {
        let mut st = self.inner.st.lock().unwrap();
        st.busy = None;
        st.errors[i] = res.clone().err();
    }

    async fn answer(&self, res: Result<(), String>) -> Value {
        let s = self.status(true).await;
        match res {
            Ok(()) => json!({ "ok": true, "status": s }),
            Err(e) => json!({ "ok": false, "error": e, "status": s }),
        }
    }

    async fn do_install(&self, engine: &str, update: bool) -> Result<(), String> {
        match (engine, update) {
            ("claude", true) => match resolve_claude().filter(|r| r.from != "VS Code extension") {
                Some(rt) => {
                    self.progress("claude", "Running claude update.");
                    let mut c = dt_core::proc::command(&rt.path);
                    c.args(["update"]).env("DEV_TOOL", "1").stdin(std::process::Stdio::null());
                    match self.run_live("claude", c, INSTALL_MS).await {
                        Ok((true, _)) => Ok(()),
                        Ok((false, t)) => Err(format!("Claude Code did not update: {}", last_lines(&t))),
                        Err(Some(e)) => Err(format!("claude update could not start: {e}")),
                        Err(None) => Err("claude update did not finish in 10 minutes.".into()),
                    }
                }
                None => self.install_claude().await,
            },
            ("claude", false) => self.install_claude().await,
            _ => self.install_codex().await,
        }
    }

    /// The command line the page runs in a terminal tab: the CLI's own login, by absolute path.
    fn login(&self, engine: &str) -> Value {
        let rt = match engine {
            "claude" => resolve_claude(),
            "codex" => resolve_codex(),
            _ => return json!({ "ok": false, "error": format!("Unknown engine: {engine}") }),
        };
        let Some(rt) = rt else { return json!({ "ok": false, "error": "Install it first." }) };
        let args = if engine == "claude" { "auth login" } else { "login" };
        let path = rt.path.display().to_string().replace('\'', "''");
        json!({ "ok": true, "command": format!("& '{path}' {args}") })
    }

    /// The CLI's own logout, run quietly. The page asks first; the app closes that engine's chats after.
    async fn logout(&self, engine: &str) -> Value {
        let (rt, args): (Option<Runtime>, &[&str]) = match engine {
            "claude" => (resolve_claude(), &["auth", "logout"]),
            "codex" => (resolve_codex(), &["logout"]),
            _ => return json!({ "ok": false, "error": format!("Unknown engine: {engine}") }),
        };
        let Some(rt) = rt else { return json!({ "ok": false, "error": "It is not installed." }) };
        let res = match run(&rt.path, args, PROBE_MS).await {
            Some((true, _)) => Ok(()),
            Some((false, t)) => Err(format!("Sign out failed: {}", t.trim())),
            None => Err("Sign out did not finish in 20 seconds.".to_string()),
        };
        if let Some(i) = idx(engine) {
            let mut st = self.inner.st.lock().unwrap();
            st.errors[i] = res.clone().err();
            if res.is_ok() {
                st.signed[i] = Some((false, Value::Null)); // signed out, even if the next check gets no answer
            }
        }
        let s = self.status(false).await;
        match res {
            Ok(()) => json!({ "ok": true, "status": s }),
            Err(e) => json!({ "ok": false, "error": e, "status": s }),
        }
    }

    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> CallResult {
        let engine = args.first().and_then(|a| a.get("engine").and_then(Value::as_str).or(a.as_str())).unwrap_or("");
        Ok(match name {
            "engines:status" => self.status(args.first().and_then(|a| a.get("force")).and_then(Value::as_bool).unwrap_or(false)).await,
            "engines:install" => self.install(engine, false).await,
            "engines:update" => self.guarded_install(engine).await,
            "engines:login" => self.login(engine),
            "engines:prefs" => {
                self.set_prefs(args.first().unwrap_or(&Value::Null));
                json!(true)
            }
            "engines:news" => Self::news_of(&self.inner.st.lock().unwrap()),
            "engines:newsShown" => self.news_shown(engine),
            "engines:notes" => self.notes(engine).await,
            "engines:logout" => self.logout(engine).await,
            _ => return Err(format!("No handler registered for '{name}'")),
        })
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_line_drops_colour_codes_and_redrawn_states() {
        assert_eq!(plain_line("\x1b[32mSuccessfully updated\x1b[0m from 2.1.1 to 2.1.2"), "Successfully updated from 2.1.1 to 2.1.2");
        assert_eq!(plain_line("Downloading 10%\rDownloading 55%\r"), "Downloading 55%");
        assert_eq!(plain_line("   "), "");
        assert_eq!(last_lines("a\n\nb\nc\nd\ne\n"), "b\nc\nd\ne");
    }

    #[test]
    fn a_sign_in_check_with_no_answer_keeps_the_last_one() {
        let acct = json!({ "email": "a@b.c", "plan": "Max" });
        let mut last = None;
        assert_eq!(signed_or_last(None, &mut last, || true), (true, Value::Null), "no answer yet: the sign-in file decides");
        assert_eq!(signed_or_last(None, &mut last, || false), (false, Value::Null));
        assert_eq!(last, None, "a guess is not kept as an answer");
        assert_eq!(signed_or_last(Some((true, acct.clone())), &mut last, || false), (true, acct.clone()));
        assert_eq!(signed_or_last(None, &mut last, || false), (true, acct), "timed out: still signed in");
        assert_eq!(signed_or_last(Some((false, Value::Null)), &mut last, || true), (false, Value::Null), "a real sign-out shows");
        assert_eq!(signed_or_last(None, &mut last, || true), (false, Value::Null));
    }

    #[tokio::test]
    async fn a_claude_that_does_not_answer_still_shows_signed_in() {
        let e = Engines::new(dt_core::Recorder::new());
        let silent = || Some(Runtime { path: PathBuf::from(r"C:\no\such\claude.exe"), version: "2.1.0".into(), from: "Claude CLI".into() });
        e.inner.st.lock().unwrap().signed[0] = Some((true, json!({ "email": "a@b.c", "plan": "Max" })));
        let v = e.one("claude", silent(), None).await;
        assert_eq!((v["signedIn"].clone(), v["account"]["email"].clone()), (json!(true), json!("a@b.c")));
    }

    #[tokio::test]
    async fn the_status_carries_an_installs_output_only_while_it_runs() {
        let e = Engines::new(dt_core::Recorder::new());
        e.claim("codex").unwrap();
        e.progress("codex", "Downloading the Codex installer.");
        e.progress("codex", "Installing.");
        let v = e.one("codex", None, None).await;
        assert_eq!((v["busy"].clone(), v["log"].clone()), (json!(true), json!("Downloading the Codex installer.\nInstalling.\n")));
        assert_eq!(e.one("claude", None, None).await["log"], Value::Null, "only the engine installing");
        e.finish(1, &Ok(()));
        assert_eq!(e.one("codex", None, None).await["log"], Value::Null);
        e.claim("codex").unwrap();
        assert_eq!(e.one("codex", None, None).await["log"], json!(""), "a new install starts with an empty log");
    }

    #[test]
    fn codex_lookup_prefers_its_install_folder_then_standalone_then_path() {
        let home = tempfile::tempdir().unwrap();
        let lad = tempfile::tempdir().unwrap();
        let exe = if cfg!(windows) { "codex.exe" } else { "codex" };
        let path = || Some(PathBuf::from(r"C:\p\codex.exe"));
        assert_eq!(resolve_codex_in(home.path(), Some(lad.path()), path).unwrap().from, "PATH");
        assert!(resolve_codex_in(home.path(), Some(lad.path()), || None).is_none());
        let sa = home.path().join(".codex").join("packages").join("standalone").join("current").join("bin");
        std::fs::create_dir_all(&sa).unwrap();
        std::fs::write(sa.join(exe), "").unwrap();
        assert_eq!(resolve_codex_in(home.path(), Some(lad.path()), path).unwrap().path, sa.join(exe));
        let own = lad.path().join("Programs").join("OpenAI").join("Codex").join("bin");
        std::fs::create_dir_all(&own).unwrap();
        std::fs::write(own.join(exe), "").unwrap();
        assert_eq!(resolve_codex_in(home.path(), Some(lad.path()), path).unwrap().path, own.join(exe));
        // The desktop app's hashed folder is never picked.
        let app = lad.path().join("OpenAI").join("Codex").join("bin").join("5449c1f0f26f1f98");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(app.join(exe), "").unwrap();
        assert_ne!(resolve_codex_in(home.path(), Some(lad.path()), || None).unwrap().path, app.join(exe));
    }

    #[test]
    fn auto_update_installs_only_when_due_and_waits_for_busy_chats() {
        let due = json!({ "enabled": true, "installed": true, "available": true, "busy": false });
        let now = 10 * AUTO_RETRY_MS;
        assert_eq!(auto_step(&due, true, true, 0, now, false, false), Auto::Install);
        // Settings not read yet, or switched off: never.
        assert_eq!(auto_step(&due, true, false, 0, now, false, false), Auto::Skip);
        assert_eq!(auto_step(&due, false, true, 0, now, false, false), Auto::Skip);
        // A chat in a turn, or another install: look again soon.
        assert_eq!(auto_step(&due, true, true, 0, now, false, true), Auto::Wait);
        assert_eq!(auto_step(&due, true, true, 0, now, true, false), Auto::Wait);
        // A failure an hour ago or less waits; older lets it try again.
        assert_eq!(auto_step(&due, true, true, now - 60_000, now, false, false), Auto::Skip);
        assert_eq!(auto_step(&due, true, true, now - AUTO_RETRY_MS - 1, now, false, false), Auto::Install);
        for k in ["enabled", "installed", "available"] {
            let mut e = due.clone();
            e[k] = json!(false);
            assert_eq!(auto_step(&e, true, true, 0, now, false, false), Auto::Skip, "{k}");
        }
        let mut e = due.clone();
        e["busy"] = json!(true);
        assert_eq!(auto_step(&e, true, true, 0, now, false, false), Auto::Skip);
    }

    #[test]
    fn auto_update_defaults_on_and_settings_win_over_config() {
        assert!(auto_on(&Value::Null, &json!({}), "claude"));
        assert!(!auto_on(&json!({ "codex": { "autoUpdate": false } }), &json!({}), "codex"));
        assert!(auto_on(&json!({ "codex": { "autoUpdate": false } }), &json!({ "codex": { "autoUpdate": true } }), "codex"));
        assert!(!auto_on(&json!({}), &json!({ "claude": { "autoUpdate": false } }), "claude"));
    }

    #[tokio::test]
    async fn a_newer_version_leaves_news_once_and_shown_sticks_across_loads() {
        let d = tempfile::tempdir().unwrap();
        let rec = dt_core::Recorder::new();
        let e = Engines::new(rec.clone());
        e.load(d.path());
        let st = |v: &str| json!({ "claude": { "installed": true, "version": v }, "codex": { "installed": false } });
        e.observe(&st("2.1.310"));
        assert!(rec.named("news").is_empty());
        e.observe(&st("2.1.330"));
        assert_eq!(rec.named("news").len(), 1);
        e.observe(&st("2.1.330"));
        assert_eq!(rec.named("news").len(), 1);
        let n = Engines::news_of(&e.inner.st.lock().unwrap());
        assert_eq!(n["claude"], json!({ "from": "2.1.310", "to": "2.1.330", "shown": false }));
        e.news_shown("claude");
        let again = Engines::new(dt_core::Recorder::new());
        again.load(d.path());
        assert_eq!(Engines::news_of(&again.inner.st.lock().unwrap())["claude"]["shown"], true);
        // An engine switched off hides its news.
        again.inner.st.lock().unwrap().on = [false, true];
        assert!(Engines::news_of(&again.inner.st.lock().unwrap()).get("claude").is_none());
    }

    type Calls = Arc<Mutex<Vec<(String, bool)>>>;

    /// Engines whose hooks record every pause call and report `busy` as the chats' state.
    fn hooked(busy: bool) -> (Engines, Calls) {
        let e = Engines::new(dt_core::Recorder::new());
        let calls: Calls = Arc::new(Mutex::new(vec![]));
        let c = calls.clone();
        e.set_hooks(Hooks { busy: Arc::new(move |_: &str| busy), pause: Arc::new(move |k: &str, on: bool| c.lock().unwrap().push((k.into(), on))) });
        (e, calls)
    }

    #[tokio::test]
    async fn an_update_behind_another_install_never_touches_the_pause() {
        let (e, calls) = hooked(false);
        e.inner.st.lock().unwrap().busy = Some("claude".into());
        let r = e.guarded_install("codex").await;
        assert_eq!(r["retry"], true, "{r}");
        assert!(calls.lock().unwrap().is_empty(), "the running install keeps its pause");
        assert_eq!(e.inner.st.lock().unwrap().busy.as_deref(), Some("claude"), "and its slot");
    }

    #[tokio::test]
    async fn a_chat_in_a_turn_puts_the_update_off_and_lets_the_slot_go() {
        let (e, calls) = hooked(true);
        let r = e.guarded_install("claude").await;
        assert_eq!(r["retry"], true, "{r}");
        assert_eq!(*calls.lock().unwrap(), [("claude".to_string(), true), ("claude".to_string(), false)]);
        assert!(e.inner.st.lock().unwrap().busy.is_none());
    }

    #[tokio::test]
    async fn notes_are_cached_only_once_they_name_the_new_version() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let log = Arc::new(Mutex::new(String::from("## 2.1.320\n\n- old\n")));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let served = log.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let body = served.lock().unwrap().clone();
                let mut buf = vec![0u8; 8192];
                let _ = s.read(&mut buf).await;
                let r = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = s.write_all(r.as_bytes()).await;
            }
        });
        let d = tempfile::tempdir().unwrap();
        let e = Engines::new(dt_core::Recorder::new());
        e.load(d.path());
        e.set_sources(Sources { claude_raw: format!("http://127.0.0.1:{port}/c"), codex_api: String::new() });
        let st = |v: &str| json!({ "claude": { "installed": true, "version": v }, "codex": {} });
        e.observe(&st("2.1.320"));
        e.observe(&st("2.1.330"));
        let v = e.notes("claude").await;
        assert_eq!((v["ok"].clone(), v["versions"].as_array().unwrap().len()), (json!(true), 0));
        assert!(!engine_news::cache_file(d.path(), "claude").exists(), "not published yet: asked again next time");
        *log.lock().unwrap() = "## 2.1.330\n\n- new\n\n## 2.1.320\n\n- old\n".into();
        let v = e.notes("claude").await;
        assert_eq!(v["versions"][0]["version"], "2.1.330");
        assert!(engine_news::cache_file(d.path(), "claude").exists());
    }

    #[test]
    fn the_switch_file_defaults_to_both_on_and_never_both_off() {
        assert_eq!(parse_switch(""), [true, true]);
        assert_eq!(parse_switch("{ broken"), [true, true]);
        assert_eq!(parse_switch(r#"{ "codex": false }"#), [true, false]);
        assert_eq!(parse_switch(r#"{ "claude": false, "codex": true }"#), [false, true]);
        assert_eq!(parse_switch(r#"{ "claude": false, "codex": false }"#), [true, true]);
        assert_eq!(switch_to([true, true], 1, false), Ok([true, false]));
        assert_eq!(switch_to([true, false], 1, true), Ok([true, true]));
        assert!(switch_to([true, false], 0, false).is_err(), "the last engine on stays on");
    }

    #[tokio::test]
    async fn a_switched_off_engine_is_saved_and_not_probed() {
        let dir = tempfile::tempdir().unwrap();
        let e = Engines::new(dt_core::Recorder::new());
        e.load(dir.path());
        assert!(e.on("claude") && e.on("codex"));
        e.set_on("codex", false).unwrap();
        assert_eq!(e.set_on("claude", false), Err("One engine must stay on.".to_string()));
        assert!(e.on("claude") && !e.on("codex"));
        assert_eq!(parse_switch(&std::fs::read_to_string(dir.path().join("engines.json")).unwrap()), [true, false]);
        let again = Engines::new(dt_core::Recorder::new());
        again.load(dir.path());
        assert!(!again.on("codex"), "the switch survives a restart");
        // Codex off: its entry runs nothing (no binary lookup, no version check).
        let x = e.entry("codex", Some("9.9.9".into())).await;
        assert_eq!(x, json!({ "enabled": false, "installed": false, "signedIn": false, "available": false, "busy": false }));
        // An engine that is off is not looked up: with both forced off, latest() asks nothing and gives None.
        e.inner.st.lock().unwrap().on = [false, false];
        assert_eq!(e.latest(true).await, [None, None]);
        assert_eq!(e.inner.st.lock().unwrap().latest_at, [0, 0]);
    }

    #[test]
    fn versions_parse_and_gate() {
        assert_eq!(parse_version("2.1.310 (Claude Code)").as_deref(), Some("2.1.310"));
        assert_eq!(parse_version("codex-cli 0.167.0-alpha.3.2").as_deref(), Some("0.167.0-alpha.3.2"));
        assert_eq!(parse_version("<html>"), None);
        assert!(codex_supported("0.170.0"));
        assert!(codex_supported("0.171.2"));
        assert!(codex_supported("1.0.0"));
        assert!(!codex_supported("0.147.0"));
        assert!(!codex_supported("0.167.0-alpha.3.2"));
        assert!(!codex_supported("0.170.0-alpha.1"));
        assert!(!codex_supported(""));
    }

    #[test]
    fn sandbox_follows_the_windows_build() {
        assert_eq!(sandbox_mode(26200, 9278), "native");
        assert_eq!(sandbox_mode(26200, 9300), "native");
        assert_eq!(sandbox_mode(26100, 9278), "native");
        assert_eq!(sandbox_mode(26300, 1), "native");
        assert_eq!(sandbox_mode(26200, 9277), "legacy");
        assert_eq!(sandbox_mode(26100, 100), "legacy");
        assert_eq!(sandbox_mode(22631, 9999), "legacy");
        assert_eq!(sandbox_mode(0, 0), "legacy");
    }

    #[test]
    fn signatures_must_be_valid_and_name_the_publisher() {
        let ant = r#"Valid|CN="Anthropic, PBC", O="Anthropic, PBC", L=San Francisco, C=US"#;
        let oai = r#"Valid|CN="OpenAI OpCo, LLC", O="OpenAI OpCo, LLC", L=San Francisco"#;
        assert!(signed_by(ant, "Anthropic, PBC"));
        assert!(signed_by(oai, "OpenAI OpCo, LLC"));
        assert!(!signed_by(oai, "Anthropic, PBC"));
        assert!(!signed_by("NotSigned|", "Anthropic, PBC"));
        assert!(!signed_by(&ant.replace("Valid", "HashMismatch"), "Anthropic, PBC"));
        assert!(!signed_by(r#"Valid|CN="Anthropic, PBC Evil", O="Evil", L=X"#, "Anthropic, PBC"));
    }

    #[test]
    fn claude_account_reads_auth_status_json() {
        let on = r#"{ "loggedIn": true, "authMethod": "claude.ai", "email": "a@b.com", "subscriptionType": "max" }"#;
        assert_eq!(claude_account(on), Some((true, json!({ "email": "a@b.com", "plan": "Max" }))));
        assert_eq!(claude_account(r#"{ "loggedIn": false }"#), Some((false, Value::Null)));
        let key = r#"{ "loggedIn": true, "authMethod": "api_key", "email": null }"#;
        assert_eq!(claude_account(key), Some((true, json!({ "email": null, "plan": "API key" }))));
        assert_eq!(claude_account("Not logged in"), None);
        assert_eq!(claude_account("{ broken"), None);
    }

    #[test]
    fn codex_account_reads_only_id_token_claims() {
        use base64::Engine as _;
        let b64 = |v: Value| base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(v.to_string());
        let claims = json!({ "email": "x@y.com", "https://api.openai.com/auth": { "chatgpt_plan_type": "plus" } });
        let tok = format!("{}.{}.sig", b64(json!({ "alg": "RS256" })), b64(claims));
        let auth = json!({ "auth_mode": "chatgpt", "OPENAI_API_KEY": null, "tokens": { "id_token": tok, "access_token": "SECRET", "refresh_token": "SECRET" } });
        let a = codex_account(&auth.to_string()).unwrap();
        assert_eq!(a, json!({ "email": "x@y.com", "plan": "Plus" }));
        assert!(!a.to_string().contains("SECRET"));
        assert_eq!(codex_account(&json!({ "auth_mode": "apikey", "OPENAI_API_KEY": "sk-1" }).to_string()), Some(json!({ "email": null, "plan": "API key" })));
        assert_eq!(codex_account(&json!({ "auth_mode": "chatgpt", "tokens": {} }).to_string()), None);
        assert_eq!(codex_account(&json!({ "tokens": { "id_token": "not-a-jwt" } }).to_string()), None);
        assert_eq!(codex_account("garbage"), None);
    }
}

#[cfg(test)]
mod live {
    /// Real CLIs on this PC: cargo test -p dt-claude --lib engines::live -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn status_of_this_pc() {
        let e = super::Engines::new(dt_core::Recorder::new());
        println!("{}", serde_json::to_string_pretty(&e.status(true).await).unwrap());
    }

    /// Runs the real Codex installer (signed script): cargo test -p dt-claude --lib engines::live::update_codex -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn update_codex() {
        let e = super::Engines::new(dt_core::Recorder::new());
        let r = e.call("engines:update", &[serde_json::json!({ "engine": "codex" })], "").await.unwrap();
        println!("{}", serde_json::to_string_pretty(&r).unwrap());
        assert_eq!(r["ok"], true);
    }
}
