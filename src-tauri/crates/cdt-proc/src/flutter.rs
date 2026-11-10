//! Port of main/flutter.js. Flutter helpers for a session's project folder: clean + pub get, device
//! list, flutter run with hot reload / restart, and flutter logs. Each folder has two channels — 'run'
//! (clean or run, one at a time) and 'logs' (the device log stream) — so logs can stream while the app
//! runs. Output streams to the page.
//!
//! Events (to every window): `output` `{ cwd, stream, text, channel }`, `state` `{ cwd, channel,
//! running }` / `{ cwd, channel, running: null, code }`, `devices-changed` (no payload).
//!
//! Electron hooked each tracking page's 'destroyed'; here the app calls [`Flutter::window_closed`].
use crate::js;
use cdt_core::{CallResult, Emitter};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

const DEVICES_TIMEOUT: Duration = Duration::from_millis(30000);
const TRACK_RETRY: Duration = Duration::from_millis(5000);
const ADB_START_TIMEOUT: Duration = Duration::from_millis(15000);
/// flutter run gets this long to quit on 'q' before its tree is killed.
const RUN_QUIT_GRACE: Duration = Duration::from_millis(3000);

fn channel_of(kind: &str) -> &'static str {
    if kind == "logs" {
        "logs"
    } else {
        "run"
    }
}

/// /^[\w.:@-]+$/
pub fn safe_arg(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | ':' | '@' | '-'))
}

// ───── adb ────────────────────────────────────────────────────
/// The Android SDK's adb — the one flutter itself uses, so no second adb server gets started.
pub fn sdk_adb() -> Option<PathBuf> {
    let env = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    let home = env("ANDROID_HOME")
        .or_else(|| env("ANDROID_SDK_ROOT"))
        .unwrap_or_else(|| cdt_core::dirs::local_app_data().join("Android").join("Sdk"));
    let adb = home.join("platform-tools").join(if cfg!(windows) { "adb.exe" } else { "adb" });
    adb.exists().then_some(adb)
}

/// Start the adb server from a short-lived `adb start-server` before anything here talks to a device.
/// Whatever adb client finds no server running forks it as its own child; if that client sits inside a
/// tree this app later ends with `taskkill /T` (the device watcher, flutter devices, flutter run/logs,
/// scrcpy), the server dies with it and every running `flutter run` loses its device. Started this way,
/// the server's parent exits at once, so no tree kill can reach it. Never fails.
pub async fn ensure_adb_server() {
    let Some(adb) = sdk_adb() else { return };
    let child = cdt_core::proc::command(&adb)
        .arg("start-server")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    if let Ok(mut child) = child {
        let _ = tokio::time::timeout(ADB_START_TIMEOUT, child.wait()).await;
    }
}
// ─────────────────────────────────────────────────────────

// ───── Paths ────────────────────────────────────────────────────
/// path.resolve: absolute, normalized, no trailing separator except on a root.
pub fn resolve(p: &str) -> String {
    let abs = std::path::absolute(p).unwrap_or_else(|_| PathBuf::from(p));
    let s = abs.to_string_lossy().replace('/', "\\");
    let t = s.trim_end_matches('\\');
    if t.len() == 2 && t.ends_with(':') || t.is_empty() {
        format!("{t}\\")
    } else {
        t.to_string()
    }
}

fn key(cwd: &str, channel: &str) -> String {
    format!("{}|{channel}", resolve(cwd).to_lowercase())
}
// ─────────────────────────────────────────────────────────

// ───── Flutter ────────────────────────────────────────────────────
/// The running step of an entry: its pid and stdin, for input and kill.
#[derive(Clone)]
struct ChildRef {
    pid: Option<u32>,
    stdin: mpsc::UnboundedSender<Vec<u8>>,
    exited: Arc<AtomicBool>,
}

#[derive(Clone)]
struct Entry {
    serial: u64,
    kind: String,
    stopped: Arc<AtomicBool>,
    child: Arc<Mutex<Option<ChildRef>>>,
}

impl Entry {
    fn child(&self) -> Option<ChildRef> {
        self.child.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
}

struct Tracker {
    serial: u64,
    child: Arc<Mutex<Option<tokio::process::Child>>>,
}

#[derive(Default)]
struct State {
    procs: HashMap<String, Entry>, // `${normalized cwd}|${channel}` -> entry
    watchers: HashSet<String>,     // labels of windows showing the Flutter panel
    hooked: HashSet<String>,       // windows whose close already stops their tracking
    tracker: Option<Tracker>,      // adb track-devices while anyone watches
    track_retry: Option<JoinHandle<()>>,
    track_starting: bool, // waiting on ensure_adb_server before the watcher spawns
}

struct Inner {
    state: Mutex<State>,
    serial: AtomicU64,
    emitter: Emitter,
    program: String,
}

#[derive(Clone)]
pub struct Flutter {
    inner: Arc<Inner>,
}

impl Flutter {
    pub fn new(emitter: Emitter) -> Self {
        Self::with_program(emitter, "flutter")
    }

    /// The command started through the shell (`flutter`); tests point it at a stand-in batch file.
    pub fn with_program(emitter: Emitter, program: &str) -> Self {
        Flutter {
            inner: Arc::new(Inner { state: Mutex::new(State::default()), serial: AtomicU64::new(0), emitter, program: program.to_string() }),
        }
    }

    fn st(&self) -> MutexGuard<'_, State> {
        self.inner.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn next_serial(&self) -> u64 {
        self.inner.serial.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn detect(&self, cwd: Option<&str>) -> Value {
        let ok = cwd.is_some_and(|c| !c.is_empty() && Path::new(c).join("pubspec.yaml").exists());
        json!({ "ok": ok, "running": self.status(cwd, "run"), "logs": self.status(cwd, "logs").as_deref() == Some("logs") })
    }

    pub fn status(&self, cwd: Option<&str>, channel: &str) -> Option<String> {
        let c = cwd.filter(|c| !c.is_empty())?;
        self.st().procs.get(&key(c, channel)).map(|p| p.kind.clone())
    }

    /// flutter is flutter.bat on Windows, which needs a shell to start; the shell gets one command line
    /// built from arguments that are all fixed here or checked against SAFE_ARG.
    fn start(&self, cwd: &Path, args: &[String]) -> std::io::Result<tokio::process::Child> {
        let comspec = std::env::var_os("ComSpec").filter(|v| !v.is_empty()).unwrap_or_else(|| "cmd.exe".into());
        let mut c = cdt_core::proc::command(comspec);
        // Node's shell: true on Windows: cmd.exe /d /s /c "<command>", verbatim.
        c.args(["/d", "/s", "/c"]);
        #[cfg(windows)]
        c.raw_arg(format!("\"{} {}\"", self.inner.program, args.join(" ")));
        #[cfg(not(windows))]
        c.arg(format!("{} {}", self.inner.program, args.join(" ")));
        c.current_dir(cwd).env("NO_COLOR", "1").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        c.spawn()
    }

    fn out(&self, cwd: &str, text: &str, stream: &str, channel: &str) {
        self.inner.emitter.emit("output", json!({ "cwd": cwd, "stream": stream, "text": text, "channel": channel }));
    }

    /// Runs `steps` one after the other on the kind's channel. Needs a Tokio runtime (call() has one).
    pub fn run(&self, cwd: Option<&str>, kind: &str, steps: Vec<Vec<String>>) -> Value {
        // flutter logs only reads the device, so it runs in any existing folder; clean and run need a project.
        let refused = if kind == "logs" {
            !cwd.is_some_and(|c| !c.is_empty() && Path::new(c).exists())
        } else {
            !self.detect(cwd)["ok"].as_bool().unwrap_or(false)
        };
        let Some(cwd) = cwd.filter(|_| !refused) else {
            return json!({ "ok": false, "error": if kind == "logs" { "Folder not found." } else { "No pubspec.yaml in this folder." } });
        };
        let channel = channel_of(kind);
        let k = key(cwd, channel);
        let entry = {
            let mut st = self.st();
            if let Some(p) = st.procs.get(&k) {
                return json!({ "ok": false, "error": format!("flutter {} is already running here.", p.kind) });
            }
            let e = Entry { serial: self.next_serial(), kind: kind.to_string(), stopped: Arc::new(AtomicBool::new(false)), child: Arc::new(Mutex::new(None)) };
            st.procs.insert(k, e.clone());
            e
        };
        self.inner.emitter.emit("state", json!({ "cwd": cwd, "channel": channel, "running": kind }));
        let this = self.clone();
        let (cwd, kind) = (cwd.to_string(), kind.to_string());
        tokio::spawn(async move {
            // clean never touches a device; run and logs do, so the adb server must exist outside their tree.
            if kind != "clean" {
                ensure_adb_server().await;
            }
            for args in &steps {
                if entry.stopped.load(Ordering::SeqCst) {
                    break;
                }
                this.out(&cwd, &format!("\n$ flutter {}\n", args.join(" ")), "cmd", channel);
                let mut child = match this.start(Path::new(&cwd), args) {
                    Ok(c) => c,
                    Err(e) => {
                        this.out(&cwd, &format!("{e}\n"), "err", channel);
                        this.finish(&cwd, channel, 1);
                        return;
                    }
                };
                let (tx, rx) = mpsc::unbounded_channel::<Vec<u8>>();
                let exited = Arc::new(AtomicBool::new(false));
                if let Some(stdin) = child.stdin.take() {
                    tokio::spawn(feed(stdin, rx));
                }
                *entry.child.lock().unwrap_or_else(|e| e.into_inner()) = Some(ChildRef { pid: child.id(), stdin: tx, exited: exited.clone() });
                let o = child.stdout.take().map(|s| tokio::spawn(this.clone().stream(s, cwd.clone(), "out", channel)));
                let e = child.stderr.take().map(|s| tokio::spawn(this.clone().stream(s, cwd.clone(), "err", channel)));
                let status = child.wait().await;
                exited.store(true, Ordering::SeqCst);
                // 'close': the process is gone and its output pipes are closed.
                for h in [o, e].into_iter().flatten() {
                    let _ = h.await;
                }
                let code = status.ok().and_then(|s| s.code()).map(|c| c as u32 as i64).unwrap_or(0);
                if code != 0 && !entry.stopped.load(Ordering::SeqCst) {
                    let first = args.first().map(String::as_str).unwrap_or("");
                    this.out(&cwd, &format!("\nflutter {first} exited with code {code}\n"), "err", channel);
                    this.finish(&cwd, channel, code);
                    return;
                }
            }
            this.finish(&cwd, channel, 0);
        });
        json!({ "ok": true })
    }

    async fn stream(self, mut s: impl AsyncRead + Unpin, cwd: String, stream: &'static str, channel: &'static str) {
        let mut dec = js::Utf8Stream::default();
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            match s.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let t = dec.push(&buf[..n]);
                    if !t.is_empty() {
                        self.out(&cwd, &t, stream, channel);
                    }
                }
            }
        }
        let rest = dec.end();
        if !rest.is_empty() {
            self.out(&cwd, &rest, stream, channel);
        }
    }

    fn finish(&self, cwd: &str, channel: &str, code: i64) {
        if self.st().procs.remove(&key(cwd, channel)).is_none() {
            return;
        }
        self.inner.emitter.emit("state", json!({ "cwd": cwd, "channel": channel, "running": null, "code": code }));
    }

    pub fn clean_get(&self, cwd: Option<&str>) -> Value {
        self.run(cwd, "clean", vec![vec!["clean".into()], vec!["pub".into(), "get".into()]])
    }

    fn device_arg(device_id: Option<&Value>) -> Result<String, Value> {
        if !js::truthy(device_id) {
            return Err(json!({ "ok": false, "error": "Pick a device first." }));
        }
        let id = js::string(device_id);
        if !safe_arg(&id) {
            return Err(json!({ "ok": false, "error": format!("Unexpected device id: {id}") }));
        }
        Ok(id)
    }

    pub fn launch(&self, cwd: Option<&str>, device_id: Option<&Value>) -> Value {
        match Self::device_arg(device_id) {
            Ok(id) => self.run(cwd, "run", vec![vec!["run".into(), "-d".into(), id]]),
            Err(e) => e,
        }
    }

    /// Device log stream (print / debugPrint from the app), whether or not it was started from here.
    pub fn logs(&self, cwd: Option<&str>, device_id: Option<&Value>) -> Value {
        match Self::device_arg(device_id) {
            Ok(id) => self.run(cwd, "logs", vec![vec!["logs".into(), "-d".into(), id]]),
            Err(e) => e,
        }
    }

    /// r = hot reload, R = hot restart, q = quit.
    pub fn input(&self, cwd: Option<&str>, key_: &str) -> Value {
        let child = cwd
            .filter(|c| !c.is_empty())
            .and_then(|c| self.st().procs.get(&key(c, "run")).cloned())
            .filter(|p| p.kind == "run")
            .and_then(|p| p.child());
        match child {
            Some(c) if matches!(key_, "r" | "R" | "q") && c.stdin.send(key_.as_bytes().to_vec()).is_ok() => json!({ "ok": true }),
            _ => json!({ "ok": false }),
        }
    }

    pub fn stop(&self, cwd: Option<&str>, channel: &str) -> Value {
        let Some(c) = cwd.filter(|c| !c.is_empty()) else { return json!({ "ok": false }) };
        let k = key(c, channel);
        let Some(p) = self.st().procs.get(&k).cloned() else { return json!({ "ok": false }) };
        p.stopped.store(true, Ordering::SeqCst);
        if p.kind == "run" {
            self.input(Some(c), "q");
        }
        // flutter run leaves dart.exe children behind if only the shell is killed; take down the tree.
        let delay = if p.kind == "run" { RUN_QUIT_GRACE } else { Duration::ZERO };
        let this = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let same = this.st().procs.get(&k).is_some_and(|x| x.serial == p.serial);
            if same {
                if let Some(child) = p.child() {
                    tokio::task::spawn_blocking(move || kill(&child));
                }
            }
        });
        json!({ "ok": true })
    }

    pub async fn devices(&self, cwd: Option<&str>) -> Value {
        ensure_adb_server().await;
        let dir = cwd
            .filter(|c| !c.is_empty() && Path::new(c).exists())
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
        let mut child = match self.start(&dir, &["devices".into(), "--machine".into()]) {
            Ok(c) => c,
            Err(e) => return json!({ "ok": false, "error": e.to_string(), "devices": [] }),
        };
        let pid = child.id();
        let mut stdout = child.stdout.take();
        drop(child.stdin.take());
        let read = async {
            let mut text = Vec::new();
            if let Some(s) = stdout.as_mut() {
                let _ = s.read_to_end(&mut text).await;
            }
            let _ = child.wait().await;
            text
        };
        // The list refreshes on its own now, so a stuck flutter devices must not hold it forever.
        match tokio::time::timeout(DEVICES_TIMEOUT, read).await {
            Ok(text) => parse_devices(&String::from_utf8_lossy(&text)),
            Err(_) => {
                if let Some(pid) = pid {
                    tokio::task::spawn_blocking(move || cdt_core::proc::kill_tree(pid));
                }
                json!({ "ok": false, "error": "flutter devices took too long to answer.", "devices": [] })
            }
        }
    }

    // ───── Device tracking ────────────────────────────────────────────────────
    /// Live device detection. While at least one page shows the Flutter panel, `adb track-devices` runs
    /// and prints a block every time an Android device or emulator connects, disconnects or changes
    /// state; each block becomes a 'devices-changed' event and the page re-reads flutter devices.
    pub fn track(&self, id: &str, on: bool) -> Value {
        {
            let mut st = self.st();
            if on {
                st.watchers.insert(id.to_string());
            } else {
                st.watchers.remove(id);
            }
            if st.watchers.is_empty() {
                drop(st);
                self.untrack();
                return json!({ "ok": true });
            }
        }
        if sdk_adb().is_none() {
            return json!({ "ok": false, "reason": "no-adb" });
        }
        self.start_tracker();
        json!({ "ok": true })
    }

    /// track() for the page in window `label`: a closed window stops watching (see window_closed).
    pub fn track_window(&self, label: &str, on: bool) -> Value {
        self.st().hooked.insert(label.to_string());
        self.track(label, on)
    }

    /// The app calls this when a window is destroyed (Electron's wc 'destroyed' hook).
    pub fn window_closed(&self, label: &str) {
        if self.st().hooked.remove(label) {
            self.track(label, false);
        }
    }

    fn start_tracker(&self) {
        {
            let mut st = self.st();
            if st.tracker.is_some() || st.track_retry.is_some() || st.track_starting || st.watchers.is_empty() {
                return;
            }
            st.track_starting = true;
        }
        let Some(adb) = sdk_adb() else {
            self.st().track_starting = false;
            return;
        };
        let this = self.clone();
        tokio::spawn(async move {
            ensure_adb_server().await;
            let go = {
                let mut st = this.st();
                st.track_starting = false;
                st.tracker.is_none() && !st.watchers.is_empty()
            };
            if go {
                this.spawn_tracker(&adb);
            }
        });
    }

    fn spawn_tracker(&self, adb: &Path) {
        let child = cdt_core::proc::command(adb)
            .arg("track-devices")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child = match child {
            Ok(c) => c,
            Err(_) => {
                self.retry_tracker();
                return;
            }
        };
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let serial = self.next_serial();
        let slot = Arc::new(Mutex::new(Some(child)));
        self.st().tracker = Some(Tracker { serial, child: slot.clone() });
        let this = self.clone();
        tokio::spawn(async move {
            let err = tokio::spawn(async move {
                if let Some(mut e) = stderr {
                    let mut sink = Vec::new();
                    let _ = e.read_to_end(&mut sink).await;
                }
            });
            if let Some(mut out) = stdout {
                let mut buf = vec![0u8; 4096];
                while let Ok(n) = out.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    this.inner.emitter.emit("devices-changed", Value::Null);
                }
            }
            let _ = err.await;
            let child = slot.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(mut c) = child {
                let _ = c.wait().await;
            }
            let mine = {
                let mut st = this.st();
                let mine = st.tracker.as_ref().is_some_and(|t| t.serial == serial);
                if mine {
                    st.tracker = None;
                }
                mine
            };
            if mine {
                this.retry_tracker();
            }
        });
    }

    /// adb exits when its server is killed (adb kill-server, SDK update); come back while still wanted.
    fn retry_tracker(&self) {
        let mut st = self.st();
        if st.watchers.is_empty() || st.track_retry.is_some() {
            return;
        }
        let this = self.clone();
        st.track_retry = Some(tokio::spawn(async move {
            tokio::time::sleep(TRACK_RETRY).await;
            this.st().track_retry = None;
            this.start_tracker();
        }));
    }

    fn untrack(&self) {
        let (retry, tracker) = {
            let mut st = self.st();
            (st.track_retry.take(), st.tracker.take())
        };
        if let Some(r) = retry {
            r.abort();
        }
        // The watcher process only, never its tree: an adb server it forked is shared with flutter run.
        if let Some(t) = tracker {
            if let Some(c) = t.child.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
                let _ = c.start_kill();
            }
        }
    }
    // ─────────────────────────────────────────────────────────

    /// At quit: every flutter process tree, waiting until each is gone, and the device watcher.
    pub fn stop_all(&self) {
        let entries: Vec<Entry> = {
            let mut st = self.st();
            st.watchers.clear();
            st.procs.drain().map(|(_, e)| e).collect()
        };
        let mut joins = Vec::new();
        for e in entries {
            e.stopped.store(true, Ordering::SeqCst);
            if let Some(c) = e.child() {
                joins.push(std::thread::spawn(move || kill(&c)));
            }
        }
        for j in joins {
            let _ = j.join();
        }
        self.untrack();
    }

    // ───── IPC ────────────────────────────────────────────────────
    /// flutter:detect, devices, track (trackWindow with the sender), cleanGet, run (launch from
    /// { cwd, deviceId }), input ({ cwd, key }), stop, logs ({ cwd, deviceId }). Not `safe`: a throw
    /// rejects the page's call.
    pub async fn call(&self, name: &str, args: &[Value], window: &str) -> CallResult {
        let m = name.strip_prefix("flutter:").unwrap_or(name);
        let a = |i: usize| args.get(i);
        let s = |v: Option<&Value>| v.and_then(Value::as_str).map(str::to_string);
        Ok(match m {
            "detect" => self.detect(s(a(0)).as_deref()),
            "devices" => self.devices(s(a(0)).as_deref()).await,
            "track" => self.track_window(window, js::truthy(a(0))),
            "cleanGet" => self.clean_get(s(a(0)).as_deref()),
            "run" => {
                let o = from(a(0), "cwd")?;
                self.launch(s(o.get("cwd")).as_deref(), o.get("deviceId"))
            }
            "input" => {
                let o = from(a(0), "cwd")?;
                self.input(s(o.get("cwd")).as_deref(), &js::string(o.get("key")))
            }
            "stop" => {
                let ch = match a(1) {
                    None | Some(Value::Null) => "run".to_string(),
                    v => js::string(v),
                };
                self.stop(s(a(0)).as_deref(), &ch)
            }
            "logs" => {
                let o = from(a(0), "cwd")?;
                self.logs(s(o.get("cwd")).as_deref(), o.get("deviceId"))
            }
            _ => return Err(format!("No handler registered for '{name}'")),
        })
    }
    // ─────────────────────────────────────────────────────────
}

/// main/ipc.js `from`: args[0][k]; reading a key of undefined / null throws.
pub(crate) fn from<'a>(v: Option<&'a Value>, first: &str) -> Result<&'a Value, String> {
    match v {
        None => Err(format!("Cannot read properties of undefined (reading '{first}')")),
        Some(Value::Null) => Err(format!("Cannot read properties of null (reading '{first}')")),
        Some(v) => Ok(v),
    }
}

/// Writes the page's keys to flutter's stdin; a closed pipe is ignored, as Node's stream did.
async fn feed(mut stdin: tokio::process::ChildStdin, mut rx: mpsc::UnboundedReceiver<Vec<u8>>) {
    let mut open = true;
    while let Some(b) = rx.recv().await {
        if open {
            open = stdin.write_all(&b).await.is_ok() && stdin.flush().await.is_ok();
        }
    }
}

fn kill(child: &ChildRef) {
    if child.exited.load(Ordering::SeqCst) {
        return;
    }
    if let Some(pid) = child.pid {
        cdt_core::proc::kill_tree(pid);
    }
}

/// flutter devices --machine output -> { ok, devices: [{ id, name, platform, emulator }] }.
pub fn parse_devices(text: &str) -> Value {
    let bad = || json!({ "ok": false, "error": "Could not read the device list from flutter devices.", "devices": [] });
    let (Some(a), Some(b)) = (text.find('['), text.rfind(']')) else { return bad() };
    if b < a {
        return bad();
    }
    let Ok(Value::Array(list)) = serde_json::from_str::<Value>(&text[a..=b]) else { return bad() };
    let mut out = Vec::new();
    for d in &list {
        if d.is_null() {
            return bad(); // d.id of null throws
        }
        let mut o = serde_json::Map::new();
        for (k, from) in [("id", "id"), ("name", "name")] {
            if let Some(v) = d.get(from) {
                o.insert(k.into(), v.clone());
            }
        }
        let platform = d.get("targetPlatform").filter(|v| js::truthy(Some(v))).cloned().unwrap_or_else(|| json!(""));
        o.insert("platform".into(), platform);
        o.insert("emulator".into(), json!(js::truthy(d.get("emulator"))));
        out.push(Value::Object(o));
    }
    json!({ "ok": true, "devices": out })
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use cdt_core::Recorder;
    use std::time::Instant;

    async fn wait_for(rec: &Recorder, what: impl Fn(&Recorder) -> bool) -> bool {
        let until = Instant::now() + Duration::from_secs(20);
        while Instant::now() < until {
            if what(rec) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        false
    }

    #[test]
    fn safe_args_and_keys() {
        assert!(safe_arg("emulator-5554"));
        assert!(safe_arg("192.168.1.5:5555"));
        assert!(safe_arg("R58M_x@y"));
        assert!(!safe_arg(""));
        assert!(!safe_arg("a b"));
        assert!(!safe_arg("a&b"));
        assert_eq!(key("C:\\Proj\\App\\", "run"), "c:\\proj\\app|run");
        assert_eq!(key("C:/Proj/x/../App", "logs"), "c:\\proj\\app|logs");
        assert_eq!(resolve("C:\\"), "C:\\");
    }

    #[test]
    fn device_list_parsing() {
        let text = "Waiting...\n[{\"id\":\"emulator-5554\",\"name\":\"sdk gphone\",\"targetPlatform\":\"android-x64\",\"emulator\":true},{\"id\":\"windows\",\"name\":\"Windows\",\"targetPlatform\":\"windows-x64\",\"emulator\":false}]\n";
        assert_eq!(
            parse_devices(text),
            json!({ "ok": true, "devices": [
                { "id": "emulator-5554", "name": "sdk gphone", "platform": "android-x64", "emulator": true },
                { "id": "windows", "name": "Windows", "platform": "windows-x64", "emulator": false },
            ] })
        );
        assert_eq!(parse_devices("[]")["devices"], json!([]));
        assert_eq!(parse_devices("No devices")["ok"], false);
        assert_eq!(parse_devices("[null]")["ok"], false);
        assert_eq!(parse_devices("[{\"id\":\"x\"}]")["devices"][0], json!({ "id": "x", "platform": "", "emulator": false }));
    }

    #[tokio::test]
    async fn refusals_match_the_js_messages() {
        let f = Flutter::new(Recorder::new());
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().to_str().unwrap();
        assert_eq!(f.detect(Some(d)), json!({ "ok": false, "running": null, "logs": false }));
        assert_eq!(f.detect(None), json!({ "ok": false, "running": null, "logs": false }));
        assert_eq!(f.clean_get(Some(d)), json!({ "ok": false, "error": "No pubspec.yaml in this folder." }));
        assert_eq!(f.logs(Some("Z:\\nope"), Some(&json!("emulator-5554"))), json!({ "ok": false, "error": "Folder not found." }));
        assert_eq!(f.launch(Some(d), None), json!({ "ok": false, "error": "Pick a device first." }));
        assert_eq!(f.launch(Some(d), Some(&json!("a b"))), json!({ "ok": false, "error": "Unexpected device id: a b" }));
        assert_eq!(f.input(Some(d), "r"), json!({ "ok": false }));
        assert_eq!(f.stop(Some(d), "run"), json!({ "ok": false }));
        assert_eq!(f.call("flutter:run", &[], "w").await, Err("Cannot read properties of undefined (reading 'cwd')".into()));
        assert!(f.call("flutter:nope", &[], "w").await.is_err());
    }

    /// A stand-in flutter.bat: prints its arguments, fails on "fail", waits for a key on "run".
    fn fake_flutter(dir: &Path) -> String {
        let bat = dir.join("fakeflutter.bat");
        std::fs::write(
            &bat,
            "@echo off\r\necho args %*\r\nif \"%1\"==\"fail\" exit /b 7\r\nif \"%1\"==\"run\" (\r\n  set /p k=\r\n  echo got key\r\n)\r\nexit /b 0\r\n",
        )
        .unwrap();
        std::fs::write(dir.join("pubspec.yaml"), "name: x\n").unwrap();
        bat.to_string_lossy().into_owned()
    }

    #[tokio::test]
    async fn clean_then_pub_get_streams_and_finishes() {
        let dir = tempfile::tempdir().unwrap();
        let rec = Recorder::new();
        let f = Flutter::with_program(rec.clone(), &fake_flutter(dir.path()));
        let d = dir.path().to_str().unwrap();
        assert_eq!(f.clean_get(Some(d)), json!({ "ok": true }));
        assert_eq!(f.clean_get(Some(d)), json!({ "ok": false, "error": "flutter clean is already running here." }));
        assert_eq!(f.detect(Some(d))["running"], "clean");
        assert!(wait_for(&rec, |r| r.named("state").len() == 2).await);
        let states = rec.named("state");
        assert_eq!(states[0], json!({ "cwd": d, "channel": "run", "running": "clean" }));
        assert_eq!(states[1], json!({ "cwd": d, "channel": "run", "running": null, "code": 0 }));
        let out: Vec<Value> = rec.named("output");
        let text: String = out.iter().map(|o| o["text"].as_str().unwrap().to_string()).collect();
        assert!(text.contains("$ flutter clean\n") && text.contains("args clean") && text.contains("$ flutter pub get\n") && text.contains("args pub get"), "{text}");
        assert!(out.iter().all(|o| o["channel"] == "run"));
        assert_eq!(f.detect(Some(d))["running"], Value::Null);
    }

    #[tokio::test]
    async fn a_failing_step_ends_the_run_with_its_code() {
        let dir = tempfile::tempdir().unwrap();
        let rec = Recorder::new();
        let f = Flutter::with_program(rec.clone(), &fake_flutter(dir.path()));
        let d = dir.path().to_str().unwrap();
        assert_eq!(f.run(Some(d), "clean", vec![vec!["fail".into()], vec!["pub".into(), "get".into()]]), json!({ "ok": true }));
        assert!(wait_for(&rec, |r| r.named("state").len() == 2).await);
        assert_eq!(rec.named("state")[1]["code"], 7);
        let errs: String = rec.named("output").iter().filter(|o| o["stream"] == "err").map(|o| o["text"].as_str().unwrap().to_string()).collect();
        assert_eq!(errs, "\nflutter fail exited with code 7\n");
        assert!(!rec.named("output").iter().any(|o| o["text"].as_str().unwrap().contains("pub get")));
    }

    #[tokio::test]
    async fn run_takes_hot_keys_on_stdin() {
        let dir = tempfile::tempdir().unwrap();
        let rec = Recorder::new();
        let f = Flutter::with_program(rec.clone(), &fake_flutter(dir.path()));
        let d = dir.path().to_str().unwrap();
        assert_eq!(f.launch(Some(d), Some(&json!("emulator-5554"))), json!({ "ok": true }));
        assert!(wait_for(&rec, |r| r.named("output").iter().any(|o| o["text"].as_str().unwrap().contains("args run -d emulator-5554"))).await);
        assert_eq!(f.input(Some(d), "x"), json!({ "ok": false }));
        assert_eq!(f.input(Some(d), "r"), json!({ "ok": true }));
        f.input(Some(d), "\n");
        let _ = f.inner.state.lock().unwrap().procs.values().next().unwrap().child().unwrap().stdin.send(b"\r\n".to_vec());
        assert!(wait_for(&rec, |r| r.named("output").iter().any(|o| o["text"].as_str().unwrap().contains("got key"))).await);
        assert!(wait_for(&rec, |r| r.named("state").len() == 2).await);
        assert_eq!(rec.named("state")[1]["code"], 0);
    }

    #[tokio::test]
    async fn stop_kills_logs_at_once() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("slow.bat"), "@echo off\r\necho started\r\nping -n 30 127.0.0.1 >nul\r\n").unwrap();
        let rec = Recorder::new();
        let f = Flutter::with_program(rec.clone(), &dir.path().join("slow.bat").to_string_lossy());
        let d = dir.path().to_str().unwrap();
        assert_eq!(f.logs(Some(d), Some(&json!("emulator-5554"))), json!({ "ok": true }));
        assert_eq!(f.detect(Some(d))["logs"], true);
        assert!(wait_for(&rec, |r| r.named("output").iter().any(|o| o["text"].as_str().unwrap().contains("started"))).await);
        let t = Instant::now();
        assert_eq!(f.stop(Some(d), "logs"), json!({ "ok": true }));
        assert!(wait_for(&rec, |r| r.named("state").len() == 2).await);
        assert!(t.elapsed() < Duration::from_secs(10));
        // Stopped: a non-zero exit is not reported as a failure.
        assert!(!rec.named("output").iter().any(|o| o["stream"] == "err"));
        assert_eq!(rec.named("state")[1]["channel"], "logs");
    }

    #[tokio::test]
    async fn tracking_follows_the_windows() {
        let f = Flutter::new(Recorder::new());
        let has_adb = sdk_adb().is_some();
        let r = f.track_window("w1", true);
        assert_eq!(r, if has_adb { json!({ "ok": true }) } else { json!({ "ok": false, "reason": "no-adb" }) });
        f.window_closed("w1");
        assert!(f.st().watchers.is_empty());
        assert!(f.st().tracker.is_none());
        assert_eq!(f.track("w2", false), json!({ "ok": true }));
        f.stop_all();
    }
}
