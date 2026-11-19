//! `codex app-server` over stdio: JSON-RPC 2.0 without the "jsonrpc" field, one JSON object per line.
//! Client requests carry an integer id and get a response with the same id; notifications carry no id.
//! The server also sends requests of its own (approvals), which are answered with respond().
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

/// How long a request waits for its response before it fails.
pub const REQUEST_MS: u64 = 60_000;
const STDERR_TAIL: usize = 4000;

/// What the server sent that is not a response.
#[derive(Debug, Clone)]
pub enum Incoming {
    Notification { method: String, params: Value },
    /// A server request: answer it with respond() / respond_error() and the same id (string or number).
    Request { id: Value, method: String, params: Value },
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

type Pending = Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>;

// ───── Connection ────────────────────────────────────────────────────
pub struct Rpc {
    tx: mpsc::UnboundedSender<String>,
    pending: Arc<Pending>,
    next: AtomicU64,
    closed: Arc<AtomicBool>,
    stderr: Arc<Mutex<String>>,
    pid: Option<u32>,
    kill: Mutex<Option<oneshot::Sender<()>>>,
}

impl Rpc {
    /// Starts `exe args…` in `cwd` with exactly `env` and wires its stdio. The receiver yields every
    /// notification and server request in order and ends when the process does.
    pub fn spawn(exe: &Path, args: &[&str], env: &[(String, String)], cwd: &Path) -> Result<(Arc<Rpc>, mpsc::UnboundedReceiver<Incoming>), String> {
        let mut c = cdt_core::proc::command(exe);
        c.args(args).current_dir(cwd).env_clear().envs(env.iter().cloned()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        let mut child = c.spawn().map_err(|e| format!("Codex could not start: {e}"))?;
        let (Some(mut stdin), Some(stdout), Some(stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
            return Err("Codex could not start: no stdio.".into());
        };
        let pid = child.id();
        let (tx, mut wrx) = mpsc::unbounded_channel::<String>();
        let (itx, irx) = mpsc::unbounded_channel::<Incoming>();
        let pending: Arc<Pending> = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let err_tail = Arc::new(Mutex::new(String::new()));
        let (ktx, krx) = oneshot::channel::<()>();

        tokio::spawn(async move {
            while let Some(line) = wrx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
            // Dropping stdin closes it: app-server exits on EOF.
        });
        let tail = err_tail.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            while let Ok(Some(l)) = lines.next_line().await {
                let mut t = lock(&tail);
                t.push_str(&l);
                t.push('\n');
                if t.len() > STDERR_TAIL {
                    let cut = t.len() - STDERR_TAIL;
                    let cut = (cut..t.len()).find(|i| t.is_char_boundary(*i)).unwrap_or(t.len());
                    t.drain(..cut);
                }
            }
        });
        let (p2, c2) = (pending.clone(), closed.clone());
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            let mut krx = krx;
            loop {
                let line = tokio::select! {
                    l = lines.next_line() => match l { Ok(Some(l)) => l, _ => break },
                    _ = &mut krx => break,
                };
                let Ok(v) = serde_json::from_str::<Value>(line.trim()) else { continue };
                let method = v.get("method").and_then(Value::as_str).map(String::from);
                let id = v.get("id").filter(|i| !i.is_null()).cloned();
                match (method, id) {
                    (Some(method), Some(id)) => {
                        let _ = itx.send(Incoming::Request { id, method, params: v.get("params").cloned().unwrap_or(Value::Null) });
                    }
                    (Some(method), None) => {
                        let _ = itx.send(Incoming::Notification { method, params: v.get("params").cloned().unwrap_or(Value::Null) });
                    }
                    (None, Some(id)) => {
                        let Some(n) = id.as_u64() else { continue };
                        let Some(waiter) = lock(&p2).remove(&n) else { continue };
                        let r = match v.get("error").filter(|e| !e.is_null()) {
                            Some(e) => Err(e.get("message").and_then(Value::as_str).map(String::from).unwrap_or_else(|| e.to_string())),
                            None => Ok(v.get("result").cloned().unwrap_or(Value::Null)),
                        };
                        let _ = waiter.send(r);
                    }
                    _ => {}
                }
            }
            c2.store(true, Ordering::SeqCst);
            for (_, w) in lock(&p2).drain() {
                let _ = w.send(Err("Codex stopped.".into()));
            }
            let _ = child.start_kill();
            let _ = child.wait().await;
        });
        let rpc = Arc::new(Rpc { tx, pending, next: AtomicU64::new(0), closed, stderr: err_tail, pid, kill: Mutex::new(Some(ktx)) });
        Ok((rpc, irx))
    }

    fn write(&self, v: Value) -> Result<(), String> {
        self.tx.send(v.to_string()).map_err(|_| "Codex stopped.".to_string())
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// The last lines Codex wrote to stderr (for an error message when it dies).
    pub fn stderr_tail(&self) -> String {
        lock(&self.stderr).trim().to_string()
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        self.request_for(method, params, REQUEST_MS).await
    }

    pub async fn request_for(&self, method: &str, params: Value, ms: u64) -> Result<Value, String> {
        if self.is_closed() {
            return Err("Codex stopped.".into());
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = oneshot::channel();
        lock(&self.pending).insert(id, tx);
        let mut o = Map::new();
        o.insert("id".into(), json!(id));
        o.insert("method".into(), json!(method));
        o.insert("params".into(), params);
        if let Err(e) = self.write(Value::Object(o)) {
            lock(&self.pending).remove(&id);
            return Err(e);
        }
        match tokio::time::timeout(Duration::from_millis(ms), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("Codex stopped.".into()),
            Err(_) => {
                lock(&self.pending).remove(&id);
                Err(format!("Codex did not answer {method} within {} seconds.", ms / 1000))
            }
        }
    }

    /// A notification; params None = no params field (initialized has none).
    pub fn notify(&self, method: &str, params: Option<Value>) -> Result<(), String> {
        let mut o = Map::new();
        o.insert("method".into(), json!(method));
        if let Some(p) = params {
            o.insert("params".into(), p);
        }
        self.write(Value::Object(o))
    }

    /// Answers a server request; `id` is echoed exactly as received.
    pub fn respond(&self, id: Value, result: Value) -> Result<(), String> {
        self.write(json!({ "id": id, "result": result }))
    }

    pub fn respond_error(&self, id: Value, code: i64, message: &str) -> Result<(), String> {
        self.write(json!({ "id": id, "error": { "code": code, "message": message } }))
    }

    /// Ends the process (and its children: app-server starts MCP servers and shells).
    pub fn close(&self) {
        if let Some(k) = lock(&self.kill).take() {
            let _ = k.send(());
            if let (Some(pid), false) = (self.pid, self.is_closed()) {
                // taskkill blocks for a moment; close() is called from sync code and from Drop.
                std::thread::spawn(move || cdt_core::proc::kill_tree(pid));
            }
        }
    }
}

impl Drop for Rpc {
    fn drop(&mut self) {
        self.close();
    }
}
// ─────────────────────────────────────────────────────────
