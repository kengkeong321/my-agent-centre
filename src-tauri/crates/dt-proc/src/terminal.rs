//! The integrated terminal: real shells on pseudo-terminals (ConPTY through
//! portable-pty), one per terminal pane in the page. Each shell belongs to the window that opened it and
//! dies with that page (closed, reloaded or crashed). Output is batched for a few milliseconds so a noisy
//! command does not flood IPC with one message per chunk.
//!
//! Events, to the owner window only (`emit_to(owner, …)`, with `owner` stripped):
//! - `data` `{ id, data }`
//! - `exit` `{ id, code }`
//!
//! When a window closes, crashes or reloads, the app calls [`Terminals::kill_owned_by`] with its label.
use crate::js;
use base64::Engine;
use dt_core::{CallResult, Emitter};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const FLUSH_MS: u64 = 6;
/// After the shell exits and its console is closed, how long the last output may take to drain.
const DRAIN_MS: u64 = 2000;

// ───── Shells ────────────────────────────────────────────────────
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Shell {
    pub file: String,
    pub args: Vec<String>,
    pub name: String,
}

pub fn default_shell() -> Shell {
    Shell { file: "powershell.exe".into(), args: vec!["-NoLogo".into()], name: "powershell".into() }
}

/// The interactive shell asked for by name (a chat code block's ▶ Run picks it from the fence's
/// language): "bash" is Git Bash, "cmd" is cmd.exe, anything else the default PowerShell.
pub fn named_shell(name: &str) -> Result<Shell, String> {
    match name {
        "bash" => git_bash()
            .map(|file| Shell { file: file.to_string_lossy().into_owned(), args: vec!["--login".into(), "-i".into()], name: "bash".into() })
            .ok_or_else(|| "Git Bash was not found. Install Git for Windows to run bash commands.".to_string()),
        "cmd" => Ok(Shell { file: "cmd.exe".into(), args: vec![], name: "cmd".into() }),
        _ => Ok(default_shell()),
    }
}

/// Git for Windows' bash.exe: beside the git.exe on PATH (…\Git\cmd\git.exe -> …\Git\bin\bash.exe),
/// else in the usual install folders.
fn git_bash() -> Option<PathBuf> {
    let mut found: Vec<PathBuf> = Vec::new();
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            if dir.join("git.exe").is_file() {
                if let Some(root) = dir.parent() {
                    found.push(root.join("bin").join("bash.exe"));
                }
            }
        }
    }
    for (var, rel) in [("ProgramW6432", "Git"), ("ProgramFiles", "Git"), ("ProgramFiles(x86)", "Git"), ("LOCALAPPDATA", "Programs\\Git")] {
        if let Some(base) = std::env::var_os(var) {
            found.push(PathBuf::from(base).join(rel).join("bin").join("bash.exe"));
        }
    }
    found.into_iter().find(|p| p.is_file())
}

/// One command line run through the same shell instead of an interactive prompt, so PATH, profile
/// aliases and quoting resolve exactly as if it had been typed there; the pty ends when it does.
/// PowerShell gets it base64-encoded (UTF-16LE), which needs no quoting at all.
pub fn command_shell(command: &str) -> Shell {
    let sh = default_shell();
    let utf16: Vec<u8> = command.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(utf16);
    Shell { file: sh.file, args: vec!["-NoLogo".into(), "-EncodedCommand".into(), encoded], name: "claude".into() }
}

/// The Windows build number (os.release().split('.')[2]), for xterm.js.
fn windows_build() -> u32 {
    static BUILD: OnceLock<u32> = OnceLock::new();
    *BUILD.get_or_init(|| {
        #[cfg(windows)]
        {
            #[repr(C)]
            struct OsVersionInfoW {
                size: u32,
                major: u32,
                minor: u32,
                build: u32,
                platform: u32,
                csd: [u16; 128],
            }
            #[link(name = "ntdll")]
            extern "system" {
                fn RtlGetVersion(info: *mut OsVersionInfoW) -> i32;
            }
            let mut info = OsVersionInfoW { size: std::mem::size_of::<OsVersionInfoW>() as u32, major: 0, minor: 0, build: 0, platform: 0, csd: [0; 128] };
            // SAFETY: info is a correctly sized OSVERSIONINFOW with its size field set.
            if unsafe { RtlGetVersion(&mut info) } == 0 {
                return info.build;
            }
            0
        }
        #[cfg(not(windows))]
        {
            0
        }
    })
}
// ─────────────────────────────────────────────────────────

// ───── Terminals ────────────────────────────────────────────────────
type Master = Arc<Mutex<Option<Box<dyn MasterPty + Send>>>>;

struct Rec {
    owner: String,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Master,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
}

enum Msg {
    Data(String),
    Exit(u32),
}

struct Inner {
    procs: Mutex<HashMap<String, Rec>>, // id -> shell
    seq: AtomicU64,
    emitter: Emitter,
}

#[derive(Clone)]
pub struct Terminals {
    inner: Arc<Inner>,
}

impl Terminals {
    pub fn new(emitter: Emitter) -> Self {
        Terminals { inner: Arc::new(Inner { procs: Mutex::new(HashMap::new()), seq: AtomicU64::new(0), emitter }) }
    }

    fn procs(&self) -> std::sync::MutexGuard<'_, HashMap<String, Rec>> {
        self.inner.procs.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Starts a shell in cwd (the user's home when cwd is missing or gone) for the page in window `owner`.
    /// With opts.command it runs that one command line instead (the middle tab's terminal Claude);
    /// opts.shell ("bash", "cmd", "powershell") picks the interactive shell (see [`named_shell`]).
    pub fn create(&self, owner: &str, opts: &Value) -> CallResult {
        let cwd = opts.get("cwd");
        let dir: PathBuf = match cwd {
            Some(Value::String(c)) if !c.is_empty() && Path::new(c).is_dir() => PathBuf::from(c),
            _ => dt_core::dirs::home(),
        };
        let sh = match opts.get("command") {
            Some(Value::String(c)) if !c.trim().is_empty() => command_shell(c),
            _ => named_shell(opts.get("shell").and_then(Value::as_str).unwrap_or(""))?,
        };
        let dim = |v: Option<&Value>, fallback: i32, min: i32| {
            let n = js::int32(js::number(v));
            (if n == 0 { fallback } else { n }).max(min).min(u16::MAX as i32) as u16
        };
        let size = PtySize { cols: dim(opts.get("cols"), 80, 2), rows: dim(opts.get("rows"), 24, 1), pixel_width: 0, pixel_height: 0 };

        let pair = native_pty_system().openpty(size).map_err(|e| e.to_string())?;
        let mut cmd = CommandBuilder::new(&sh.file);
        cmd.args(&sh.args);
        cmd.cwd(&dir);
        // node-pty on Windows does not put its `name` (xterm-256color) into TERM; neither does this.
        cmd.env("TERM_PROGRAM", "DevTool");
        cmd.env("COLORTERM", "truecolor");
        // Git Bash's login profile stays in the folder it started in instead of going home.
        if sh.name == "bash" {
            cmd.env("CHERE_INVOKING", "1");
        }
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        // The console closes once the master is the last handle on it.
        drop(pair.slave);
        let pid = child.process_id();
        let killer = child.clone_killer();
        let mut reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = pair.master.take_writer().map_err(|e| e.to_string())?;
        let master: Master = Arc::new(Mutex::new(Some(pair.master)));

        let id = format!("t{}", self.inner.seq.fetch_add(1, Ordering::SeqCst) + 1);
        self.procs().insert(
            id.clone(),
            Rec { owner: owner.to_string(), writer: Arc::new(Mutex::new(writer)), master: master.clone(), killer, pid },
        );

        let (tx, rx) = mpsc::channel::<Msg>();
        // Reader: the pty's output, decoded as UTF-8 across chunk boundaries.
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let data_tx = tx.clone();
        std::thread::spawn(move || {
            let mut dec = js::Utf8Stream::default();
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let s = dec.push(&buf[..n]);
                        if !s.is_empty() && data_tx.send(Msg::Data(s)).is_err() {
                            break;
                        }
                    }
                }
            }
            let rest = dec.end();
            if !rest.is_empty() {
                let _ = data_tx.send(Msg::Data(rest));
            }
            let _ = done_tx.send(());
        });
        // Waiter: the shell's exit closes the console, which ends the reader; then 'exit' follows the
        // last output.
        std::thread::spawn(move || {
            let code = child.wait().map(|s| s.exit_code()).unwrap_or(1);
            let m = master.lock().unwrap_or_else(|e| e.into_inner()).take();
            drop(m);
            let _ = done_rx.recv_timeout(Duration::from_millis(DRAIN_MS));
            let _ = tx.send(Msg::Exit(code));
        });
        // Pump: batches output for FLUSH_MS, then sends it to the owner.
        let this = self.clone();
        let (pid_id, pump_owner) = (id.clone(), owner.to_string());
        std::thread::spawn(move || this.pump(&pid_id, &pump_owner, rx));

        Ok(json!({
            "ok": true,
            "id": id,
            "pid": pid,
            "shell": sh.name,
            "cwd": dir.to_string_lossy(),
            "build": windows_build(),
        }))
    }

    fn pump(&self, id: &str, owner: &str, rx: mpsc::Receiver<Msg>) {
        let mut buf = String::new();
        let mut due: Option<Instant> = None;
        loop {
            let msg = match due {
                None => rx.recv().ok(),
                Some(t) => match rx.recv_timeout(t.saturating_duration_since(Instant::now())) {
                    Ok(m) => Some(m),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        self.flush(id, owner, &mut buf);
                        due = None;
                        continue;
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => None,
                },
            };
            match msg {
                Some(Msg::Data(d)) => {
                    buf.push_str(&d);
                    if due.is_none() {
                        due = Some(Instant::now() + Duration::from_millis(FLUSH_MS));
                    }
                }
                Some(Msg::Exit(code)) => {
                    self.flush(id, owner, &mut buf);
                    self.procs().remove(id);
                    self.inner.emitter.emit_to(owner, "exit", json!({ "id": id, "code": code }));
                    return;
                }
                None => return,
            }
        }
    }

    /// Output of a killed shell is dropped, as the JS cleared its timer.
    fn flush(&self, id: &str, owner: &str, buf: &mut String) {
        if buf.is_empty() {
            return;
        }
        let data = std::mem::take(buf);
        if !self.procs().contains_key(id) {
            return;
        }
        self.inner.emitter.emit_to(owner, "data", json!({ "id": id, "data": data }));
    }

    pub fn write(&self, id: &str, data: &str) -> Value {
        let w = match self.procs().get(id) {
            Some(r) => r.writer.clone(),
            None => return json!({ "ok": false, "error": "This terminal has ended." }),
        };
        let mut w = w.lock().unwrap_or_else(|e| e.into_inner());
        let _ = w.write_all(data.as_bytes()).and_then(|_| w.flush());
        json!({ "ok": true })
    }

    /// cols / rows as the page sent them (JS: `!(cols > 1) || !(rows > 0)` refuses).
    pub fn resize(&self, id: &str, cols: Option<&Value>, rows: Option<&Value>) -> Value {
        let (c, r) = (js::number(cols), js::number(rows));
        let master = match self.procs().get(id) {
            Some(rec) if c > 1.0 && r > 0.0 => rec.master.clone(),
            _ => return json!({ "ok": false }),
        };
        let clamp = |n: i32| n.clamp(0, u16::MAX as i32) as u16;
        if let Some(m) = master.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            // Exited between the check and the call: ignored.
            let _ = m.resize(PtySize { cols: clamp(js::int32(c)), rows: clamp(js::int32(r)), pixel_width: 0, pixel_height: 0 });
        }
        json!({ "ok": true })
    }

    /// node-pty killed every process attached to the console, so a dev server started in the shell went
    /// too; here the shell's whole process tree goes (taskkill /T), then the console closes.
    pub fn kill(&self, id: &str) -> Value {
        if let Some(rec) = self.procs().remove(id) {
            std::thread::spawn(move || end(rec));
        }
        json!({ "ok": true })
    }

    /// A page's shells end with the page: on close, crash, and reload.
    pub fn kill_owned_by(&self, owner: &str) {
        let ids: Vec<String> = self.procs().iter().filter(|(_, r)| r.owner == owner).map(|(k, _)| k.clone()).collect();
        for id in ids {
            self.kill(&id);
        }
    }

    /// At quit: every shell, waiting until each tree is gone.
    pub fn kill_all(&self) {
        let recs: Vec<Rec> = self.procs().drain().map(|(_, r)| r).collect();
        let joins: Vec<_> = recs.into_iter().map(|r| std::thread::spawn(move || end(r))).collect();
        for j in joins {
            let _ = j.join();
        }
    }

    // ───── IPC ────────────────────────────────────────────────────
    /// term:create (the sender's window goes first), term:write, term:resize, term:kill. The group is
    /// `safe`: a failure answers `{ ok: false, error }`.
    pub async fn call(&self, name: &str, args: &[Value], window: &str) -> CallResult {
        let m = name.strip_prefix("term:").unwrap_or(name);
        let a = |i: usize| args.get(i);
        let r = match m {
            "create" => self.create(window, a(0).unwrap_or(&Value::Null)),
            "write" => Ok(self.write(&js::string(a(0)), &js::string(a(1)))),
            "resize" => Ok(self.resize(&js::string(a(0)), a(1), a(2))),
            "kill" => Ok(self.kill(&js::string(a(0)))),
            _ => return Err(format!("No handler registered for '{name}'")),
        };
        Ok(r.unwrap_or_else(|e| json!({ "ok": false, "error": e })))
    }
    // ─────────────────────────────────────────────────────────
}

fn end(mut rec: Rec) {
    if let Some(pid) = rec.pid {
        dt_core::proc::kill_tree(pid);
    }
    let _ = rec.killer.kill();
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use dt_core::Recorder;

    #[test]
    fn command_runs_through_the_same_shell_encoded() {
        let sh = command_shell("claude \"fix the bug\"");
        assert_eq!(sh.name, "claude");
        assert_eq!(sh.file, "powershell.exe");
        let i = sh.args.iter().position(|a| a == "-EncodedCommand").unwrap();
        assert!(i > 0);
        let bytes = base64::engine::general_purpose::STANDARD.decode(&sh.args[i + 1]).unwrap();
        let units: Vec<u16> = bytes.chunks(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
        assert_eq!(String::from_utf16(&units).unwrap(), "claude \"fix the bug\"");
    }

    #[test]
    fn named_shell_picks_cmd_bash_or_the_default() {
        assert_eq!(named_shell("cmd").unwrap().file, "cmd.exe");
        assert_eq!(named_shell("powershell").unwrap(), default_shell());
        assert_eq!(named_shell("").unwrap(), default_shell());
        match named_shell("bash") {
            Ok(sh) => {
                assert_eq!(sh.name, "bash");
                assert!(sh.file.to_lowercase().ends_with("bash.exe"), "{}", sh.file);
            }
            Err(e) => assert!(e.contains("Git Bash"), "{e}"),
        }
    }

    #[test]
    fn cmd_shell_starts_in_its_folder_and_runs_a_line() {
        let rec = Recorder::new();
        let t = Terminals::new(rec.clone());
        let dir = std::env::temp_dir();
        let r = t.create("win-c", &json!({ "shell": "cmd", "cwd": dir.to_string_lossy() })).unwrap();
        assert_eq!(r["shell"], "cmd");
        let id = r["id"].as_str().unwrap().to_string();
        answer_cursor_query(&t, &rec, &id);
        // Its prompt shows the folder it was started in.
        let prompt = format!("{}>", dir.file_name().unwrap().to_string_lossy());
        assert!(wait_for(&rec, |_| output(&rec).contains(&prompt)), "{:?}", output(&rec));
        assert_eq!(t.write(&id, "echo mark^er\r"), json!({ "ok": true }));
        assert!(wait_for(&rec, |_| output(&rec).contains("marker")), "{:?}", output(&rec));
        t.kill_owned_by("win-c");
    }

    #[test]
    fn git_bash_stays_in_the_folder_it_started_in() {
        if named_shell("bash").is_err() {
            return; // no Git for Windows on this machine
        }
        let rec = Recorder::new();
        let t = Terminals::new(rec.clone());
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let r = t.create("win-d", &json!({ "shell": "bash", "cwd": dir.to_string_lossy() })).unwrap();
        assert_eq!(r["shell"], "bash");
        let id = r["id"].as_str().unwrap().to_string();
        answer_cursor_query(&t, &rec, &id);
        assert_eq!(t.write(&id, "echo \"at:$(basename \"$PWD\")\"\r"), json!({ "ok": true }));
        let want = format!("at:{}", dir.file_name().unwrap().to_string_lossy());
        assert!(wait_for(&rec, |_| output(&rec).contains(&want)), "{:?}", output(&rec));
        t.kill_owned_by("win-d");
    }

    fn wait_for(rec: &Recorder, what: impl Fn(&[(Option<String>, String, Value)]) -> bool) -> bool {
        wait_ms(rec, 20_000, what)
    }

    fn wait_ms(rec: &Recorder, ms: u64, what: impl Fn(&[(Option<String>, String, Value)]) -> bool) -> bool {
        let until = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < until {
            if what(&rec.events()) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }

    fn output(rec: &Recorder) -> String {
        rec.named("data").iter().map(|d| d["data"].as_str().unwrap_or("").to_string()).collect()
    }

    /// ConPTY (PSEUDOCONSOLE_INHERIT_CURSOR) asks for the cursor position before it prints; xterm.js
    /// answers it in the app, the test answers here.
    fn answer_cursor_query(t: &Terminals, rec: &Recorder, id: &str) {
        if wait_for(rec, |_| output(rec).contains("\x1b[6n")) {
            t.write(id, "\x1b[1;1R");
        }
    }

    #[test]
    fn one_shot_command_streams_to_its_owner_then_exits() {
        let rec = Recorder::new();
        let t = Terminals::new(rec.clone());
        let r = t.create("win-a", &json!({ "command": "Write-Output ('he' + 'llo')", "cols": 100, "rows": 30 })).unwrap();
        assert_eq!(r["ok"], true);
        assert_eq!(r["shell"], "claude");
        assert!(r["build"].as_u64().unwrap() > 0);
        assert!(r["pid"].as_u64().is_some());
        let id = r["id"].as_str().unwrap().to_string();
        answer_cursor_query(&t, &rec, &id);
        assert!(wait_for(&rec, |e| e.iter().any(|x| x.1 == "exit")), "exit: {:?}", rec.events());
        assert!(output(&rec).contains("hello"), "{:?}", output(&rec));
        let evs = rec.events();
        assert!(evs.iter().all(|e| e.0.as_deref() == Some("win-a")));
        let last = evs.last().unwrap();
        assert_eq!(last.1, "exit");
        assert_eq!(last.2, json!({ "id": id, "code": 0 }));
        assert_eq!(t.write(&id, "x"), json!({ "ok": false, "error": "This terminal has ended." }));
    }

    #[test]
    fn interactive_shell_write_resize_and_kill_by_owner() {
        let rec = Recorder::new();
        let t = Terminals::new(rec.clone());
        let r = t.create("win-b", &json!({ "cwd": "Z:\\no\\such\\dir" })).unwrap();
        assert_eq!(r["shell"], "powershell");
        assert_eq!(r["cwd"], dt_core::dirs::home().to_string_lossy().as_ref());
        let id = r["id"].as_str().unwrap().to_string();
        answer_cursor_query(&t, &rec, &id);
        assert_eq!(t.resize(&id, Some(&json!(120)), Some(&json!(40))), json!({ "ok": true }));
        assert_eq!(t.resize(&id, Some(&json!(1)), Some(&json!(40))), json!({ "ok": false }));
        assert_eq!(t.write(&id, "Write-Output ('mar' + 'ker')\r"), json!({ "ok": true }));
        assert!(wait_for(&rec, |_| output(&rec).contains("marker")), "{:?}", output(&rec));
        t.kill_owned_by("other-window");
        assert_eq!(t.write(&id, ""), json!({ "ok": true }));
        t.kill_owned_by("win-b");
        assert_eq!(t.write(&id, "x")["ok"], false);
        assert!(wait_for(&rec, |e| e.iter().any(|x| x.1 == "exit")));
    }

    #[tokio::test]
    async fn call_maps_channels_and_answers_failures() {
        let rec = Recorder::new();
        let t = Terminals::new(rec.clone());
        assert_eq!(t.call("term:kill", &[json!("t99")], "w").await.unwrap(), json!({ "ok": true }));
        assert_eq!(t.call("term:write", &[json!("t99"), json!("x")], "w").await.unwrap()["ok"], false);
        assert_eq!(t.call("term:resize", &[json!("t99"), json!(80), json!(24)], "w").await.unwrap(), json!({ "ok": false }));
        assert!(t.call("term:nope", &[], "w").await.is_err());
        let r = t.call("term:create", &[json!({ "command": "exit 3" })], "w1").await.unwrap();
        let id = r["id"].as_str().unwrap().to_string();
        answer_cursor_query(&t, &rec, &id);
        assert!(wait_for(&rec, |e| e.iter().any(|x| x.1 == "exit")));
        assert_eq!(rec.named("exit")[0], json!({ "id": id, "code": 3 }));
        t.kill_all();
    }
}
