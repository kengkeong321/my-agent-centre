// Port of devScreenshot in main/main.js (debug builds only). Same environment variables:
//   CAS_SCREENSHOT=out.png  capture the window once the page has loaded, then quit;
//   CAS_SCRIPT=js           evaluated first (awaited like executeJavaScript), result printed as "CAS_SCRIPT: …";
//   CAS_DELAY / CAS_AFTER   waits before the script (default 4000 ms) and after it (default 1500 ms);
//   CAS_WINDOW=github|agents  which window is captured (default: the primary main window).
// The page's console errors, exceptions and CSP refusals are printed and counted; the run exits 1 when
// there were any, or when the script threw, so a script can tell a broken page from a good screenshot.
//
// Everything goes through the Chrome DevTools Protocol of the WebView2: Runtime.evaluate awaits
// promises and is not limited by the page's CSP, Page.captureScreenshot returns the PNG.
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewWindow};
use webview2_com::{CallDevToolsProtocolMethodCompletedHandler, DevToolsProtocolEventReceivedEventHandler};
use windows::core::{HSTRING, PWSTR};

static ERRORS: AtomicUsize = AtomicUsize::new(0);

fn fail(what: &str) {
    ERRORS.fetch_add(1, Ordering::SeqCst);
    eprintln!("[CAS error] {what}");
}

pub fn active() -> bool {
    cfg!(debug_assertions) && std::env::var_os("CAS_SCREENSHOT").is_some()
}

// Which window kind this run captures.
pub fn target_kind() -> String {
    std::env::var("CAS_WINDOW").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "main".into())
}

fn env_ms(name: &str, default: u64) -> Duration {
    Duration::from_millis(std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default))
}

// ───── DevTools protocol ────────────────────────────────────────────────────

// Calls one CDP method on the UI thread and waits for its JSON reply.
fn cdp(window: &WebviewWindow, method: &str, params: Value) -> Result<Value, String> {
    let (tx, rx) = mpsc::channel::<Result<Value, String>>();
    let method = method.to_string();
    let params = params.to_string();
    window
        .with_webview(move |wv| unsafe {
            let tx2 = tx.clone();
            let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, out: String| {
                let _ = tx2.send(match hr {
                    Ok(()) => serde_json::from_str(&out).map_err(|e| e.to_string()),
                    Err(e) => Err(format!("{e}: {out}")),
                });
                Ok(())
            }));
            let r = wv
                .controller()
                .CoreWebView2()
                .and_then(|c| c.CallDevToolsProtocolMethod(&HSTRING::from(method.as_str()), &HSTRING::from(params.as_str()), &handler));
            if let Err(e) = r {
                let _ = tx.send(Err(e.to_string()));
            }
        })
        .map_err(|e| e.to_string())?;
    rx.recv_timeout(Duration::from_secs(60)).map_err(|_| "CDP call timed out".to_string())?
}

fn subscribe(window: &WebviewWindow, event: &'static str, on: fn(&Value)) {
    let _ = window.with_webview(move |wv| unsafe {
        let Ok(core) = wv.controller().CoreWebView2() else { return };
        let Ok(rx) = core.GetDevToolsProtocolEventReceiver(&HSTRING::from(event)) else { return };
        let handler = DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut p = PWSTR::null();
                if args.ParameterObjectAsJson(&mut p).is_ok() {
                    if let Ok(v) = serde_json::from_str::<Value>(&webview2_com::take_pwstr(p)) {
                        on(&v);
                    }
                }
            }
            Ok(())
        }));
        let mut token = 0i64;
        let _ = rx.add_DevToolsProtocolEventReceived(&handler, &mut token);
    });
}
// ─────────────────────────────────────────────────────────

// ───── Run ────────────────────────────────────────────────────
// Called once the captured window exists: hooks its console, then waits for the page.
pub fn attach(window: &WebviewWindow) {
    subscribe(window, "Runtime.consoleAPICalled", |v| {
        let level = v["type"].as_str().unwrap_or("log");
        let text: Vec<String> = v["args"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|a| a["value"].as_str().map(str::to_string).unwrap_or_else(|| a["description"].as_str().unwrap_or("").to_string()))
            .collect();
        println!("[page:{level}] {}", text.join(" "));
        if level == "error" {
            fail(&format!("page console: {}", text.join(" ")));
        }
    });
    subscribe(window, "Runtime.exceptionThrown", |v| {
        let d = &v["exceptionDetails"];
        let msg = d["exception"]["description"].as_str().or(d["text"].as_str()).unwrap_or("exception");
        fail(&format!("page exception: {msg}"));
    });
    subscribe(window, "Log.entryAdded", |v| {
        let e = &v["entry"];
        println!("[page:{}] {} {}", e["level"].as_str().unwrap_or(""), e["text"].as_str().unwrap_or(""), e["url"].as_str().unwrap_or(""));
        if e["level"] == "error" {
            fail(&format!("page log: {}", e["text"].as_str().unwrap_or("")));
        }
    });
    // attach runs on the UI thread, so it must not wait for the replies (cdp() would deadlock here).
    let _ = window.with_webview(|wv| unsafe {
        if let Ok(core) = wv.controller().CoreWebView2() {
            for m in ["Runtime.enable", "Log.enable"] {
                let h = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |hr, _out: String| {
                    if let Err(e) = hr {
                        fail(&format!("{m}: {e}"));
                    }
                    Ok(())
                }));
                let _ = core.CallDevToolsProtocolMethod(&HSTRING::from(m), &HSTRING::from("{}"), &h);
            }
        }
    });
}

// Called when the captured window's page finished loading.
pub fn run(app: AppHandle, label: String) {
    std::thread::spawn(move || {
        let Some(window) = app.get_webview_window(&label) else { return };
        std::thread::sleep(env_ms("CAS_DELAY", 4000));
        if let Ok(script) = std::env::var("CAS_SCRIPT") {
            if !script.is_empty() {
                let r = cdp(&window, "Runtime.evaluate", json!({
                    "expression": script, "awaitPromise": true, "returnByValue": true,
                }));
                match r {
                    Ok(v) if v.get("exceptionDetails").is_some() => {
                        let d = &v["exceptionDetails"];
                        fail(&format!("CAS_SCRIPT failed: {}", d["exception"]["description"].as_str().or(d["text"].as_str()).unwrap_or("?")));
                    }
                    Ok(v) => {
                        let value = &v["result"]["value"];
                        let shown = match value {
                            Value::String(s) => s.clone(),
                            Value::Null if v["result"]["type"] == "undefined" => "undefined".into(),
                            other => other.to_string(),
                        };
                        println!("CAS_SCRIPT: {shown}");
                    }
                    Err(e) => fail(&format!("CAS_SCRIPT failed: {e}")),
                }
                std::thread::sleep(env_ms("CAS_AFTER", 1500));
            }
        }
        if let Ok(out) = std::env::var("CAS_SCREENSHOT") {
            match cdp(&window, "Page.captureScreenshot", json!({ "format": "png" })) {
                Ok(v) => {
                    use base64::Engine;
                    match base64::engine::general_purpose::STANDARD.decode(v["data"].as_str().unwrap_or("")) {
                        Ok(png) => {
                            if let Err(e) = std::fs::write(&out, png) {
                                fail(&format!("screenshot failed: {e}"));
                            }
                        }
                        Err(e) => fail(&format!("screenshot failed: {e}")),
                    }
                }
                Err(e) => fail(&format!("screenshot failed: {e}")),
            }
        }
        let n = ERRORS.load(Ordering::SeqCst);
        println!("CAS: {n} page error(s)");
        crate::quit(&app, if n > 0 { 1 } else { 0 });
    });
}
// ─────────────────────────────────────────────────────────
