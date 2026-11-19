//! VS Code itself (stable, Windows): which one is installed, what the update
//! service offers for it, and the same background update VS Code runs for itself — the setup is
//! downloaded into VS Code's own update cache and started beside the running copy, so VS Code switches to
//! the new version the next time it restarts. The app never closes VS Code by itself; restart() does that
//! only when the user asks.
//!
//! Layout of the user setup (versioned since 1.13x): <root>\Code.exe, <root>\bin\code.cmd, and one folder
//! per installed commit, <root>\<commit10>\resources\app\{product,package}.json; bin\code.cmd names the
//! active one. A staged update leaves <root>\updating_version (the new commit) and <root>\new_Code.exe
//! until the setup swaps them in. The setup is driven exactly as VS Code's updateService.win32.ts does it:
//! cache dir %TEMP%\vscode-<quality>-<target>-<arch>, installer CodeSetup-<quality>-<commit>.exe, a .flag
//! file whose absence at swap time means "relaunch VS Code afterwards", and the progress / cancel /
//! session-end files the setup (build/win32/code.iss) reads and writes.
//!
//! Events: 'status', 'progress' ({ phase, pct }), 'installed' ({ from, to }).
use crate::approvals::{now_ms, truthy};
use crate::claude::cmp_version;
use crate::claude_stream::lock;
use cdt_core::{CallResult, Emitter};
use futures_util::future::BoxFuture;
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::Digest;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::task::AbortHandle;

const FEED_TTL_MS: u64 = 30 * 60 * 1000;
const POLL_MS: u64 = 6 * 60 * 60 * 1000;
const FOCUS_RECHECK_MS: u64 = 60 * 60 * 1000;
const STAGE_WATCH_MS: u64 = 2000;
const AUTO_RETRY_MS: u64 = 60 * 60 * 1000;
const SETUP_DEADLINE_MS: u64 = 10 * 60 * 1000;
const DOWNLOAD_IDLE_MS: u64 = 60 * 1000;
pub const DOWNLOAD_PAGE: &str = "https://code.visualstudio.com/Download";
const DEFAULT_UPDATE_URL: &str = "https://update.code.visualstudio.com";
/// Inno setups for VS Code (VS Code's own cached one, a manual download, and the swap helper).
const SETUP_IMAGE: &str = r"(?i)^(CodeSetup-stable-|VSCodeUserSetup|VSCodeSetup|inno_updater)";

fn exists(p: &Path) -> bool {
    p.exists()
}
fn read_text(p: &Path) -> Option<String> {
    std::fs::read_to_string(p).ok()
}
fn read_json(p: &Path) -> Option<Value> {
    read_text(p).and_then(|t| serde_json::from_str(&t).ok())
}
fn rm_quiet(p: &Path) {
    let _ = std::fs::remove_file(p);
}
async fn sleep(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}
fn same_commit(a: Option<&str>, b: Option<&str>) -> bool {
    matches!((a, b), (Some(a), Some(b)) if !a.is_empty() && !b.is_empty() && a.eq_ignore_ascii_case(b))
}
fn fake() -> Option<String> {
    std::env::var("CAS_FAKE_VSCODE").ok().filter(|v| !v.is_empty())
}

// ───── Finding VS Code ────────────────────────────────────────────────────
/// The VS Code command line: where/which, preferring the .cmd shim, then the user setup's default folder.
pub fn find_code() -> Option<PathBuf> {
    if let Ok(out) = cdt_core::proc::std_command(if cfg!(windows) { "where" } else { "which" }).arg("code").output() {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout).to_string();
            let found: Vec<&str> = text.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
            if let Some(c) = found.iter().find(|x| x.to_lowercase().ends_with(".cmd")).or(found.first()) {
                return Some(PathBuf::from(c));
            }
        }
    }
    let guess = cdt_core::dirs::local_app_data().join("Programs").join("Microsoft VS Code").join("bin").join("code.cmd");
    guess.exists().then_some(guess)
}

/// The machine field of the PE header: which VS Code build this is, not which arch this app runs on.
pub fn read_pe_arch(exe: &Path) -> &'static str {
    let Ok(bytes) = std::fs::read(exe) else { return "x64" };
    let at = bytes.get(0x3c..0x40).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize);
    let Some(pe) = at.and_then(|at| bytes.get(at..at + 6)) else { return "x64" };
    if pe[..4] != [b'P', b'E', 0, 0] {
        return "x64";
    }
    match u16::from_le_bytes([pe[4], pe[5]]) {
        0xaa64 => "arm64",
        0x14c => "ia32",
        _ => "x64",
    }
}

fn sha256_of(file: &Path) -> Result<String, String> {
    use std::io::Read;
    let mut f = std::fs::File::open(file).map_err(|e| e.to_string())?;
    let mut h = sha2::Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = f.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex(&h.finalize()))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Rows of tasklist as (image, pid); "INFO: No tasks…" and failures give [].
async fn tasklist(image: Option<&str>) -> Vec<(String, u32)> {
    let mut c = cdt_core::proc::command("tasklist");
    c.args(["/FO", "CSV", "/NH"]);
    if let Some(i) = image {
        c.args(["/FI", &format!("IMAGENAME eq {i}")]);
    }
    let Ok(out) = c.output().await else { return vec![] };
    if !out.status.success() {
        return vec![];
    }
    let re = regex::Regex::new(r#"^"([^"]*)","(\d+)""#).ok();
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| re.as_ref()?.captures(l).map(|m| (m[1].to_string(), m[2].parse().unwrap_or(0))))
        .collect()
}
// ─────────────────────────────────────────────────────────

// ───── Installer signature ────────────────────────────────────────────────────
/// The setup runs with this user's rights, or elevated for a system-wide install, so it must be
/// Microsoft's own: Windows reports a valid Authenticode signature whose certificate names Microsoft. The
/// path reaches PowerShell through the environment, so it needs no quoting.
pub async fn installer_signature(exe: PathBuf) -> String {
    let script = r#"$s = Get-AuthenticodeSignature -LiteralPath $env:CDT_SETUP; "$($s.Status)|$($s.SignerCertificate.Subject)""#;
    let mut c = cdt_core::proc::command("powershell");
    c.args(["-NoProfile", "-NonInteractive", "-Command", script]).env("CDT_SETUP", &exe);
    match tokio::time::timeout(Duration::from_secs(60), c.output()).await {
        Ok(Ok(o)) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        _ => String::new(),
    }
}

pub fn trusted_signature(sig: &str) -> bool {
    sig.starts_with("Valid|") && regex::Regex::new(r"(?i)\bO=Microsoft Corporation\b").is_ok_and(|r| r.is_match(sig))
}

/// read: how the signature is read (installer_signature; the tests pass their own).
pub async fn verify_installer_with<F>(exe: &Path, read: impl FnOnce(PathBuf) -> F) -> Result<(), String>
where
    F: std::future::Future<Output = String>,
{
    if !trusted_signature(&read(exe.to_path_buf()).await) {
        return Err("The downloaded installer is not signed by Microsoft, so it was not run.".into());
    }
    Ok(())
}

pub async fn verify_installer(exe: &Path) -> Result<(), String> {
    verify_installer_with(exe, installer_signature).await
}
// ─────────────────────────────────────────────────────────

// ───── Open a session ────────────────────────────────────────────────────
/// encodeURIComponent / encodeURI.
fn encode(s: &str, keep: &str) -> String {
    let mut out = String::new();
    for ch in s.chars() {
        if ch.is_ascii_alphanumeric() || "-_.!~*'()".contains(ch) || keep.contains(ch) {
            out.push(ch);
        } else {
            let mut b = [0u8; 4];
            for x in ch.encode_utf8(&mut b).bytes() {
                out.push_str(&format!("%{x:02X}"));
            }
        }
    }
    out
}
pub fn encode_uri_component(s: &str) -> String {
    encode(s, "")
}
pub fn encode_uri(s: &str) -> String {
    encode(s, ";,/?:@&=+$#")
}

/// vscode:open: the folder when the page's folders.validate() passed, else just VS Code.
pub fn folder_url(validated: Option<&Value>) -> String {
    match validated.filter(|v| v["ok"] == json!(true)) {
        Some(v) => format!("vscode://file/{}", encode_uri(&crate::approvals::js_str(v.get("path")).replace('\\', "/"))),
        None => "vscode://".into(),
    }
}

pub type OpenExternal = Arc<dyn Fn(String) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;

/// Brings the user to a VS Code session that is waiting on them. The extension's documented handler
/// (vscode://anthropic.claude-code/open?session=) only finds sessions of the workspace in the active
/// window, so the session's folder is opened/focused first, then the session tab. A prompt rides along in
/// the same URI, which is how the app hands a message to a session VS Code is busy running.
/// validate: folders.validate; open_external: shell.openExternal; wait_ms between the two opens (1500).
pub async fn open_session(req: &Value, validate: impl Fn(&Value) -> Value, open_external: OpenExternal, wait_ms: u64) -> Value {
    let sid = req.get("sessionId").filter(|s| truthy(s)).map(|s| crate::approvals::js_str(Some(s))).unwrap_or_default();
    let ok_id = regex::Regex::new(r"(?i)^[0-9a-f-]{36}$").is_ok_and(|r| r.is_match(&sid));
    if !ok_id {
        return json!({ "ok": false, "error": "Unknown session id." });
    }
    let v = validate(req.get("project").unwrap_or(&Value::Null));
    if v["ok"] != json!(true) {
        return v;
    }
    let p = match req.get("prompt").filter(|p| truthy(p)) {
        Some(p) => format!("&prompt={}", encode_uri_component(&crate::approvals::js_str(Some(p)).chars().take(8000).collect::<String>())),
        None => String::new(),
    };
    let r: Result<(), String> = async {
        open_external(folder_url(Some(&v))).await?;
        sleep(wait_ms).await;
        open_external(format!("vscode://anthropic.claude-code/open?session={}{p}", encode_uri_component(&sid))).await
    }
    .await;
    match r {
        Ok(()) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": format!("Could not open VS Code: {e}") }),
    }
}
// ─────────────────────────────────────────────────────────

/// What detect() found.
#[derive(Clone, Debug, Default)]
pub struct Detected {
    pub found: bool,
    pub root: Option<PathBuf>,
    pub kind: Option<String>,
    pub target: String,
    pub arch: String,
    pub quality: String,
    pub update_url: String,
    pub version: Option<String>,
    pub commit: Option<String>,
    /// { commit, version } of an update waiting for the swap.
    pub staged: Option<Value>,
    pub code_cmd: Option<PathBuf>,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
struct Latest {
    none: bool,
    version: String,
    commit: String,
    url: String,
    sha256: Option<String>,
    published: Value,
    raw: Value,
    at: u64,
    for_commit: Option<String>,
}

impl Latest {
    fn to_json(&self) -> Value {
        json!({ "version": self.version, "commit": self.commit, "url": self.url, "sha256": self.sha256, "published": self.published })
    }
}

struct Files {
    cache: PathBuf,
    exe: PathBuf,
    flag: PathBuf,
    progress: PathBuf,
    cancel: PathBuf,
    session_end: PathBuf,
    relaunch: PathBuf,
    meta: PathBuf,
}

#[derive(Default)]
struct State {
    cache: Option<Latest>,
    error: Option<String>,
    failure: Option<String>,
    checked_at: u64,
    last_version: Option<String>,
    last_root: Option<PathBuf>,
    phase: String,
    pct: Option<u32>,
    busy: bool,
    prefs: serde_json::Map<String, Value>,
    prefs_ready: bool,
    auto_failed_at: u64,
    timer: Option<AbortHandle>,
    stage_timer: Option<AbortHandle>,
    last_stage_seen: bool,
    fake_staged: Option<Value>,
    fake_version: Option<String>,
}

struct Inner {
    emitter: Emitter,
    get_config: Arc<dyn Fn() -> Value + Send + Sync>,
    st: Mutex<State>,
    http: reqwest::Client,
    updates_running: OnceLock<Arc<dyn Fn() -> bool + Send + Sync>>,
}

#[derive(Clone)]
pub struct VsCode {
    inner: Arc<Inner>,
}

pub(crate) fn http_client() -> reqwest::Client {
    reqwest::Client::builder().user_agent("Claude-Dev-Tool").build().unwrap_or_default()
}

impl VsCode {
    /// get_config: () => config.vscode ({ autoUpdate }); Settings may override it per machine (set_prefs).
    pub fn new(emitter: Emitter, get_config: Arc<dyn Fn() -> Value + Send + Sync>) -> VsCode {
        VsCode {
            inner: Arc::new(Inner {
                emitter,
                get_config,
                st: Mutex::new(State { phase: "idle".into(), ..Default::default() }),
                http: http_client(),
                updates_running: OnceLock::new(),
            }),
        }
    }

    /// vscode:update waits while the Claude extension upgrade runs (the app checks updates.running).
    pub fn set_updates_running(&self, f: Arc<dyn Fn() -> bool + Send + Sync>) {
        let _ = self.inner.updates_running.set(f);
    }

    pub fn phase(&self) -> String {
        lock(&self.inner.st).phase.clone()
    }

    fn opts(&self) -> serde_json::Map<String, Value> {
        let mut o = serde_json::Map::new();
        o.insert("autoUpdate".into(), json!(true));
        if let Some(c) = (self.inner.get_config)().as_object() {
            o.extend(c.clone());
        }
        o.extend(lock(&self.inner.st).prefs.clone());
        o
    }

    // ───── Detection ────────────────────────────────────────────────────
    /// CAS_FAKE_VSCODE=<version>[:<commit>] (dev aid) pretends that version is installed and asks the
    /// update service with a commit it does not know, so the newest release shows as available; "none"
    /// hides VS Code.
    pub fn detect(&self) -> Detected {
        let fake = fake();
        let missing = Detected::default();
        if fake.as_deref() == Some("none") {
            return missing;
        }
        let code_cmd = find_code();
        let mut root = code_cmd.as_ref().and_then(|c| c.parent()).and_then(|b| b.parent()).map(Path::to_path_buf);
        if !root.as_ref().is_some_and(|r| exists(&r.join("Code.exe"))) {
            let pf = std::env::var("ProgramFiles").unwrap_or_else(|_| "C:\\Program Files".into());
            root = [cdt_core::dirs::local_app_data().join("Programs").join("Microsoft VS Code"), PathBuf::from(pf).join("Microsoft VS Code")].into_iter().find(|c| exists(&c.join("Code.exe")));
        }
        let Some(root) = root else { return missing };
        let product_of = |dir: &Path| dir.join("resources").join("app").join("product.json");
        let staging = read_text(&root.join("updating_version")).unwrap_or_default().trim().to_string();
        let cmd_text = read_text(&root.join("bin").join("code.cmd")).unwrap_or_default();
        let m = regex::Regex::new(r"(?i)\\([0-9a-f]{10})\\resources\\app\\out\\cli\.js").ok().and_then(|r| r.captures(&cmd_text).map(|c| c[1].to_string()));
        let active = if let Some(m) = m.filter(|m| exists(&product_of(&root.join(m)))) {
            Some(root.join(m))
        } else if exists(&product_of(&root)) {
            Some(root.clone()) // layout before versioned folders
        } else {
            let re = regex::Regex::new(r"(?i)^[0-9a-f]{10}$").ok();
            let mut dirs: Vec<String> = std::fs::read_dir(&root)
                .map(|rd| rd.filter_map(|d| d.ok()).map(|d| d.file_name().to_string_lossy().to_string()).filter(|d| re.as_ref().is_some_and(|r| r.is_match(d)) && exists(&product_of(&root.join(d)))).collect())
                .unwrap_or_default();
            dirs.sort();
            let stage10: String = staging.chars().take(10).collect::<String>().to_lowercase();
            dirs.iter().find(|d| d.to_lowercase() != stage10).or(dirs.first()).map(|d| root.join(d))
        };
        let prod = active.as_ref().and_then(|a| read_json(&product_of(a)));
        let pkg = active.as_ref().and_then(|a| read_json(&a.join("resources").join("app").join("package.json")));
        let (Some(prod), Some(pkg)) = (prod, pkg) else {
            return Detected { found: true, root: Some(root), code_cmd, error: Some("VS Code is installed but its version could not be read.".into()), ..missing };
        };
        let s = |v: &Value, k: &str| v.get(k).filter(|x| truthy(x)).map(|x| crate::approvals::js_str(Some(x)));
        if s(&prod, "quality").is_some_and(|q| q != "stable") {
            return missing; // Insiders / Exploration are not handled
        }
        let target = s(&prod, "target"); // 'user' | 'system' from the setup build; absent for the zip
        let kind = match target.as_deref() {
            Some("user") => "user",
            Some("system") => "system",
            _ if exists(&root.join("unins000.exe")) => "system",
            _ => "archive",
        };
        let mut d = Detected {
            found: true,
            root: Some(root.clone()),
            code_cmd,
            error: None,
            kind: Some(kind.into()),
            target: target.unwrap_or_else(|| "archive".into()),
            arch: read_pe_arch(&root.join("Code.exe")).into(),
            quality: s(&prod, "quality").unwrap_or_else(|| "stable".into()),
            update_url: s(&prod, "updateUrl").unwrap_or_else(|| DEFAULT_UPDATE_URL.into()),
            version: s(&pkg, "version"),
            commit: s(&prod, "commit"),
            staged: None,
        };
        let hex40 = regex::Regex::new(r"(?i)^[0-9a-f]{40}$").is_ok_and(|r| r.is_match(&staging));
        if hex40 && !same_commit(Some(&staging), d.commit.as_deref()) {
            let sp = read_json(&root.join(&staging[..10]).join("resources").join("app").join("package.json"));
            let meta = if sp.is_some() { None } else { read_json(&self.cache_path(&d).join("update-metadata.json")) };
            let version = sp.as_ref().and_then(|p| s(p, "version")).or_else(|| meta.as_ref().filter(|m| same_commit(m.get("version").and_then(Value::as_str), Some(&staging))).and_then(|m| s(m, "productVersion")));
            d.staged = Some(json!({ "commit": staging, "version": version }));
        }
        if let Some(f) = fake {
            let mut it = f.splitn(2, ':');
            let fv = it.next().unwrap_or("").to_string();
            let fc = it.next().filter(|c| !c.is_empty()).map(String::from);
            let st = lock(&self.inner.st);
            d.version = Some(st.fake_version.clone().unwrap_or(fv));
            d.commit = Some(fc.unwrap_or_else(|| "0".repeat(40)));
            d.staged = st.fake_staged.clone();
        }
        d
    }

    /// VS Code's own names for the update feed and its cache, so both updaters see the same files.
    fn platform_id(d: &Detected) -> String {
        let suffix = match d.kind.as_deref() {
            Some("user") => "-user",
            Some("archive") => "-archive",
            _ => "",
        };
        format!("win32-{}{suffix}", d.arch)
    }

    fn cache_path(&self, d: &Detected) -> PathBuf {
        std::env::temp_dir().join(format!("vscode-{}-{}-{}", d.quality, d.target, d.arch))
    }

    fn setup_files(&self, d: &Detected, commit: &str) -> Files {
        let cache = self.cache_path(d);
        Files {
            exe: cache.join(format!("CodeSetup-{}-{commit}.exe", d.quality)),
            flag: cache.join(format!("CodeSetup-{}-{commit}.flag", d.quality)),
            progress: cache.join("update-progress"),
            cancel: cache.join("cancel.flag"),
            session_end: cache.join("session-ending.flag"),
            relaunch: cache.join(format!("relaunch-args-{commit}")),
            meta: cache.join("update-metadata.json"),
            cache,
        }
    }

    async fn is_running() -> bool {
        !tasklist(Some("Code.exe")).await.is_empty()
    }

    async fn setup_running() -> bool {
        let re = regex::Regex::new(SETUP_IMAGE).ok();
        tasklist(None).await.iter().any(|(img, _)| re.as_ref().is_some_and(|r| r.is_match(img)) && !img.to_lowercase().contains("insider"))
    }

    /// Asks VS Code to close (no /F: its windows get WM_CLOSE, hot exit keeps the work) and waits up to 30 s.
    async fn close_code() -> bool {
        let _ = cdt_core::proc::command("taskkill").args(["/IM", "Code.exe"]).output().await;
        let until = now_ms() + 30000;
        while now_ms() < until {
            if !Self::is_running().await {
                return true;
            }
            sleep(1000).await;
        }
        !Self::is_running().await
    }
    // ─────────────────────────────────────────────────────────

    // ───── Update service ────────────────────────────────────────────────────
    async fn latest(&self, d: &Detected, force: bool) -> Option<Latest> {
        {
            let st = lock(&self.inner.st);
            if let Some(c) = &st.cache {
                if !force && now_ms().saturating_sub(c.at) < FEED_TTL_MS && same_commit(c.for_commit.as_deref(), d.commit.as_deref()) {
                    return (!c.none).then(|| c.clone());
                }
            }
        }
        let keep = |st: &State| st.cache.clone().filter(|c| !c.none && same_commit(c.for_commit.as_deref(), d.commit.as_deref()));
        let Some(commit) = d.commit.clone() else {
            let mut st = lock(&self.inner.st);
            st.error = Some("This VS Code build has no commit id, so the update service cannot be asked.".into());
            st.checked_at = now_ms();
            return keep(&st);
        };
        let url = format!("{}/api/update/{}/{}/{}", d.update_url, Self::platform_id(d), d.quality, commit);
        let ask = async {
            let res = self.inner.http.get(&url).header("Accept", "application/json").send().await.map_err(|e| e.to_string())?;
            if res.status().as_u16() == 204 {
                return Ok(None);
            }
            if !res.status().is_success() {
                return Err(format!("The VS Code update service answered {}.", res.status().as_u16()));
            }
            let j: Value = res.json().await.map_err(|e| e.to_string())?;
            if !j.get("url").is_some_and(truthy) || !j.get("version").is_some_and(truthy) {
                return Err("The VS Code update service gave an unexpected answer.".to_string());
            }
            Ok(Some(j))
        };
        let r = tokio::time::timeout(Duration::from_secs(15), ask).await.unwrap_or_else(|_| Err("The VS Code update service did not answer in time.".into()));
        let mut st = lock(&self.inner.st);
        st.checked_at = now_ms();
        match r {
            Ok(None) => {
                st.cache = Some(Latest { none: true, version: String::new(), commit: String::new(), url: String::new(), sha256: None, published: Value::Null, raw: Value::Null, at: now_ms(), for_commit: Some(commit) });
                st.error = None;
                None
            }
            Ok(Some(j)) => {
                let js = |k: &str| j.get(k).filter(|v| truthy(v)).map(|v| crate::approvals::js_str(Some(v)));
                let l = Latest {
                    none: false,
                    version: js("productVersion").or_else(|| js("name")).unwrap_or_default(),
                    commit: js("version").unwrap_or_default(),
                    url: js("url").unwrap_or_default(),
                    sha256: js("sha256hash"),
                    published: j.get("timestamp").filter(|v| truthy(v)).cloned().unwrap_or(Value::Null),
                    raw: j.clone(),
                    at: now_ms(),
                    for_commit: Some(commit),
                };
                st.cache = Some(l.clone());
                st.error = None;
                Some(l)
            }
            Err(e) => {
                st.error = Some(e);
                keep(&st)
            }
        }
    }

    pub async fn status(&self, force: bool) -> Value {
        let d = self.detect();
        let (phase, pct, checked, failure) = {
            let st = lock(&self.inner.st);
            (st.phase.clone(), st.pct, st.checked_at, st.failure.clone())
        };
        let auto = self.opts().get("autoUpdate") != Some(&Value::Bool(false));
        let mut out = json!({ "phase": phase, "pct": pct, "checkedAt": checked, "autoUpdate": auto, "failure": failure, "downloadPage": DOWNLOAD_PAGE });
        let o = out.as_object_mut().map(std::mem::take).unwrap_or_default();
        let mut o = o;
        if !d.found {
            for (k, v) in [("found", json!(false)), ("root", Value::Null), ("kind", Value::Null), ("arch", Value::Null), ("version", Value::Null), ("commit", Value::Null), ("running", json!(false)), ("setupRunning", json!(false)), ("latest", Value::Null), ("available", json!(false)), ("staged", Value::Null), ("error", json!(d.error)), ("canUpdate", json!(false))] {
                o.insert(k.into(), v);
            }
            return Value::Object(o);
        }
        lock(&self.inner.st).last_root = d.root.clone();
        let latest_f = async {
            if d.commit.is_some() {
                self.latest(&d, force).await
            } else {
                None
            }
        };
        let (latest, running, setup_running) = tokio::join!(latest_f, Self::is_running(), Self::setup_running());
        let staged = d.staged.clone().filter(|s| !same_commit(s["commit"].as_str(), d.commit.as_deref()));
        let available = latest.as_ref().is_some_and(|l| d.version.as_ref().is_some_and(|v| cmp_version(&l.version, v) > 0) && !staged.as_ref().is_some_and(|s| same_commit(s["commit"].as_str(), Some(&l.commit))));
        let error = d.error.clone().or_else(|| lock(&self.inner.st).error.clone());
        let can_update = latest.is_some() && d.kind.as_deref() != Some("archive") && !(d.kind.as_deref() == Some("system") && running);
        for (k, v) in [
            ("found", json!(true)),
            ("root", json!(d.root.as_ref().map(|r| r.display().to_string()))),
            ("kind", json!(d.kind)),
            ("arch", json!(d.arch)),
            ("version", json!(d.version)),
            ("commit", json!(d.commit)),
            ("running", json!(running)),
            ("setupRunning", json!(setup_running)),
            ("latest", latest.as_ref().map(Latest::to_json).unwrap_or(Value::Null)),
            ("available", json!(available)),
            ("staged", staged.unwrap_or(Value::Null)),
            ("error", json!(error)),
            ("canUpdate", json!(can_update)),
        ] {
            o.insert(k.into(), v);
        }
        Value::Object(o)
    }

    /// Pushes a status; 'installed' when the active version changed (our restart, or VS Code's own update).
    pub async fn poll(&self, force: bool) -> Value {
        let s = self.status(force).await;
        let installed = {
            let mut st = lock(&self.inner.st);
            let v = s["version"].as_str().map(String::from);
            let ev = match (&st.last_version, &v) {
                (Some(last), Some(now)) if last != now => Some(json!({ "from": last, "to": now })),
                _ => None,
            };
            if v.is_some() {
                st.last_version = v;
            }
            ev
        };
        if let Some(ev) = installed {
            self.inner.emitter.emit("installed", ev);
        }
        self.inner.emitter.emit("status", s.clone());
        self.sync_stage_watch(&s);
        self.maybe_auto(&s);
        s
    }

    /// Downloads and stages by itself; never restarts VS Code. Waits for the page's Settings first, so a
    /// switched-off auto update is not overridden by the defaults at every launch.
    fn maybe_auto(&self, s: &Value) {
        {
            let st = lock(&self.inner.st);
            if !st.prefs_ready || fake().is_some() || st.busy || st.phase != "idle" {
                return;
            }
            let t = |k: &str| s[k] == json!(true);
            if !t("found") || !t("autoUpdate") || !t("available") || truthy(&s["staged"]) || s["kind"] != "user" || t("setupRunning") {
                return;
            }
            if now_ms().saturating_sub(st.auto_failed_at) < AUTO_RETRY_MS {
                return;
            }
        }
        let me = self.clone();
        tokio::spawn(async move {
            let r = me.update(false).await;
            if r["ok"] != json!(true) {
                lock(&me.inner.st).auto_failed_at = now_ms();
            }
        });
    }

    pub fn set_prefs(&self, p: &Value) {
        let first = {
            let mut st = lock(&self.inner.st);
            st.prefs = p.as_object().cloned().unwrap_or_default();
            let first = !st.prefs_ready;
            st.prefs_ready = true;
            first
        };
        let me = self.clone();
        tokio::spawn(async move {
            if first {
                me.poll(false).await;
            } else {
                let s = me.status(false).await;
                me.inner.emitter.emit("status", s);
            }
        });
    }

    /// While an update is staged or running, watch updating_version so a swap VS Code finishes on its own
    /// (the user quit VS Code) is noticed within seconds.
    fn sync_stage_watch(&self, s: &Value) {
        let mut st = lock(&self.inner.st);
        let need = s["found"] == json!(true) && (truthy(&s["staged"]) || st.phase != "idle" || st.busy);
        if need && st.stage_timer.is_none() {
            st.last_stage_seen = s["root"].as_str().is_some_and(|r| exists(&Path::new(r).join("updating_version")));
            let me = self.clone();
            st.stage_timer = Some(
                tokio::spawn(async move {
                    let every = Duration::from_millis(STAGE_WATCH_MS);
                    let mut iv = tokio::time::interval_at(tokio::time::Instant::now() + every, every);
                    loop {
                        iv.tick().await;
                        let changed = {
                            let mut st = lock(&me.inner.st);
                            let Some(root) = st.last_root.clone() else { continue };
                            let now = exists(&root.join("updating_version"));
                            let c = now != st.last_stage_seen;
                            st.last_stage_seen = now;
                            c
                        };
                        if changed {
                            let m = me.clone();
                            tokio::spawn(async move { m.poll(false).await });
                        }
                    }
                })
                .abort_handle(),
            );
        } else if !need {
            if let Some(t) = st.stage_timer.take() {
                t.abort();
            }
        }
    }

    pub fn start(&self) {
        let me = self.clone();
        tokio::spawn(async move { me.poll(false).await });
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
        lock(&self.inner.st).timer = Some(t.abort_handle());
    }

    pub fn on_focus(&self) {
        let checked = lock(&self.inner.st).checked_at;
        let me = self.clone();
        if now_ms().saturating_sub(checked) > FOCUS_RECHECK_MS {
            tokio::spawn(async move { me.poll(true).await });
        } else {
            let d = self.detect();
            if d.found && d.version != lock(&self.inner.st).last_version {
                tokio::spawn(async move { me.poll(false).await });
            }
        }
    }

    pub fn stop(&self) {
        let mut st = lock(&self.inner.st);
        if let Some(t) = st.timer.take() {
            t.abort();
        }
        if let Some(t) = st.stage_timer.take() {
            t.abort();
        }
    }

    fn set_phase(&self, phase: &str, pct: Option<u32>) {
        let changed = {
            let mut st = lock(&self.inner.st);
            let changed = phase != st.phase;
            if !changed && pct == st.pct {
                return;
            }
            st.phase = phase.into();
            st.pct = pct;
            changed
        };
        self.inner.emitter.emit("progress", json!({ "phase": phase, "pct": pct }));
        if changed {
            let me = self.clone();
            tokio::spawn(async move {
                let s = me.status(false).await;
                me.inner.emitter.emit("status", s);
            });
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Update ────────────────────────────────────────────────────
    /// Downloads the newest setup and installs it beside the running VS Code. { staged: true } when the new
    /// version waits for a restart, { applied: true } when VS Code was not running and the swap is already
    /// done. manual false is the automatic path, which leaves system-wide installs alone (UAC).
    pub async fn update(&self, manual: bool) -> Value {
        {
            let st = lock(&self.inner.st);
            if st.busy || st.phase != "idle" {
                return json!({ "ok": false, "error": "An update is already running." });
            }
        }
        let d = self.detect();
        if !d.found {
            return json!({ "ok": false, "error": "VS Code was not found." });
        }
        if d.kind.as_deref() == Some("archive") {
            return json!({ "ok": false, "error": format!("This VS Code was installed from a zip. Download the new version from {DOWNLOAD_PAGE}.") });
        }
        let Some(latest) = self.latest(&d, false).await else {
            let e = lock(&self.inner.st).error.clone().unwrap_or_else(|| "VS Code is up to date.".into());
            return json!({ "ok": false, "error": e });
        };
        if d.staged.as_ref().is_some_and(|s| same_commit(s["commit"].as_str(), Some(&latest.commit))) {
            return json!({ "ok": true, "staged": true });
        }
        if fake().is_some() {
            return self.simulate_update(&latest).await;
        }
        if Self::setup_running().await {
            return json!({ "ok": false, "error": "A VS Code setup is already running. Let it finish, or restart VS Code to apply the downloaded update." });
        }
        let system = d.kind.as_deref() == Some("system");
        if system && !manual {
            return json!({ "ok": false, "error": "System-wide installs update only from the Updates window." });
        }
        if system && Self::is_running().await {
            return json!({ "ok": false, "error": "Close VS Code first: a system-wide install cannot update while VS Code is running." });
        }
        lock(&self.inner.st).busy = true;
        let r: Result<Value, String> = async {
            let exe = self.download(&d, &latest).await?;
            verify_installer(&exe).await?;
            if system {
                self.install_system(&latest, &exe).await
            } else {
                self.stage(&d, &latest, &exe).await
            }
        }
        .await;
        let out = match r {
            Ok(v) => {
                lock(&self.inner.st).failure = None;
                v
            }
            Err(e) => {
                lock(&self.inner.st).failure = Some(e.clone());
                json!({ "ok": false, "error": e })
            }
        };
        lock(&self.inner.st).busy = false;
        self.set_phase("idle", None);
        self.poll(false).await;
        out
    }

    /// Into VS Code's cache under VS Code's name, so a copy VS Code already fetched is reused and VS Code
    /// can finish a stage from our copy after a reboot. Streams to .part, checks sha256, renames.
    async fn download(&self, d: &Detected, latest: &Latest) -> Result<PathBuf, String> {
        let Some(want) = latest.sha256.clone() else { return Err("The update service gave no checksum for this installer, so it was not downloaded.".into()) };
        let f = self.setup_files(d, &latest.commit);
        std::fs::create_dir_all(&f.cache).map_err(|e| e.to_string())?;
        let part = PathBuf::from(format!("{}.part", f.exe.display()));
        let write_meta = || {
            let _ = std::fs::write(&f.meta, if latest.raw.is_null() { "{}".to_string() } else { latest.raw.to_string() });
        };
        if exists(&f.exe) {
            if sha256_of(&f.exe).ok().as_deref() == Some(want.as_str()) {
                write_meta();
                return Ok(f.exe);
            }
            rm_quiet(&f.exe);
        }
        rm_quiet(&part);
        self.set_phase("downloading", Some(0));
        let stalled = || "The download stalled.".to_string();
        let idle = Duration::from_millis(DOWNLOAD_IDLE_MS);
        let r: Result<(), String> = async {
            let res = tokio::time::timeout(idle, self.inner.http.get(&latest.url).send()).await.map_err(|_| stalled())?.map_err(|e| e.to_string())?;
            if !res.status().is_success() {
                return Err(format!("The download answered {}.", res.status().as_u16()));
            }
            let total = res.content_length().unwrap_or(0);
            let mut out = tokio::fs::File::create(&part).await.map_err(|e| e.to_string())?;
            let mut hash = sha2::Sha256::new();
            let mut got: u64 = 0;
            let mut body = res.bytes_stream();
            loop {
                let next = tokio::time::timeout(idle, body.next()).await.map_err(|_| stalled())?;
                let Some(chunk) = next else { break };
                let chunk = chunk.map_err(|e| e.to_string())?;
                hash.update(&chunk);
                got += chunk.len() as u64;
                tokio::io::AsyncWriteExt::write_all(&mut out, &chunk).await.map_err(|e| e.to_string())?;
                if let Some(p) = (got * 100).checked_div(total) {
                    self.set_phase("downloading", Some(99.min(p as u32)));
                }
            }
            tokio::io::AsyncWriteExt::flush(&mut out).await.map_err(|e| e.to_string())?;
            drop(out);
            if hex(&hash.finalize()) != want {
                return Err("The downloaded installer did not match its checksum.".into());
            }
            if let Err(e) = std::fs::rename(&part, &f.exe) {
                // VS Code may have finished its own download of the same file meanwhile.
                if !(exists(&f.exe) && sha256_of(&f.exe).ok().as_deref() == Some(want.as_str())) {
                    return Err(e.to_string());
                }
            }
            Ok(())
        }
        .await;
        if let Err(e) = r {
            rm_quiet(&part);
            return Err(e);
        }
        self.set_phase("downloading", Some(100));
        write_meta();
        Ok(f.exe)
    }

    /// The background-mode setup, with VS Code's own switches and files (see the header comment).
    fn spawn_setup(exe: &Path, f: &Files) -> std::io::Result<tokio::process::Child> {
        let q = |p: &Path| format!("\"{}\"", p.display());
        let args = [
            "/verysilent".to_string(),
            "/log".into(),
            format!("/update={}", q(&f.flag)),
            format!("/progress={}", q(&f.progress)),
            format!("/sessionend={}", q(&f.session_end)),
            format!("/cancel={}", q(&f.cancel)),
            "/nocloseapplications".into(),
            "/mergetasks=runcode,!desktopicon,!quicklaunchicon".into(),
            format!("/relaunchargs={}", q(&f.relaunch)),
        ];
        let mut c = tokio::process::Command::new(exe);
        #[cfg(windows)]
        {
            // detached (DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP), arguments verbatim.
            c.creation_flags(0x0000_0008 | 0x0000_0200);
            for a in &args {
                c.raw_arg(a);
            }
        }
        #[cfg(not(windows))]
        c.args(&args);
        c.env("__COMPAT_LAYER", "RunAsInvoker").stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        c.spawn()
    }

    async fn stage(&self, d: &Detected, latest: &Latest, exe: &Path) -> Result<Value, String> {
        let f = self.setup_files(d, &latest.commit);
        for p in [&f.cancel, &f.progress, &f.relaunch] {
            rm_quiet(p);
        }
        std::fs::write(&f.flag, "flag").map_err(|e| e.to_string())?; // present at swap time = do not relaunch VS Code
        self.set_phase("installing", Some(0));
        let mut child = Self::spawn_setup(exe, &f).map_err(|e| format!("The VS Code setup could not be started: {e}"))?;
        let exited = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let ex = exited.clone();
        tokio::spawn(async move {
            let _ = child.wait().await;
            ex.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        let root = d.root.clone().unwrap_or_default();
        let uv = root.join("updating_version");
        let deadline = now_ms() + SETUP_DEADLINE_MS;
        loop {
            sleep(500).await;
            if let Some(txt) = read_text(&f.progress) {
                let mut it = txt.split(',').map(|x| x.trim().parse::<f64>().unwrap_or(f64::NAN));
                let (cur, max) = (it.next().unwrap_or(f64::NAN), it.next().unwrap_or(f64::NAN));
                if max > 0.0 {
                    self.set_phase("installing", Some(99f64.min((cur * 100.0 / max).floor()).max(0.0) as u32));
                }
            }
            if same_commit(read_text(&uv).as_deref().map(str::trim), Some(&latest.commit)) {
                break;
            }
            if exited.load(std::sync::atomic::Ordering::SeqCst) {
                if same_commit(self.detect().commit.as_deref(), Some(&latest.commit)) {
                    return Ok(json!({ "ok": true, "applied": true }));
                }
                return Err("The VS Code setup exited before installing. Check the newest \"Setup Log\" file in %TEMP%.".into());
            }
            if now_ms() > deadline {
                return Err("The VS Code setup did not finish in 10 minutes.".into());
            }
        }
        self.set_phase("installing", Some(100));
        if !Self::is_running().await {
            // Nothing holds the setup back: it swaps right away and leaves VS Code closed (the flag file is there).
            let until = now_ms() + 90000;
            while exists(&uv) && now_ms() < until {
                sleep(1000).await;
            }
            if !exists(&uv) {
                return Ok(json!({ "ok": true, "applied": true }));
            }
        }
        Ok(json!({ "ok": true, "staged": true }))
    }

    /// System-wide install: a plain silent setup through UAC, only while VS Code is closed.
    async fn install_system(&self, latest: &Latest, exe: &Path) -> Result<Value, String> {
        self.set_phase("installing", None);
        let quoted = exe.display().to_string().replace('\'', "''");
        let cmd = format!("Start-Process -FilePath '{quoted}' -ArgumentList '/VERYSILENT','/NORESTART','/MERGETASKS=!runcode' -Verb RunAs -Wait");
        let ok = cdt_core::proc::command("powershell").args(["-NoProfile", "-NonInteractive", "-Command", &cmd]).output().await.is_ok_and(|o| o.status.success());
        if !ok {
            return Err("Windows did not allow the installer to run (permission declined?).".into());
        }
        if !same_commit(self.detect().commit.as_deref(), Some(&latest.commit)) {
            return Err("The installer finished but VS Code did not change. See the newest \"Setup Log\" in %TEMP%.".into());
        }
        Ok(json!({ "ok": true, "applied": true }))
    }

    /// Finishes a staged update: lets the waiting setup relaunch VS Code (flag file removed), asks VS Code
    /// to close, and waits for the swap. Never force-kills; an unsaved-files prompt in VS Code wins.
    pub async fn restart(&self) -> Value {
        {
            let st = lock(&self.inner.st);
            if st.busy || st.phase != "idle" {
                return json!({ "ok": false, "error": "An update is still running." });
            }
        }
        let d = self.detect();
        let Some(staged) = d.staged.clone().filter(|s| d.found && !same_commit(s["commit"].as_str(), d.commit.as_deref())) else {
            return json!({ "ok": false, "error": "No downloaded VS Code update is waiting." });
        };
        if fake().is_some() {
            return self.simulate_restart(&staged).await;
        }
        let f = self.setup_files(&d, staged["commit"].as_str().unwrap_or(""));
        let root = d.root.clone().unwrap_or_default();
        let uv = root.join("updating_version");
        lock(&self.inner.st).busy = true;
        self.set_phase("restarting", None);
        let r: Result<Value, String> = async {
            rm_quiet(&f.flag);
            rm_quiet(&f.relaunch);
            if !Self::setup_running().await {
                // The waiting setup is gone (reboot, crash): run the cached one again; it swaps and relaunches.
                if !exists(&f.exe) {
                    return Err("The downloaded installer is gone. Click Update VS Code to download it again.".into());
                }
                verify_installer(&f.exe).await?;
                if let Ok(mut child) = Self::spawn_setup(&f.exe, &f) {
                    tokio::spawn(async move {
                        let _ = child.wait().await;
                    });
                }
                let until = now_ms() + 60000;
                while !Self::setup_running().await && now_ms() < until {
                    sleep(1000).await;
                }
                if !Self::setup_running().await {
                    return Err("The VS Code setup did not start.".into());
                }
            }
            if Self::is_running().await && !Self::close_code().await {
                let _ = std::fs::write(&f.flag, "flag");
                let msg = "VS Code is waiting for you (unsaved changes?). Finish there, then try again.".to_string();
                lock(&self.inner.st).failure = Some(msg.clone());
                return Ok(json!({ "ok": false, "waiting": true, "error": msg }));
            }
            let until = now_ms() + 90000;
            while exists(&uv) && now_ms() < until {
                sleep(1000).await;
            }
            if exists(&uv) {
                return Err("VS Code is still being updated. If it does not finish in a minute, start VS Code: it completes the update itself.".into());
            }
            let until = now_ms() + 15000;
            while Self::setup_running().await && now_ms() < until {
                sleep(1000).await;
            }
            let until = now_ms() + 10000;
            while !Self::is_running().await && now_ms() < until {
                sleep(1000).await;
            }
            if !Self::is_running().await {
                let mut c = std::process::Command::new(root.join("Code.exe"));
                #[cfg(windows)]
                {
                    use std::os::windows::process::CommandExt;
                    c.creation_flags(0x0000_0008 | 0x0000_0200);
                }
                let _ = c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn();
            }
            lock(&self.inner.st).failure = None;
            Ok(json!({ "ok": true }))
        }
        .await;
        let out = match r {
            Ok(v) => v,
            Err(e) => {
                lock(&self.inner.st).failure = Some(e.clone());
                json!({ "ok": false, "error": e })
            }
        };
        lock(&self.inner.st).busy = false;
        self.set_phase("idle", None);
        self.poll(false).await;
        out
    }
    // ─────────────────────────────────────────────────────────

    // ───── CAS_FAKE_VSCODE simulation ────────────────────────────────────────────────────
    async fn simulate_update(&self, latest: &Latest) -> Value {
        lock(&self.inner.st).busy = true;
        for p in (0..=100).step_by(5) {
            self.set_phase("downloading", Some(p));
            sleep(250).await;
        }
        for p in (0..=100).step_by(10) {
            self.set_phase("installing", Some(p));
            sleep(350).await;
        }
        lock(&self.inner.st).fake_staged = Some(json!({ "version": latest.version, "commit": latest.commit }));
        lock(&self.inner.st).busy = false;
        self.set_phase("idle", None);
        self.poll(false).await;
        json!({ "ok": true, "staged": true })
    }

    async fn simulate_restart(&self, staged: &Value) -> Value {
        lock(&self.inner.st).busy = true;
        self.set_phase("restarting", None);
        sleep(2000).await;
        {
            let mut st = lock(&self.inner.st);
            st.fake_version = staged["version"].as_str().map(String::from);
            st.fake_staged = None;
            st.busy = false;
        }
        self.set_phase("idle", None);
        self.poll(false).await;
        json!({ "ok": true })
    }
    // ─────────────────────────────────────────────────────────

    /// IPC: vscode:status, vscode:check, vscode:update (waits for the extension upgrade), vscode:restart,
    /// vscode:prefs. vscode:session and vscode:open need the app's folders.validate and shell.openExternal:
    /// the app calls open_session() / folder_url() for those.
    // ───── Fresh install ────────────────────────────────────────────────────
    /// VS Code is optional: on a PC without it the Updates window offers this. The newest stable user setup
    /// (no admin rights) from the update service, checked like an update (SHA-256 from the service, then
    /// Microsoft's Authenticode signature), run silently without launching VS Code.
    pub async fn install_fresh(&self) -> Value {
        if self.detect().found {
            return json!({ "ok": false, "error": "VS Code is already installed." });
        }
        if lock(&self.inner.st).phase != "idle" {
            return json!({ "ok": false, "error": "A VS Code install is already running." });
        }
        let r = self.install_fresh_inner().await;
        self.set_phase("idle", None);
        let s = self.status(true).await;
        self.inner.emitter.emit("status", s);
        match r {
            Ok(v) => json!({ "ok": true, "version": v }),
            Err(e) => {
                lock(&self.inner.st).failure = Some(e.clone());
                json!({ "ok": false, "error": e })
            }
        }
    }

    async fn install_fresh_inner(&self) -> Result<String, String> {
        self.set_phase("downloading", None);
        let arch = match std::env::var("PROCESSOR_ARCHITECTURE").as_deref() {
            Ok("ARM64") => "arm64",
            _ => "x64",
        };
        let url = format!("{DEFAULT_UPDATE_URL}/api/update/win32-{arch}-user/stable/latest");
        let j: Value = self.inner.http.get(&url).header("Accept", "application/json").timeout(Duration::from_secs(15)).send().await
            .map_err(|e| format!("The VS Code update service could not be reached: {e}"))?
            .json().await.map_err(|e| format!("The VS Code update service gave an unexpected answer: {e}"))?;
        let s = |k: &str| j.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let (setup_url, want, version) = (s("url"), s("sha256hash").to_lowercase(), s("productVersion"));
        if setup_url.is_empty() || want.is_empty() {
            return Err("The VS Code update service gave no installer or checksum.".into());
        }
        let dir = std::env::temp_dir().join(format!("cdt-vscode-install-{}", rand::random::<u32>()));
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let exe = dir.join(format!("VSCodeUserSetup-{arch}-{version}.exe"));
        let res = async {
            let res = self.inner.http.get(&setup_url).send().await.map_err(|e| format!("Download failed: {e}"))?;
            if !res.status().is_success() {
                return Err(format!("Download failed: HTTP {}", res.status().as_u16()));
            }
            let total = res.content_length().unwrap_or(0);
            let mut file = std::fs::File::create(&exe).map_err(|e| e.to_string())?;
            let mut hash = sha2::Sha256::new();
            let mut got: u64 = 0;
            let mut stream = res.bytes_stream();
            while let Some(chunk) = tokio::time::timeout(Duration::from_millis(DOWNLOAD_IDLE_MS), stream.next()).await.map_err(|_| "The download stalled.".to_string())? {
                let chunk = chunk.map_err(|e| format!("Download failed: {e}"))?;
                std::io::Write::write_all(&mut file, &chunk).map_err(|e| e.to_string())?;
                hash.update(&chunk);
                got += chunk.len() as u64;
                if total > 0 {
                    self.set_phase("downloading", Some((got * 100 / total) as u32));
                }
            }
            drop(file);
            if hex(&hash.finalize()) != want {
                return Err("The VS Code download did not match its checksum, so it was not run.".to_string());
            }
            verify_installer(&exe).await?;
            self.set_phase("installing", None);
            let mut c = cdt_core::proc::command(&exe);
            c.args(["/VERYSILENT", "/NORESTART", "/SUPPRESSMSGBOXES", "/MERGETASKS=!runcode"]);
            match tokio::time::timeout(Duration::from_millis(SETUP_DEADLINE_MS), c.status()).await {
                Ok(Ok(st)) if st.success() => Ok(version.clone()),
                Ok(Ok(st)) => Err(format!("The VS Code setup failed (exit code {}).", st.code().unwrap_or(-1))),
                Ok(Err(e)) => Err(format!("The VS Code setup could not be started: {e}")),
                Err(_) => Err("The VS Code setup did not finish in 10 minutes.".into()),
            }
        }
        .await;
        let _ = std::fs::remove_dir_all(&dir);
        res
    }
    // ─────────────────────────────────────────────────────────

    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> CallResult {
        Ok(match name {
            "vscode:status" => self.status(false).await,
            "vscode:install" => self.install_fresh().await,
            "vscode:check" => self.poll(true).await,
            "vscode:update" => {
                if self.inner.updates_running.get().is_some_and(|f| f()) {
                    json!({ "ok": false, "error": "Wait for the Claude extension upgrade to finish first." })
                } else {
                    self.update(true).await
                }
            }
            "vscode:restart" => self.restart().await,
            "vscode:prefs" => {
                let p = args.first().filter(|p| truthy(p)).cloned().unwrap_or(json!({}));
                self.set_prefs(&p);
                json!(true)
            }
            _ => return Err(format!("No handler registered for '{name}'")),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cdt_core::Recorder;

    // ───── Installer signature (test/security-hardening.test.js) ────────────────────────────────────────────────────
    #[tokio::test]
    async fn only_a_valid_microsoft_signature_passes() {
        let ms = "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US";
        assert!(trusted_signature(&format!("Valid|{ms}")));
        for sig in [String::new(), "NotSigned|".into(), format!("HashMismatch|{ms}"), "Valid|CN=Evil, O=Evil Ltd".into(), "Valid|CN=Microsoft Corporation, O=Evil".into()] {
            assert!(!trusted_signature(&sig), "{sig}");
        }
        let good = format!("Valid|{ms}");
        assert_eq!(verify_installer_with(Path::new("x.exe"), |_| async move { good }).await, Ok(()));
        let r = verify_installer_with(Path::new("x.exe"), |_| async { "NotSigned|".to_string() }).await;
        assert!(r.unwrap_err().contains("not signed by Microsoft"));
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn an_unsigned_file_fails_the_real_check() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("x.exe");
        std::fs::write(&f, b"MZ not really").unwrap();
        assert!(verify_installer(&f).await.is_err());
    }
    // ─────────────────────────────────────────────────────────

    // ───── openSession (test/ipc-moved.test.js) ────────────────────────────────────────────────────
    const ID: &str = "0123abcd-0123-4567-89ab-0123456789ab";

    fn validate(p: &Value) -> Value {
        if p == "C:\\work\\app" {
            json!({ "ok": true, "path": p })
        } else {
            json!({ "ok": false, "error": "That folder does not exist." })
        }
    }

    fn opener(opened: Arc<Mutex<Vec<String>>>, fail: bool) -> OpenExternal {
        Arc::new(move |u| {
            let o = opened.clone();
            Box::pin(async move {
                if fail {
                    return Err("no handler".to_string());
                }
                lock(&o).push(u);
                Ok(())
            })
        })
    }

    #[tokio::test]
    async fn open_session_opens_the_folder_then_the_session_with_the_prompt() {
        let opened = Arc::new(Mutex::new(vec![]));
        let r = open_session(&json!({ "project": "C:\\work\\app", "sessionId": ID, "prompt": "go on & finish" }), validate, opener(opened.clone(), false), 0).await;
        assert_eq!(r, json!({ "ok": true }));
        assert_eq!(*lock(&opened), vec!["vscode://file/C:/work/app".to_string(), format!("vscode://anthropic.claude-code/open?session={ID}&prompt=go%20on%20%26%20finish")]);
    }

    #[tokio::test]
    async fn open_session_refuses_a_bad_id_or_folder_and_reports_a_failed_open() {
        let opened = Arc::new(Mutex::new(vec![]));
        assert_eq!(open_session(&json!({ "project": "C:\\work\\app", "sessionId": "nope" }), validate, opener(opened.clone(), false), 0).await, json!({ "ok": false, "error": "Unknown session id." }));
        assert_eq!(open_session(&json!({ "project": "C:\\gone", "sessionId": ID }), validate, opener(opened.clone(), false), 0).await, json!({ "ok": false, "error": "That folder does not exist." }));
        assert!(lock(&opened).is_empty());
        assert_eq!(open_session(&json!({ "project": "C:\\work\\app", "sessionId": ID }), validate, opener(opened, true), 0).await, json!({ "ok": false, "error": "Could not open VS Code: no handler" }));
    }

    #[test]
    fn folder_url_and_uri_encoding() {
        assert_eq!(folder_url(Some(&json!({ "ok": true, "path": "C:\\My Work\\ä" }))), "vscode://file/C:/My%20Work/%C3%A4");
        assert_eq!(folder_url(Some(&json!({ "ok": false }))), "vscode://");
        assert_eq!(folder_url(None), "vscode://");
        assert_eq!(encode_uri_component("a/b?c=d&e"), "a%2Fb%3Fc%3Dd%26e");
    }
    // ─────────────────────────────────────────────────────────

    // ───── Detection ────────────────────────────────────────────────────
    #[test]
    fn pe_arch_reads_the_machine_field() {
        let dir = tempfile::tempdir().unwrap();
        let mk = |machine: u16| {
            let mut b = vec![0u8; 0x100];
            b[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
            b[0x80..0x84].copy_from_slice(b"PE\0\0");
            b[0x84..0x86].copy_from_slice(&machine.to_le_bytes());
            let p = dir.path().join(format!("{machine}.exe"));
            std::fs::write(&p, b).unwrap();
            p
        };
        assert_eq!(read_pe_arch(&mk(0xaa64)), "arm64");
        assert_eq!(read_pe_arch(&mk(0x14c)), "ia32");
        assert_eq!(read_pe_arch(&mk(0x8664)), "x64");
        assert_eq!(read_pe_arch(&dir.path().join("missing.exe")), "x64");
    }

    #[tokio::test]
    async fn the_call_guards_and_fake_none_hide_vscode() {
        // CAS_FAKE_VSCODE=none is read per call; set only in this test's process-wide env is racy, so the
        // guard path is checked instead: an extension upgrade in progress refuses vscode:update.
        let v = VsCode::new(Recorder::new(), Arc::new(|| json!({})));
        v.set_updates_running(Arc::new(|| true));
        assert_eq!(v.call("vscode:update", &[], "main").await.unwrap(), json!({ "ok": false, "error": "Wait for the Claude extension upgrade to finish first." }));
        assert_eq!(v.phase(), "idle");
        assert!(v.call("vscode:nope", &[], "main").await.is_err());
    }
    // ─────────────────────────────────────────────────────────
}
