// The app object: what the app builds at start (config, windows, modules, lifecycle) and
// its whenReady / before-quit sequence.
use crate::windows::Windows;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use tauri::{AppHandle, Manager};

// ───── Page sink ────────────────────────────────────────────────────
// A module's events go to the page under a channel (the maps below). Events a module
// sends to one window (emit_to) go to that window only.
pub struct PageSink {
    windows: Arc<Windows>,
    map: fn(&str) -> Option<&'static str>,
}
impl dt_core::Emit for PageSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Some(ch) = (self.map)(event) {
            self.windows.broadcast(ch, payload);
        }
    }
    fn emit_to(&self, label: &str, event: &str, payload: Value) {
        if let Some(ch) = (self.map)(event) {
            self.windows.send(label, ch, payload);
        }
    }
}
pub fn sink(windows: &Arc<Windows>, map: fn(&str) -> Option<&'static str>) -> dt_core::Emitter {
    Arc::new(PageSink { windows: Arc::clone(windows), map })
}
// ─────────────────────────────────────────────────────────

pub struct App {
    pub handle: AppHandle,
    pub user_dir: PathBuf,
    pub windows: Arc<Windows>,
    pub config: Mutex<crate::config::Loaded>,
    pub hub: crate::hub::Hub,
    pub self_update: Arc<crate::selfupdate::SelfUpdate>,
    pub terminals: dt_proc::terminal::Terminals,
    pub flutter: dt_proc::flutter::Flutter,
    pub mirror: dt_proc::mirror::Mirror,
    pub notify: dt_proc::notify::Notifications,
    pub watcher: Arc<dt_fs::watcher::Watcher>,
    pub folders: Arc<dt_fs::folders::Folders>,
    pub explorer: dt_fs::explorer::ExplorerHub,
    pub search: dt_fs::search::SearchHub,
    pub attachments: dt_fs::attachments::Attachments,
    pub git: Arc<dt_git::Git>,
    pub avatars: dt_git::Avatars,
    pub github: dt_git::GithubRepos,
    pub chats: dt_claude::claude::Chats,
    pub send_queue: dt_fs::send_queue::SendQueue,
    pub bridge: dt_claude::bridge::Bridge,
    pub usage: dt_claude::usage::Usage,
    pub vscode: dt_claude::vscode::VsCode,
    pub engines: dt_claude::engines::Engines,
    pub codex: dt_codex::CodexChats,
    pub codex_history: dt_codex::CodexHistory,
    pub peer: dt_codex::Peer,
    pub mcp_live: dt_proc::mcp_live::McpLive,
    /// Claude's sign-in as the last engines status saw it (claude_sign_of), and when a window focus last
    /// re-read it while signed out.
    claude_sign: Mutex<Option<(bool, String)>>,
    sign_checked_at: AtomicU64,
    stopped: AtomicBool,
}

// ───── Page channels (events maps) ────────────────────────────────────────────────────
fn term_events(e: &str) -> Option<&'static str> {
    match e {
        "data" => Some("term:data"),
        "exit" => Some("term:exit"),
        _ => None,
    }
}
fn flutter_events(e: &str) -> Option<&'static str> {
    match e {
        "output" => Some("flutter:output"),
        "state" => Some("flutter:state"),
        "devices-changed" => Some("flutter:devicesChanged"),
        _ => None,
    }
}
fn mirror_events(e: &str) -> Option<&'static str> {
    (e == "state").then_some("mirror:state")
}
fn explorer_events(e: &str) -> Option<&'static str> {
    (e == "changed").then_some("explorer:changed")
}
fn git_events(e: &str) -> Option<&'static str> {
    (e == "git:progress").then_some("git:progress")
}
// ─────────────────────────────────────────────────────────

fn queue_events(e: &str) -> Option<&'static str> {
    (e == "changed").then_some("chat:queue")
}
fn bridge_events(e: &str) -> Option<&'static str> {
    (e == "status").then_some("bridge:status")
}
fn usage_events(e: &str) -> Option<&'static str> {
    (e == "update").then_some("usage:update")
}
fn mcp_events(e: &str) -> Option<&'static str> {
    (e == "update").then_some("mcplive:update")
}
fn vscode_events(e: &str) -> Option<&'static str> {
    match e {
        "status" => Some("vscode:status"),
        "progress" => Some("vscode:progress"),
        "installed" => Some("vscode:installed"),
        _ => None,
    }
}
fn codex_events(e: &str) -> Option<&'static str> {
    match e {
        "chat" => Some("chat:event"),
        "rate-limit" => Some("codex:rate-limit"),
        _ => None,
    }
}
fn engine_events(e: &str) -> Option<&'static str> {
    match e {
        "changed" => Some("engines:changed"),
        "progress" => Some("engines:progress"),
        "news" => Some("engines:news"),
        _ => None,
    }
}
fn chat_events(e: &str) -> Option<&'static str> {
    match e {
        "chat" => Some("chat:event"),
        "permission" => Some("chat:permission"),
        "permission-done" => Some("chat:permission-done"),
        "auto-allowed" => Some("chat:auto-allowed"),
        "cut-off" => Some("chat:cut-off"),
        _ => None,
    }
}

// ───── Chats sink ────────────────────────────────────────────────────
// Chat events go to the page (lifecycle 'chats' entry) and to the app's own listeners:
// the watcher follows a new chat's transcript, the notifier, the usage meter, and a bridge prompt for a
// session the watcher has not listed yet.
struct ChatsSink(Weak<App>, dt_core::Emitter);
impl dt_core::Emit for ChatsSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Some(a) = self.0.upgrade() {
            a.on_chat(event, &payload);
        }
        self.1.emit(event, payload);
    }
    fn emit_to(&self, label: &str, event: &str, payload: Value) {
        if let Some(a) = self.0.upgrade() {
            a.on_chat(event, &payload);
        }
        self.1.emit_to(label, event, payload);
    }
}
// ─────────────────────────────────────────────────────────

// ───── Watcher sink ────────────────────────────────────────────────────
// The transcript watcher's events go to the app (on_watcher), not straight to the page.
/// Codex chat events go to the page; a turn starting or ending also polls Codex history at once, so the
/// new thread's session row does not wait for the next tick.
struct CodexSink(Weak<App>, dt_core::Emitter);
impl dt_core::Emit for CodexSink {
    fn emit(&self, event: &str, payload: Value) {
        if event == "chat" && matches!(payload["type"].as_str(), Some("init" | "result" | "closed")) {
            if let Some(a) = self.0.upgrade() {
                a.codex_history.nudge();
            }
        }
        self.1.emit(event, payload);
    }
    fn emit_to(&self, label: &str, event: &str, payload: Value) {
        self.1.emit_to(label, event, payload);
    }
}

// Engine status goes to the page and to the app, which restarts the usage meter when Claude becomes
// signed in (on_engines_changed).
struct EnginesSink(Weak<App>, dt_core::Emitter);
impl dt_core::Emit for EnginesSink {
    fn emit(&self, event: &str, payload: Value) {
        if event == "changed" {
            if let Some(a) = self.0.upgrade() {
                a.on_engines_changed(&payload);
            }
        }
        self.1.emit(event, payload);
    }
    fn emit_to(&self, label: &str, event: &str, payload: Value) {
        self.1.emit_to(label, event, payload);
    }
}

struct WatcherSink(Weak<App>);
impl dt_core::Emit for WatcherSink {
    fn emit(&self, event: &str, payload: Value) {
        if let Some(a) = self.0.upgrade() {
            a.on_watcher(event, &payload);
        }
    }
    fn emit_to(&self, _: &str, event: &str, payload: Value) {
        self.emit(event, payload);
    }
}
// ─────────────────────────────────────────────────────────

// ───── Claude sign-in rules ────────────────────────────────────────────────────
const SIGN_RECHECK_MS: u64 = 15 * 1000;

/// Claude's sign-in in an engines status: (signed in, account email). None while Claude is switched off.
fn claude_sign_of(s: &Value) -> Option<(bool, String)> {
    let c = &s["claude"];
    if !c.is_object() || c["enabled"] == json!(false) {
        return None;
    }
    let signed = c["installed"] == json!(true) && c["signedIn"] == json!(true);
    Some((signed, c["account"]["email"].as_str().unwrap_or("").to_string()))
}

/// Signed in now, and the last status was signed out or another account. A first status (last None) is
/// not a sign-in: the meter's process was started with these credentials.
fn signed_in_now(last: Option<&(bool, String)>, now: &(bool, String)) -> bool {
    now.0 && last.is_some_and(|l| !l.0 || l.1 != now.1)
}
// ─────────────────────────────────────────────────────────

impl App {
    pub fn start(handle: AppHandle) -> Result<Arc<Self>, Box<dyn std::error::Error>> {
        let user_dir = dt_core::dirs::user_dir();
        migrate_user_dir(&user_dir);
        let config = crate::config::load(&user_dir);
        let shot = if crate::devshot::active() { Some(crate::devshot::target_kind()) } else { None };
        let windows = Windows::new(handle.clone(), user_dir.clone(), shot);
        let shell: Arc<dyn dt_fs::Shell> = Arc::new(crate::host::Shell(handle.clone()));
        let classify = dt_logic::make_classifier(&config.config);
        let first_config = config.config.clone();

        // Modules start timers with tokio::spawn: build them inside the app's runtime.
        let _rt = tauri::async_runtime::handle().inner().enter();
        let version = handle.package_info().version.to_string();
        let app = Arc::new_cyclic(|weak: &Weak<App>| {
            let get_config: dt_fs::GetConfig = {
                let w = weak.clone();
                Arc::new(move || w.upgrade().map(|a| a.config.lock().unwrap().config.clone()).unwrap_or(Value::Null))
            };
            let validate: dt_fs::ValidateFn = Arc::new(|p: &Value| dt_fs::folders::validate(p));
            let git = Arc::new(dt_git::Git::new(sink(&windows, git_events)));
            let git_port: Arc<dyn dt_fs::GitPort> = git.clone();
            let explorer = dt_fs::explorer::ExplorerHub::new(get_config.clone(), validate.clone(), git_port.clone(), shell.clone(), sink(&windows, explorer_events));
            let search = dt_fs::search::SearchHub::new(explorer.shared.clone(), Some(git_port));
            let watcher = Arc::new(dt_fs::watcher::Watcher::new(
                first_config,
                classify,
                dt_fs::watcher::projects_root(),
                Some(user_dir.join("history-index.json")),
                Arc::new(WatcherSink(weak.clone())),
            ));
            let chats = dt_claude::claude::Chats::new(Arc::new(ChatsSink(weak.clone(), sink(&windows, chat_events))), get_config.clone());
            chats.keep_unfinished(user_dir.join(dt_claude::unfinished::FILE));
            // Messages waiting for another process's turn to end.
            let send_queue = dt_fs::send_queue::SendQueue::new(user_dir.join("send-queue.json"), chats.send_fn(), dt_fs::send_queue::SETTLE_MS, sink(&windows, queue_events));
            let bridge = dt_claude::bridge::Bridge::for_chats(sink(&windows, bridge_events), user_dir.clone(), &chats, get_config.clone(), &version);
            let usage = dt_claude::usage::Usage::new(sink(&windows, usage_events), chats.clone());
            let vscode = dt_claude::vscode::VsCode::new(sink(&windows, vscode_events), {
                let w = weak.clone();
                Arc::new(move || w.upgrade().map(|a| a.config.lock().unwrap().config["vscode"].clone()).unwrap_or(Value::Null))
            });
            let engines = dt_claude::engines::Engines::new(Arc::new(EnginesSink(weak.clone(), sink(&windows, engine_events))));
            // Codex chats share the Claude chats' Approvals, so one chat:reply answers either engine's cards.
            let codex = dt_codex::CodexChats::new(Arc::new(CodexSink(weak.clone(), sink(&windows, codex_events))), get_config.clone());
            codex.set_approvals(chats.approvals());
            // The CLI auto update: config.json "engines", and each engine's chats to wait for and pause.
            engines.set_config({
                let w = weak.clone();
                Arc::new(move || w.upgrade().map(|a| a.config.lock().unwrap().config["engines"].clone()).unwrap_or(Value::Null))
            });
            engines.set_hooks(dt_claude::engines::Hooks {
                busy: {
                    let (c, x) = (chats.clone(), codex.clone());
                    Arc::new(move |e: &str| if e == "claude" { c.any_busy() } else { x.any_busy() })
                },
                pause: {
                    let (c, x) = (chats.clone(), codex.clone());
                    Arc::new(move |e: &str, on: bool| if e == "claude" { c.pause_for_update(on) } else { x.pause_for_update(on) })
                },
            });
            // Codex threads join the sessions list and the office through the watcher's own event path.
            let codex_history = dt_codex::CodexHistory::new(Arc::new(WatcherSink(weak.clone())), codex.clone());
            // ask_codex / ask_claude: each engine's chats can call the other (served once start() binds).
            let peer = dt_codex::Peer::new(chats.clone(), codex.clone());
            let mcp_live = dt_proc::mcp_live::McpLive::new(
                Some(dt_proc::mcp_live::ChatsHandle { state: chats.state_fn(), control: chats.control_fn() }),
                sink(&windows, mcp_events),
            );
            let notify = dt_proc::notify::Notifications::new(Arc::new(crate::host::Toasts { windows: Arc::clone(&windows), app: weak.clone() }));
            App {
                handle: handle.clone(),
                user_dir: user_dir.clone(),
                windows: Arc::clone(&windows),
                config: Mutex::new(config),
                hub: crate::hub::Hub::new(Arc::clone(&windows)),
                self_update: crate::selfupdate::SelfUpdate::new(handle.clone(), sink(&windows, |e| (e == "status").then_some("app-update:status"))),
                terminals: dt_proc::terminal::Terminals::new(sink(&windows, term_events)),
                flutter: dt_proc::flutter::Flutter::new(sink(&windows, flutter_events)),
                mirror: dt_proc::mirror::Mirror::new(sink(&windows, mirror_events)),
                notify,
                watcher,
                folders: Arc::new(dt_fs::folders::Folders::new(&user_dir, get_config, crate::host::picker(handle.clone()), shell.clone())),
                explorer,
                search,
                attachments: dt_fs::attachments::Attachments::new(&user_dir, shell.clone()),
                avatars: dt_git::Avatars::new(user_dir.join("avatars"), dt_git::fetch::net_fetch()),
                github: dt_git::GithubRepos::from_env(git.clone()),
                git,
                chats,
                send_queue,
                bridge,
                usage,
                vscode,
                engines,
                codex,
                codex_history,
                peer,
                mcp_live,
                claude_sign: Mutex::new(None),
                sign_checked_at: AtomicU64::new(0),
                stopped: AtomicBool::new(false),
            }
        });
        // The engine switch, read before any poller starts: a switched-off engine starts nothing at boot.
        app.engines.load(&user_dir);
        app.apply_engines();

        // Window hooks: what a window takes with it, and the folder rules windows.rs needs.
        {
            let a = Arc::downgrade(&app);
            let _ = windows.on_closed.set(Arc::new(move |label: &str| {
                if let Some(a) = a.upgrade() {
                    a.terminals.kill_owned_by(label);
                    a.flutter.window_closed(label);
                    a.explorer.window_closed(label);
                    a.search.window_closed(label);
                    a.mirror.window_closed(label);
                }
            }));
            let a = Arc::downgrade(&app);
            let _ = windows.on_reload.set(Arc::new(move |label: &str| {
                if let Some(a) = a.upgrade() {
                    a.terminals.kill_owned_by(label);
                    a.mirror.window_reloaded(label);
                }
            }));
            #[cfg(windows)]
            {
                let w = Arc::downgrade(&windows);
                app.mirror.set_find_host(Arc::new(move |label: &str| {
                    let w = w.upgrade()?;
                    let mains = w.main_windows();
                    let host = mains.iter().find(|x| x.label() == label).or(mains.first())?;
                    Some((host.label().to_string(), host.hwnd().ok()?.0 as isize))
                }));
            }
            let a = Arc::downgrade(&app);
            let _ = windows.validate.set(Arc::new(move |p: &str| a.upgrade().map(|a| a.folders.validate(&json!(p))).unwrap_or(Value::Null)));
            let a = Arc::downgrade(&app);
            let _ = windows.within_real.set(Arc::new(move |root: &str, rel: &str| {
                a.upgrade().map(|a| a.explorer.shared.within_real(&json!(root), &json!(rel))).unwrap_or(Value::Null)
            }));
            let a = Arc::downgrade(&app);
            let _ = windows.on_focus.set(Arc::new(move || {
                if let Some(a) = a.upgrade() {
                    let _rt = tauri::async_runtime::handle().inner().enter();
                    a.vscode.on_focus();
                    a.engines.on_focus();
                    a.recheck_claude_sign();
                    a.usage.on_focus();
                    a.mcp_live.on_focus();
                }
            }));
            let a = Arc::downgrade(&app);
            let _ = windows.minimize_to_tray.set(Arc::new(move || a.upgrade().map_or(false, |a| a.ui_bool("minimizeToTray"))));
        }

        // whenReady: reopen the main windows open last run (windows-state.json), else one on its own.
        // A screenshot run always starts from one plain window. The pinned GitHub button (--github)
        // starts on the GitHub window alone.
        let github_only = std::env::args().any(|a| a == crate::windows::GITHUB_ARG);
        if github_only {
            windows.open_github(None);
        } else if crate::devshot::active() || !windows.restore_mains() {
            windows.create_main(None, false, None, None)?;
        }
        if std::env::var("DT_WINDOW").as_deref() == Ok("github") {
            windows.open_github(std::env::var("DT_PROJECT").ok().filter(|s| !s.is_empty()));
        }
        if std::env::var("DT_WINDOW").as_deref() == Ok("agents") {
            windows.open_agents(std::env::var("DT_SESSION").ok().filter(|s| !s.is_empty()), std::env::var("DT_PROJECT").ok().map(Some));
        }
        app.create_tray();
        // Claude processes a crashed or killed previous run left behind; once they are gone, the chats that
        // run left working carry on. A screenshot run continues none, unless it asks to (DT_CONTINUE).
        {
            let dir = user_dir.clone();
            let resume = !crate::devshot::active() || std::env::var_os("DT_CONTINUE").is_some();
            let (chats, engines) = (app.chats.clone(), app.engines.clone());
            std::thread::spawn(move || {
                let log = |m: &str| eprintln!("{m}");
                if let Err(e) = tauri::async_runtime::block_on(async { dt_proc::orphans::sweep(&dir, &log).await }) {
                    eprintln!("startup: orphans failed: {e}");
                }
                if resume {
                    tauri::async_runtime::block_on(chats.continue_unfinished(engines.on("claude")));
                }
            });
        }
        app.watcher.start();
        if !crate::devshot::active() {
            let _rt = tauri::async_runtime::handle().inner().enter();
            app.codex_history.start();
            let p = app.peer.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = p.start().await {
                    eprintln!("startup: peer tools failed: {e}");
                }
            });
        }
        // A screenshot run never starts the bridge: it would take the next free port and a token of its own,
        // rewrite the hook in ~/.claude/settings.json, then exit, and the running app's prompts break.
        if !crate::devshot::active() {
            let a = Arc::clone(&app);
            tauri::async_runtime::spawn(async move { a.bridge.start().await });
        }
        app.self_update.start();
        app.vscode.start();
        if !crate::devshot::active() {
            app.engines.start();
        }
        app.usage.start();
        app.mcp_live.start();
        app.attachments.prune();
        Ok(app)
    }

    // ───── Engine switch ────────────────────────────────────────────────────
    /// Hands the engine switch to every module it stops. Claude off: no usage poller (and its kept process
    /// closes), no prewarmed process. Either engine off: no peer tools. History
    /// polling and the chats themselves are left alone, so an old session of either engine still runs.
    fn apply_engines(&self) {
        let (claude, codex) = (self.engines.on("claude"), self.engines.on("codex"));
        self.usage.set_enabled(claude);
        self.chats.set_enabled(claude);
        self.peer.set_engines_on(claude && codex);
        // A waiting prewarmed process was started with the peer tools of before.
        self.chats.drop_prewarmed();
    }

    /// IPC engines:setEnabled { engine, on }: saves the switch, applies it, and broadcasts the new status.
    pub async fn set_engine(&self, engine: &str, on: bool) -> Value {
        if let Err(e) = self.engines.set_on(engine, on) {
            return json!({ "ok": false, "error": e, "status": self.engines.status(false).await });
        }
        self.apply_engines();
        json!({ "ok": true, "status": self.engines.status(false).await })
    }
    // ─────────────────────────────────────────────────────────

    // ───── Claude sign-in ────────────────────────────────────────────────────
    /// Engines status changed. Claude signed in (or onto another account) since the last status: the usage
    /// meter's kept process was started signed out and keeps answering "no plan limits", so it is closed and
    /// the meter polls again from a fresh one.
    fn on_engines_changed(&self, s: &Value) {
        let now = claude_sign_of(s);
        let fresh = {
            let mut last = self.claude_sign.lock().unwrap();
            let fresh = now.as_ref().is_some_and(|n| signed_in_now(last.as_ref(), n));
            *last = now;
            fresh
        };
        if fresh {
            self.chats.drop_kept_probes();
            let u = self.usage.clone();
            tauri::async_runtime::spawn(async move { u.restart().await });
        }
    }

    /// Window focus while Claude was last seen signed out: re-read the status (at most every 15 s), so a
    /// sign-in done in a terminal or VS Code brings the meter back without waiting for the hourly check.
    fn recheck_claude_sign(&self) {
        if !self.engines.on("claude") || !matches!(*self.claude_sign.lock().unwrap(), Some((false, _))) {
            return;
        }
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64);
        let last = self.sign_checked_at.load(Ordering::SeqCst);
        if now.saturating_sub(last) < SIGN_RECHECK_MS || self.sign_checked_at.compare_exchange(last, now, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            return;
        }
        let e = self.engines.clone();
        tauri::async_runtime::spawn(async move {
            e.status(false).await;
        });
    }
    // ─────────────────────────────────────────────────────────

    // ───── Watcher events ────────────────────────────────────────────────────
    fn on_watcher(&self, event: &str, ev: &Value) {
        match event {
            "event" => {
                let ev = &self.hub.with_root(ev);
                self.hub.on_event(ev);
                self.notify.on_watcher_event(ev);
                self.send_queue.on_watcher_event(ev);
                // Quiet too long to be tailed: read its tail, or a queued message would never learn the turn's end.
                if ev["kind"] == "session" && ev["dormant"] == true {
                    if let Some(sid) = ev["sessionId"].as_str() {
                        if self.send_queue.has(sid) {
                            let w = Arc::clone(&self.watcher);
                            let sid = sid.to_string();
                            tauri::async_runtime::spawn(async move {
                                w.promote_session(&sid).await;
                            });
                        }
                    }
                }
                if ev["kind"] == "agent" && ev["replay"] != true {
                    self.usage.nudge();
                }
            }
            "tool-result" => {
                let sigs: Vec<String> = ev["sigs"].as_array().into_iter().flatten().filter_map(|s| s.as_str().map(str::to_string)).collect();
                self.bridge.on_tool_result(ev["sessionId"].as_str().unwrap_or(""), &sigs);
            }
            "interrupted" => self.bridge.on_interrupted(ev["sessionId"].as_str().unwrap_or("")),
            _ => {}
        }
    }

    // ───── Chat events ────────────────────────────────────────────────────
    fn on_chat(&self, event: &str, ev: &Value) {
        match event {
            "chat" => {
                let ty = ev["type"].as_str().unwrap_or("");
                if ty == "init" {
                    // A chat this app started writes a new transcript: look for it now, not at the next 5 s scan.
                    let w = Arc::clone(&self.watcher);
                    tauri::async_runtime::spawn(async move {
                        for ms in [150u64, 650, 1200] {
                            tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
                            w.scan().await;
                        }
                    });
                } else if ty == "assistant" || ty == "activity" || ty == "result" {
                    self.watcher.kick();
                }
                self.notify.on_chat_event(ev);
                if ty == "result" {
                    self.usage.nudge();
                }
            }
            "permission" => {
                self.notify.on_permission(ev);
                // A prompt for a session the watcher has not listed yet (its first tool call): scan now.
                let sid = ev["sessionId"].as_str().unwrap_or("");
                if ev["bridge"].as_bool().unwrap_or(false) || (ev.get("bridge").is_some() && !ev["bridge"].is_null() && ev["bridge"] != false) {
                    if !self.hub.has_session(sid) {
                        let w = Arc::clone(&self.watcher);
                        tauri::async_runtime::spawn(async move { w.scan().await });
                    }
                }
            }
            "cut-off" => self.notify.on_cut_off(ev),
            "rate-limit" => self.usage.nudge(),
            _ => {}
        }
    }
    // ─────────────────────────────────────────────────────────
    // ─────────────────────────────────────────────────────────

    pub fn reload_config(&self) -> Value {
        let loaded = crate::config::load(&self.user_dir);
        let c = loaded.config.clone();
        *self.config.lock().unwrap() = loaded;
        self.watcher.set_config(c.clone(), dt_logic::make_classifier(&c));
        self.public_config()
    }

    fn ui_bool(&self, key: &str) -> bool {
        self.config.lock().unwrap().config["ui"][key].as_bool().unwrap_or(false)
    }

    // publicConfig()
    pub fn public_config(&self) -> Value {
        let c = self.config.lock().unwrap();
        json!({
            "config": c.config,
            "configPath": c.path.to_string_lossy(),
            "configError": c.error,
            "userDir": self.user_dir.to_string_lossy(),
            "version": self.handle.package_info().version.to_string(),
            "home": dt_core::dirs::home().to_string_lossy(),
        })
    }


    /// A second launch: the pinned GitHub button (--github) brings up the GitHub window; anything else
    /// the main window, reopening the saved ones when none is open (a run started on GitHub alone).
    pub fn second_instance(&self, args: &[String]) {
        if args.iter().any(|a| a == crate::windows::GITHUB_ARG) {
            self.windows.open_github(None);
            return;
        }
        match self.windows.primary() {
            Some(w) => Windows::bring_up(&w),
            None => {
                if !self.windows.restore_mains() {
                    let _ = self.windows.create_main(None, false, None, None);
                }
            }
        }
    }

    // ───── Tray ────────────────────────────────────────────────────
    fn create_tray(self: &Arc<Self>) {
        if !self.ui_bool("minimizeToTray") {
            return;
        }
        use tauri::menu::{Menu, MenuItem};
        use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
        let h = &self.handle;
        let (Ok(show), Ok(quit)) = (MenuItem::with_id(h, "show", "Show", true, None::<&str>), MenuItem::with_id(h, "quit", "Quit", true, None::<&str>)) else { return };
        let Ok(menu) = Menu::with_items(h, &[&show, &quit]) else { return };
        let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png")) else { return };
        let me = Arc::clone(self);
        let me2 = Arc::clone(self);
        let built = TrayIconBuilder::with_id("main")
            .icon(icon)
            .tooltip("Dev Tool")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(move |app, ev| match ev.id().as_ref() {
                "show" => {
                    if let Some(w) = me.windows.primary() {
                        Windows::bring_up(&w);
                    }
                }
                "quit" => {
                    me.windows.set_quitting();
                    crate::quit(app, 0);
                }
                _ => {}
            })
            .on_tray_icon_event(move |_, ev| {
                if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                    if let Some(w) = me2.windows.primary() {
                        Windows::bring_up(&w);
                    }
                }
            })
            .build(h);
        self.windows.set_tray(built.is_ok());
    }
    // ─────────────────────────────────────────────────────────

    /// before-quit: stop every module in order (once).
    pub fn stop_all(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        // Called from the main thread or a dev-harness thread: the modules' stops spawn on the runtime.
        let _rt = tauri::async_runtime::handle().inner().enter();
        self.windows.set_quitting();
        // Order: sendQueue, watcher, explorerWatchers, bridge, chats, flutter, terminals, mirror,
        // selfUpdate, vscode, usage, mcpLive.
        self.send_queue.stop();
        self.watcher.stop();
        self.explorer.stop();
        self.bridge.stop();
        self.chats.close_all();
        self.flutter.stop_all();
        self.terminals.kill_all();
        self.mirror.stop_all();
        self.self_update.stop();
        self.vscode.stop();
        self.engines.stop();
        self.usage.stop();
        self.mcp_live.stop();
        self.self_update.install_on_quit();
    }

    pub fn state(handle: &AppHandle) -> Option<Arc<App>> {
        handle.try_state::<Arc<App>>().map(|s| Arc::clone(&s))
    }
}

// ───── userData migration ────────────────────────────────────────────────────
// The app used to be called Claude Dev Tool, and before that Claude Agent Stage: the newest old data folder
// moves once to the new name (renamed when nothing holds it, copied when an old copy still runs). Skipped for
// DT_USER_DIR dev runs.
fn migrate_user_dir(new_dir: &std::path::Path) {
    if std::env::var_os("DT_USER_DIR").is_some() {
        return;
    }
    let Some(parent) = new_dir.parent() else { return };
    if new_dir.exists() {
        return;
    }
    let Some(old) = ["ClaudeDevTool", "ClaudeAgentStage"].iter().map(|n| parent.join(n)).find(|p| p.exists()) else { return };
    if std::fs::rename(&old, new_dir).is_ok() {
        return;
    }
    fn copy_tree(src: &std::path::Path, dst: &std::path::Path) {
        let _ = std::fs::create_dir_all(dst);
        let Ok(rd) = std::fs::read_dir(src) else { return };
        for d in rd.flatten() {
            if d.file_name() == "lockfile" {
                continue;
            }
            let (s, t) = (d.path(), dst.join(d.file_name()));
            if s.is_dir() {
                copy_tree(&s, &t);
            } else {
                let _ = std::fs::copy(&s, &t);
            }
        }
    }
    copy_tree(&old, new_dir);
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod sign_tests {
    use super::*;

    fn st(enabled: bool, installed: bool, signed: bool, email: &str) -> Value {
        json!({ "claude": { "enabled": enabled, "installed": installed, "signedIn": signed, "account": { "email": email } } })
    }

    #[test]
    fn claude_sign_reads_the_status() {
        assert_eq!(claude_sign_of(&st(true, true, true, "a@b.com")), Some((true, "a@b.com".into())));
        assert_eq!(claude_sign_of(&st(true, true, false, "")), Some((false, String::new())));
        assert_eq!(claude_sign_of(&st(true, false, true, "a@b.com")).map(|s| s.0), Some(false), "not installed is not signed in");
        assert_eq!(claude_sign_of(&st(false, false, false, "")), None, "switched off");
        assert_eq!(claude_sign_of(&json!({})), None);
    }

    #[test]
    fn only_a_sign_in_after_a_seen_status_restarts_the_meter() {
        let on = (true, "a@b.com".to_string());
        assert!(!signed_in_now(None, &on), "the first status after launch");
        assert!(signed_in_now(Some(&(false, String::new())), &on), "signed out, then in");
        assert!(signed_in_now(Some(&(true, "x@y.com".into())), &on), "another account");
        assert!(!signed_in_now(Some(&on), &on), "no change");
        assert!(!signed_in_now(Some(&on), &(false, String::new())), "signing out");
    }
}
