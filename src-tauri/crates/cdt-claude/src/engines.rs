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
//! Events: 'changed' (the status), 'progress' ({ engine, text }).
use crate::claude::{cmp_version, resolve_claude, Runtime};
use crate::vscode::{http_client, installer_signature};
use cdt_core::{dirs, CallResult, Emitter};
use serde_json::{json, Value};
use sha2::Digest;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const CLAUDE_RELEASES: &str = "https://downloads.claude.ai/claude-code-releases";
const CODEX_INSTALL: &str = "https://chatgpt.com/codex/install.ps1";
const CODEX_DIST_TAGS: &str = "https://registry.npmjs.org/-/package/@openai/codex/dist-tags";
/// The oldest Codex whose app-server protocol the app speaks.
pub const CODEX_MIN: &str = "0.170.0";
/// Windows builds whose native sandbox Codex runs by default (older ones use the legacy sandbox).
const SANDBOX_MIN: [(u32, u32); 2] = [(26100, 9278), (26200, 9278)];
const PROBE_MS: u64 = 20_000;
const INSTALL_MS: u64 = 10 * 60 * 1000;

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
    let out = cdt_core::proc::std_command(if cfg!(windows) { "where" } else { "which" }).arg("codex").output().ok()?;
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
        let out = cdt_core::proc::std_command("reg").args(["query", r"HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion"]).output();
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
    latest: [Option<String>; 2],
    latest_at: [u64; 2],
    errors: [Option<String>; 2],
    on: [bool; 2],
    /// engines.json; None until load() (the tests keep it in memory).
    file: Option<PathBuf>,
}

impl Default for State {
    fn default() -> Self {
        State { busy: None, latest: [None, None], latest_at: [0, 0], errors: [None, None], on: [true, true], file: None }
    }
}

struct Inner {
    emitter: Emitter,
    st: Mutex<State>,
    http: reqwest::Client,
}

#[derive(Clone)]
pub struct Engines {
    inner: Arc<Inner>,
}

async fn run(exe: &Path, args: &[&str], ms: u64) -> Option<(bool, String)> {
    let mut c = cdt_core::proc::command(exe);
    c.args(args).env("CLAUDE_DEV_TOOL", "1").stdin(std::process::Stdio::null());
    let o = tokio::time::timeout(Duration::from_millis(ms), c.output()).await.ok()?.ok()?;
    let mut text = String::from_utf8_lossy(&o.stdout).to_string();
    text.push_str(&String::from_utf8_lossy(&o.stderr));
    Some((o.status.success(), text))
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
        Engines { inner: Arc::new(Inner { emitter, st: Mutex::new(State::default()), http: http_client() }) }
    }

    /// Reads engines.json in `dir` and keeps saving there. Called once at startup, before any poller starts.
    pub fn load(&self, dir: &Path) {
        let file = dir.join("engines.json");
        let on = parse_switch(&std::fs::read_to_string(&file).unwrap_or_default());
        let mut st = self.inner.st.lock().unwrap();
        st.on = on;
        st.file = Some(file);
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
        let (busy, error) = {
            let st = self.inner.st.lock().unwrap();
            (st.busy.as_deref() == Some(engine), st.errors[i].clone())
        };
        let Some(mut rt) = rt else {
            return json!({ "installed": false, "signedIn": false, "latest": latest, "available": false, "busy": busy, "error": error });
        };
        if rt.version.is_empty() {
            if let Some((_, t)) = run(&rt.path, &["--version"], PROBE_MS).await {
                rt.version = parse_version(&t).unwrap_or_default();
            }
        }
        let (signed, account) = match engine {
            "claude" => match run(&rt.path, &["auth", "status"], PROBE_MS).await {
                Some((ok, text)) => claude_account(&text).unwrap_or((ok, Value::Null)),
                None => (false, Value::Null),
            },
            _ => {
                let ok = run(&rt.path, &["login", "status"], PROBE_MS).await.is_some_and(|(ok, _)| ok);
                let acct = if ok { std::fs::read_to_string(codex_home().join("auth.json")).ok().and_then(|t| codex_account(&t)) } else { None };
                (ok, acct.unwrap_or(Value::Null))
            }
        };
        // The extension's copy is updated by VS Code (the Updates window's extension card), not here.
        let can_update = rt.from != "VS Code extension";
        let available = can_update && latest.as_deref().is_some_and(|l| !rt.version.is_empty() && cmp_version(l, &rt.version) > 0);
        let mut v = json!({
            "installed": true, "path": rt.path.display().to_string(), "version": rt.version, "from": rt.from,
            "signedIn": signed, "account": account, "latest": latest, "available": available, "canUpdate": can_update, "busy": busy, "error": error,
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
        self.inner.emitter.emit("changed", s.clone());
        s
    }

    fn progress(&self, engine: &str, text: &str) {
        self.inner.emitter.emit("progress", json!({ "engine": engine, "text": text }));
    }

    fn temp_dir(tag: &str) -> Result<PathBuf, String> {
        let d = std::env::temp_dir().join(format!("cdt-{tag}-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&d).map_err(|e| format!("Could not create a download folder: {e}"))?;
        Ok(d)
    }

    async fn download(&self, url: &str, to: &Path) -> Result<Vec<u8>, String> {
        let r = self.inner.http.get(url).timeout(Duration::from_secs(600)).send().await.map_err(|e| format!("Download failed: {e}"))?;
        if !r.status().is_success() {
            return Err(format!("Download failed: HTTP {} for {url}", r.status().as_u16()));
        }
        let bytes = r.bytes().await.map_err(|e| format!("Download failed: {e}"))?.to_vec();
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
            match run(&exe, &["install", "latest"], INSTALL_MS).await {
                Some((true, _)) => Ok(()),
                Some((false, t)) => Err(format!("Claude Code did not install: {}", t.trim())),
                None => Err("Claude Code's installer did not finish in 10 minutes.".into()),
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
            let mut c = cdt_core::proc::command("powershell");
            c.args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"]).arg(&script).env("CODEX_NON_INTERACTIVE", "1").env("PATH", system_first_path()).stdin(std::process::Stdio::null());
            match tokio::time::timeout(Duration::from_millis(INSTALL_MS), c.output()).await {
                Ok(Ok(o)) if o.status.success() => Ok(()),
                Ok(Ok(o)) => Err(format!("Codex did not install: {}", String::from_utf8_lossy(&o.stderr).trim())),
                Ok(Err(e)) => Err(format!("The Codex installer could not start: {e}")),
                Err(_) => Err("The Codex installer did not finish in 10 minutes.".into()),
            }
        }
        .await;
        let _ = std::fs::remove_dir_all(&dir);
        res
    }

    /// install and update share one path: Claude's `update` subcommand for an installed CLI, else a fresh
    /// install; Codex's installer is also its updater.
    async fn install(&self, engine: &str, update: bool) -> Value {
        let Some(i) = idx(engine) else { return json!({ "ok": false, "error": format!("Unknown engine: {engine}") }) };
        {
            let mut st = self.inner.st.lock().unwrap();
            if st.busy.is_some() {
                return json!({ "ok": false, "error": "Another install is running. Let it finish first." });
            }
            st.busy = Some(engine.into());
            st.errors[i] = None;
        }
        self.status(false).await;
        let res = match (engine, update) {
            ("claude", true) => match resolve_claude().filter(|r| r.from != "VS Code extension") {
                Some(rt) => match run(&rt.path, &["update"], INSTALL_MS).await {
                    Some((true, _)) => Ok(()),
                    Some((false, t)) => Err(format!("Claude Code did not update: {}", t.trim())),
                    None => Err("claude update did not finish in 10 minutes.".into()),
                },
                None => self.install_claude().await,
            },
            ("claude", false) => self.install_claude().await,
            _ => self.install_codex().await,
        };
        {
            let mut st = self.inner.st.lock().unwrap();
            st.busy = None;
            st.errors[i] = res.clone().err();
        }
        let s = self.status(true).await;
        match res {
            Ok(()) => json!({ "ok": true, "status": s }),
            Err(e) => json!({ "ok": false, "error": e, "status": s }),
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
            self.inner.st.lock().unwrap().errors[i] = res.clone().err();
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
            "engines:update" => self.install(engine, true).await,
            "engines:login" => self.login(engine),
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
        let e = Engines::new(cdt_core::Recorder::new());
        e.load(dir.path());
        assert!(e.on("claude") && e.on("codex"));
        e.set_on("codex", false).unwrap();
        assert_eq!(e.set_on("claude", false), Err("One engine must stay on.".to_string()));
        assert!(e.on("claude") && !e.on("codex"));
        assert_eq!(parse_switch(&std::fs::read_to_string(dir.path().join("engines.json")).unwrap()), [true, false]);
        let again = Engines::new(cdt_core::Recorder::new());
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
    /// Real CLIs on this PC: cargo test -p cdt-claude --lib engines::live -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn status_of_this_pc() {
        let e = super::Engines::new(cdt_core::Recorder::new());
        println!("{}", serde_json::to_string_pretty(&e.status(true).await).unwrap());
    }

    /// Runs the real Codex installer (signed script): cargo test -p cdt-claude --lib engines::live::update_codex -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn update_codex() {
        let e = super::Engines::new(cdt_core::Recorder::new());
        let r = e.call("engines:update", &[serde_json::json!({ "engine": "codex" })], "").await.unwrap();
        println!("{}", serde_json::to_string_pretty(&r).unwrap());
        assert_eq!(r["ok"], true);
    }
}
