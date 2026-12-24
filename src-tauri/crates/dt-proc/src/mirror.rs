//! Screen mirroring for Android devices through scrcpy, one window per device.
//! scrcpy is found on PATH or in its winget package folder; the Android SDK's adb is handed to it (ADB)
//! so its own bundled adb doesn't restart the adb server flutter is using.
//!
//! A mirror shows in its own window, or docked in the side panel of one Dev Tool window (mirror_bar).
//!
//! Event (to every window): `state` `{ deviceId, running: true }` (started, docked, popped out, or its window is
//! there: `running` has the details) / `{ deviceId, running: false, error }`.
use crate::mirror_bar::{Host, Link, Note, Rect};
use crate::flutter::{ensure_adb_server, from, safe_arg, sdk_adb};
use crate::js;
use dt_core::{CallResult, Emitter};
use regex::Regex;
use serde_json::{json, Value};
use std::cmp::Ordering as Cmp;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use tokio::io::{AsyncRead, AsyncReadExt};

const INSTALL_HINT: &str = "scrcpy was not found. Install it with: winget install Genymobile.scrcpy";
const TAIL_CHARS: usize = 2000;

// ───── Finding scrcpy ────────────────────────────────────────────────────
fn on_path(name: &str) -> Option<PathBuf> {
    let out = dt_core::proc::std_command(if cfg!(windows) { "where" } else { "which" }).arg(name).output().ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8_lossy(&out.stdout).lines().map(str::trim).find(|s| !s.is_empty()).map(PathBuf::from)
}

/// `a.localeCompare(b, undefined, { numeric: true })` for version strings made of digits and dots.
fn numeric_compare(a: &str, b: &str) -> Cmp {
    fn parts(s: &str) -> Vec<(bool, String)> {
        let mut out: Vec<(bool, String)> = Vec::new();
        for c in s.chars() {
            let d = c.is_ascii_digit();
            match out.last_mut() {
                Some((ld, run)) if *ld == d => run.push(c),
                _ => out.push((d, c.to_string())),
            }
        }
        out
    }
    let (pa, pb) = (parts(a), parts(b));
    for (x, y) in pa.iter().zip(pb.iter()) {
        let o = if x.0 && y.0 {
            let (tx, ty) = (x.1.trim_start_matches('0'), y.1.trim_start_matches('0'));
            tx.len().cmp(&ty.len()).then_with(|| tx.cmp(ty))
        } else if x.0 != y.0 {
            // Punctuation sorts before digits.
            x.0.cmp(&y.0)
        } else {
            x.1.cmp(&y.1)
        };
        if o != Cmp::Equal {
            return o;
        }
    }
    pa.len().cmp(&pb.len())
}

fn from_winget() -> Option<PathBuf> {
    let root = dt_core::dirs::local_app_data().join("Microsoft").join("WinGet").join("Packages");
    let pkg_re = Regex::new(r"(?i)^Genymobile\.scrcpy").ok()?;
    let ver_re = Regex::new(r"(?i)^scrcpy-win64-v?([\d.]+)").ok()?;
    let names = |p: &Path| -> Option<Vec<String>> { Some(std::fs::read_dir(p).ok()?.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect()) };
    let pkgs: Vec<String> = names(&root)?.into_iter().filter(|d| pkg_re.is_match(d)).collect();
    let mut best: Option<(PathBuf, String)> = None;
    for p in pkgs {
        let Some(subs) = names(&root.join(&p)) else { continue };
        for s in subs {
            let exe = root.join(&p).join(&s).join("scrcpy.exe");
            let Some(m) = ver_re.captures(&s) else { continue };
            if !exe.exists() {
                continue;
            }
            let v = m[1].to_string();
            if best.as_ref().is_none_or(|b| numeric_compare(&v, &b.1) == Cmp::Greater) {
                best = Some((exe, v));
            }
        }
    }
    best.map(|b| b.0)
}

pub fn find_scrcpy() -> Option<PathBuf> {
    on_path("scrcpy").or_else(from_winget)
}

/// The scrcpy window title: the device name kept to plain characters.
fn window_title(name: Option<&Value>, device_id: &str) -> String {
    let raw = if js::truthy(name) { js::string(name) } else { device_id.to_string() };
    let clean: String = raw.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ' ' | '.' | '(' | ')' | '·' | '-')).collect();
    format!("{clean} · Dev Tool")
}

/// The last lines that look like an error, or the exit code.
fn exit_error(tail: &str, code: i64) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"(?i)error|failed").unwrap_or_else(|_| Regex::new("$^").expect("empty regex")));
    let lines: Vec<&str> = tail.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).filter(|l| re.is_match(l)).collect();
    let picked = lines[lines.len().saturating_sub(3)..].join("\n");
    if picked.is_empty() {
        format!("scrcpy exited with code {code}")
    } else {
        picked
    }
}
// ─────────────────────────────────────────────────────────

// ───── Mirror ────────────────────────────────────────────────────
struct Proc {
    device_id: String,
    serial: u64,
    pid: Option<u32>,
    name: String,
    /// The Dev Tool window it was started from or last docked in; the strip's dock button goes there.
    home: String,
    docked: bool,
    link: Arc<Link>,
}

/// Window label -> the window to dock in: its label and handle. A closed one gives another main window.
pub type FindHost = Arc<dyn Fn(&str) -> Option<(String, isize)> + Send + Sync>;

struct Inner {
    procs: Mutex<Vec<Proc>>, // device id -> scrcpy, in start order
    serial: AtomicU64,
    emitter: Emitter,
    find_host: OnceLock<FindHost>,
}

#[derive(Clone)]
pub struct Mirror {
    inner: Arc<Inner>,
}

impl Mirror {
    pub fn new(emitter: Emitter) -> Self {
        Mirror { inner: Arc::new(Inner { procs: Mutex::new(Vec::new()), serial: AtomicU64::new(0), emitter, find_host: OnceLock::new() }) }
    }

    fn procs(&self) -> MutexGuard<'_, Vec<Proc>> {
        self.inner.procs.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn find(&self) -> Option<PathBuf> {
        find_scrcpy()
    }

    pub fn set_find_host(&self, find: FindHost) {
        let _ = self.inner.find_host.set(find);
    }

    /// The live mirrors. here: docked in this window. ready: the phone's screen is up.
    pub fn running(&self, window: &str) -> Value {
        json!(self
            .procs()
            .iter()
            .map(|p| json!({ "deviceId": p.device_id, "name": p.name, "docked": p.docked, "here": p.docked && p.home == window, "ready": p.link.ready() }))
            .collect::<Vec<_>>())
    }

    fn changed(&self, id: &str) {
        self.inner.emitter.emit("state", json!({ "deviceId": id, "running": true }));
    }

    // ───── Side panel ────────────────────────────────────────────────────
    fn host(&self, window: &str) -> Option<(String, isize)> {
        self.inner.find_host.get().and_then(|f| f(window))
    }

    /// Into a window's side panel. It stays out of sight until that page reports the panel's area.
    pub fn dock(&self, id: &str, window: &str) -> Value {
        let Some((label, hwnd)) = self.host(window) else { return json!({ "ok": false, "error": "No Dev Tool window to show it in." }) };
        let link = match self.procs().iter_mut().find(|p| p.device_id == id) {
            Some(p) => {
                if p.docked && p.home == label {
                    return json!({ "ok": true });
                }
                (p.home, p.docked) = (label, true);
                p.link.clone()
            }
            None => return json!({ "ok": false }),
        };
        link.set_host(Some(Host { hwnd, area: None }));
        self.changed(id);
        json!({ "ok": true })
    }

    /// Back to a window of its own.
    pub fn undock(&self, id: &str) -> Value {
        let link = match self.procs().iter_mut().find(|p| p.device_id == id && p.docked) {
            Some(p) => {
                p.docked = false;
                p.link.clone()
            }
            None => return json!({ "ok": false }),
        };
        link.set_host(None);
        self.changed(id);
        json!({ "ok": true })
    }

    /// The panel's area in its window (physical pixels), or None while something else is there.
    fn area(&self, id: &str, window: &str, area: Option<Rect>) -> Value {
        let link = self.procs().iter().find(|p| p.device_id == id && p.docked && p.home == window).map(|p| p.link.clone());
        let Some((link, host)) = link.and_then(|l| l.host().map(|h| (l, h))) else { return json!({ "ok": false }) };
        link.set_host(Some(Host { area, ..host }));
        json!({ "ok": true })
    }

    fn docked_in(&self, window: &str) -> Vec<(String, Arc<Link>)> {
        self.procs().iter().filter(|p| p.docked && p.home == window).map(|p| (p.device_id.clone(), p.link.clone())).collect()
    }

    /// The window's page starts over: out of sight until it reports the area again.
    pub fn window_reloaded(&self, window: &str) {
        for (_, link) in self.docked_in(window) {
            if let Some(h) = link.host() {
                link.set_host(Some(Host { area: None, ..h }));
            }
        }
    }

    /// The app calls this when a window is destroyed. Windows destroys a docked mirror's window with it.
    pub fn window_closed(&self, window: &str) {
        for (id, _) in self.docked_in(window) {
            self.stop(&id);
        }
    }
    // ─────────────────────────────────────────────────────────

    fn has(&self, id: &str) -> bool {
        self.procs().iter().any(|p| p.device_id == id)
    }

    /// audio: where the phone's sound plays. 'phone' keeps it on the phone (--no-audio), 'both' plays it on
    /// the phone and the PC (--audio-dup, Android 13+), anything else forwards it to the PC (scrcpy's default).
    /// dock: it opens in window's side panel.
    pub async fn start(&self, device_id: Option<&Value>, name: Option<&Value>, audio: Option<&Value>, dock: bool, window: &str) -> Value {
        let id = js::string(device_id);
        if !js::truthy(device_id) || !safe_arg(&id) {
            return json!({ "ok": false, "error": "Pick an Android device first." });
        }
        if self.has(&id) {
            if dock {
                self.dock(&id, window);
            }
            return json!({ "ok": true, "already": true });
        }
        let host = if dock { self.host(window) } else { None };
        let Some(exe) = self.find() else { return json!({ "ok": false, "error": INSTALL_HINT }) };
        // Stop kills scrcpy's whole tree, so the adb server must not be one of its children.
        ensure_adb_server().await;
        let mut args = vec!["-s".to_string(), id.clone(), "--window-title".into(), window_title(name, &id)];
        match audio.and_then(Value::as_str) {
            Some("phone") => args.push("--no-audio".into()),
            Some("both") => args.push("--audio-dup".into()),
            _ => {}
        }
        if host.is_some() {
            // Off every screen until the strip has docked it.
            args.extend(["--window-x=-30000".to_string(), "--window-y=-30000".into()]);
        }
        // CREATE_NO_WINDOW drops only the console scrcpy.exe would get; its SDL mirror window still shows.
        let mut cmd = dt_core::proc::command(&exe);
        cmd.args(&args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(dir) = exe.parent() {
            cmd.current_dir(dir);
        }
        if let Some(adb) = sdk_adb() {
            cmd.env("ADB", adb);
        }
        let serial = self.inner.serial.fetch_add(1, Ordering::SeqCst) + 1;
        let mut child = {
            let mut procs = self.procs();
            if procs.iter().any(|p| p.device_id == id) {
                return json!({ "ok": true, "already": true });
            }
            match cmd.spawn() {
                Ok(c) => {
                    let link = Link::new(host.as_ref().map(|h| Host { hwnd: h.1, area: None }));
                    procs.push(Proc {
                        device_id: id.clone(),
                        serial,
                        pid: c.id(),
                        name: if js::truthy(name) { js::string(name) } else { id.clone() },
                        docked: host.is_some(),
                        home: host.map_or_else(|| window.to_string(), |h| h.0),
                        link: link.clone(),
                    });
                    // Rotate and fullscreen buttons on the mirror window, once it shows.
                    if let Some(pid) = c.id() {
                        let (this, device) = (self.clone(), id.clone());
                        let note = Arc::new(move |n: Note| match n {
                            Note::Ready => this.changed(&device),
                            Note::Dock => {
                                let home = this.procs().iter().find(|p| p.device_id == device).map(|p| p.home.clone());
                                if let Some(home) = home {
                                    this.dock(&device, &home);
                                }
                            }
                        });
                        crate::mirror_bar::attach(pid, id.clone(), link, note);
                    }
                    c
                }
                Err(e) => return json!({ "ok": false, "error": e.to_string() }),
            }
        };
        self.inner.emitter.emit("state", json!({ "deviceId": id, "running": true }));
        let tail = Arc::new(Mutex::new(String::new()));
        let o = child.stdout.take().map(|s| tokio::spawn(keep(s, tail.clone())));
        let e = child.stderr.take().map(|s| tokio::spawn(keep(s, tail.clone())));
        let this = self.clone();
        tokio::spawn(async move {
            let status = child.wait().await;
            for h in [o, e].into_iter().flatten() {
                let _ = h.await;
            }
            let code = match status {
                Ok(s) => s.code().map(|c| c as u32 as i64).unwrap_or(0),
                Err(err) => {
                    tail.lock().unwrap_or_else(|e| e.into_inner()).push_str(&err.to_string());
                    0
                }
            };
            this.procs().retain(|p| !(p.device_id == id && p.serial == serial));
            let error = if code != 0 { json!(exit_error(&tail.lock().unwrap_or_else(|e| e.into_inner()), code)) } else { Value::Null };
            this.inner.emitter.emit("state", json!({ "deviceId": id, "running": false, "error": error }));
        });
        json!({ "ok": true })
    }

    /// The device's scrcpy tree; its exit reports the state.
    pub fn stop(&self, device_id: &str) -> Value {
        let pid = match self.procs().iter().find(|p| p.device_id == device_id) {
            Some(p) => p.pid,
            None => return json!({ "ok": false }),
        };
        if let Some(pid) = pid {
            std::thread::spawn(move || dt_core::proc::kill_tree(pid));
        }
        json!({ "ok": true })
    }

    /// At quit: every scrcpy tree, waiting until each is gone.
    pub fn stop_all(&self) {
        let pids: Vec<u32> = self.procs().iter().filter_map(|p| p.pid).collect();
        let joins: Vec<_> = pids.into_iter().map(|pid| std::thread::spawn(move || dt_core::proc::kill_tree(pid))).collect();
        for j in joins {
            let _ = j.join();
        }
    }

    // ───── IPC ────────────────────────────────────────────────────
    /// mirror:start ({ deviceId, name, audio, dock }), mirror:stop (deviceId), mirror:running, mirror:dock (deviceId),
    /// mirror:undock (deviceId), mirror:area ({ deviceId, area: { x, y, w, h } | null }), mirror:rotate
    /// ({ deviceId, right }). Not `safe`.
    pub async fn call(&self, name: &str, args: &[Value], window: &str) -> CallResult {
        let m = name.strip_prefix("mirror:").unwrap_or(name);
        Ok(match m {
            "start" => {
                let o = from(args.first(), "deviceId")?;
                self.start(o.get("deviceId"), o.get("name"), o.get("audio"), js::truthy(o.get("dock")), window).await
            }
            "stop" => self.stop(&js::string(args.first())),
            "running" => self.running(window),
            "dock" => self.dock(&js::string(args.first()), window),
            "undock" => self.undock(&js::string(args.first())),
            "area" => {
                let o = from(args.first(), "deviceId")?;
                self.area(&js::string(o.get("deviceId")), window, o.get("area").and_then(area_rect))
            }
            "rotate" => {
                let o = from(args.first(), "deviceId")?;
                let id = js::string(o.get("deviceId"));
                let link = self.procs().iter().find(|p| p.device_id == id).map(|p| p.link.clone());
                if let Some(l) = &link {
                    l.rotate(js::truthy(o.get("right")));
                }
                json!({ "ok": link.is_some() })
            }
            _ => return Err(format!("No handler registered for '{name}'")),
        })
    }
    // ─────────────────────────────────────────────────────────
}

/// `{ x, y, w, h }` in physical pixels; None when it is not a real area.
fn area_rect(v: &Value) -> Option<Rect> {
    let n = |k: &str| v.get(k).and_then(Value::as_f64).filter(|n| n.abs() < 100_000.0).map(|n| n.round() as i32);
    let (x, y, w, h) = (n("x")?, n("y")?, n("w")?, n("h")?);
    (w > 0 && h > 0).then_some(Rect { left: x, top: y, right: x + w, bottom: y + h })
}

/// Keeps the last TAIL_CHARS of scrcpy's output for the exit error.
async fn keep(mut s: impl AsyncRead + Unpin, tail: Arc<Mutex<String>>) {
    let mut buf = vec![0u8; 4096];
    while let Ok(n) = s.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let mut t = tail.lock().unwrap_or_else(|e| e.into_inner());
        t.push_str(&String::from_utf8_lossy(&buf[..n]));
        if js::utf16_len(&t) > TAIL_CHARS {
            *t = js::tail(&t, TAIL_CHARS);
        }
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use dt_core::Recorder;

    #[test]
    fn versions_compare_numerically() {
        assert_eq!(numeric_compare("3.10", "3.9"), Cmp::Greater);
        assert_eq!(numeric_compare("2.4", "2.4.1"), Cmp::Less);
        assert_eq!(numeric_compare("3.1", "3.1"), Cmp::Equal);
    }

    #[test]
    fn titles_and_exit_errors() {
        assert_eq!(window_title(Some(&json!("Pixel 7 <Pro>")), "x"), "Pixel 7 Pro · Dev Tool");
        assert_eq!(window_title(None, "emulator-5554"), "emulator-5554 · Dev Tool");
        assert_eq!(exit_error("INFO: x\r\nERROR: a\r\nb failed\r\nError c\r\nERROR d\n", 1), "b failed\nError c\nERROR d");
        assert_eq!(exit_error("all fine", 2), "scrcpy exited with code 2");
    }

    #[tokio::test]
    async fn refusals_and_calls() {
        let m = Mirror::new(Recorder::new());
        assert_eq!(m.start(None, None, None, false, "w").await, json!({ "ok": false, "error": "Pick an Android device first." }));
        assert_eq!(m.start(Some(&json!("a;b")), None, None, true, "w").await["error"], "Pick an Android device first.");
        assert_eq!(m.stop("emulator-5554"), json!({ "ok": false }));
        assert_eq!(m.call("mirror:running", &[], "w").await.unwrap(), json!([]));
        assert_eq!(m.call("mirror:start", &[], "w").await, Err("Cannot read properties of undefined (reading 'deviceId')".into()));
        m.stop_all();
    }

    #[tokio::test]
    async fn docking_follows_the_window() {
        let rec = Recorder::new();
        let m = Mirror::new(rec);
        m.set_find_host(Arc::new(|w| Some((if w == "gone" { "main" } else { w }.to_string(), 7))));
        let link = Link::new(None);
        m.procs().push(Proc { device_id: "a".into(), serial: 1, pid: None, name: "Pixel".into(), home: "main".into(), docked: false, link: link.clone() });
        let area = |x: i32| json!({ "deviceId": "a", "area": { "x": x, "y": 2, "w": 30, "h": 40 } });
        assert_eq!(m.call("mirror:area", &[area(1)], "main").await.unwrap()["ok"], false); // not docked
        assert_eq!(m.call("mirror:dock", &[json!("a")], "main-2").await.unwrap()["ok"], true);
        assert_eq!(link.host(), Some(Host { hwnd: 7, area: None }));
        assert_eq!(m.running("main-2"), json!([{ "deviceId": "a", "name": "Pixel", "docked": true, "here": true, "ready": false }]));
        assert_eq!(m.running("main")[0]["here"], false);
        assert_eq!(m.call("mirror:area", &[area(1)], "main").await.unwrap()["ok"], false); // another window's
        m.call("mirror:area", &[area(1)], "main-2").await.unwrap();
        assert_eq!(link.host().unwrap().area, Some(Rect { left: 1, top: 2, right: 31, bottom: 42 }));
        m.window_reloaded("main-2");
        assert_eq!(link.host().unwrap().area, None);
        assert_eq!(m.undock("a")["ok"], true);
        assert_eq!(link.host(), None);
        assert_eq!(m.undock("a")["ok"], false);
        m.dock("a", "gone");
        assert_eq!(m.running("main")[0]["here"], true);
        assert_eq!(m.dock("b", "main")["ok"], false);
    }
}
