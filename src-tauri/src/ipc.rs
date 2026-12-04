// The IPC table and the prefix forwarding. window.stage (renderer/stage-tauri.js, generated from
// scripts/stage-api.js) sends every call here as (channel, args). The calling window's label identifies
// the sender.
//
// Only this app's own windows can call: the capability file grants IPC to the local windows only, and
// pages never navigate away from the bundled renderer (windows.rs on_navigation), which keeps
// every other origin off the IPC.
use crate::app::App;
use serde_json::{json, Value};
use tauri::Manager;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

static UNPORTED: Mutex<Option<HashSet<String>>> = Mutex::new(None);

// Bytes cross the IPC as { "$bytes": base64 }; the page's shim turns them back into a
// Uint8Array. Applied to the result's "bytes" field.
fn bytes_out(mut v: Value) -> Value {
    if let Some(arr) = v.get("bytes").and_then(Value::as_array) {
        use base64::Engine;
        let raw: Vec<u8> = arr.iter().filter_map(|n| n.as_u64().map(|n| n as u8)).collect();
        v["bytes"] = json!({ "$bytes": base64::engine::general_purpose::STANDARD.encode(raw) });
    }
    v
}

/// JavaScript truthiness of a page argument.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map_or(false, |f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Null)
}
fn s(v: &Value) -> Option<String> {
    v.as_str().map(str::to_string).filter(|s| !s.is_empty())
}

#[tauri::command]
pub async fn stage_call(window: tauri::WebviewWindow, ch: String, args: Vec<Value>) -> Result<Value, String> {
    let Some(app) = App::state(window.app_handle()) else { return Err("The app is still starting.".into()) };
    let from = window.label().to_string();
    // The browser pane shows other sites: never a caller, even if a page there reached the IPC.
    if crate::browser::is_browser(&from) {
        return Err("Not allowed.".into());
    }
    let w = &app.windows;
    let a0 = arg(&args, 0);
    match ch.as_str() {
        "init" => {
            let mut v = app.public_config();
            v["snapshot"] = app.hub.snapshot();
            Ok(v)
        }
        "chat:state" => Ok(json!([])),

        // ───── Windows ────────────────────────────────────────────────────
        "page:zoom" => {
            w.zoom(&from, a0.as_str().unwrap_or(""));
            Ok(Value::Null)
        }
        "agents:open" => {
            let project = a0.get("project").map(|p| p.as_str().map(str::to_string).filter(|s| !s.is_empty()));
            w.open_agents(s(&a0["key"]), project);
            Ok(json!({ "ok": true }))
        }
        "github:open" => {
            w.open_github(s(&a0["project"]));
            Ok(json!({ "ok": true }))
        }
        "github:isOpen" => Ok(json!(w.github_open())),
        "github:openFile" => Ok(w.open_file_in_main(a0["project"].as_str(), a0["path"].as_str().unwrap_or(""))),
        "window:attention" => {
            w.attention(&from, truthy(&a0), &arg(&args, 1));
            Ok(Value::Null)
        }
        "window:setProject" => {
            w.set_project(&from, s(&a0));
            Ok(json!(true))
        }
        "window:setSession" => {
            w.set_session(&from, s(&a0["session"]), s(&a0["sessionFolder"]), s(&a0["newIn"]));
            Ok(json!(true))
        }
        "window:openFolder" => Ok(w.open_folder(&from, a0.as_str().unwrap_or(""), &arg(&args, 1))),
        "window:showSession" => {
            let key = a0["key"].as_str().map(str::to_string).unwrap_or_else(|| if a0["key"].is_null() { String::new() } else { a0["key"].to_string() });
            if key.is_empty() {
                return Ok(json!({ "ok": false, "error": "No session to show." }));
            }
            Ok(w.show_session(&key, a0["project"].as_str()))
        }
        // ─────────────────────────────────────────────────────────

        // ───── Browser pane (browser.rs) ────────────────────────────────────────────────────
        "browser:show" => Ok(crate::browser::show(window.app_handle(), &from, &a0)),
        "browser:hide" => Ok(crate::browser::hide(window.app_handle(), &from)),
        "browser:go" => Ok(crate::browser::go(window.app_handle(), &from, &a0)),
        "browser:history" => Ok(crate::browser::history(window.app_handle(), &from, a0.as_str().unwrap_or(""))),
        "browser:state" => Ok(crate::browser::state(window.app_handle(), &from)),
        // ─────────────────────────────────────────────────────────

        // ───── Files and folders (dt-fs) ────────────────────────────────────────────────────
        "transcript" => app.watcher.call(&ch, &args, &from).await,
        c if c.starts_with("folders:") => app.folders.call(c, &args, &from).await,
        c if c.starts_with("explorer:") => app.explorer.call(c, &args, &from).await,
        c if c.starts_with("search:") => app.search.call(c, &args, &from).await,
        "attach:image" => app.attachments.call(&ch, &args, &from).await.map(bytes_out),
        c if c.starts_with("attach:") => app.attachments.call(c, &args, &from).await,
        "agents:defined" => dt_fs::defined_agents::call(&ch, &args, &from).await,
        "file:saveAs" => Ok(crate::host::save_as(window.app_handle().clone(), &from, &a0).await),
        "notify:prefs" => app.notify.call(&ch, &args, &from).await,
        // ─────────────────────────────────────────────────────────

        // ───── GitHub tab (dt-git) ────────────────────────────────────────────────────
        "git:avatars" => app.avatars.call(&ch, &args, &from).await,
        c if c.starts_with("git:") => app.git.call(c, &args, &from).await,
        c if c.starts_with("github:") => app.github.call(c, &args, &from).await,
        // ─────────────────────────────────────────────────────────

        // ───── Chats, approvals, meters, updaters (dt-claude) ────────────────────────────────────────────────────
        c if c.starts_with("chat:queue") => app.send_queue.call(c, &args, &from).await,
        c if c.starts_with("chat:") => app.chats.call(c, &args, &from).await,
        c if c.starts_with("bridge:") => app.bridge.call(c, &args, &from).await,
        c if c.starts_with("usage:") => app.usage.call(c, &args, &from).await,
        c if c.starts_with("mcplive:") => app.mcp_live.call(c, &args, &from).await,
        // Signed out: that engine's chats here stop too (Claude's close_all also ends probes and the
        // prewarmed process, so no spare runs on signed out).
        "engines:logout" => {
            let r = app.engines.call(&ch, &args, &from).await?;
            if r["ok"] == json!(true) {
                match a0.get("engine").and_then(Value::as_str) {
                    Some("claude") => app.chats.close_all(),
                    Some("codex") => app.codex.close_all(),
                    _ => {}
                }
            }
            Ok(r)
        }
        "engines:setEnabled" => {
            let engine = a0.get("engine").and_then(Value::as_str).unwrap_or("");
            Ok(app.set_engine(engine, a0.get("on").and_then(Value::as_bool).unwrap_or(true)).await)
        }
        c if c.starts_with("engines:") => app.engines.call(c, &args, &from).await,
        // Codex switched off: no rows, and no short-lived app-server is started to read them.
        "codex:limits" => Ok(if app.engines.on("codex") { app.codex.rate_limits().await } else { json!([]) }),
        "peer:set" => {
            app.peer.set_enabled(a0.get("enabled").and_then(Value::as_bool).unwrap_or(true));
            Ok(json!({ "ok": true, "enabled": app.peer.enabled() }))
        }
        "codex:transcript" => Ok(app.codex_history.transcript(a0.get("sessionId").and_then(Value::as_str).unwrap_or("")).await),
        c if c.starts_with("codex:") => app.codex.call(c, &args, &from).await,
        // Brings the user to a VS Code session that is waiting on them, with an optional prompt.
        "vscode:session" => {
            let folders = Arc::clone(&app.folders);
            let shell = crate::host::Shell(window.app_handle().clone());
            let open: dt_claude::vscode::OpenExternal = Arc::new(move |url: String| {
                let r = dt_fs::Shell::open_external(&shell, &url);
                Box::pin(async move { r })
            });
            Ok(dt_claude::vscode::open_session(&a0, |p| folders.validate(p), open, 1500).await)
        }
        // Tab-strip button with no file or VS Code session: open the folder in VS Code, or just VS Code.
        "vscode:open" => {
            let v = if truthy(&a0) { Some(app.folders.validate(&a0)) } else { None };
            let url = dt_claude::vscode::folder_url(v.as_ref());
            Ok(match dt_fs::Shell::open_external(&crate::host::Shell(window.app_handle().clone()), &url) {
                Ok(()) => json!({ "ok": true }),
                Err(e) => json!({ "ok": false, "error": format!("Could not open VS Code: {e}") }),
            })
        }
        c if c.starts_with("vscode:") => app.vscode.call(c, &args, &from).await,
        // ─────────────────────────────────────────────────────────

        // ───── Processes (dt-proc) ────────────────────────────────────────────────────
        // A focused terminal's shell gets Ctrl+W / Ctrl+T / Ctrl+1…9: the page's shim keeps that state.
        "term:focus" => Ok(Value::Null),
        c if c.starts_with("term:") => app.terminals.call(c, &args, &from).await,
        c if c.starts_with("flutter:") => app.flutter.call(c, &args, &from).await,
        c if c.starts_with("mirror:") => app.mirror.call(c, &args, &from).await,
        // ─────────────────────────────────────────────────────────

        // ───── Clipboard ────────────────────────────────────────────────────
        "clipboard:write" => {
            use tauri_plugin_clipboard_manager::ClipboardExt;
            let text = a0.as_str().map(str::to_string).unwrap_or_else(|| if a0.is_null() { String::new() } else { a0.to_string() });
            let _ = window.clipboard().write_text(text);
            Ok(json!(true))
        }
        "clipboard:read" => {
            use tauri_plugin_clipboard_manager::ClipboardExt;
            Ok(json!(window.clipboard().read_text().unwrap_or_default()))
        }
        // ─────────────────────────────────────────────────────────

        // ───── This app ────────────────────────────────────────────────────
        "app-update:status" => Ok(app.self_update.status()),
        "app-update:check" => Ok(app.self_update.check().await),
        "app-update:restart" => {
            let r = app.self_update.restart();
            if r["ok"] == true {
                w.set_quitting();
            }
            Ok(r)
        }
        "config:open" => {
            use tauri_plugin_opener::OpenerExt;
            let p = app.config.lock().unwrap().path.to_string_lossy().to_string();
            Ok(json!(match window.opener().open_path(p, None::<&str>) {
                Ok(()) => String::new(),
                Err(e) => e.to_string(),
            }))
        }
        "config:reload" => Ok(app.reload_config()),
        // ─────────────────────────────────────────────────────────
        _ => {
            let mut u = UNPORTED.lock().unwrap();
            if u.get_or_insert_with(HashSet::new).insert(ch.clone()) {
                eprintln!("[ipc] unported channel: {ch}");
            }
            Ok(Value::Null)
        }
    }
}
