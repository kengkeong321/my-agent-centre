//! Logic only. Windows toasts when a session finishes its task, needs an answer,
//! or fails, while the window is in the background. Watched sessions (VS Code, CLI, SDK) come from
//! transcript events; chats this app runs also report approvals and SDK errors directly. One toast per
//! session per change of state.
//!
//! A task is finished when the main agent ends its turn with no background task (Agent, Bash, Workflow
//! run in the background) still running; a turn that ends while one runs, or a report-back turn that
//! leaves others running, is not.
//!
//! Each toast belongs to the window showing that session's folder: only that window's focus hides it,
//! only that window's taskbar button flashes, and a click brings that window up on the session.
//!
//! [`toast_for`] decides what to show (pure); [`Notifications`] keeps the per-session state; the app
//! implements [`Notifier`] with tauri-plugin-notification and does the toast, the flash and the click.
use crate::js;
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

/// How long a chat's done toast waits for the transcript to say whether background tasks still run.
pub const HOLD_MS: u64 = 1500;

/// The entrypoint the Claude desktop app writes in its transcripts. It toasts for its own sessions, so
/// with notify.skipDesktop on this app stays quiet for them.
pub const DESKTOP_ENTRYPOINT: &str = "claude-desktop";

/// kind -> (pref in config.notify, toast title)
fn kind_of(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        "done" => Some(("done", "Claude finished")),
        "ask" => Some(("needsYou", "Claude needs you")),
        "error" => Some(("errors", "Claude stopped with an error")),
        "continued" => Some(("errors", "Claude was cut off and is carrying on")),
        "cut-off" => Some(("errors", "Claude was cut off")),
        _ => None,
    }
}

// ───── Host ────────────────────────────────────────────────────
/// What a click on the toast does.
#[derive(Debug, Clone, PartialEq)]
pub enum Click {
    /// showSessionWindow(`${source}|${sessionId}`, project)
    ShowSession { key: String, project: Option<String> },
    /// No session key to select: bring up the window that owns the folder, if one still does
    /// (looked up at click time: restore if minimized, show, focus).
    FrontOwner { project: Option<String> },
}

#[derive(Debug, Clone, PartialEq)]
pub struct Toast {
    pub title: String,
    pub body: String,
    /// !notify.sound
    pub silent: bool,
    pub click: Click,
}

/// The app side: windows, sessions, and the toast itself.
pub trait Notifier: Send + Sync + 'static {
    /// config.json "notify" (the defaults the Settings switches start from).
    fn config(&self) -> Value;
    /// { source, title, project } of a listed session, or None.
    fn session_info(&self, session_id: &str) -> Option<Value>;
    /// The live window showing that folder (an "All projects" window owns folders no window shows).
    fn owner_window(&self, project: Option<&str>) -> Option<String>;
    fn is_visible_and_focused(&self, label: &str) -> bool;
    /// Notification.isSupported()
    fn supported(&self) -> bool {
        true
    }
    /// Shows the toast (with the app icon); on click the app calls [`Toast::clicked`].
    fn show_toast(&self, toast: Toast);
    /// flashFrame(true) on the owner window.
    fn flash_frame(&self, label: &str);
    /// showSessionWindow(key, project)
    fn show_session(&self, key: &str, project: Option<&str>);
    /// Restore if minimized, show, focus.
    fn front_window(&self, label: &str);
}

impl Toast {
    /// The toast's click handler.
    pub fn clicked(&self, host: &dyn Notifier) {
        match &self.click {
            Click::ShowSession { key, project } => host.show_session(key, project.as_deref()),
            Click::FrontOwner { project } => {
                if let Some(w) = host.owner_window(project.as_deref()) {
                    host.front_window(&w);
                }
            }
        }
    }
}

fn str_of<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v.get(k).filter(|x| js::truthy(Some(x))).and_then(Value::as_str)
}

/// The toast for a session's change of state, or None when it is switched off. `info`: the session's
/// { source, title, project }; `opts`: the merged notify prefs; `owner_focused`: the owner window is
/// visible and focused (then nothing shows). Pure.
pub fn toast_for(kind: &str, session_id: &str, detail: Option<&Value>, info: &Value, opts: &Value, owner_focused: bool) -> Option<Toast> {
    let (pref, title) = kind_of(kind)?;
    if !js::truthy(opts.get(pref)) || owner_focused {
        return None;
    }
    let project = str_of(info, "project").map(str::to_string);
    let last = project.as_deref().and_then(|p| p.split(['\\', '/']).rfind(|s| !s.is_empty())).unwrap_or("");
    let place = js::string_or_empty(info.get("title"));
    let place = if !place.is_empty() {
        place
    } else if !last.is_empty() {
        last.to_string()
    } else {
        "Session".to_string()
    };
    let flat = js::string_or_empty(detail).split_whitespace().collect::<Vec<_>>().join(" ");
    let text = js::head(&flat, 180);
    let body = [place, text].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n");
    let click = if js::truthy(info.get("source")) {
        Click::ShowSession { key: format!("{}|{session_id}", js::string(info.get("source"))), project }
    } else {
        Click::FrontOwner { project }
    };
    Some(Toast { title: title.to_string(), body, silent: !js::truthy(opts.get("sound")), click })
}
// ─────────────────────────────────────────────────────────

// ───── Per-session state ────────────────────────────────────────────────────
#[derive(Default)]
struct State {
    prefs: Map<String, Value>,
    last: HashMap<String, String>,  // sessionId -> last main-agent kind (done | ask | error | working)
    pending: HashMap<String, f64>,  // sessionId -> background tasks running at the main agent's last turn end
    held: HashMap<String, u64>,     // sessionId -> the hold holding a chat's done toast
    desktop: HashSet<String>,       // sessions the Claude desktop app started (transcript entrypoint)
    ours: HashSet<String>,          // sessions a chat in this app runs (it reported a chat event)
}

struct Inner {
    host: Arc<dyn Notifier>,
    state: Mutex<State>,
    hold_ms: AtomicU64,
    serial: AtomicU64,
}

#[derive(Clone)]
pub struct Notifications {
    inner: Arc<Inner>,
}

impl Notifications {
    pub fn new(host: Arc<dyn Notifier>) -> Self {
        Notifications { inner: Arc::new(Inner { host, state: Mutex::new(State::default()), hold_ms: AtomicU64::new(HOLD_MS), serial: AtomicU64::new(0) }) }
    }

    /// Shortens the hold (tests).
    pub fn set_hold_ms(&self, ms: u64) {
        self.inner.hold_ms.store(ms, Ordering::SeqCst);
    }

    fn st(&self) -> MutexGuard<'_, State> {
        self.inner.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The Settings menu's notification switches (notify:prefs).
    pub fn set_prefs(&self, p: Option<&Value>) {
        self.st().prefs = p.and_then(Value::as_object).cloned().unwrap_or_default();
    }

    /// { done, needsYou, errors, sound, skipDesktop } defaults, then config.notify, then the prefs.
    pub fn opts(&self) -> Value {
        let mut o = Map::new();
        for k in ["done", "needsYou", "errors", "sound", "skipDesktop"] {
            o.insert(k.into(), json!(true));
        }
        if let Value::Object(c) = self.inner.host.config() {
            o.extend(c);
        }
        o.extend(self.st().prefs.clone());
        Value::Object(o)
    }

    fn set_last(&self, id: &str, kind: &str) {
        self.st().last.insert(id.to_string(), kind.to_string());
    }

    fn busy(&self, id: &str) -> bool {
        self.st().pending.get(id).copied().unwrap_or(0.0) > 0.0
    }

    // ───── Sources ────────────────────────────────────────────────────
    pub fn on_watcher_event(&self, ev: &Value) {
        if ev.get("kind") != Some(&json!("agent")) || ev.get("agentId") != Some(&json!("main")) || !js::truthy(ev.get("sessionId")) {
            return;
        }
        let id = js::string(ev.get("sessionId"));
        if ev.get("entrypoint").and_then(Value::as_str) == Some(DESKTOP_ENTRYPOINT) {
            self.st().desktop.insert(id.clone());
        }
        let state = ev.get("state").and_then(Value::as_str).unwrap_or("");
        if state == "done" {
            // The user stopped it themselves; nothing to tell them.
            if ev.get("detail") == Some(&json!("Interrupted")) {
                self.set_last(&id, "done");
                return;
            }
            if let Some(n) = ev.get("pending").and_then(Value::as_f64) {
                self.st().pending.insert(id.clone(), n);
            }
            // Background tasks still running: this turn end is not the task's end.
            if self.busy(&id) {
                self.set_last(&id, "working");
                return;
            }
            self.change(&id, "done", ev.get("detail"), js::truthy(ev.get("replay")), None);
        } else if state == "needs-you" {
            let detail = if js::truthy(ev.get("detail")) { ev.get("detail") } else { ev.get("tool") };
            self.change(&id, "ask", detail, js::truthy(ev.get("replay")), None);
        } else {
            // Tool errors mid-turn are routine; only the turn's end or an SDK failure is worth a toast.
            self.set_last(&id, "working");
        }
    }

    /// A chat's result can beat the transcript line that says whether background tasks still run, so its
    /// done toast waits HOLD_MS (the app kicks the watcher on result); the transcript's own turn end, if
    /// it lands first, toasts or holds it, and the dedupe in change() keeps it to one toast.
    pub fn on_chat_event(&self, ev: &Value) {
        if !js::truthy(ev.get("sessionId")) {
            return;
        }
        let id = js::string(ev.get("sessionId"));
        self.st().ours.insert(id.clone());
        let ty = ev.get("type").and_then(Value::as_str).unwrap_or("");
        // more: a prompt steered into the turn runs as the next one, so the chat is not done yet.
        if ty == "result" && js::truthy(ev.get("more")) {
            return;
        }
        if ty == "result" && !js::truthy(ev.get("error")) {
            self.hold_done(&id);
        } else if ty == "result" || ty == "error" {
            self.unhold(&id);
            let err = if js::truthy(ev.get("error")) { ev.get("error").cloned() } else { Some(json!("")) };
            self.change(&id, "error", err.as_ref(), false, None);
        }
    }

    /// A working chat was cut off: { sessionId, cwd, continued, reason }. At start its session may not be
    /// listed yet, so its folder names the toast.
    pub fn on_cut_off(&self, ev: &Value) {
        let kind = if js::truthy(ev.get("continued")) { "continued" } else { "cut-off" };
        self.show(&js::string(ev.get("sessionId")), kind, ev.get("reason"), Some(json!({ "project": ev.get("cwd") })));
    }

    fn hold_done(&self, id: &str) {
        let serial = self.inner.serial.fetch_add(1, Ordering::SeqCst) + 1;
        self.st().held.insert(id.to_string(), serial);
        let this = self.clone();
        let id = id.to_string();
        let ms = self.inner.hold_ms.load(Ordering::SeqCst);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(ms));
            {
                let mut st = this.st();
                if st.held.get(&id) != Some(&serial) {
                    return; // unheld or held again since
                }
                st.held.remove(&id);
            }
            if this.busy(&id) {
                this.set_last(&id, "working");
                return;
            }
            this.change(&id, "done", Some(&json!("")), false, None);
        });
    }

    fn unhold(&self, id: &str) {
        self.st().held.remove(id);
    }

    /// Holds still waiting (tests wait on this).
    pub fn holding(&self) -> usize {
        self.st().held.len()
    }

    /// A bridge prompt can arrive before the watcher lists its session; its folder and host name the toast.
    pub fn on_permission(&self, p: &Value) {
        if !js::truthy(p.get("sessionId")) {
            return;
        }
        let detail = if js::truthy(p.get("title")) { p.get("title") } else { p.get("tool") };
        let fallback = js::truthy(p.get("bridge")).then(|| {
            let mut o = Map::new();
            for (to, from) in [("project", "cwd"), ("source", "host")] {
                if let Some(v) = p.get(from) {
                    o.insert(to.into(), v.clone());
                }
            }
            Value::Object(o)
        });
        self.change(&js::string(p.get("sessionId")), "ask", detail, false, fallback);
    }
    // ─────────────────────────────────────────────────────────

    fn change(&self, id: &str, kind: &str, detail: Option<&Value>, replay: bool, fallback: Option<Value>) {
        let prev = self.st().last.insert(id.to_string(), kind.to_string());
        // Replayed history (start-up, reload) sets the baseline without toasting.
        if replay || prev.as_deref() == Some(kind) {
            return;
        }
        self.show(id, kind, detail, fallback);
    }

    /// The Claude desktop app runs this session and shows its own toasts; a desktop session resumed
    /// in a chat here is ours, so it still toasts.
    fn left_to_desktop(&self, id: &str, opts: &Value) -> bool {
        let st = self.st();
        js::truthy(opts.get("skipDesktop")) && st.desktop.contains(id) && !st.ours.contains(id)
    }

    /// Shows the toast for a session now (no dedupe), when its kind is switched on and its window is
    /// not in front; flashes the owner window.
    pub fn show(&self, id: &str, kind: &str, detail: Option<&Value>, fallback: Option<Value>) {
        let host = &self.inner.host;
        let opts = self.opts();
        let Some((pref, _)) = kind_of(kind) else { return };
        if !js::truthy(opts.get(pref)) || !host.supported() || self.left_to_desktop(id, &opts) {
            return;
        }
        let info = host.session_info(id).filter(|v| js::truthy(Some(v))).or(fallback).unwrap_or_else(|| json!({}));
        let owner = host.owner_window(str_of(&info, "project"));
        let focused = owner.as_deref().is_some_and(|w| host.is_visible_and_focused(w));
        let Some(toast) = toast_for(kind, id, detail, &info, &opts, focused) else { return };
        host.show_toast(toast);
        if let Some(w) = owner {
            host.flash_frame(&w);
        }
    }

    /// notify:prefs
    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> dt_core::CallResult {
        match name.strip_prefix("notify:").unwrap_or(name) {
            "prefs" => {
                self.set_prefs(args.first());
                Ok(json!(true))
            }
            _ => Err(format!("No handler registered for '{name}'")),
        }
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[derive(Default)]
    struct Win {
        folder: Option<String>,
        focused: bool,
        flashes: Vec<bool>,
        fronted: u32,
    }

    #[derive(Default)]
    struct Host {
        windows: Mutex<Vec<Win>>,
        sessions: HashMap<String, Value>,
        made: Mutex<Vec<Toast>>,
        shown_sessions: Mutex<Vec<(String, Option<String>)>>,
    }

    impl Notifier for Host {
        fn config(&self) -> Value {
            json!({})
        }
        fn session_info(&self, id: &str) -> Option<Value> {
            self.sessions.get(id).cloned()
        }
        fn owner_window(&self, project: Option<&str>) -> Option<String> {
            let ws = self.windows.lock().unwrap();
            let i = ws.iter().position(|w| w.folder.is_some() && w.folder.as_deref() == project).or_else(|| ws.iter().position(|w| w.folder.is_none()));
            i.map(|i| format!("w{i}"))
        }
        fn is_visible_and_focused(&self, label: &str) -> bool {
            self.win(label, |w| w.focused)
        }
        fn show_toast(&self, toast: Toast) {
            self.made.lock().unwrap().push(toast);
        }
        fn flash_frame(&self, label: &str) {
            self.win(label, |w| w.flashes.push(true));
        }
        fn show_session(&self, key: &str, project: Option<&str>) {
            self.shown_sessions.lock().unwrap().push((key.to_string(), project.map(str::to_string)));
        }
        fn front_window(&self, label: &str) {
            self.win(label, |w| w.fronted += 1);
        }
    }

    impl Host {
        fn win<T>(&self, label: &str, f: impl FnOnce(&mut Win) -> T) -> T {
            let i: usize = label[1..].parse().unwrap();
            f(&mut self.windows.lock().unwrap()[i])
        }
        fn made(&self) -> Vec<Toast> {
            self.made.lock().unwrap().clone()
        }
        fn flashes(&self, i: usize) -> Vec<bool> {
            self.windows.lock().unwrap()[i].flashes.clone()
        }
    }

    fn win(folder: Option<&str>, focused: bool) -> Win {
        Win { folder: folder.map(str::to_string), focused, ..Win::default() }
    }

    fn setup(windows: Vec<Win>, with_session: bool) -> (Notifications, Arc<Host>) {
        let mut sessions = HashMap::new();
        if with_session {
            sessions.insert("s1".to_string(), json!({ "source": "cli", "sessionId": "s1", "project": "C:\\Y", "title": "Fix bug" }));
        }
        let host = Arc::new(Host { windows: Mutex::new(windows), sessions, ..Host::default() });
        (Notifications::new(host.clone()), host)
    }

    fn d(s: &str) -> Option<&'static Value> {
        Some(Box::leak(Box::new(json!(s))))
    }

    #[test]
    fn owner_window_focused_no_toast() {
        let (n, h) = setup(vec![win(Some("C:\\X"), false), win(Some("C:\\Y"), true)], true);
        n.show("s1", "done", d("All done"), None);
        assert!(h.made().is_empty());
        assert!(h.flashes(0).is_empty() && h.flashes(1).is_empty());
    }

    #[test]
    fn another_window_focused_toast_and_only_the_owner_flashes() {
        let (n, h) = setup(vec![win(Some("C:\\X"), true), win(Some("C:\\Y"), false)], true);
        n.show("s1", "done", d("All done"), None);
        assert_eq!(h.made().len(), 1);
        assert_eq!(h.made()[0].body, "Fix bug\nAll done");
        assert!(h.flashes(0).is_empty());
        assert_eq!(h.flashes(1), vec![true]);
    }

    #[test]
    fn no_window_shows_the_folder_toast_no_flash() {
        let (n, h) = setup(vec![win(Some("C:\\X"), false)], true);
        n.show("s1", "ask", d("Bash"), None);
        assert_eq!(h.made().len(), 1);
        assert!(h.flashes(0).is_empty());
    }

    #[test]
    fn an_all_projects_window_owns_folders_no_window_shows() {
        let (n, h) = setup(vec![win(Some("C:\\X"), false), win(None, false)], true);
        n.show("s1", "error", d("boom"), None);
        assert!(h.flashes(0).is_empty());
        assert_eq!(h.flashes(1), vec![true]);
    }

    #[test]
    fn click_shows_the_session_through_the_window_router() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
        n.show("s1", "done", d(""), None);
        h.made()[0].clicked(h.as_ref());
        assert_eq!(*h.shown_sessions.lock().unwrap(), vec![("cli|s1".to_string(), Some("C:\\Y".to_string()))]);
    }

    #[test]
    fn click_without_a_session_source_brings_up_the_owner_window() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], false);
        n.show("s9", "ask", d("Edit"), Some(json!({ "project": "C:\\Y" })));
        h.made()[0].clicked(h.as_ref());
        assert!(h.shown_sessions.lock().unwrap().is_empty());
        assert_eq!(h.windows.lock().unwrap()[0].fronted, 1);
    }

    #[test]
    fn toast_text_and_prefs() {
        let t = toast_for("done", "s", Some(&json!("  a \n\t b  ")), &json!({ "project": "C:\\Repo\\app\\" }), &json!({ "done": true, "sound": false }), false).unwrap();
        assert_eq!((t.title.as_str(), t.body.as_str(), t.silent), ("Claude finished", "app\na b", true));
        assert_eq!(toast_for("done", "s", None, &json!({}), &json!({ "done": true }), false).unwrap().body, "Session");
        assert!(toast_for("done", "s", None, &json!({}), &json!({ "done": false }), false).is_none());
        assert_eq!(js::utf16_len(&toast_for("ask", "s", Some(&json!("x".repeat(400))), &json!({}), &json!({ "needsYou": 1 }), false).unwrap().body), "Session\n".len() + 180);
        let (n, h) = setup(vec![], true);
        n.set_prefs(Some(&json!({ "errors": false })));
        n.show("s1", "error", d("boom"), None);
        assert!(h.made().is_empty());
    }

    // ───── Task end: no background tasks left ────────────────────────────────────────────────────
    fn main_done(detail: &str, pending: i64) -> Value {
        json!({ "kind": "agent", "agentId": "main", "sessionId": "s1", "state": "done", "detail": detail, "pending": pending })
    }
    fn working() -> Value {
        json!({ "kind": "agent", "agentId": "main", "sessionId": "s1", "state": "thinking", "detail": "" })
    }
    fn from(mut ev: Value, entrypoint: &str) -> Value {
        ev["entrypoint"] = json!(entrypoint);
        ev
    }

    #[test]
    fn turn_ends_with_background_tasks_running_one_toast_at_the_last_one() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
        n.on_watcher_event(&main_done("Waiting on two.", 2));
        n.on_watcher_event(&working());
        n.on_watcher_event(&main_done("One left.", 1));
        n.on_watcher_event(&working());
        n.on_watcher_event(&main_done("All done.", 0));
        assert_eq!(h.made().len(), 1);
        assert_eq!(h.made()[0].body, "Fix bug\nAll done.");
    }

    #[test]
    fn no_background_work_each_prompt_finished_still_toasts() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
        n.on_watcher_event(&main_done("First.", 0));
        n.on_watcher_event(&working());
        n.on_watcher_event(&main_done("Second.", 0));
        assert_eq!(h.made().len(), 2);
    }

    #[test]
    fn desktop_app_session_no_toast_of_any_kind() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
        n.on_watcher_event(&from(main_done("All done.", 0), DESKTOP_ENTRYPOINT));
        n.on_watcher_event(&from(json!({ "kind": "agent", "agentId": "main", "sessionId": "s1", "state": "needs-you", "tool": "Bash" }), DESKTOP_ENTRYPOINT));
        n.on_permission(&json!({ "sessionId": "s1", "tool": "Edit" }));
        assert!(h.made().is_empty());
        assert!(h.flashes(0).is_empty());
    }

    #[test]
    fn desktop_app_session_toasts_with_skip_desktop_off() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
        n.set_prefs(Some(&json!({ "skipDesktop": false })));
        n.on_watcher_event(&from(main_done("All done.", 0), DESKTOP_ENTRYPOINT));
        assert_eq!(h.made().len(), 1);
    }

    #[test]
    fn other_entrypoints_still_toast() {
        for ep in ["cli", "claude-vscode", "sdk-ts"] {
            let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
            n.on_watcher_event(&from(main_done("All done.", 0), ep));
            assert_eq!(h.made().len(), 1, "{ep}");
        }
    }

    #[test]
    fn desktop_session_resumed_in_a_chat_here_still_toasts() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
        n.on_chat_event(&json!({ "type": "assistant", "sessionId": "s1" }));
        n.on_watcher_event(&from(main_done("All done.", 0), DESKTOP_ENTRYPOINT));
        assert_eq!(h.made().len(), 1);
    }

    #[test]
    fn interrupted_turn_no_toast() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
        n.on_watcher_event(&main_done("Interrupted", 0));
        assert!(h.made().is_empty());
    }

    fn settle(n: &Notifications) {
        let until = Instant::now() + Duration::from_secs(5);
        while n.holding() > 0 && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(5));
        }
        // The hold's own change() runs right after it leaves the map.
        std::thread::sleep(Duration::from_millis(20));
    }

    #[test]
    fn chat_result_held_then_toasts_only_when_no_background_task_runs_once() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
        n.set_hold_ms(30);
        n.on_watcher_event(&main_done("Waiting.", 1));
        n.on_chat_event(&json!({ "type": "result", "sessionId": "s1" }));
        settle(&n);
        assert!(h.made().is_empty());
        n.on_watcher_event(&working());
        n.on_chat_event(&json!({ "type": "result", "sessionId": "s1" }));
        assert!(h.made().is_empty(), "held");
        n.on_watcher_event(&main_done("All done.", 0));
        settle(&n);
        assert_eq!(h.made().len(), 1);
    }

    #[test]
    fn chat_result_with_a_steered_prompt_still_to_run_holds_no_done_toast() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
        n.set_hold_ms(30);
        n.on_chat_event(&json!({ "type": "result", "sessionId": "s1", "more": true }));
        assert_eq!(n.holding(), 0);
        settle(&n);
        assert!(h.made().is_empty());
    }

    #[test]
    fn chat_error_toasts_at_once() {
        let (n, h) = setup(vec![win(Some("C:\\Y"), false)], true);
        n.on_chat_event(&json!({ "type": "result", "sessionId": "s1", "error": "boom" }));
        assert_eq!(h.made().len(), 1);
        assert_eq!(h.made()[0].title, "Claude stopped with an error");
    }

    #[test]
    fn bridge_permission_names_the_toast_by_its_folder() {
        let (n, h) = setup(vec![win(Some("C:\\Z"), false)], false);
        n.on_permission(&json!({ "sessionId": "s5", "tool": "Bash", "bridge": true, "cwd": "C:\\Z", "host": "vscode" }));
        let t = &h.made()[0];
        assert_eq!(t.body, "Z\nBash");
        assert_eq!(t.click, Click::ShowSession { key: "vscode|s5".into(), project: Some("C:\\Z".into()) });
        assert_eq!(h.flashes(0), vec![true]);
    }
    // ─────────────────────────────────────────────────────────
}
