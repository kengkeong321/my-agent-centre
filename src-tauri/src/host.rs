// What the module crates leave to the app: Electron's shell (open / reveal), the native folder dialog and
// the toast itself. Each is a small adapter over a Tauri plugin.
use crate::windows::Windows;
use serde_json::Value;
use std::sync::{Arc, Weak};
use tauri::AppHandle;

// ───── shell ────────────────────────────────────────────────────
pub struct Shell(pub AppHandle);

impl cdt_fs::Shell for Shell {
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
// main/folders.js pick: 'Choose a project folder to watch', openDirectory, parented to the asking window.
pub fn picker(app: AppHandle) -> cdt_fs::PickFn {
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

// ───── Toasts (main/notify.js host) ────────────────────────────────────────────────────
// Windows toasts with a click handler: the notification plugin has none on desktop, so the toast is
// shown with WinRT directly. The installed app's Start menu shortcut carries the AppUserModelID (the
// bundle identifier); a debug run borrows PowerShell's, as Windows shows no toast for an unknown id.
pub struct Toasts {
    pub windows: Arc<Windows>,
    pub app: Weak<crate::app::App>,
}

const APP_ID: &str = "com.bantu2u.claude-dev-tool";

impl cdt_proc::notify::Notifier for Toasts {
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
    fn show_toast(&self, toast: cdt_proc::notify::Toast) {
        let id = if cfg!(debug_assertions) { tauri_winrt_notification::Toast::POWERSHELL_APP_ID } else { APP_ID };
        let host = Toasts { windows: Arc::clone(&self.windows), app: self.app.clone() };
        let handle = self.windows.app_handle().clone();
        let mut lines = toast.body.splitn(2, '\n');
        let (l1, l2) = (lines.next().unwrap_or("").to_string(), lines.next().unwrap_or("").to_string());
        let icon = std::env::temp_dir().join("cdt-toast-icon.png");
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
