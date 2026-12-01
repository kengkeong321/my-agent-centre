// What the module crates leave to the app: the OS shell (open / reveal), the native folder dialog and
// the toast itself. Each is a small adapter over a Tauri plugin.
use crate::windows::Windows;
use serde_json::Value;
use std::sync::{Arc, Weak};
use tauri::AppHandle;

// ───── shell ────────────────────────────────────────────────────
pub struct Shell(pub AppHandle);

impl dt_fs::Shell for Shell {
    fn open_path(&self, path: &str) {
        use tauri_plugin_opener::OpenerExt;
        let _ = self.0.opener().open_path(path, None::<&str>);
    }
    fn open_external(&self, url: &str) -> Result<(), String> {
        use tauri_plugin_opener::OpenerExt;
        self.0.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
    }
    fn show_item_in_folder(&self, path: &str) {
        use tauri_plugin_opener::OpenerExt;
        let _ = self.0.opener().reveal_item_in_dir(path);
    }
}
// ─────────────────────────────────────────────────────────

// ───── Folder dialog ────────────────────────────────────────────────────
// The folder picker: 'Choose a project folder to watch', openDirectory, parented to the asking window.
pub fn picker(app: AppHandle) -> dt_fs::PickFn {
    Arc::new(move |label: String, default: Option<String>| {
        let app = app.clone();
        Box::pin(async move {
            use tauri::Manager;
            use tauri_plugin_dialog::DialogExt;
            let (tx, rx) = tokio::sync::oneshot::channel();
            let mut d = app.dialog().file().set_title("Choose a project folder to watch");
            if let Some(w) = app.get_webview_window(&label) {
                d = d.set_parent(&w);
            }
            if let Some(p) = default.filter(|p| !p.is_empty()) {
                d = d.set_directory(p);
            }
            d.pick_folder(move |f| {
                let _ = tx.send(f.and_then(|f| f.into_path().ok()).map(|p| p.to_string_lossy().to_string()));
            });
            rx.await.ok().flatten()
        })
    })
}
// ─────────────────────────────────────────────────────────

// ───── Save dialog ────────────────────────────────────────────────────
// file:saveAs({ name, bytes | text }): the Windows Save dialog, parented to the asking window, then the
// file written where the user chose. The chat's graphs save their PNG (bytes) or SVG (text) through it.
// Returns { ok: true, path }, { ok: false, cancelled: true }, or { ok: false, error }.
const SAVE_MAX: usize = 50 * 1024 * 1024;

fn save_bytes(a: &Value) -> Vec<u8> {
    match (a.get("bytes"), a.get("text")) {
        (Some(Value::Array(b)), _) => b.iter().map(|x| x.as_u64().map_or(0, |n| n as u8)).collect(),
        (_, Some(Value::String(t))) => t.as_bytes().to_vec(),
        _ => Vec::new(),
    }
}

/// The filter the dialog offers for a file name: its extension, named for the two the chat saves.
fn save_filter(name: &str) -> Option<(String, String)> {
    let ext = std::path::Path::new(name).extension()?.to_str()?.to_ascii_lowercase();
    let label = match ext.as_str() {
        "png" => "PNG image".to_string(),
        "svg" => "SVG image".to_string(),
        other => format!("{} file", other.to_ascii_uppercase()),
    };
    Some((label, ext))
}

pub async fn save_as(app: AppHandle, label: &str, a: &Value) -> Value {
    use serde_json::json;
    use tauri::Manager;
    use tauri_plugin_dialog::DialogExt;
    let buf = save_bytes(a);
    if buf.is_empty() {
        return json!({ "ok": false, "error": "There is nothing to save." });
    }
    if buf.len() > SAVE_MAX {
        return json!({ "ok": false, "error": "That file is larger than 50 MB." });
    }
    let name: String = a.get("name").and_then(Value::as_str).unwrap_or("").chars().filter(|c| !r#"<>:"/\|?*"#.contains(*c) && !c.is_control()).collect();
    let name = if name.trim().is_empty() { "graph".to_string() } else { name.trim().to_string() };
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut d = app.dialog().file().set_title("Save as").set_file_name(&name);
    if let Some((label, ext)) = save_filter(&name) {
        d = d.add_filter(label, &[ext.as_str()]);
    }
    if let Some(w) = app.get_webview_window(label) {
        d = d.set_parent(&w);
    }
    d.save_file(move |f| {
        let _ = tx.send(f.and_then(|f| f.into_path().ok()));
    });
    let Some(path) = rx.await.ok().flatten() else {
        return json!({ "ok": false, "cancelled": true });
    };
    match tokio::fs::write(&path, &buf).await {
        Ok(()) => json!({ "ok": true, "path": path.to_string_lossy() }),
        Err(e) => json!({ "ok": false, "error": format!("Could not save {}: {e}", path.to_string_lossy()) }),
    }
}

#[cfg(test)]
mod save_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bytes_or_text() {
        assert_eq!(save_bytes(&json!({ "bytes": [137, 80, 78, 71] })), vec![137, 80, 78, 71]);
        assert_eq!(save_bytes(&json!({ "text": "<svg/>" })), b"<svg/>".to_vec());
        assert!(save_bytes(&json!({})).is_empty());
    }

    #[test]
    fn filter_follows_the_extension() {
        assert_eq!(save_filter("chart.PNG"), Some(("PNG image".into(), "png".into())));
        assert_eq!(save_filter("flow.svg"), Some(("SVG image".into(), "svg".into())));
        assert_eq!(save_filter("noext"), None);
    }
}
// ─────────────────────────────────────────────────────────

// ───── Toasts (notify host) ────────────────────────────────────────────────────
// Windows toasts with a click handler: the notification plugin has none on desktop, so the toast is
// shown with WinRT directly. The installed app's Start menu shortcut carries the AppUserModelID (the
// bundle identifier); a debug run borrows PowerShell's, as Windows shows no toast for an unknown id.
pub struct Toasts {
    pub windows: Arc<Windows>,
    pub app: Weak<crate::app::App>,
}

const APP_ID: &str = "com.bantu2u.dev-tool";

impl dt_proc::notify::Notifier for Toasts {
    fn config(&self) -> Value {
        self.app.upgrade().map(|a| a.config.lock().unwrap().config["notify"].clone()).unwrap_or(Value::Null)
    }
    fn session_info(&self, session_id: &str) -> Option<Value> {
        self.app.upgrade()?.hub.session_info(session_id)
    }
    fn owner_window(&self, project: Option<&str>) -> Option<String> {
        self.windows.owner_window(project).map(|w| w.label().to_string())
    }
    fn is_visible_and_focused(&self, label: &str) -> bool {
        self.windows.get(label).map_or(false, |w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false))
    }
    fn show_toast(&self, toast: dt_proc::notify::Toast) {
        let id = if cfg!(debug_assertions) { tauri_winrt_notification::Toast::POWERSHELL_APP_ID } else { APP_ID };
        let host = Toasts { windows: Arc::clone(&self.windows), app: self.app.clone() };
        let handle = self.windows.app_handle().clone();
        let mut lines = toast.body.splitn(2, '\n');
        let (l1, l2) = (lines.next().unwrap_or("").to_string(), lines.next().unwrap_or("").to_string());
        let icon = std::env::temp_dir().join("dt-toast-icon.png");
        if !icon.exists() {
            let _ = std::fs::write(&icon, include_bytes!("../icons/128x128.png"));
        }
        let mut t = tauri_winrt_notification::Toast::new(id).title(&toast.title).text1(&l1);
        if !l2.is_empty() {
            t = t.text2(&l2);
        }
        t = t.icon(&icon, tauri_winrt_notification::IconCrop::Square, "");
        if toast.silent {
            t = t.sound(None);
        }
        let t = t.on_activated(move |_| {
            // The click arrives on a WinRT thread; windows are driven from the main thread.
            let host = Toasts { windows: Arc::clone(&host.windows), app: host.app.clone() };
            let toast = toast.clone();
            let _ = handle.run_on_main_thread(move || toast.clicked(&host));
            Ok(())
        });
        if let Err(e) = t.show() {
            eprintln!("notify: {e}");
        }
    }
    fn flash_frame(&self, label: &str) {
        if let Some(w) = self.windows.get(label) {
            let _ = w.request_user_attention(Some(tauri::UserAttentionType::Critical));
        }
    }
    fn show_session(&self, key: &str, project: Option<&str>) {
        self.windows.show_session(key, project);
    }
    fn front_window(&self, label: &str) {
        if let Some(w) = self.windows.get(label) {
            Windows::bring_up(&w);
        }
    }
}
// ─────────────────────────────────────────────────────────
