// Dev Tool. The app crate owns the windows, the IPC table and the event hub; each group of
// modules lives in its own crate (crates/dt-*).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod config;
mod devshot;
mod downloads;
mod filepaths;
mod host;
mod hub;
mod ipc;
mod media_scheme;
mod selfupdate;
mod window_state;
mod windows;

use tauri::Manager;

// ───── Quit ────────────────────────────────────────────────────
// before-quit: every module stops in order, then the process exits with `code`.
pub fn quit(app: &tauri::AppHandle, code: i32) {
    if let Some(a) = app.try_state::<std::sync::Arc<app::App>>() {
        a.stop_all();
    }
    app.exit(code);
}
// ─────────────────────────────────────────────────────────

fn main() {
    // The DT_* variables are dev aids (one runs a script in the page). A release build drops them, so
    // nothing that can set this process's environment can drive it, and child processes never see them.
    if !cfg!(debug_assertions) {
        for (k, _) in std::env::vars_os() {
            if k.to_string_lossy().to_uppercase().starts_with("DT_") {
                std::env::remove_var(&k);
            }
        }
    }
    // DevTool-Setup.exe runs this after copying the app, to install the tools (installer/tools.nsh). It opens
    // no window and must not reach the single-instance check below.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|a| a == "--setup-tools") {
        std::process::exit(dt_setup::run(args.iter().any(|a| a == "--vscode")));
    }
    // Opened from the setup's last page, the app has the PATH from before the tools were installed.
    dt_setup::env::refresh();
    tauri::Builder::default()
        // A second launch brings the main window up (or opens one when only Agents / GitHub is open);
        // the pinned GitHub button's launch (--github) brings up the GitHub window.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(a) = app.try_state::<std::sync::Arc<app::App>>() {
                a.second_instance(&args);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![ipc::stage_call])
        // Media files a chat reply names: <img>/<audio>/<video> load them from http://dtmedia.localhost/.
        .register_asynchronous_uri_scheme_protocol(media_scheme::SCHEME, |_ctx, request, responder| media_scheme::handle(request, responder))
        .setup(|tauri_app| {
            let a = app::App::start(tauri_app.handle().clone())?;
            tauri_app.manage(a);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Dev Tool")
        .run(|handle, ev| {
            if let tauri::RunEvent::ExitRequested { .. } = ev {
                if let Some(a) = handle.try_state::<std::sync::Arc<app::App>>() {
                    a.stop_all();
                }
            }
        });
}
