// Self-update on tauri-plugin-updater. CI publishes every push to main as a release in the
// public kengkeong321/my-agent-centre repo with a signed latest.json; the update downloads in the
// background and installs on restart or on the next quit. Only the installed (release) build updates: a
// debug run skips every check. It checks 10 s after launch and every 4 hours after that; the "Check for
// app update" menu item runs one now. Emits 'status' with status().
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

const FIRST_CHECK: Duration = Duration::from_secs(10);
const POLL: Duration = Duration::from_secs(4 * 60 * 60);
const CHECK_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(15 * 60);

#[derive(Default)]
struct St {
    state: &'static str, // idle | checking | downloading | ready | error
    latest: Option<String>,
    ready: Option<String>,
    percent: Option<u32>,
    error: Option<String>,
    checked_at: u64,
    bytes: Option<Vec<u8>>,
    update: Option<tauri_plugin_updater::Update>,
}

pub struct SelfUpdate {
    app: AppHandle,
    enabled: bool,
    st: Mutex<St>,
    emit: dt_core::Emitter,
    timer: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

impl SelfUpdate {
    pub fn new(app: AppHandle, emit: dt_core::Emitter) -> Arc<Self> {
        Arc::new(SelfUpdate {
            app,
            enabled: !cfg!(debug_assertions),
            st: Mutex::new(St { state: "idle", ..Default::default() }),
            emit,
            timer: Mutex::new(None),
        })
    }

    pub fn status(&self) -> Value {
        let s = self.st.lock().unwrap();
        json!({
            "enabled": self.enabled, "current": self.app.package_info().version.to_string(), "state": s.state, "latest": s.latest,
            "ready": s.ready, "percent": s.percent, "error": s.error, "checkedAt": s.checked_at,
        })
    }

    fn set(&self, f: impl FnOnce(&mut St)) {
        f(&mut self.st.lock().unwrap());
        self.emit.emit("status", self.status());
    }

    pub fn start(self: &Arc<Self>) {
        if !self.enabled {
            eprintln!("selfupdate: skipped (not an installed build)");
            return;
        }
        let me = Arc::clone(self);
        let h = tauri::async_runtime::spawn(async move {
            tokio::time::sleep(FIRST_CHECK).await;
            loop {
                me.check().await;
                tokio::time::sleep(POLL).await;
            }
        });
        *self.timer.lock().unwrap() = Some(h);
    }

    pub async fn check(self: &Arc<Self>) -> Value {
        if !self.enabled {
            return self.status();
        }
        // A check or download already running: report it. The guard must drop before status(), which
        // takes the same lock; holding it there deadlocked the click and froze the running download.
        let busy = {
            let s = self.st.lock().unwrap();
            s.state == "checking" || s.state == "downloading"
        };
        if busy {
            return self.status();
        }
        self.set(|s| {
            s.state = "checking";
            s.error = None;
        });
        // The updater sets no request timeout, so a stalled connection would leave the state on
        // "checking" for good, and every later check would return early on that state.
        let found = match self.app.updater() {
            Ok(u) => match tokio::time::timeout(CHECK_TIMEOUT, u.check()).await {
                Ok(r) => r.map_err(|e| e.to_string()),
                Err(_) => Err("no reply from the update server".to_string()),
            },
            Err(e) => Err(e.to_string()),
        };
        match found {
            Ok(None) => self.set(|s| {
                s.state = if s.ready.is_some() { "ready" } else { "idle" };
                s.checked_at = now_ms();
            }),
            Ok(Some(update)) => {
                let version = update.version.clone();
                if self.st.lock().unwrap().ready.as_deref() == Some(version.as_str()) {
                    self.set(|s| {
                        s.state = "ready";
                        s.checked_at = now_ms();
                    });
                    return self.status();
                }
                self.set(|s| {
                    s.state = "downloading";
                    s.latest = Some(version.clone());
                    s.percent = Some(0);
                    s.checked_at = now_ms();
                });
                let me = Arc::clone(self);
                let mut got = 0usize;
                let dl = update.download(
                    move |chunk, total| {
                        got += chunk;
                        if let Some(t) = total.filter(|t| *t > 0) {
                            let p = ((got as f64 / t as f64) * 100.0).round() as u32;
                            if me.st.lock().unwrap().percent != Some(p) {
                                me.set(|s| s.percent = Some(p));
                            }
                        }
                    },
                    || {},
                );
                let r = match tokio::time::timeout(DOWNLOAD_TIMEOUT, dl).await {
                    Ok(r) => r.map_err(|e| e.to_string()),
                    Err(_) => Err("the download stalled".to_string()),
                };
                match r {
                    Ok(bytes) => self.set(|s| {
                        s.state = "ready";
                        s.ready = Some(version.clone());
                        s.latest = Some(version);
                        s.percent = None;
                        s.bytes = Some(bytes);
                        s.update = Some(update);
                    }),
                    Err(e) => self.fail(e),
                }
            }
            Err(e) => self.fail(e),
        }
        self.status()
    }

    fn fail(&self, msg: String) {
        eprintln!("selfupdate: {msg}");
        self.set(|s| {
            s.state = if s.ready.is_some() { "ready" } else { "error" };
            s.error = Some(msg);
            s.percent = None;
        });
    }

    /// Closes the app, runs the downloaded setup silently, and starts the new version.
    pub fn restart(&self) -> Value {
        if !self.enabled || self.st.lock().unwrap().ready.is_none() {
            return json!({ "ok": false, "error": "No update is ready yet." });
        }
        let me_app = self.app.clone();
        let pending = {
            let mut s = self.st.lock().unwrap();
            s.update.take().zip(s.bytes.take())
        };
        if let Some((u, b)) = pending {
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(50));
                if let Err(e) = u.install(b) {
                    eprintln!("selfupdate: install failed: {e}");
                }
                me_app.exit(0);
            });
        }
        json!({ "ok": true })
    }

    /// autoInstallOnAppQuit: a downloaded update installs when the app quits.
    pub fn install_on_quit(&self) {
        let pending = {
            let mut s = self.st.lock().unwrap();
            s.update.take().zip(s.bytes.take())
        };
        if let Some((u, b)) = pending {
            let _ = u.install(b);
        }
    }

    pub fn stop(&self) {
        if let Some(h) = self.timer.lock().unwrap().take() {
            h.abort();
        }
    }
}
