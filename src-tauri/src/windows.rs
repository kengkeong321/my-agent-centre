// The windows: the primary and folder main windows, the Agents window and
// the GitHub window. Every kind loads the same renderer/index.html, put in its mode by the query string
// (renderer/lib/window-kind.js). Labels: "main" (the first main window), "main-2", "main-3", …,
// "agents", "github". A window is addressed by its label everywhere.
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub const AGENTS: &str = "agents";
pub const GITHUB: &str = "github";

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
    quitting: bool,
    tray: bool,
}

pub struct Windows {
    app: AppHandle,
    user_dir: PathBuf,
    inner: Mutex<Inner>,
    /// folders.validate(p): { ok, path } or { ok:false, error }.
    pub validate: OnceLock<Validate>,
    /// explorer.withinReal(root, rel): { ok, root, rel, abs } or { ok:false, error }.
    pub within_real: OnceLock<WithinReal>,
    /// Window focus: updates / vscode / usage / mcpLive onFocus.
    pub on_focus: OnceLock<Hook>,
    /// config.ui.minimizeToTray, read on close.
    pub minimize_to_tray: OnceLock<Arc<dyn Fn() -> bool + Send + Sync>>,
    /// CAS_SCREENSHOT: which window kind is captured (devshot.rs).
    shot_kind: Option<String>,
    /// A window closed (label): its terminals and Flutter tracking go with it.
    pub on_closed: OnceLock<Arc<dyn Fn(&str) + Send + Sync>>,
    /// A window's page reloaded or crashed and came back: shells it owned are gone from the page.
    pub on_reload: OnceLock<Arc<dyn Fn(&str) + Send + Sync>>,
}

// ───── Helpers ────────────────────────────────────────────────────
fn kind_of(label: &str) -> &str {
    if label == AGENTS || label == GITHUB {
        label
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
fn query(pairs: &[(&str, String)]) -> String {
    pairs.iter().map(|(k, v)| format!("{}={}", enc(k), enc(v))).collect::<Vec<_>>().join("&")
}
// ─────────────────────────────────────────────────────────

impl Windows {
    pub fn new(app: AppHandle, user_dir: PathBuf, shot_kind: Option<String>) -> Arc<Self> {
        Arc::new(Windows {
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
        })
    }

    pub fn app_handle(&self) -> &AppHandle {
        &self.app
    }

    pub fn set_quitting(&self) {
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
    pub fn pages(&self) -> Vec<WebviewWindow> {
        self.app.webview_windows().into_values().collect()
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
                (Some(f), Some(p)) => cdt_core::paths::same(p, f),
                (Some(_), None) => false,
            }
        })
    }
    /// The window a session's toast belongs to: the one on its folder, else one on "All projects".
    pub fn owner_window(&self, project: Option<&str>) -> Option<WebviewWindow> {
        let project = project.filter(|p| !p.is_empty());
        project
            .and_then(|p| self.window_on(Some(p), None))
            .or_else(|| project.and_then(cdt_core::paths::git_root).and_then(|r| self.window_on(Some(&r), None)))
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

    // ───── makeWindow ────────────────────────────────────────────────────
    #[allow(clippy::too_many_arguments)]
    fn make(self: &Arc<Self>, label: &str, b: Bounds, min: (f64, f64), title: &str, title_bar: bool, maximize: bool, q: &str) -> tauri::Result<WebviewWindow> {
        let url = if q.is_empty() { "renderer/index.html".to_string() } else { format!("renderer/index.html?{q}") };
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
        if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png")) {
            builder = builder.icon(icon)?;
        }
        if let (Some(x), Some(y)) = (b.x, b.y) {
            builder = builder.position(x, y);
        } else {
            builder = builder.center();
        }
        let w = builder.build()?;
        if title_bar {
            fill_maximized_gap(&w);
        }
        if maximize {
            let _ = w.maximize();
        }
        enable_app_region(&w);
        crate::filepaths::attach(&w);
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
        Ok(w)
    }

    fn on_event(self: &Arc<Self>, w: &WebviewWindow, ev: &WindowEvent) {
        let label = w.label().to_string();
        match ev {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => self.track_normal(w),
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
                        if !primary {
                            return; // a folder window just closes
                        }
                        self.save_bounds(w, true);
                        let to_tray = self.minimize_to_tray.get().map_or(false, |f| f());
                        if !quitting && to_tray && tray {
                            api.prevent_close();
                            let _ = w.hide();
                        }
                    }
                    AGENTS => self.save_bounds(w, false),
                    _ => self.save_bounds(w, true),
                }
            }
            WindowEvent::Destroyed => {
                if let Some(f) = self.on_closed.get() {
                    f(&label);
                }
                let mut i = self.inner.lock().unwrap();
                i.project.remove(&label);
                i.normal.remove(&label);
                i.zoom.remove(&label);
                if i.primary.as_deref() == Some(label.as_str()) {
                    drop(i);
                    let next = self.main_windows().into_iter().find(|x| x.label() != label).map(|x| x.label().to_string());
                    self.inner.lock().unwrap().primary = next;
                }
                if label == GITHUB {
                    self.send_mains("github:state", json!(false));
                }
                // window-all-closed -> quit (the tray keeps hidden windows alive, so they still count).
                if self.app.webview_windows().keys().all(|l| l == &label) {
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
            (primary, label)
        };
        let mut b = self.read_bounds("main", (1440.0, 900.0));
        if !primary {
            // Cascaded from the window in front.
            let from = self.pages().into_iter().find(|w| w.is_focused().unwrap_or(false) && kind_of(w.label()) == "main").or_else(|| self.primary());
            if let Some(f) = from {
                if let Some(r) = self.inner.lock().unwrap().normal.get(f.label()).copied() {
                    b = Bounds { x: r.x.map(|x| x + 30.0), y: r.y.map(|y| y + 30.0), width: r.width, height: r.height, maximized: false };
                }
            }
        }
        let mut pairs: Vec<(&str, String)> = vec![];
        if let Some(p) = &project {
            pairs.push(("project", p.clone()));
            if new_session {
                pairs.push(("new", "1".into()));
            }
            if let Some(s) = &session {
                pairs.push(("session", s.clone()));
            }
            if let Some(f) = &open_file {
                pairs.push(("open", f.clone()));
            }
        }
        let w = self.make(&label, b, (380.0, 520.0), "Claude Dev Tool", true, !primary || b.maximized, &query(&pairs))?;
        // Claim the folder now: the page reports it only once loaded (window:setProject).
        if let Some(p) = project {
            self.inner.lock().unwrap().project.insert(label, p);
        }
        Ok(w)
    }

    /// showSessionWindow(key, project)
    pub fn show_session(self: &Arc<Self>, key: &str, project: Option<&str>) -> Value {
        let v = project.map(|p| self.validate(p)).unwrap_or(json!({ "ok": false }));
        let ok = v["ok"].as_bool().unwrap_or(false);
        // A session in a subfolder of a git repo belongs to the repo root's window (SessionModel.inProject).
        let path = v["path"].as_str().map(str::to_string);
        let root = path.as_deref().and_then(cdt_core::paths::git_root);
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
        let _ = self.make(AGENTS, b, (480.0, 360.0), "Agents", false, false, &q);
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
        if self.make(GITHUB, b, (640.0, 420.0), "GitHub", false, b.maximized, &q).is_ok() {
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
    }
}
