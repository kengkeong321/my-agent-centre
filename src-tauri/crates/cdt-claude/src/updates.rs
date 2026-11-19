//! Keeps an eye on the Claude VS Code extension: the newest stable version on the
//! Marketplace versus the newest one installed, and an upgrade through VS Code's own CLI. Chats pick the
//! highest installed version on their next start (resolve_claude), so an upgrade needs no restart.
//!
//! Events: 'status', 'progress' (CLI output text), 'installed' ({ from, to }).
//!
//! With Claude switched off (set_enabled(false)) the Marketplace is never asked: no timer, no focus check.
use crate::approvals::{now_ms, truthy};
use crate::claude::{cmp_version, from_extensions};
use crate::claude_stream::lock;
use crate::vscode::{find_code, VsCode};
use cdt_core::{CallResult, Emitter};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::task::AbortHandle;

const EXTENSION: &str = "anthropic.claude-code";
const PLATFORM: &str = "win32-x64";
const GALLERY: &str = "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery";
const LATEST_TTL_MS: u64 = 30 * 60 * 1000;
const POLL_MS: u64 = 6 * 60 * 60 * 1000;
const FOCUS_RECHECK_MS: u64 = 60 * 60 * 1000;
/// `code --install-extension` can hang (a stuck download, a locked extension folder). Past this it is
/// stopped, so `running` cannot stay true and block every later upgrade.
const INSTALL_TIMEOUT_MS: u64 = 10 * 60 * 1000;

#[derive(Clone)]
struct Cache {
    version: String,
    published: Value,
    at: u64,
}

#[derive(Default)]
struct State {
    cache: Option<Cache>,
    error: Option<String>,
    checked_at: u64,
    last_installed: Option<String>,
    timer: Option<AbortHandle>,
    running: bool,
    child: Option<u32>, // the running `code --install-extension` (its cmd.exe wrapper), so stop() can end it
}

struct Inner {
    emitter: Emitter,
    st: Mutex<State>,
    http: reqwest::Client,
    gallery: Mutex<String>,
    vscode_busy: OnceLock<Arc<dyn Fn() -> bool + Send + Sync>>,
    /// Whether VS Code is on this PC (find_code); the tests set their own.
    has_vscode: Mutex<Arc<dyn Fn() -> bool + Send + Sync>>,
    /// The Claude engine switch.
    enabled: AtomicBool,
}

#[derive(Clone)]
pub struct Updates {
    inner: Arc<Inner>,
}

/// Wires the two updaters' turn-taking (update:run waits for a VS Code update, vscode:update
/// waits for an extension upgrade): the extension upgrade runs Code.exe with the active commit's cli.js,
/// which a VS Code swap would pull out from under it.
pub fn link(updates: &Updates, vscode: &VsCode) {
    let v = vscode.clone();
    let _ = updates.inner.vscode_busy.set(Arc::new(move || v.phase() != "idle"));
    let u = updates.clone();
    vscode.set_updates_running(Arc::new(move || u.running()));
}

impl Updates {
    pub fn new(emitter: Emitter) -> Updates {
        Updates {
            inner: Arc::new(Inner { emitter, st: Mutex::new(State::default()), http: crate::vscode::http_client(), gallery: Mutex::new(GALLERY.into()), vscode_busy: OnceLock::new(), has_vscode: Mutex::new(Arc::new(|| find_code().is_some())), enabled: AtomicBool::new(true) }),
        }
    }

    /// Test aid: the Marketplace endpoint.
    #[doc(hidden)]
    /// Test aid: stands in for find_code() when deciding whether to ask the Marketplace at all.
    pub fn set_has_vscode(&self, f: Arc<dyn Fn() -> bool + Send + Sync>) {
        *lock(&self.inner.has_vscode) = f;
    }

    pub fn set_gallery(&self, url: &str) {
        *lock(&self.inner.gallery) = url.into();
    }

    pub fn running(&self) -> bool {
        lock(&self.inner.st).running
    }

    pub fn enabled(&self) -> bool {
        self.inner.enabled.load(Ordering::SeqCst)
    }

    /// The Claude engine switch. Off stops the timed check (a running upgrade is left to finish); on
    /// starts it again.
    pub fn set_enabled(&self, on: bool) {
        if self.inner.enabled.swap(on, Ordering::SeqCst) == on {
            return;
        }
        if on {
            self.start();
        } else if let Some(t) = lock(&self.inner.st).timer.take() {
            t.abort();
        }
    }

    /// CAS_FAKE_INSTALLED (dev aid) pretends an older version is installed, to show the update UI.
    pub fn installed(&self) -> Option<String> {
        if let Some(v) = std::env::var("CAS_FAKE_INSTALLED").ok().filter(|v| !v.is_empty()) {
            return Some(v);
        }
        from_extensions().map(|x| x.version)
    }

    async fn latest(&self, force: bool) -> Option<Cache> {
        {
            let st = lock(&self.inner.st);
            if let Some(c) = &st.cache {
                if !force && now_ms().saturating_sub(c.at) < LATEST_TTL_MS {
                    return Some(c.clone());
                }
            }
        }
        let body = json!({ "filters": [{ "criteria": [{ "filterType": 7, "value": EXTENSION }] }], "flags": 17 });
        let url = lock(&self.inner.gallery).clone();
        let ask = async {
            let res = self
                .inner
                .http
                .post(&url)
                .header("Content-Type", "application/json")
                .header("Accept", "application/json;api-version=7.2-preview.1")
                .body(body.to_string())
                .send()
                .await
                .map_err(|e| e.to_string())?;
            if !res.status().is_success() {
                return Err(format!("Marketplace answered {}", res.status().as_u16()));
            }
            let data: Value = res.json().await.map_err(|e| e.to_string())?;
            let ext = &data["results"][0]["extensions"][0];
            if !ext.is_object() {
                return Err("The extension was not found on the Marketplace.".to_string());
            }
            let mut stable: Vec<Value> = ext["versions"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|v| {
                    let tp = v.get("targetPlatform").filter(|t| truthy(t));
                    let pre = v["properties"].as_array().is_some_and(|ps| ps.iter().any(|p| p["key"] == "Microsoft.VisualStudio.Code.PreRelease" && p["value"] == "true"));
                    (tp.is_none() || tp == Some(&json!(PLATFORM))) && !pre
                })
                .collect();
            stable.sort_by(|a, b| cmp_version(b["version"].as_str().unwrap_or(""), a["version"].as_str().unwrap_or("")).cmp(&0));
            let Some(top) = stable.first() else { return Err("No stable Windows version is listed.".to_string()) };
            Ok(Cache { version: top["version"].as_str().unwrap_or("").to_string(), published: top.get("lastUpdated").filter(|v| truthy(v)).cloned().unwrap_or(Value::Null), at: now_ms() })
        };
        let r = tokio::time::timeout(Duration::from_secs(15), ask).await.unwrap_or_else(|_| Err("The Marketplace did not answer in time.".into()));
        let mut st = lock(&self.inner.st);
        st.checked_at = now_ms();
        match r {
            Ok(c) => {
                st.cache = Some(c.clone());
                st.error = None;
                Some(c)
            }
            Err(e) => {
                st.error = Some(e);
                st.cache.clone()
            }
        }
    }

    pub async fn status(&self, force: bool) -> Value {
        let installed = self.installed();
        // No VS Code and no extension: nothing to upgrade, so the Marketplace is not asked (VS Code is optional).
        let has_vscode = lock(&self.inner.has_vscode).clone();
        // Claude switched off: the Marketplace is not asked either.
        let latest = if !self.enabled() || (installed.is_none() && !has_vscode()) { None } else { self.latest(force).await };
        let st = lock(&self.inner.st);
        let available = match (&latest, &installed) {
            (Some(l), Some(i)) => cmp_version(&l.version, i) > 0,
            _ => false,
        };
        json!({
            "installed": installed,
            "latest": latest.as_ref().map(|l| l.version.clone()),
            "published": latest.as_ref().map(|l| l.published.clone()).unwrap_or(Value::Null),
            "available": available,
            "checkedAt": st.checked_at,
            "error": st.error,
            "canUpgrade": find_code().is_some(),
            "running": st.running,
            "enabled": self.enabled(),
        })
    }

    /// Pushes a status when something changed: a newer version published, or a different version installed.
    pub async fn poll(&self, force: bool) -> Value {
        let s = self.status(force).await;
        let ev = {
            let mut st = lock(&self.inner.st);
            let now = s["installed"].as_str().map(String::from);
            let ev = match (&st.last_installed, &now) {
                (Some(last), Some(n)) if last != n => Some(json!({ "from": last, "to": n })),
                _ => None,
            };
            st.last_installed = now;
            ev
        };
        if let Some(ev) = ev {
            self.inner.emitter.emit("installed", ev);
        }
        self.inner.emitter.emit("status", s.clone());
        s
    }

    pub fn start(&self) {
        if !self.enabled() {
            return;
        }
        if let Some(t) = lock(&self.inner.st).timer.take() {
            t.abort();
        }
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
        if !self.enabled() {
            return;
        }
        let (checked, last) = {
            let st = lock(&self.inner.st);
            (st.checked_at, st.last_installed.clone())
        };
        let me = self.clone();
        if now_ms().saturating_sub(checked) > FOCUS_RECHECK_MS {
            tokio::spawn(async move { me.poll(true).await });
        } else if self.installed() != last {
            tokio::spawn(async move { me.poll(false).await });
        }
    }

    /// With the shell wrapper (cmd.exe) as the child, killing only it would leave code.cmd running: the
    /// whole tree is stopped.
    pub fn stop(&self) {
        let (timer, child) = {
            let mut st = lock(&self.inner.st);
            (st.timer.take(), st.child)
        };
        if let Some(t) = timer {
            t.abort();
        }
        if let Some(pid) = child {
            cdt_core::proc::kill_tree(pid);
        }
    }

    pub async fn upgrade(&self) -> Value {
        if self.running() {
            return json!({ "ok": false, "error": "An upgrade is already running." });
        }
        let Some(code) = find_code() else {
            return json!({ "ok": false, "error": "The VS Code command line (code) was not found. In VS Code run \"Shell Command: Install 'code' command in PATH\"." });
        };
        let from = self.installed();
        lock(&self.inner.st).running = true;
        // Fixed arguments; code.cmd needs a shell to start on Windows (Node's shell: true is cmd.exe /d /s /c).
        let cmd = format!("\"{}\" --install-extension {EXTENSION} --force", code.display());
        let mut c = cdt_core::proc::command("cmd.exe");
        #[cfg(windows)]
        c.raw_arg(format!("/d /s /c \"{cmd}\""));
        #[cfg(not(windows))]
        c.args(["-c", &cmd]);
        c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped());
        let finish = |me: &Updates, r: Value| {
            let mut st = lock(&me.inner.st);
            st.running = false;
            st.child = None;
            r
        };
        let mut child = match c.spawn() {
            Ok(ch) => ch,
            Err(e) => return finish(self, json!({ "ok": false, "error": e.to_string() })),
        };
        let pid = child.id();
        lock(&self.inner.st).child = pid;
        let tail = Arc::new(Mutex::new(String::new()));
        let mut readers = vec![];
        for mut pipe in [child.stdout.take().map(|p| Box::new(p) as Box<dyn tokio::io::AsyncRead + Unpin + Send>), child.stderr.take().map(|p| Box::new(p) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)].into_iter().flatten() {
            let (tail, emitter) = (tail.clone(), self.inner.emitter.clone());
            readers.push(tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                while let Ok(n) = pipe.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let text = String::from_utf8_lossy(&buf[..n]).to_string();
                    {
                        let mut t = lock(&tail);
                        t.push_str(&text);
                        let n = t.chars().count();
                        if n > 4000 {
                            *t = t.chars().skip(n - 4000).collect();
                        }
                    }
                    emitter.emit("progress", json!(text));
                }
            }));
        }
        let waited = tokio::time::timeout(Duration::from_millis(INSTALL_TIMEOUT_MS), child.wait()).await;
        let status = match waited {
            Err(_) => {
                if let Some(p) = pid {
                    cdt_core::proc::kill_tree(p);
                }
                return finish(self, json!({ "ok": false, "error": format!("The VS Code CLI did not finish within {} minutes and was stopped.", INSTALL_TIMEOUT_MS / 60000) }));
            }
            Ok(Err(e)) => return finish(self, json!({ "ok": false, "error": e.to_string() })),
            Ok(Ok(s)) => s,
        };
        for r in readers {
            let _ = r.await; // 'close' fires after the pipes drain
        }
        let code_num = status.code().unwrap_or(0);
        if code_num != 0 {
            let t = lock(&tail).trim().to_string();
            let lines: Vec<&str> = t.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
            let last = lines[lines.len().saturating_sub(4)..].join("\n");
            let e = if last.is_empty() { format!("The VS Code CLI exited with code {code_num}.") } else { last };
            return finish(self, json!({ "ok": false, "error": e }));
        }
        let to = self.installed();
        finish(self, Value::Null);
        self.poll(false).await;
        json!({ "ok": true, "from": from, "to": to })
    }

    /// IPC: update:status, update:check, update:run (waits for a VS Code update to finish).
    pub async fn call(&self, name: &str, _args: &[Value], _window: &str) -> CallResult {
        Ok(match name {
            "update:status" => self.status(false).await,
            "update:check" => self.poll(true).await,
            "update:run" => {
                if self.inner.vscode_busy.get().is_some_and(|f| f()) {
                    json!({ "ok": false, "error": "Wait for the VS Code update to finish first." })
                } else {
                    self.upgrade().await
                }
            }
            _ => return Err(format!("No handler registered for '{name}'")),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cdt_core::Recorder;
    use tokio::io::AsyncWriteExt;

    /// A one-shot local HTTP server answering every request with `status` and `body`.
    async fn serve(status: u16, body: Value) -> String {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let body = body.to_string();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 65536];
                    let _ = s.read(&mut buf).await;
                    let r = format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                    let _ = s.write_all(r.as_bytes()).await;
                });
            }
        });
        format!("http://127.0.0.1:{port}/q")
    }

    fn version(v: &str, platform: Option<&str>, pre: bool) -> Value {
        let mut o = json!({ "version": v, "lastUpdated": format!("{v}-date") });
        if let Some(p) = platform {
            o["targetPlatform"] = json!(p);
        }
        if pre {
            o["properties"] = json!([{ "key": "Microsoft.VisualStudio.Code.PreRelease", "value": "true" }]);
        }
        o
    }

    #[tokio::test]
    async fn without_vscode_or_the_extension_the_marketplace_is_not_asked() {
        let u = Updates::new(Recorder::new());
        u.set_has_vscode(Arc::new(|| false));
        // A gallery that would answer 503: never reached, so no error either.
        u.set_gallery(&serve(503, json!({})).await);
        if u.installed().is_none() {
            let s = u.status(true).await;
            assert_eq!((s["latest"].clone(), s["error"].clone(), s["available"].clone()), (Value::Null, Value::Null, json!(false)));
        }
    }

    #[tokio::test]
    async fn with_claude_off_the_marketplace_is_not_asked() {
        let u = Updates::new(Recorder::new());
        u.set_has_vscode(Arc::new(|| true));
        u.set_gallery(&serve(200, json!({ "results": [{ "extensions": [{ "versions": [version("2.1.9", None, false)] }] }] })).await);
        u.set_enabled(false);
        let s = u.status(true).await;
        assert_eq!((s["latest"].clone(), s["error"].clone(), s["enabled"].clone()), (Value::Null, Value::Null, json!(false)));
        assert_eq!(lock(&u.inner.st).checked_at, 0, "nothing was asked");
        u.start();
        assert!(lock(&u.inner.st).timer.is_none(), "no timed check while off");
        u.set_enabled(true);
        assert_eq!(u.status(true).await["latest"], "2.1.9");
        u.stop();
    }

    #[tokio::test]
    async fn latest_takes_the_newest_stable_windows_version() {
        let u = Updates::new(Recorder::new());
        u.set_has_vscode(Arc::new(|| true));
        let versions = json!([version("2.2.0", Some("win32-x64"), true), version("2.1.10", Some("linux-x64"), false), version("2.1.9", Some("win32-x64"), false), version("2.1.2", None, false)]);
        u.set_gallery(&serve(200, json!({ "results": [{ "extensions": [{ "versions": versions }] }] })).await);
        let s = u.status(true).await;
        assert_eq!(s["latest"], "2.1.9");
        assert_eq!(s["published"], "2.1.9-date");
        assert_eq!(s["error"], Value::Null);
        assert_eq!(s["running"], false);
        assert!(s["checkedAt"].as_u64().unwrap() > 0);
    }

    #[tokio::test]
    async fn marketplace_failures_keep_the_last_answer_and_say_why() {
        let u = Updates::new(Recorder::new());
        u.set_has_vscode(Arc::new(|| true));
        u.set_gallery(&serve(200, json!({ "results": [{ "extensions": [{ "versions": [version("2.1.9", None, false)] }] }] })).await);
        assert_eq!(u.status(true).await["latest"], "2.1.9");
        u.set_gallery(&serve(503, json!({})).await);
        let s = u.status(true).await;
        assert_eq!(s["latest"], "2.1.9");
        assert_eq!(s["error"], "Marketplace answered 503");
        u.set_gallery(&serve(200, json!({ "results": [] })).await);
        assert_eq!(u.status(true).await["error"], "The extension was not found on the Marketplace.");
        u.set_gallery(&serve(200, json!({ "results": [{ "extensions": [{ "versions": [version("3.0.0", None, true)] }] }] })).await);
        assert_eq!(u.status(true).await["error"], "No stable Windows version is listed.");
    }

    #[tokio::test]
    async fn poll_reports_a_changed_installed_version() {
        let rec = Recorder::new();
        let u = Updates::new(rec.clone());
        u.set_gallery(&serve(503, json!({})).await);
        lock(&u.inner.st).last_installed = Some("0.0.1".into());
        let s = u.poll(false).await;
        let installed = rec.named("installed");
        match s["installed"].as_str() {
            Some(v) => assert_eq!(installed, vec![json!({ "from": "0.0.1", "to": v })]),
            None => assert!(installed.is_empty()),
        }
        assert_eq!(rec.named("status").len(), 1);
    }

    #[tokio::test]
    async fn update_run_waits_for_a_vscode_update() {
        let u = Updates::new(Recorder::new());
        let v = VsCode::new(Recorder::new(), Arc::new(|| json!({})));
        link(&u, &v);
        assert_eq!(v.phase(), "idle");
        let _ = u.inner.vscode_busy.get().map(|f| f());
        lock(&u.inner.st).running = true;
        assert_eq!(u.upgrade().await, json!({ "ok": false, "error": "An upgrade is already running." }));
        assert_eq!(v.call("vscode:update", &[], "main").await.unwrap(), json!({ "ok": false, "error": "Wait for the Claude extension upgrade to finish first." }));
    }
}
