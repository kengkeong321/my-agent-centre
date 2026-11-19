//! Claude and Codex calling each other as a tool. The app serves one small MCP server (Streamable HTTP,
//! JSON responses) on 127.0.0.1 behind a bearer token, and injects it per chat: Claude chats get
//! `--mcp-config` with the tool ask_codex, Codex threads a thread/start override with ask_claude. Nothing is
//! written to ~/.claude.json or ~/.codex/config.toml.
//!
//! Each call runs on the app's own driver for the other engine (Chats::ask / CodexChats::ask) in the
//! caller's folder. The helper sees only the prompt the caller wrote, plus the folder's files. A helper
//! never gets the peer tool itself (depth 1), so Claude → Codex → Claude loops cannot start.
use crate::chats::CodexChats;
use bytes::Bytes;
use cdt_claude::claude::Chats;
use http_body_util::{BodyExt, Full};
use hyper::{Request, Response, StatusCode};
use serde_json::{json, Value};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

pub const SERVER_NAME: &str = "cdt_peer";
pub const TOKEN_ENV: &str = "CDT_PEER_TOKEN";
const PROTOCOL: &str = "2025-06-18";
const BODY_MAX: usize = 1 << 20;

/// (prompt, cwd, earlier id, caller chat id) → (answer, id).
type Ask = Arc<dyn Fn(String, String, Option<String>, Option<String>) -> futures_util::future::BoxFuture<'static, Result<(String, String), String>> + Send + Sync>;

// ───── Pure parts ────────────────────────────────────────────────────
fn encode(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

fn decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

/// The endpoint one caller chat (engine, folder, chat id) talks to.
pub fn url_for(port: u16, caller: &str, cwd: &str, chat: &str) -> String {
    format!("http://127.0.0.1:{port}/mcp/{caller}?cwd={}&chat={}", encode(cwd), encode(chat))
}

/// The one tool a caller sees: Claude chats get ask_codex, Codex chats ask_claude.
pub fn tool_for(caller: &str) -> Option<Value> {
    let (name, other, id) = match caller {
        "claude" => ("ask_codex", "OpenAI Codex", "threadId"),
        "codex" => ("ask_claude", "Claude Code", "sessionId"),
        _ => return None,
    };
    Some(json!({
        "name": name,
        "description": format!("Ask {other}, a separate coding agent working in this same folder, to do a task or answer a question. It sees only the prompt you write here, plus the files in the folder, not this conversation. Returns its answer and a {id}; pass the {id} back to continue the same conversation with it."),
        "inputSchema": { "type": "object", "properties": {
            "prompt": { "type": "string", "description": "The full request, with the context it needs." },
            id: { "type": "string", "description": format!("Continue an earlier conversation with {other}.") },
        }, "required": ["prompt"] },
    }))
}

/// Claude's `--mcp-config` value for a chat in `cwd`.
pub fn claude_mcp_config(port: u16, token: &str, cwd: &str, chat: &str) -> Value {
    json!({ "mcpServers": { SERVER_NAME: { "type": "http", "url": url_for(port, "claude", cwd, chat), "headers": { "Authorization": format!("Bearer {token}") } } } })
}

/// Codex's thread/start override (dotted keys, as `codex -c`) for a thread in `cwd`.
pub fn codex_thread_config(port: u16, cwd: &str, chat: &str) -> Value {
    let k = |f: &str| format!("mcp_servers.{SERVER_NAME}.{f}");
    json!({
        k("url"): url_for(port, "codex", cwd, chat),
        k("bearer_token_env_var"): TOKEN_ENV,
        k("startup_timeout_sec"): 20,
        k("tool_timeout_sec"): 1800,
    })
}

/// The answer as MCP tool content.
fn tool_result(r: Result<(String, String), String>, id_key: &str) -> Value {
    match r {
        Ok((answer, id)) => json!({
            "content": [{ "type": "text", "text": format!("{answer}\n\n[{id_key}: {id}]") }],
            "structuredContent": { "answer": answer, id_key: id },
            "isError": false,
        }),
        Err(e) => json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
    }
}
// ─────────────────────────────────────────────────────────

// ───── Server ────────────────────────────────────────────────────
struct Inner {
    token: String,
    port: Mutex<Option<u16>>,
    /// The user's Settings choice.
    enabled: AtomicBool,
    /// Both engines switched on (Settings → Claude, Codex). Kept apart from `enabled`, so switching an
    /// engine back on restores the user's own choice.
    engines_on: AtomicBool,
    /// Ids of conversations the peer tools started. Only these can be continued, so a call can never
    /// steer the user's own chat (which has the peer tool) and so start a loop.
    helpers: Mutex<std::collections::HashSet<String>>,
    ask_codex: Ask,
    ask_claude: Ask,
}

#[derive(Clone)]
pub struct Peer {
    inner: Arc<Inner>,
}

impl Peer {
    /// Wires the two drivers: each answers the other's calls, and their new chats get the peer tool.
    pub fn new(claude: Chats, codex: CodexChats) -> Peer {
        let (c1, x1) = (claude.clone(), codex.clone());
        let ask_codex: Ask = Arc::new(move |prompt, cwd, id, owner| {
            let x = x1.clone();
            Box::pin(async move { x.ask_for(&prompt, &cwd, id, owner).await })
        });
        let ask_claude: Ask = Arc::new(move |prompt, cwd, id, owner| {
            let c = c1.clone();
            Box::pin(async move { c.ask(&prompt, &cwd, id, owner).await })
        });
        let token: String = (0..32).map(|_| format!("{:x}", rand::random::<u8>() & 15)).collect();
        let peer = Peer::with(token, ask_codex, ask_claude);
        let p = peer.clone();
        claude.set_peer(Some(Arc::new(move |cwd: &str, chat: &str| {
            let port = p.port()?;
            (p.enabled() && cdt_claude::engines::resolve_codex().is_some()).then(|| claude_mcp_config(port, &p.inner.token, cwd, chat))
        })));
        let p = peer.clone();
        codex.set_peer_config(Some(Arc::new(move |cwd: &str, chat: &str| {
            let port = p.port()?;
            (p.enabled() && cdt_claude::claude::resolve_claude().is_some()).then(|| codex_thread_config(port, cwd, chat))
        })));
        codex.set_extra_env(vec![(TOKEN_ENV.into(), peer.inner.token.clone())]);
        peer
    }

    /// Test aid: any answer functions.
    pub fn with(token: String, ask_codex: Ask, ask_claude: Ask) -> Peer {
        Peer { inner: Arc::new(Inner { token, port: Mutex::new(None), enabled: AtomicBool::new(true), engines_on: AtomicBool::new(true), helpers: Mutex::new(Default::default()), ask_codex, ask_claude }) }
    }

    pub fn port(&self) -> Option<u16> {
        *self.inner.port.lock().unwrap()
    }

    pub fn token(&self) -> String {
        self.inner.token.clone()
    }

    /// The peer tools are in effect: the user's Settings choice, and both engines switched on.
    pub fn enabled(&self) -> bool {
        self.inner.enabled.load(Ordering::SeqCst) && self.inner.engines_on.load(Ordering::SeqCst)
    }

    /// Settings → "Let Claude and Codex call each other". Off: new chats get no peer tool, calls are refused.
    pub fn set_enabled(&self, on: bool) {
        self.inner.enabled.store(on, Ordering::SeqCst);
    }

    /// The engine switches: false while either engine is switched off. New chats then get no peer tool
    /// and calls are refused; chats already running keep the tool listed.
    pub fn set_engines_on(&self, on: bool) {
        self.inner.engines_on.store(on, Ordering::SeqCst);
    }

    /// Binds 127.0.0.1 on a free port and serves until the app ends.
    pub async fn start(&self) -> Result<u16, String> {
        let listener = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).await.map_err(|e| e.to_string())?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        *self.inner.port.lock().unwrap() = Some(port);
        let me = self.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let me = me.clone();
                tokio::spawn(async move {
                    let io = hyper_util::rt::TokioIo::new(stream);
                    let svc = hyper::service::service_fn(move |req| {
                        let me = me.clone();
                        async move { Ok::<_, Infallible>(me.handle(req).await) }
                    });
                    let _ = hyper::server::conn::http1::Builder::new().serve_connection(io, svc).await;
                });
            }
        });
        Ok(port)
    }

    fn reply(status: StatusCode, body: Option<Value>) -> Response<Full<Bytes>> {
        let mut r = Response::builder().status(status);
        if body.is_some() {
            r = r.header("Content-Type", "application/json");
        }
        r.body(Full::new(Bytes::from(body.map(|b| b.to_string()).unwrap_or_default()))).unwrap_or_default()
    }

    async fn handle(&self, req: Request<hyper::body::Incoming>) -> Response<Full<Bytes>> {
        let auth = req.headers().get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
        if auth != format!("Bearer {}", self.inner.token) {
            return Self::reply(StatusCode::UNAUTHORIZED, Some(json!({ "error": "unauthorized" })));
        }
        let path = req.uri().path().to_string();
        let Some(caller) = path.strip_prefix("/mcp/").map(str::to_string).filter(|c| c == "claude" || c == "codex") else {
            return Self::reply(StatusCode::NOT_FOUND, None);
        };
        if req.method() != hyper::Method::POST {
            return Self::reply(StatusCode::METHOD_NOT_ALLOWED, None);
        }
        let q = |k: &str| req.uri().query().unwrap_or("").split('&').find_map(|kv| kv.strip_prefix(&format!("{k}=")).map(decode)).unwrap_or_default();
        let (cwd, chat) = (q("cwd"), q("chat"));
        let Ok(body) = req.into_body().collect().await.map(|b| b.to_bytes()) else { return Self::reply(StatusCode::BAD_REQUEST, None) };
        if body.len() > BODY_MAX {
            return Self::reply(StatusCode::PAYLOAD_TOO_LARGE, None);
        }
        let Ok(msg) = serde_json::from_slice::<Value>(&body) else {
            return Self::reply(StatusCode::BAD_REQUEST, Some(json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Parse error" } })));
        };
        match self.rpc_from(&caller, &cwd, Some(chat).filter(|c| !c.is_empty()), &msg).await {
            Some(r) => Self::reply(StatusCode::OK, Some(r)),
            None => Self::reply(StatusCode::ACCEPTED, None),
        }
    }

    /// One JSON-RPC message → its response (None for a notification).
    pub async fn rpc(&self, caller: &str, cwd: &str, msg: &Value) -> Option<Value> {
        self.rpc_from(caller, cwd, None, msg).await
    }

    /// rpc() for one caller chat (its id goes to the helper, so the helper's cards show in that chat).
    pub async fn rpc_from(&self, caller: &str, cwd: &str, chat: Option<String>, msg: &Value) -> Option<Value> {
        let id = msg.get("id").cloned()?;
        let method = msg["method"].as_str().unwrap_or("");
        let ok = |result: Value| json!({ "jsonrpc": "2.0", "id": id, "result": result });
        let err = |code: i64, m: &str| json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": m } });
        Some(match method {
            "initialize" => ok(json!({
                "protocolVersion": msg["params"]["protocolVersion"].as_str().unwrap_or(PROTOCOL),
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "claude-dev-tool-peer", "version": env!("CARGO_PKG_VERSION") },
            })),
            "ping" => ok(json!({})),
            "tools/list" => ok(json!({ "tools": tool_for(caller).into_iter().collect::<Vec<_>>() })),
            "tools/call" => {
                let tool = tool_for(caller).and_then(|t| t["name"].as_str().map(str::to_string)).unwrap_or_default();
                if msg["params"]["name"].as_str() != Some(tool.as_str()) {
                    return Some(err(-32602, "Unknown tool."));
                }
                let args = &msg["params"]["arguments"];
                let prompt = args["prompt"].as_str().unwrap_or("").trim().to_string();
                let (id_key, ask) = if caller == "claude" { ("threadId", self.inner.ask_codex.clone()) } else { ("sessionId", self.inner.ask_claude.clone()) };
                let r = if !self.inner.engines_on.load(Ordering::SeqCst) {
                    Err("Claude or Codex is switched off in Settings, so they cannot call each other.".to_string())
                } else if !self.enabled() {
                    Err("Claude and Codex calling each other is turned off in Settings.".to_string())
                } else if prompt.is_empty() {
                    Err("Write a prompt for the other engine.".to_string())
                } else if cwd.is_empty() || !std::path::Path::new(cwd).is_dir() {
                    Err(format!("Folder not found: {cwd}"))
                } else {
                    let prior = args[id_key].as_str().filter(|s| !s.is_empty()).map(str::to_string);
                    if prior.as_ref().is_some_and(|p| !self.inner.helpers.lock().unwrap().contains(p)) {
                        Err(format!("Unknown {id_key}: only a conversation these tools started can be continued."))
                    } else {
                        let r = ask(prompt, cwd.to_string(), prior, chat).await;
                        if let Ok((_, id)) = &r {
                            self.inner.helpers.lock().unwrap().insert(id.clone());
                        }
                        r
                    }
                };
                ok(tool_result(r, id_key))
            }
            _ => err(-32601, "Method not found"),
        })
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn peer() -> Peer {
        let codex: Ask = Arc::new(|p, cwd, id, owner| Box::pin(async move {
            Ok((format!("codex says {p} in {cwd}{}", owner.map(|o| format!(" for {o}")).unwrap_or_default()), id.unwrap_or_else(|| "t-1".into())))
        }));
        let claude: Ask = Arc::new(|_, _, _, _| Box::pin(async move { Err("Claude is not signed in.".to_string()) }));
        Peer::with("tok".into(), codex, claude)
    }

    #[test]
    fn urls_and_configs_carry_the_folder_and_token() {
        let u = url_for(5000, "claude", r"C:\My Work\app", "c7");
        assert_eq!(u, "http://127.0.0.1:5000/mcp/claude?cwd=C%3A%5CMy%20Work%5Capp&chat=c7");
        assert_eq!(decode("C%3A%5CMy%20Work%5Capp"), r"C:\My Work\app");
        let c = claude_mcp_config(5000, "tok", "C:\\a", "c1");
        assert_eq!(c["mcpServers"]["cdt_peer"]["headers"]["Authorization"], "Bearer tok");
        assert_eq!(c["mcpServers"]["cdt_peer"]["type"], "http");
        let x = codex_thread_config(5000, "C:\\a", "x1");
        assert_eq!(x["mcp_servers.cdt_peer.bearer_token_env_var"], TOKEN_ENV);
        assert_eq!(x["mcp_servers.cdt_peer.tool_timeout_sec"], 1800);
        assert!(x["mcp_servers.cdt_peer.url"].as_str().unwrap().contains("/mcp/codex?cwd="));
    }

    #[tokio::test]
    async fn each_caller_sees_only_the_other_engine() {
        let p = peer();
        let list = |c: &'static str| { let p = p.clone(); async move { p.rpc(c, "", &json!({ "id": 1, "method": "tools/list" })).await.unwrap() } };
        assert_eq!(list("claude").await["result"]["tools"][0]["name"], "ask_codex");
        assert_eq!(list("codex").await["result"]["tools"][0]["name"], "ask_claude");
        assert!(p.rpc("claude", "", &json!({ "method": "notifications/initialized" })).await.is_none());
        let init = p.rpc("claude", "", &json!({ "id": 0, "method": "initialize", "params": { "protocolVersion": "2025-03-26" } })).await.unwrap();
        assert_eq!(init["result"]["protocolVersion"], "2025-03-26");
    }

    #[tokio::test]
    async fn calls_run_in_the_callers_folder_and_continue_by_id() {
        let p = peer();
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().display().to_string();
        let call = |name: &str, args: Value| json!({ "id": 7, "method": "tools/call", "params": { "name": name, "arguments": args } });
        let r = p.rpc("claude", &cwd, &call("ask_codex", json!({ "prompt": "review" }))).await.unwrap();
        assert_eq!(r["result"]["isError"], false);
        assert_eq!(r["result"]["structuredContent"]["answer"], format!("codex says review in {cwd}"));
        assert_eq!(r["result"]["structuredContent"]["threadId"], "t-1");
        let again = p.rpc("claude", &cwd, &call("ask_codex", json!({ "prompt": "more", "threadId": "t-1" }))).await.unwrap();
        assert_eq!(again["result"]["structuredContent"]["threadId"], "t-1");
        // Depth 1: only a conversation the peer tools started can be continued, never the user's own chat.
        let foreign = p.rpc("claude", &cwd, &call("ask_codex", json!({ "prompt": "more", "threadId": "users-own-thread" }))).await.unwrap();
        assert_eq!(foreign["result"]["isError"], true);
        assert!(foreign["result"]["content"][0]["text"].as_str().unwrap().starts_with("Unknown threadId"));
        // The caller chat's id reaches the helper (its cards show in that chat).
        let owned = p.rpc_from("claude", &cwd, Some("c42".into()), &call("ask_codex", json!({ "prompt": "x" }))).await.unwrap();
        assert!(owned["result"]["structuredContent"]["answer"].as_str().unwrap().ends_with(" for c42"));
        // A helper that cannot run fails at once, as a tool error.
        let e = p.rpc("codex", &cwd, &call("ask_claude", json!({ "prompt": "x" }))).await.unwrap();
        assert_eq!((e["result"]["isError"].as_bool(), e["result"]["content"][0]["text"].as_str()), (Some(true), Some("Claude is not signed in.")));
        // Wrong tool for the caller, missing folder, switched off.
        assert_eq!(p.rpc("claude", &cwd, &call("ask_claude", json!({ "prompt": "x" }))).await.unwrap()["error"]["code"], -32602);
        assert_eq!(p.rpc("claude", "C:\\nope\\none", &call("ask_codex", json!({ "prompt": "x" }))).await.unwrap()["result"]["isError"], true);
        // An engine switched off refuses calls but keeps the user's own choice.
        p.set_engines_on(false);
        assert!(!p.enabled());
        let eng = p.rpc("claude", &cwd, &call("ask_codex", json!({ "prompt": "x" }))).await.unwrap();
        assert!(eng["result"]["content"][0]["text"].as_str().unwrap().contains("switched off"));
        p.set_engines_on(true);
        assert!(p.enabled(), "switching the engine back on restores the user's choice");
        p.set_enabled(false);
        let off = p.rpc("claude", &cwd, &call("ask_codex", json!({ "prompt": "x" }))).await.unwrap();
        assert!(off["result"]["content"][0]["text"].as_str().unwrap().contains("turned off"));
    }

    #[tokio::test]
    async fn the_http_endpoint_needs_the_token() {
        let p = peer();
        let port = p.start().await.unwrap();
        let client = reqwest::Client::new();
        let url = url_for(port, "claude", "C:\\x", "c1");
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
        let bad = client.post(&url).bearer_auth("wrong").json(&body).send().await.unwrap();
        assert_eq!(bad.status().as_u16(), 401);
        let good = client.post(&url).bearer_auth("tok").json(&body).send().await.unwrap();
        assert_eq!(good.status().as_u16(), 200);
        assert_eq!(good.json::<Value>().await.unwrap()["result"]["tools"][0]["name"], "ask_codex");
        let get = client.get(&url).bearer_auth("tok").send().await.unwrap();
        assert_eq!(get.status().as_u16(), 405);
    }
}
