// The browser pane beside the chat: one window per main window, labelled "browser-<main label>". It is a
// WS_CHILD of the main window (parent_raw), so it moves, hides and closes with it, and the page places it
// over its pane in physical pixels of the main window's client area. It is a window of its own, not a second
// webview in the main window: that would make the main window stop being a WebviewWindow to Tauri, and every
// stage_call from it would fail.
//
// It loads http(s) sites only, never the app's own origins (*.localhost subdomains: tauri.localhost,
// ipc.localhost, dtmedia.localhost). No capability names its label and its pages are never local, so it has
// no IPC; ipc::stage_call refuses its label as well.
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

pub const PREFIX: &str = "browser-";

// ───── Rules ────────────────────────────────────────────────────
pub fn label_for(main: &str) -> String {
    format!("{PREFIX}{main}")
}
pub fn is_browser(label: &str) -> bool {
    label.starts_with(PREFIX)
}

/// A page the pane may show: http or https, and not one of the app's own origins.
pub fn allowed(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    match url.host_str() {
        Some(h) => !h.to_ascii_lowercase().ends_with(".localhost"),
        None => false,
    }
}

fn parse(v: &Value) -> Option<Url> {
    v.as_str().and_then(|s| Url::parse(s.trim()).ok()).filter(allowed)
}

/// The pane's rectangle: { x, y, w, h } in physical pixels, at least 1×1.
fn rect(a: &Value) -> Option<(i32, i32, u32, u32)> {
    let n = |k: &str| a.get(k).and_then(Value::as_f64).filter(|f| f.is_finite());
    let (x, y, w, h) = (n("x")?, n("y")?, n("w")?, n("h")?);
    Some((x.round() as i32, y.round() as i32, w.round().max(1.0) as u32, h.round().max(1.0) as u32))
}
// ─────────────────────────────────────────────────────────

// ───── Window ────────────────────────────────────────────────────
fn get(app: &AppHandle, main: &str) -> Option<WebviewWindow> {
    app.get_webview_window(&label_for(main))
}

/// Tells the main window's page where the pane is: { url, loading }.
fn report(app: &AppHandle, main: &str, url: &Url, loading: bool) {
    let _ = app.emit_to(tauri::EventTarget::webview_window(main), "browser:nav", json!({ "url": url.as_str(), "loading": loading }));
}

fn build(app: &AppHandle, main: &str, url: Url) -> Result<WebviewWindow, String> {
    let owner = app.get_webview_window(main).ok_or("That window is closed.")?;
    let hwnd = owner.hwnd().map_err(|e| e.to_string())?;
    let label = label_for(main);
    let (load_app, load_main) = (app.clone(), main.to_string());
    let (open_app, open_main) = (app.clone(), main.to_string());
    WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .parent_raw(hwnd)
        .title("Browser")
        .decorations(false)
        .shadow(false)
        .skip_taskbar(true)
        .resizable(false)
        .focused(false)
        .visible(false)
        .background_color(tauri::window::Color(0xff, 0xff, 0xff, 0xff))
        .disable_drag_drop_handler()
        .on_navigation(allowed)
        .on_page_load(move |_, p| {
            let loading = matches!(p.event(), tauri::webview::PageLoadEvent::Started);
            report(&load_app, &load_main, p.url(), loading);
        })
        // target=_blank and window.open load in the pane itself.
        .on_new_window(move |url, _| {
            if allowed(&url) {
                if let Some(w) = get(&open_app, &open_main) {
                    let _ = w.navigate(url);
                }
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .build()
        .map_err(|e| e.to_string())
}

fn place(w: &WebviewWindow, (x, y, width, height): (i32, i32, u32, u32)) {
    let _ = w.set_position(PhysicalPosition::new(x, y));
    let _ = w.set_size(PhysicalSize::new(width, height));
}
// ─────────────────────────────────────────────────────────

// ───── Channels ────────────────────────────────────────────────────
/// browser:show { url, x, y, w, h }: places and shows the pane, made on first use at `url`.
/// An existing pane keeps its page: browser:go changes it.
pub fn show(app: &AppHandle, main: &str, a: &Value) -> Value {
    let Some(r) = rect(a) else { return json!({ "ok": false, "error": "No pane rectangle." }) };
    let w = match get(app, main) {
        Some(w) => w,
        None => {
            let Some(url) = parse(&a["url"]) else { return json!({ "ok": false, "error": "Enter an http or https address." }) };
            match build(app, main, url) {
                Ok(w) => w,
                Err(e) => return json!({ "ok": false, "error": e }),
            }
        }
    };
    place(&w, r);
    let _ = w.show();
    json!({ "ok": true })
}

/// browser:hide: hides the pane; the page stays loaded.
pub fn hide(app: &AppHandle, main: &str) -> Value {
    if let Some(w) = get(app, main) {
        let _ = w.hide();
    }
    json!({ "ok": true })
}

/// browser:go url: loads an address in the pane.
pub fn go(app: &AppHandle, main: &str, url: &Value) -> Value {
    let Some(url) = parse(url) else { return json!({ "ok": false, "error": "Enter an http or https address." }) };
    match get(app, main) {
        Some(w) => match w.navigate(url) {
            Ok(()) => json!({ "ok": true }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        None => json!({ "ok": false, "error": "The browser pane is not open." }),
    }
}

/// browser:history 'back' | 'forward' | 'reload'.
pub fn history(app: &AppHandle, main: &str, what: &str) -> Value {
    let Some(w) = get(app, main) else { return json!({ "ok": false }) };
    let r = match what {
        "back" => w.eval("history.back()"),
        "forward" => w.eval("history.forward()"),
        "reload" => w.reload(),
        _ => return json!({ "ok": false }),
    };
    json!({ "ok": r.is_ok() })
}

/// browser:state: { open, visible, url, x, y, w, h } (headless checks): x/y relative to the main window's
/// client area, the same space browser:show places it in.
pub fn state(app: &AppHandle, main: &str) -> Value {
    let Some(w) = get(app, main) else { return json!({ "open": false }) };
    let pos = w.outer_position().ok();
    let origin = app.get_webview_window(main).and_then(|m| m.inner_position().ok());
    let size = w.inner_size().ok();
    let (x, y) = match (pos, origin) {
        (Some(p), Some(o)) => (Some(p.x - o.x), Some(p.y - o.y)),
        _ => (None, None),
    };
    json!({
        "open": true,
        "visible": w.is_visible().unwrap_or(false),
        "url": w.url().map(|u| u.to_string()).unwrap_or_default(),
        "x": x, "y": y,
        "w": size.map(|s| s.width), "h": size.map(|s| s.height),
    })
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_web_pages_and_refuses_the_apps_own_origins() {
        for ok in ["http://localhost:5000/", "https://example.com/a?b=1", "http://127.0.0.1:8080", "http://LOCALHOST/"] {
            assert!(allowed(&Url::parse(ok).unwrap()), "{ok}");
        }
        for bad in ["http://tauri.localhost/index.html", "http://ipc.localhost/x", "http://dtmedia.localhost/a.png", "http://IPC.Localhost/", "tauri://localhost", "file:///C:/x.html", "javascript:alert(1)", "data:text/html,x"] {
            assert!(!allowed(&Url::parse(bad).unwrap()), "{bad}");
        }
    }

    #[test]
    fn labels() {
        assert_eq!(label_for("main-2"), "browser-main-2");
        assert!(is_browser("browser-main"));
        assert!(!is_browser("main"));
    }

    #[test]
    fn rect_needs_four_numbers_and_rounds() {
        assert_eq!(rect(&json!({ "x": 10.4, "y": 20.6, "w": 300.5, "h": 0 })), Some((10, 21, 301, 1)));
        assert_eq!(rect(&json!({ "x": 1, "y": 2, "w": 3 })), None);
    }
}
