// Claude Dev Tool, Tauri build: the Rust port of main/main.js. The app crate owns the windows, the IPC
// table and the event hub; each group of main/*.js modules lives in its own crate (crates/cdt-*).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod config;
mod devshot;
mod filepaths;
mod host;
mod hub;
mod ipc;
mod legacy_storage;
mod selfupdate;
mod windows;

use tauri::Manager;

// ───── Quit ────────────────────────────────────────────────────
// before-quit: every module stops in main.js's order, then the process exits with `code`.
pub fn quit(app: &tauri::AppHandle, code: i32) {
    if let Some(a) = app.try_state::<std::sync::Arc<app::App>>() {
        a.stop_all();
    }
    app.exit(code);
}
// ─────────────────────────────────────────────────────────

fn main() {
    // The CAS_* variables are dev aids (one runs a script in the page). A release build drops them, so
    // nothing that can set this process's environment can drive it, and child processes never see them.
    if !cfg!(debug_assertions) {
        for (k, _) in std::env::vars_os() {
            if k.to_string_lossy().to_uppercase().starts_with("CAS_") {
                std::env::remove_var(&k);
            }
        }
    }
    tauri::Builder::default()
        // A second launch brings the main window up (or opens one when only Agents / GitHub is open).
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(a) = app.try_state::<std::sync::Arc<app::App>>() {
                a.second_instance();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![ipc::stage_call])
        .setup(|tauri_app| {
            let a = app::App::start(tauri_app.handle().clone())?;
            tauri_app.manage(a);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Claude Dev Tool")
        .run(|handle, ev| {
            if let tauri::RunEvent::ExitRequested { .. } = ev {
                if let Some(a) = handle.try_state::<std::sync::Arc<app::App>>() {
                    a.stop_all();
                }
            }
        });
}
