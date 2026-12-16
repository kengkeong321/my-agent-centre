// The windows: the primary and folder main windows, the Agents window and
// the GitHub window. Every kind loads the same renderer/index.html, put in its mode by the query string
// (renderer/lib/window-kind.js). Labels: "main" (the first main window), "main-2", "main-3", …,
// "agents", "github". A window is addressed by its label everywhere.
use serde_json::{json, Value};
use crate::window_state::{self, Entry};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{mpsc, Arc, Mutex, OnceLock, Weak};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const AGENTS: &str = "agents";
pub const GITHUB: &str = "github";
/// The GitHub window's own AppUserModelID: Windows groups taskbar buttons by this id, so the GitHub
/// window gets a button of its own instead of stacking under Dev Tool (bundle id com.bantu2u.dev-tool).
const GITHUB_AUMID: &str = "com.bantu2u.dev-tool.github";
/// Launch argument of the pinned GitHub button: start (or reach the running app) on the GitHub window only.
pub const GITHUB_ARG: &str = "--github";

type Validate = Arc<dyn Fn(&str) -> Value + Send + Sync>;
type WithinReal = Arc<dyn Fn(&str, &str) -> Value + Send + Sync>;
type Hook = Arc<dyn Fn() + Send + Sync>;

#[derive(Clone, Copy, Debug, Default)]
struct Bounds {
    x: Option<f64>,
    y: Option<f64>,
    width: f64,
    height: f64,
    maximized: bool,
}

#[derive(Default)]
struct Inner {
    primary: Option<String>,
    next: u32,
    /// main windows' project filters (label -> folder), reported by each page (window:setProject).
    project: HashMap<String, String>,
    /// the last restored-down bounds of each window (getNormalBounds()).
    normal: HashMap<String, Bounds>,
    /// zoom level per window (factor 1.2^level).
    zoom: HashMap<String, f64>,
    /// What reopens each main window next launch (window_state.rs): kind, chat, physical geometry.
    /// The folder filter is `project` above, merged in when saved.
    saved: HashMap<String, Entry>,
    /// Main windows the user closed while others stayed open: left out of the saved set.
    closed: HashSet<String>,
    quitting: bool,
    tray: bool,
    /// A main window opened this run. A run started on the GitHub window alone (--github) never saves
    /// the main-window set, so the windows of the last full run still reopen.
    had_main: bool,
    /// The spare: a hidden main window built ahead of time on renderer/spare.html, so a folder opens
    /// without waiting for WebView2 (seconds). Left out of pages() until it is taken. Ready once loaded.
    spare: Option<String>,
    spare_started: bool,
    spare_ready: bool,
}

pub struct Windows {
    app: AppHandle,
    user_dir: PathBuf,
    inner: Mutex<Inner>,
    /// folders.validate(p): { ok, path } or { ok:false, error }.
    pub validate: OnceLock<Validate>,
    /// explorer.withinReal(root, rel): { ok, root, rel, abs } or { ok:false, error }.
    pub within_real: OnceLock<WithinReal>,
    /// Window focus: vscode / usage / mcpLive onFocus.
    pub on_focus: OnceLock<Hook>,
    /// config.ui.minimizeToTray, read on close.
    pub minimize_to_tray: OnceLock<Arc<dyn Fn() -> bool + Send + Sync>>,
    /// DT_SCREENSHOT: which window kind is captured (devshot.rs).
    shot_kind: Option<String>,
    /// A window closed (label): its terminals and Flutter tracking go with it.
    pub on_closed: OnceLock<Arc<dyn Fn(&str) + Send + Sync>>,
    /// A window's page reloaded or crashed and came back: shells it owned are gone from the page.
    pub on_reload: OnceLock<Arc<dyn Fn(&str) + Send + Sync>>,
    /// Wakes the writer of windows-state.json (debounced).
    persist_tx: Mutex<mpsc::Sender<()>>,
    /// The event-loop thread (Windows::new runs in setup): it never waits for the spare to load.
    main_thread: std::thread::ThreadId,
}

// ───── Helpers ────────────────────────────────────────────────────
/// A new main window's query: its folder, and what to start on there.
fn main_query(project: Option<&str>, new_session: bool, session: &Option<String>, open_file: &Option<String>) -> String {
    let mut pairs: Vec<(&str, String)> = vec![];
    if let Some(p) = project {
        pairs.push(("project", p.to_string()));
        if new_session {
            pairs.push(("new", "1".into()));
        }
        if let Some(s) = session {
            pairs.push(("session", s.clone()));
        }
        if let Some(f) = open_file {
            pairs.push(("open", f.clone()));
        }
    }
    query(&pairs)
}

fn kind_of(label: &str) -> &str {
    if label == AGENTS || label == GITHUB {
        label
    } else if crate::browser::is_browser(label) {
        "browser"
    } else {
        "main"
    }
}

/// encodeURIComponent-style escaping of the query string.
fn enc(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}
/// make()'s query for the spare window: it loads renderer/spare.html instead of the app.
const SPARE: &str = "\u{0}spare";
const SPARE_PAGE: &str = "spare.html";

fn query(pairs: &[(&str, String)]) -> String {
    pairs.iter().map(|(k, v)| format!("{}={}", enc(k), enc(v))).collect::<Vec<_>>().join("&")
}
// ─────────────────────────────────────────────────────────

impl Windows {
    pub fn new(app: AppHandle, user_dir: PathBuf, shot_kind: Option<String>) -> Arc<Self> {
        let (tx, rx) = mpsc::channel();
        let me = Arc::new(Windows {
            app,
            user_dir,
            inner: Mutex::new(Inner { next: 1, ..Default::default() }),
            validate: OnceLock::new(),
            within_real: OnceLock::new(),
            on_focus: OnceLock::new(),
            minimize_to_tray: OnceLock::new(),
            shot_kind,
            on_closed: OnceLock::new(),
            on_reload: OnceLock::new(),
            persist_tx: Mutex::new(tx),
            main_thread: std::thread::current().id(),
        });
        Self::spawn_writer(Arc::downgrade(&me), rx);
        me
    }

    pub fn app_handle(&self) -> &AppHandle {
        &self.app
    }

    pub fn set_quitting(&self) {
        // Saved now, while every window is still open: a change in the last 300 ms would miss the debounce.
        self.write_state();
        self.inner.lock().unwrap().quitting = true;
    }
    pub fn set_tray(&self, on: bool) {
        self.inner.lock().unwrap().tray = on;
    }

    fn validate(&self, p: &str) -> Value {
        match self.validate.get() {
            Some(f) => f(p),
            None => json!({ "ok": true, "path": p }),
        }
    }

    // ───── Lookup ────────────────────────────────────────────────────
    /// This app's own pages: every window but the browser panes (browser.rs), which show other sites.
    /// The spare window (not yet taken) is not one of them.
    pub fn pages(&self) -> Vec<WebviewWindow> {
        let spare = self.inner.lock().unwrap().spare.clone();
        self.app.webview_windows().into_values().filter(|w| kind_of(w.label()) != "browser" && Some(w.label()) != spare.as_deref()).collect()
    }
    pub fn main_windows(&self) -> Vec<WebviewWindow> {
        let mut v: Vec<WebviewWindow> = self.pages().into_iter().filter(|w| kind_of(w.label()) == "main").collect();
        v.sort_by_key(|w| w.label().trim_start_matches("main").trim_start_matches('-').parse::<u32>().unwrap_or(1));
        v
    }
    pub fn primary(&self) -> Option<WebviewWindow> {
        let l = self.inner.lock().unwrap().primary.clone()?;
        self.app.get_webview_window(&l)
    }
    pub fn get(&self, label: &str) -> Option<WebviewWindow> {
        self.app.get_webview_window(label)
    }
    /// The main window already showing a folder (None: one on "All projects"), other than `except`.
    pub fn window_on(&self, folder: Option<&str>, except: Option<&str>) -> Option<WebviewWindow> {
        let proj = self.inner.lock().unwrap().project.clone();
        self.main_windows().into_iter().find(|w| {
            if Some(w.label()) == except {
                return false;
            }
            match (folder, proj.get(w.label())) {
                (None, p) => p.map_or(true, |s| s.is_empty()),
                (Some(f), Some(p)) => dt_core::paths::same(p, f),
                (Some(_), None) => false,
            }
        })
    }
    /// The window a session's toast belongs to: the one on its folder, else one on "All projects".
    pub fn owner_window(&self, project: Option<&str>) -> Option<WebviewWindow> {
        let project = project.filter(|p| !p.is_empty());
        project
            .and_then(|p| self.window_on(Some(p), None))
            .or_else(|| project.and_then(dt_core::paths::git_root).and_then(|r| self.window_on(Some(&r), None)))
            .or_else(|| self.window_on(None, None))
    }
    pub fn bring_up(w: &WebviewWindow) {
        if w.is_minimized().unwrap_or(false) {
            let _ = w.unminimize();
        }
        let _ = w.show();
        let _ = w.set_focus();
    }
    pub fn set_project(&self, label: &str, p: Option<String>) {
        {
            let mut i = self.inner.lock().unwrap();
            match p.filter(|s| !s.is_empty()) {
                Some(p) => {
                    i.project.insert(label.to_string(), p);
                }
                None => {
                    i.project.remove(label);
                }
            }
        }
        self.persist();
    }
    /// window:setSession — the chat a main window shows: a session (and its folder), or the New session
    /// screen's folder, or neither.
    pub fn set_session(&self, label: &str, session: Option<String>, session_folder: Option<String>, new_in: Option<String>) {
        {
            let mut i = self.inner.lock().unwrap();
            let Some(e) = i.saved.get_mut(label) else { return };
            e.session = session;
            e.session_folder = session_folder;
            e.new_in = new_in;
        }
        self.persist();
    }
    // ─────────────────────────────────────────────────────────

    // ───── Sending ────────────────────────────────────────────────────
    pub fn send(&self, label: &str, ch: &str, payload: Value) {
        let _ = self.app.emit_to(tauri::EventTarget::webview_window(label), ch, payload);
    }
    pub fn broadcast(&self, ch: &str, payload: Value) {
        for w in self.pages() {
            self.send(w.label(), ch, payload.clone());
        }
    }
    pub fn send_mains(&self, ch: &str, payload: Value) {
        for w in self.main_windows() {
            self.send(w.label(), ch, payload.clone());
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Bounds ────────────────────────────────────────────────────
    fn bounds_path(&self, kind: &str) -> PathBuf {
        self.user_dir.join(match kind {
            AGENTS => "agents-window.json",
            GITHUB => "github-window.json",
            _ => "window.json",
        })
    }
    fn read_bounds(&self, kind: &str, default: (f64, f64)) -> Bounds {
        let mut b = Bounds { width: default.0, height: default.1, ..Default::default() };
        if let Ok(v) = std::fs::read_to_string(self.bounds_path(kind)).map_err(|_| ()).and_then(|s| serde_json::from_str::<Value>(&s).map_err(|_| ())) {
            b.x = v["x"].as_f64();
            b.y = v["y"].as_f64();
            b.width = v["width"].as_f64().unwrap_or(b.width);
            b.height = v["height"].as_f64().unwrap_or(b.height);
            b.maximized = v["maximized"].as_bool().unwrap_or(false);
        }
        self.on_screen(b)
    }
    /// Bounds saved on a monitor that is no longer attached land off-screen: drop x/y so it centres.
    fn on_screen(&self, mut b: Bounds) -> Bounds {
        let (Some(x), Some(y)) = (b.x, b.y) else { return b };
        let monitors = self.app.available_monitors().unwrap_or_default();
        let hit = monitors.iter().any(|m| {
            let s = m.scale_factor();
            let a = m.work_area();
            let (ax, ay) = (a.position.x as f64 / s, a.position.y as f64 / s);
            let (aw, ah) = (a.size.width as f64 / s, a.size.height as f64 / s);
            x < ax + aw && x + b.width > ax && y < ay + ah && y + b.height > ay
        });
        if !hit {
            b.x = None;
            b.y = None;
        }
        b
    }
    fn track_normal(&self, w: &WebviewWindow) {
        if w.is_maximized().unwrap_or(false) || w.is_minimized().unwrap_or(false) {
            return;
        }
        let s = w.scale_factor().unwrap_or(1.0);
        let (Ok(p), Ok(sz)) = (w.outer_position(), w.inner_size()) else { return };
        let b = Bounds { x: Some(p.x as f64 / s), y: Some(p.y as f64 / s), width: sz.width as f64 / s, height: sz.height as f64 / s, maximized: false };
        self.inner.lock().unwrap().normal.insert(w.label().to_string(), b);
    }
    fn save_bounds(&self, w: &WebviewWindow, save_maximized: bool) {
        let kind = kind_of(w.label()).to_string();
        let b = self.inner.lock().unwrap().normal.get(w.label()).copied();
        let Some(b) = b else { return };
        let mut v = json!({ "x": b.x, "y": b.y, "width": b.width, "height": b.height });
        if save_maximized {
            v["maximized"] = json!(w.is_maximized().unwrap_or(false));
        }
        let _ = std::fs::write(self.bounds_path(&kind), v.to_string());
    }
    // ─────────────────────────────────────────────────────────

    // ───── Saved windows (windows-state.json) ────────────────────────────────────────────────────
    /// One writer thread: a burst of changes (a window being dragged) is written once, 300 ms after the last.
    fn spawn_writer(me: Weak<Self>, rx: mpsc::Receiver<()>) {
        std::thread::spawn(move || {
            while rx.recv().is_ok() {
                while rx.recv_timeout(Duration::from_millis(300)).is_ok() {}
                let Some(w) = me.upgrade() else { break };
                w.write_state();
            }
        });
    }
    fn persist(&self) {
        let _ = self.persist_tx.lock().unwrap().send(());
    }
    /// The open main windows in label order, as they reopen next launch. None while quitting: windows
    /// closing on the way out must not shrink the set.
    fn snapshot(&self) -> Option<Vec<Entry>> {
        let open: Vec<String> = self.main_windows().iter().map(|w| w.label().to_string()).collect();
        let i = self.inner.lock().unwrap();
        let kept = window_state::kept(&open, &i.closed, i.quitting)?;
        Some(
            kept.iter()
                .filter_map(|l| {
                    let mut e = i.saved.get(l)?.clone();
                    e.project = i.project.get(l).cloned();
                    Some(e)
                })
                .collect(),
        )
    }
    fn write_state(&self) {
        // A screenshot run never overwrites the windows the real app reopens.
        if crate::devshot::active() || !self.inner.lock().unwrap().had_main {
            return;
        }
        if let Some(list) = self.snapshot() {
            if let Err(e) = window_state::write(&self.user_dir, &list) {
                eprintln!("windows: saving {} failed: {e}", window_state::FILE);
            }
        }
    }
    /// Records a main window's physical position, restored-down size and maximized state.
    fn capture(&self, w: &WebviewWindow) {
        if kind_of(w.label()) != "main" || w.is_minimized().unwrap_or(false) {
            return;
        }
        let max = w.is_maximized().unwrap_or(false);
        let Ok(p) = w.outer_position() else { return };
        let size = w.inner_size().ok();
        {
            let mut i = self.inner.lock().unwrap();
            let Some(e) = i.saved.get_mut(w.label()) else { return };
            // Maximized: the position names the monitor it is maximized on; the size stays the restored-down one.
            e.x = Some(p.x);
            e.y = Some(p.y);
            e.maximized = max;
            if let (false, Some(s)) = (max, size) {
                e.width = s.width;
                e.height = s.height;
            }
        }
        self.persist();
    }
    /// The saved physical rectangle, when it still overlaps an attached monitor.
    fn placeable(&self, e: &Entry) -> Option<window_state::Rect> {
        let (x, y) = (e.x?, e.y?);
        if e.width == 0 || e.height == 0 {
            return None;
        }
        let areas: Vec<window_state::Rect> = self
            .app
            .available_monitors()
            .unwrap_or_default()
            .iter()
            .map(|m| {
                let a = m.work_area();
                (a.position.x, a.position.y, a.size.width, a.size.height)
            })
            .collect();
        let r = (x, y, e.width, e.height);
        window_state::on_a_monitor(r, &areas).then_some(r)
    }
    // ─────────────────────────────────────────────────────────

    // ───── makeWindow ────────────────────────────────────────────────────
    #[allow(clippy::too_many_arguments)]
    fn make(self: &Arc<Self>, label: &str, b: Bounds, min: (f64, f64), title: &str, title_bar: bool, maximize: bool, q: &str, phys: Option<window_state::Rect>) -> tauri::Result<WebviewWindow> {
        let url = if q == SPARE {
            format!("renderer/{SPARE_PAGE}")
        } else if q.is_empty() {
            "renderer/index.html".to_string()
        } else {
            format!("renderer/index.html?{q}")
        };
        let kind = kind_of(label).to_string();
        let shot = self.shot_kind.as_deref() == Some(kind.as_str()) && (kind != "main" || self.inner.lock().unwrap().primary.as_deref() == Some(label));
        let me_load = Arc::clone(self);
        let loaded = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut builder = WebviewWindowBuilder::new(&self.app, label, WebviewUrl::App(url.into()))
            .title(title)
            .inner_size(b.width, b.height)
            .min_inner_size(min.0, min.1)
            .background_color(tauri::window::Color(0x1f, 0x1f, 0x1f, 0xff))
            .decorations(!title_bar)
            .shadow(true)
            .visible(false)
            .zoom_hotkeys_enabled(false)
            .disable_drag_drop_handler()
            .on_page_load(move |w, p| {
                // The spare's blank page: ready to be taken; it stays hidden and is not a reload.
                if p.url().path().ends_with(SPARE_PAGE) {
                    if matches!(p.event(), tauri::webview::PageLoadEvent::Finished) {
                        let mut i = me_load.inner.lock().unwrap();
                        if i.spare.as_deref() == Some(w.label()) {
                            i.spare_ready = true;
                        }
                    }
                    return;
                }
                if matches!(p.event(), tauri::webview::PageLoadEvent::Started) && loaded.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    if let Some(f) = me_load.on_reload.get() {
                        f(w.label());
                    }
                }
                if matches!(p.event(), tauri::webview::PageLoadEvent::Finished) {
                    let _ = w.show();
                    if shot {
                        crate::devshot::run(w.app_handle().clone(), w.label().to_string());
                    }
                }
            })
            .on_navigation(|url| url.host_str() == Some("tauri.localhost") || url.scheme() == "tauri")
            .on_new_window(|url, _| {
                // window.open: http(s) goes to the browser, everything else is refused (setWindowOpenHandler).
                if matches!(url.scheme(), "http" | "https") {
                    let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
                }
                tauri::webview::NewWindowResponse::Deny
            });
        // The GitHub window has its own taskbar button (set_taskbar_id below), drawn with this icon.
        let icon_bytes: &[u8] = if label == GITHUB { include_bytes!("../icons/github-window.png") } else { include_bytes!("../icons/icon.png") };
        if let Ok(icon) = tauri::image::Image::from_bytes(icon_bytes) {
            builder = builder.icon(icon)?;
        }
        if let (Some(x), Some(y)) = (b.x, b.y) {
            builder = builder.position(x, y);
        } else {
            builder = builder.center();
        }
        let w = builder.build()?;
        if label == GITHUB {
            // Before the first show(), so its very first taskbar button is already the separate one.
            set_taskbar_id(&w, github_ident(&self.user_dir));
        }
        if let Some((x, y, width, height)) = phys {
            // Position first: crossing to a monitor of another scale resizes the window, then the size wins.
            let _ = w.set_position(tauri::PhysicalPosition::new(x, y));
            let _ = w.set_size(tauri::PhysicalSize::new(width, height));
        }
        if title_bar {
            fill_maximized_gap(&w);
        }
        if maximize {
            let _ = w.maximize();
        }
        enable_app_region(&w);
        crate::filepaths::attach(&w);
        crate::downloads::attach(&w);
        if shot {
            crate::devshot::attach(&w);
        }
        {
            let mut i = self.inner.lock().unwrap();
            i.normal.insert(label.to_string(), Bounds { maximized: false, ..b });
        }
        let me = Arc::clone(self);
        let wc = w.clone();
        w.on_window_event(move |ev| me.on_event(&wc, ev));
        if kind_of(label) != AGENTS {
            fit_restore_size(&w); // maximized before the handler above was attached
        }
        Ok(w)
    }

    fn on_event(self: &Arc<Self>, w: &WebviewWindow, ev: &WindowEvent) {
        let label = w.label().to_string();
        match ev {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                self.track_normal(w);
                self.capture(w);
                if kind_of(&label) != AGENTS {
                    fit_restore_size(w);
                }
            }
            WindowEvent::Focused(true) => {
                let _ = w.request_user_attention(None);
                if kind_of(&label) == "main" {
                    if let Some(f) = self.on_focus.get() {
                        f();
                    }
                }
            }
            WindowEvent::CloseRequested { api, .. } => {
                let (primary, quitting, tray) = {
                    let i = self.inner.lock().unwrap();
                    (i.primary.as_deref() == Some(label.as_str()), i.quitting, i.tray)
                };
                match kind_of(&label) {
                    "main" => {
                        if primary {
                            self.save_bounds(w, true);
                            let to_tray = self.minimize_to_tray.get().map_or(false, |f| f());
                            if !quitting && to_tray && tray {
                                api.prevent_close();
                                let _ = w.hide(); // still open: it stays in the saved set
                                return;
                            }
                        }
                        // The user closed one of several main windows: it does not reopen next launch.
                        // The last one closing quits the app, so that one stays saved and reopens.
                        let open: Vec<String> = self.main_windows().iter().map(|x| x.label().to_string()).collect();
                        let closed = self.inner.lock().unwrap().closed.clone();
                        if window_state::forget_on_close(&label, &open, &closed, quitting) {
                            self.inner.lock().unwrap().closed.insert(label.clone());
                            self.persist();
                        }
                    }
                    AGENTS => self.save_bounds(w, false),
                    GITHUB => {
                        self.save_bounds(w, true);
                        set_taskbar_id(w, None);
                    }
                    _ => self.save_bounds(w, true),
                }
            }
            WindowEvent::Destroyed => {
                if let Some(f) = self.on_closed.get() {
                    f(&label);
                }
                // The lock is released before anything below: quit() saves the window set, which takes it
                // again, and a held lock there froze the main thread (no window, relaunch did nothing).
                let was_primary = {
                    let mut i = self.inner.lock().unwrap();
                    i.project.remove(&label);
                    i.normal.remove(&label);
                    i.zoom.remove(&label);
                    i.saved.remove(&label);
                    i.closed.remove(&label);
                    if i.spare.as_deref() == Some(label.as_str()) {
                        i.spare = None;
                        i.spare_ready = false;
                    }
                    i.primary.as_deref() == Some(label.as_str())
                };
                if was_primary {
                    let next = self.main_windows().into_iter().find(|x| x.label() != label).map(|x| x.label().to_string());
                    self.inner.lock().unwrap().primary = next;
                }
                if label == GITHUB {
                    self.send_mains("github:state", json!(false));
                }
                // window-all-closed -> quit (the tray keeps hidden windows alive, so they still count).
                // A browser pane is part of its main window and never keeps the app running.
                if self.pages().iter().all(|w| w.label() == label) {
                    crate::quit(&self.app, 0);
                }
            }
            _ => {}
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Main windows ────────────────────────────────────────────────────
    /// createWindow(project, { newSession, session, openFile })
    pub fn create_main(self: &Arc<Self>, project: Option<String>, new_session: bool, session: Option<String>, open_file: Option<String>) -> tauri::Result<WebviewWindow> {
        self.open_main(project, new_session, session, open_file, None)
    }

    /// Reopens the main windows open when the app last ran (windows-state.json). False: none were saved,
    /// or none could be opened.
    pub fn restore_mains(self: &Arc<Self>) -> bool {
        let mut any = false;
        for e in window_state::read(&self.user_dir) {
            match self.open_main(None, false, None, None, Some(e)) {
                Ok(_) => any = true,
                Err(err) => eprintln!("windows: reopening a saved window failed: {err}"),
            }
        }
        any
    }

    fn open_main(self: &Arc<Self>, project: Option<String>, new_session: bool, session: Option<String>, open_file: Option<String>, restore: Option<Entry>) -> tauri::Result<WebviewWindow> {
        if restore.is_none() {
            if let Some(spare) = self.take_spare() {
                let b = self.cascade(self.read_bounds("main", (1440.0, 900.0)));
                let q = main_query(project.as_deref(), new_session, &session, &open_file);
                return self.adopt(spare, b, project, &q);
            }
        }
        let (primary, label) = {
            let mut i = self.inner.lock().unwrap();
            let primary = i.primary.as_ref().and_then(|l| self.app.get_webview_window(l)).is_none();
            let label = if primary && self.app.get_webview_window("main").is_none() {
                "main".to_string()
            } else {
                loop {
                    i.next += 1;
                    let l = format!("main-{}", i.next);
                    if self.app.get_webview_window(&l).is_none() {
                        break l;
                    }
                }
            };
            if primary {
                i.primary = Some(label.clone());
            }
            i.had_main = true;
            (primary, label)
        };
        let mut b = self.read_bounds("main", (1440.0, 900.0));
        if let Some(e) = restore {
            return self.reopen(label, b, e);
        }
        if !primary {
            b = self.cascade(b);
        }
        let kind = if project.is_some() { "folder" } else { "main" };
        let q = main_query(project.as_deref(), new_session, &session, &open_file);
        let w = self.make(&label, b, (380.0, 520.0), "Dev Tool", true, !primary || b.maximized, &q, None)?;
        let sf = w.scale_factor().unwrap_or(1.0);
        {
            let mut i = self.inner.lock().unwrap();
            // Claim the folder now: the page reports it only once loaded (window:setProject).
            if let Some(p) = project {
                i.project.insert(label.clone(), p);
            }
            let e = Entry { kind: kind.into(), width: (b.width * sf).round() as u32, height: (b.height * sf).round() as u32, ..Default::default() };
            i.saved.insert(label, e);
        }
        self.capture(&w);
        self.prepare_spare();
        Ok(w)
    }

    /// Cascaded from the main window in front (or the primary): 30 px down and right of its normal bounds.
    fn cascade(&self, b: Bounds) -> Bounds {
        let from = self.pages().into_iter().find(|w| w.is_focused().unwrap_or(false) && kind_of(w.label()) == "main").or_else(|| self.primary());
        let r = from.and_then(|f| self.inner.lock().unwrap().normal.get(f.label()).copied());
        match r {
            Some(r) => Bounds { x: r.x.map(|x| x + 30.0), y: r.y.map(|y| y + 30.0), width: r.width, height: r.height, maximized: false },
            None => b,
        }
    }

    // ───── Spare window ────────────────────────────────────────────────────
    // Building a WebView2 window takes seconds; loading the app into one takes a fraction of that. So one
    // hidden main window is built ahead on a blank page, and the next folder window takes it: sized, then
    // pointed at the app's page, shown when that page has loaded, exactly like a freshly built one.

    /// Builds the next spare once the window just opened has settled, when there is none and a primary
    /// window is open. Its label is reserved at once. A folder chosen before the build starts cancels the
    /// reservation and builds its own window; one chosen during the build waits for it (two WebView2
    /// windows built together are each much slower).
    fn prepare_spare(self: &Arc<Self>) {
        let label = {
            let mut i = self.inner.lock().unwrap();
            if i.spare.is_some() || i.quitting {
                return;
            }
            let label = loop {
                i.next += 1;
                let l = format!("main-{}", i.next);
                if self.app.get_webview_window(&l).is_none() {
                    break l;
                }
            };
            i.spare = Some(label.clone());
            i.spare_started = false;
            i.spare_ready = false;
            label
        };
        let me = Arc::downgrade(self);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(4)); // the window just opened loads and starts up first
            let Some(me) = me.upgrade() else { return };
            let give_up = |me: &Windows| {
                let mut i = me.inner.lock().unwrap();
                if i.spare.as_deref() == Some(label.as_str()) {
                    i.spare = None;
                }
            };
            {
                let mut i = me.inner.lock().unwrap();
                if i.spare.as_deref() != Some(label.as_str()) {
                    return; // taken back by a folder chosen meanwhile
                }
                if i.quitting || i.primary.as_ref().and_then(|l| me.app.get_webview_window(l)).is_none() {
                    i.spare = None;
                    return;
                }
                i.spare_started = true;
            }
            let b = me.read_bounds("main", (1440.0, 900.0));
            if let Err(e) = me.make(&label, Bounds { x: None, y: None, maximized: false, ..b }, (380.0, 520.0), "Dev Tool", true, false, SPARE, None) {
                eprintln!("windows: building the spare window failed: {e}");
                give_up(&me);
            }
        });
    }

    /// The loaded spare, now no longer spare. None: there is none, or no primary window to sit behind.
    /// One still being built is waited for (up to 15 s): building a second window beside it is slower.
    /// Not on the event-loop thread, which the spare needs in order to finish loading.
    fn take_spare(&self) -> Option<WebviewWindow> {
        let until = std::time::Instant::now() + Duration::from_secs(15);
        let wait = std::thread::current().id() != self.main_thread;
        let mut i = self.inner.lock().unwrap();
        if i.spare.is_some() && !i.spare_started {
            i.spare = None; // not started yet: the caller builds its own window now, alone
            return None;
        }
        while wait && i.spare.is_some() && !i.spare_ready && std::time::Instant::now() < until {
            drop(i);
            std::thread::sleep(Duration::from_millis(50));
            i = self.inner.lock().unwrap();
        }
        if !i.spare_ready || i.primary.as_ref().and_then(|l| self.app.get_webview_window(l)).is_none() {
            return None;
        }
        let w = i.spare.take().and_then(|l| self.app.get_webview_window(&l));
        i.spare_ready = false;
        w
    }

    /// The spare becomes a main window on `project` (query q): what open_main does for a new window.
    fn adopt(self: &Arc<Self>, w: WebviewWindow, b: Bounds, project: Option<String>, q: &str) -> tauri::Result<WebviewWindow> {
        let label = w.label().to_string();
        let _ = w.set_size(tauri::LogicalSize::new(b.width, b.height));
        match (b.x, b.y) {
            (Some(x), Some(y)) => {
                let _ = w.set_position(tauri::LogicalPosition::new(x, y));
            }
            _ => {
                let _ = w.center();
            }
        }
        // A folder window opens maximized, as open_main's make(…, !primary || …) does.
        let _ = w.maximize();
        fit_restore_size(&w);
        let sf = w.scale_factor().unwrap_or(1.0);
        {
            let mut i = self.inner.lock().unwrap();
            i.normal.insert(label.clone(), Bounds { maximized: false, ..b });
            let kind = if project.is_some() { "folder" } else { "main" };
            if let Some(p) = project {
                i.project.insert(label.clone(), p);
            }
            let e = Entry { kind: kind.into(), width: (b.width * sf).round() as u32, height: (b.height * sf).round() as u32, ..Default::default() };
            i.saved.insert(label, e);
        }
        let page = if q.is_empty() { "index.html".to_string() } else { format!("index.html?{q}") };
        let url = w.url()?.join(&page).map_err(|e| tauri::Error::Anyhow(e.into()))?;
        // Replaced, not navigated: Back must not land on the blank page.
        w.eval(format!("location.replace({})", Value::String(url.to_string())))?;
        self.capture(&w);
        self.prepare_spare();
        Ok(w)
    }
    // ─────────────────────────────────────────────────────────

    /// One saved main window: same kind, folder and chat, at its physical place, maximized if it was.
    /// The page (?restore=1) picks the chat back up once the session is listed.
    fn reopen(self: &Arc<Self>, label: String, b: Bounds, e: Entry) -> tauri::Result<WebviewWindow> {
        let folder = e.kind == "folder" && e.project.as_deref().is_some_and(|p| !p.is_empty());
        let mut pairs: Vec<(&str, String)> = vec![("restore", "1".into())];
        if folder {
            pairs.push(("project", e.project.clone().unwrap_or_default()));
        } else {
            pairs.push(("filter", e.project.clone().unwrap_or_default()));
        }
        for (k, v) in [("session", &e.session), ("sessionFolder", &e.session_folder), ("newIn", &e.new_in)] {
            if let Some(v) = v.as_ref().filter(|s| !s.is_empty()) {
                pairs.push((k, v.clone()));
            }
        }
        // Off every attached monitor: centred, at the last saved logical size.
        let phys = self.placeable(&e);
        let b = Bounds { x: None, y: None, ..b };
        let w = self.make(&label, b, (380.0, 520.0), "Dev Tool", true, e.maximized, &query(&pairs), phys)?;
        {
            let mut i = self.inner.lock().unwrap();
            if let Some(p) = e.project.clone().filter(|s| !s.is_empty()) {
                i.project.insert(label.clone(), p);
            }
            let kind = if folder { "folder" } else { "main" };
            i.saved.insert(label, Entry { kind: kind.into(), ..e });
        }
        self.capture(&w);
        self.prepare_spare();
        Ok(w)
    }

    /// showSessionWindow(key, project)
    pub fn show_session(self: &Arc<Self>, key: &str, project: Option<&str>) -> Value {
        let v = project.map(|p| self.validate(p)).unwrap_or(json!({ "ok": false }));
        let ok = v["ok"].as_bool().unwrap_or(false);
        // A session in a subfolder of a git repo belongs to the repo root's window (SessionModel.inProject).
        let path = v["path"].as_str().map(str::to_string);
        let root = path.as_deref().and_then(dt_core::paths::git_root);
        let w = (if ok { self.window_on(path.as_deref(), None) } else { None })
            .or_else(|| if ok { root.as_deref().and_then(|r| self.window_on(Some(r), None)) } else { None })
            .or_else(|| self.window_on(None, None))
            .or_else(|| if !ok { self.primary().or_else(|| self.main_windows().into_iter().next()) } else { None });
        if let Some(w) = w {
            Self::bring_up(&w);
            self.send(w.label(), "stage:focus-session", json!({ "key": key }));
            return json!({ "ok": true, "focused": true });
        }
        let _ = self.create_main(if ok { root.or(path) } else { None }, false, Some(key.to_string()), None);
        json!({ "ok": true, "opened": true })
    }

    /// openFileInMain(project, rel)
    pub fn open_file_in_main(self: &Arc<Self>, project: Option<&str>, rel: &str) -> Value {
        let Some(project) = project.filter(|p| !p.is_empty()) else {
            return json!({ "ok": false, "error": "The repository folder is not available." });
        };
        let r = match self.within_real.get() {
            Some(f) => f(project, rel),
            None => return json!({ "ok": false, "error": "The repository folder is not available." }),
        };
        if !r["ok"].as_bool().unwrap_or(false) {
            return r;
        }
        if r["rel"].as_str().unwrap_or("").is_empty() {
            return json!({ "ok": false, "error": "Choose a file, not the repository folder." });
        }
        let root = r["root"].as_str().unwrap_or("").to_string();
        let abs = r["abs"].as_str().unwrap_or("").to_string();
        if let Some(w) = self.window_on(Some(&root), None).or_else(|| self.window_on(None, None)) {
            Self::bring_up(&w);
            self.send(w.label(), "stage:open-file", json!({ "path": abs }));
            return json!({ "ok": true, "focused": true });
        }
        let _ = self.create_main(Some(root), false, None, Some(abs));
        json!({ "ok": true, "opened": true })
    }

    /// window:openFolder(p, opts) from window `from`.
    pub fn open_folder(self: &Arc<Self>, from: &str, p: &str, o: &Value) -> Value {
        let v = self.validate(p);
        if !v["ok"].as_bool().unwrap_or(false) {
            return v;
        }
        let path = v["path"].as_str().unwrap_or(p).to_string();
        let new_session = o["newSession"].as_bool().unwrap_or(false) || o["newSession"].is_string();
        let session = o.get("session").filter(|s| !s.is_null() && s.as_str() != Some("")).map(|s| s.as_str().map(str::to_string).unwrap_or_else(|| s.to_string()));
        if let Some(other) = self.window_on(Some(&path), Some(from)) {
            Self::bring_up(&other);
            if new_session {
                self.send(other.label(), "stage:key", json!("new-session"));
            }
            if let Some(s) = &session {
                self.send(other.label(), "stage:focus-session", json!({ "key": s }));
            }
            return json!({ "ok": true, "focused": true, "path": path });
        }
        if o["inPlace"].as_bool().unwrap_or(false) {
            return json!({ "ok": true, "inPlace": true, "path": path });
        }
        let _ = self.create_main(Some(path.clone()), new_session, session, None);
        json!({ "ok": true, "opened": true, "path": path })
    }

    /// window:attention(on, o) from window `from`: flash the taskbar while an approval waits.
    pub fn attention(&self, from: &str, on: bool, o: &Value) {
        let Some(w) = self.get(from) else { return };
        if w.is_focused().unwrap_or(false) {
            return;
        }
        if on && o.get("project").is_some() {
            let owner = self.owner_window(o["project"].as_str());
            if owner.map(|x| x.label().to_string()).as_deref() != Some(from) {
                return;
            }
        }
        let _ = w.request_user_attention(if on { Some(tauri::UserAttentionType::Critical) } else { None });
    }

    /// page:zoom(dir) — zoom levels: ±0.5 steps, clamped to ±3, factor 1.2^level.
    pub fn zoom(&self, from: &str, dir: &str) {
        let Some(w) = self.get(from) else { return };
        let level = {
            let mut i = self.inner.lock().unwrap();
            let cur = *i.zoom.get(from).unwrap_or(&0.0);
            let next = if dir == "reset" { 0.0 } else { (cur + if dir == "in" { 0.5 } else { -0.5 }).clamp(-3.0, 3.0) };
            i.zoom.insert(from.to_string(), next);
            next
        };
        let _ = w.set_zoom(1.2f64.powf(level));
    }
    // ─────────────────────────────────────────────────────────

    // ───── Agents / GitHub windows ────────────────────────────────────────────────────
    /// openAgentsWindow(key, project). project: None = not given (undefined in JS).
    pub fn open_agents(self: &Arc<Self>, key: Option<String>, project: Option<Option<String>>) {
        if let Some(w) = self.get(AGENTS) {
            let payload = match &project {
                None => json!({ "key": key }),
                Some(p) => json!({ "key": key, "project": p }),
            };
            self.send(AGENTS, "agents:show", payload);
            Self::bring_up(&w);
            return;
        }
        let b = self.read_bounds(AGENTS, (1000.0, 720.0));
        let q = query(&[("view", "agents".into()), ("session", key.unwrap_or_default()), ("project", project.flatten().unwrap_or_default())]);
        let _ = self.make(AGENTS, b, (480.0, 360.0), "Agents", false, false, &q, None);
    }

    /// openGithubWindow(project)
    pub fn open_github(self: &Arc<Self>, project: Option<String>) {
        if let Some(w) = self.get(GITHUB) {
            Self::bring_up(&w);
            self.send(GITHUB, "github:show", json!(project.unwrap_or_default()));
            return;
        }
        let b = self.read_bounds(GITHUB, (1100.0, 760.0));
        let q = query(&[("view", "github".into()), ("project", project.unwrap_or_default())]);
        if self.make(GITHUB, b, (640.0, 420.0), "GitHub", false, b.maximized, &q, None).is_ok() {
            self.send_mains("github:state", json!(true));
        }
    }
    pub fn github_open(&self) -> bool {
        self.get(GITHUB).is_some()
    }
    // ─────────────────────────────────────────────────────────
}

// ───── Page drag regions ────────────────────────────────────────────────────
// The page marks its title bar with -webkit-app-region: drag. WebView2 honours it (drag, double-click to
// maximize, Aero snap) once non-client region support is on.
fn enable_app_region(w: &WebviewWindow) {
    #[cfg(windows)]
    let _ = w.with_webview(|wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Settings9;
        use windows::core::Interface;
        if let Ok(core) = wv.controller().CoreWebView2() {
            if let Ok(s) = core.Settings() {
                if let Ok(s9) = s.cast::<ICoreWebView2Settings9>() {
                    let _ = s9.SetIsNonClientRegionSupportEnabled(true);
                }
            }
        }
    });
}
// ─────────────────────────────────────────────────────────

// ───── Restore size ────────────────────────────────────────────────────
// Dragging a maximized window by its title bar restores it to its normal size under the cursor (Windows
// does this, with edge snap). A normal size that fills the monitor (the 1440x900 default on a small
// screen, or a size saved while the window filled it) looks like no restore at all, so the window cannot
// be carried to another monitor. While maximized, such a normal size becomes a share of the work area,
// centred on it; the drag, the restore button and a double-click then all give a visibly smaller window.
const RESTORE_FILL: f64 = 0.9;
const RESTORE_SHARE: f64 = 0.8;

/// Rects are (left, top, right, bottom) in physical pixels. `normal` is in workspace coordinates, `work`
/// is the work area of the monitor the window is maximized on (screen coordinates), and `origin` is the
/// primary monitor's work-area origin, which is workspace (0, 0). None: the normal size is fine as it is.
fn restore_rect(normal: (i32, i32, i32, i32), work: (i32, i32, i32, i32), origin: (i32, i32)) -> Option<(i32, i32, i32, i32)> {
    let (ww, wh) = (work.2 - work.0, work.3 - work.1);
    let (nw, nh) = (normal.2 - normal.0, normal.3 - normal.1);
    if ww <= 0 || wh <= 0 || (nw as f64) < ww as f64 * RESTORE_FILL || (nh as f64) < wh as f64 * RESTORE_FILL {
        return None;
    }
    let (w, h) = ((ww as f64 * RESTORE_SHARE).round() as i32, (wh as f64 * RESTORE_SHARE).round() as i32);
    let left = work.0 + (ww - w) / 2 - origin.0;
    let top = work.1 + (wh - h) / 2 - origin.1;
    Some((left, top, left + w, top + h))
}

#[cfg(windows)]
fn fit_restore_size(w: &WebviewWindow) {
    use windows::Win32::Foundation::{HWND, POINT, RECT};
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, HMONITOR, MONITORINFO, MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY};
    use windows::Win32::UI::WindowsAndMessaging::{GetWindowPlacement, IsWindowVisible, IsZoomed, SetWindowPlacement, SW_HIDE, SW_SHOWNA, WINDOWPLACEMENT};
    let Ok(hwnd) = w.hwnd() else { return };
    let hwnd = HWND(hwnd.0 as isize as *mut _);
    unsafe {
        if !IsZoomed(hwnd).as_bool() {
            return;
        }
        let mut p = WINDOWPLACEMENT { length: std::mem::size_of::<WINDOWPLACEMENT>() as u32, ..Default::default() };
        if GetWindowPlacement(hwnd, &mut p).is_err() {
            return;
        }
        let info = |m: HMONITOR| {
            let mut i = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
            GetMonitorInfoW(m, &mut i).as_bool().then_some(i)
        };
        let (Some(here), Some(primary)) = (info(MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST)), info(MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY))) else { return };
        let n = p.rcNormalPosition;
        let k = here.rcWork;
        let Some((left, top, right, bottom)) = restore_rect((n.left, n.top, n.right, n.bottom), (k.left, k.top, k.right, k.bottom), (primary.rcWork.left, primary.rcWork.top)) else { return };
        p.rcNormalPosition = RECT { left, top, right, bottom };
        // Keeps the window maximized as it is: shown without activating it, or still hidden before its page loads.
        p.showCmd = if IsWindowVisible(hwnd).as_bool() { SW_SHOWNA.0 as u32 } else { SW_HIDE.0 as u32 };
        let _ = SetWindowPlacement(hwnd, &p);
    }
}
#[cfg(not(windows))]
fn fit_restore_size(_w: &WebviewWindow) {}
// ─────────────────────────────────────────────────────────

// ───── Maximized edge gap ────────────────────────────────────────────────────
// tao keeps a maximized frameless window 1px short of every edge where an auto-hide taskbar sits, so the
// taskbar can still slide up. It asks ABM_GETAUTOHIDEBAR, which is not per monitor: with an auto-hide
// taskbar on the laptop screen, a window maximized on a second screen with no taskbar also loses its bottom
// row and shows a line there. This gives the pixel back on a monitor that has no auto-hide taskbar on that
// edge (ABM_GETAUTOHIDEBAREX); where one does, the gap stays so the taskbar still slides up.
#[cfg(windows)]
fn fill_maximized_gap(w: &WebviewWindow) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Shell::SetWindowSubclass;
    let Ok(hwnd) = w.hwnd() else { return };
    // SetWindowSubclass only works on the thread that owns the window, and windows opened from an IPC call
    // are built from another thread. Queued before maximize(), so it is in place for that frame change.
    let raw = hwnd.0 as isize;
    let _ = w.run_on_main_thread(move || unsafe {
        let _ = SetWindowSubclass(HWND(raw as *mut _), Some(gap_proc), GAP_SUBCLASS_ID, 0);
    });
}
#[cfg(not(windows))]
fn fill_maximized_gap(_w: &WebviewWindow) {}

// ───── Taskbar id ────────────────────────────────────────────────────
// A window's own AppUserModelID splits it into a taskbar button of its own, which shows the window's
// icon. Pinning that button reads the relaunch properties set with it: without them Windows pins the
// exe (plain icon, "Dev Tool", opens the main window).
struct TaskbarIdent {
    id: &'static str,
    /// Name on the pinned button and its jump list.
    name: &'static str,
    /// What a click on the pinned button runs: the exe plus the window's launch argument.
    command: String,
    /// The pinned button's icon, "path.ico,0". The icon file must outlive the window (the pin keeps it).
    icon: String,
}

/// The GitHub window's taskbar identity. Its icon is written to the user folder, where the pin finds it.
fn github_ident(user_dir: &std::path::Path) -> Option<TaskbarIdent> {
    const ICO: &[u8] = include_bytes!("../icons/github-window.ico");
    let exe = std::env::current_exe().ok()?;
    let ico = user_dir.join("github-window.ico");
    if std::fs::read(&ico).ok().as_deref() != Some(ICO) {
        if let Err(e) = std::fs::write(&ico, ICO) {
            eprintln!("windows: writing {} failed: {e}", ico.display());
            return None;
        }
    }
    Some(TaskbarIdent {
        id: GITHUB_AUMID,
        name: "GitHub \u{00b7} Dev Tool",
        command: format!("\"{}\" {GITHUB_ARG}", exe.display()),
        icon: format!("{},0", ico.display()),
    })
}

// Some(ident) sets the id and its relaunch properties (before the window is first shown); None clears
// them, which Windows requires before the window is destroyed. On the main thread, like
// SetWindowSubclass above: from the main thread itself (CloseRequested) run_on_main_thread runs at once,
// so the clear lands before destroy.
#[cfg(windows)]
fn set_taskbar_id(w: &WebviewWindow, ident: Option<TaskbarIdent>) {
    let Ok(hwnd) = w.hwnd() else { return };
    let raw = hwnd.0 as isize;
    let _ = w.run_on_main_thread(move || unsafe {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Storage::EnhancedStorage::{
            PKEY_AppUserModel_ID, PKEY_AppUserModel_RelaunchCommand, PKEY_AppUserModel_RelaunchDisplayNameResource,
            PKEY_AppUserModel_RelaunchIconResource,
        };
        use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
        use windows::Win32::System::Variant::VT_LPWSTR;
        use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};
        use windows::Win32::UI::Shell::SHStrDupW;
        let Ok(store) = SHGetPropertyStoreForWindow::<IPropertyStore>(HWND(raw as *mut _)) else { return };
        // The taskbar reads only VT_LPWSTR (PROPVARIANT::from(&str) would be VT_BSTR); an empty
        // PROPVARIANT (VT_EMPTY) removes a value. Drop frees the copied string (PropVariantClear).
        let text = |s: Option<&str>| -> PROPVARIANT {
            let mut value = PROPVARIANT::default();
            if let Some(s) = s {
                let wide: Vec<u16> = s.encode_utf16().chain(std::iter::once(0)).collect();
                if let Ok(copy) = SHStrDupW(PCWSTR(wide.as_ptr())) {
                    let inner = &mut *value.Anonymous.Anonymous;
                    inner.vt = VT_LPWSTR;
                    inner.Anonymous.pwszVal = copy;
                }
            }
            value
        };
        let i = ident.as_ref();
        // The relaunch properties go in before the id, so the button never exists without them.
        let _ = store.SetValue(&PKEY_AppUserModel_RelaunchCommand, &text(i.map(|i| i.command.as_str())));
        let _ = store.SetValue(&PKEY_AppUserModel_RelaunchDisplayNameResource, &text(i.map(|i| i.name)));
        let _ = store.SetValue(&PKEY_AppUserModel_RelaunchIconResource, &text(i.map(|i| i.icon.as_str())));
        if store.SetValue(&PKEY_AppUserModel_ID, &text(i.map(|i| i.id))).is_ok() {
            let _ = store.Commit();
        }
    });
}
#[cfg(not(windows))]
fn set_taskbar_id(_w: &WebviewWindow, _ident: Option<TaskbarIdent>) {}
// ─────────────────────────────────────────────────────────

#[cfg(windows)]
const GAP_SUBCLASS_ID: usize = 0x4344_5447;

#[cfg(windows)]
unsafe extern "system" fn gap_proc(
    hwnd: windows::Win32::Foundation::HWND,
    msg: u32,
    wp: windows::Win32::Foundation::WPARAM,
    lp: windows::Win32::Foundation::LPARAM,
    _id: usize,
    _data: usize,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromRect, MONITORINFO, MONITOR_DEFAULTTONULL};
    use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SHAppBarMessage, ABE_BOTTOM, ABE_LEFT, ABE_RIGHT, ABE_TOP, ABM_GETAUTOHIDEBAREX, APPBARDATA};
    use windows::Win32::UI::WindowsAndMessaging::{IsZoomed, NCCALCSIZE_PARAMS, WM_NCCALCSIZE, WM_NCDESTROY};

    let result = DefSubclassProc(hwnd, msg, wp, lp);
    if msg == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd, Some(gap_proc), GAP_SUBCLASS_ID);
        return result;
    }
    if msg != WM_NCCALCSIZE || lp.0 == 0 || !IsZoomed(hwnd).as_bool() {
        return result;
    }
    let rect: &mut RECT = if wp.0 == 0 { &mut *(lp.0 as *mut RECT) } else { &mut (*(lp.0 as *mut NCCALCSIZE_PARAMS)).rgrc[0] };
    let monitor = MonitorFromRect(rect, MONITOR_DEFAULTTONULL);
    if monitor.is_invalid() {
        return result;
    }
    let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
    if !GetMonitorInfoW(monitor, &mut info).as_bool() {
        return result;
    }
    let work = info.rcWork;
    // An auto-hide taskbar on this edge of this monitor.
    let has_bar = |edge: u32| {
        let mut d = APPBARDATA { cbSize: std::mem::size_of::<APPBARDATA>() as u32, uEdge: edge, rc: info.rcMonitor, ..Default::default() };
        SHAppBarMessage(ABM_GETAUTOHIDEBAREX, &mut d) != 0
    };
    if rect.bottom == work.bottom - 1 && !has_bar(ABE_BOTTOM) {
        rect.bottom = work.bottom;
    }
    if rect.top == work.top + 1 && !has_bar(ABE_TOP) {
        rect.top = work.top;
    }
    if rect.left == work.left + 1 && !has_bar(ABE_LEFT) {
        rect.left = work.left;
    }
    if rect.right == work.right - 1 && !has_bar(ABE_RIGHT) {
        rect.right = work.right;
    }
    result
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn query_matches_electron_escaping() {
        assert_eq!(query(&[("project", "C:\\a b\\c".into()), ("new", "1".into())]), "project=C%3A%5Ca%20b%5Cc&new=1");
        assert_eq!(kind_of("main-3"), "main");
        assert_eq!(kind_of("github"), "github");
        assert_eq!(kind_of("browser-main-2"), "browser");
    }

    #[test]
    fn a_normal_size_that_fills_the_monitor_shrinks_on_it() {
        let laptop = (0, 0, 1920, 1032);
        // Saved while filling the screen: 80% of the work area, centred.
        assert_eq!(restore_rect((0, 0, 1920, 1080), laptop, (0, 0)), Some((192, 103, 1728, 929)));
        // The 1440x900 default at 125% is taller than the laptop screen.
        assert_eq!(restore_rect((60, -46, 1860, 1079), laptop, (0, 0)), Some((192, 103, 1728, 929)));
        // Maximized on the second monitor: centred there, in workspace coordinates.
        assert_eq!(restore_rect((1920, 0, 3840, 1080), (1920, 0, 3840, 1080), (0, 0)), Some((2112, 108, 3648, 972)));
        // A primary taskbar on the left moves workspace (0, 0).
        assert_eq!(restore_rect((0, 0, 1872, 1080), (48, 0, 1920, 1080), (48, 0)), Some((187, 108, 1685, 972)));
    }

    #[test]
    fn a_normal_size_with_room_is_left_alone() {
        let laptop = (0, 0, 1920, 1032);
        assert_eq!(restore_rect((200, 100, 1400, 900), laptop, (0, 0)), None);
        assert_eq!(restore_rect((0, 0, 1920, 600), laptop, (0, 0)), None); // full width, half height
        assert_eq!(restore_rect((0, 0, 900, 1032), laptop, (0, 0)), None); // snapped half
        assert_eq!(restore_rect((0, 0, 1920, 1080), (0, 0, 0, 0), (0, 0)), None);
    }
}
