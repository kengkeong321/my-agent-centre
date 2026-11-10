// Disk paths of dropped, pasted and picked files: the Tauri side of webUtils.getPathForFile.
// The page (stage-tauri.js) posts the File objects with chrome.webview.postMessageWithAdditionalObjects
// and the message "cdt-file-paths:<id>"; WebView2 hands them over as ICoreWebView2File, whose Path is
// the file on disk (empty for clipboard data with no file behind it, such as a screenshot). The paths go
// back to that window as the event "cdt:file-paths" { id, paths }.
use tauri::{Emitter, Manager, WebviewWindow};

pub fn attach(w: &WebviewWindow) {
    #[cfg(windows)]
    {
        let app = w.app_handle().clone();
        let label = w.label().to_string();
        let _ = w.with_webview(move |wv| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2File, ICoreWebView2WebMessageReceivedEventArgs2};
            use webview2_com::WebMessageReceivedEventHandler;
            use windows::core::{Interface, PWSTR};
            let Ok(core) = wv.controller().CoreWebView2() else { return };
            let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let mut p = PWSTR::null();
                if args.TryGetWebMessageAsString(&mut p).is_err() {
                    return Ok(());
                }
                let msg = webview2_com::take_pwstr(p);
                let Some(id) = msg.strip_prefix("cdt-file-paths:") else { return Ok(()) };
                let mut paths: Vec<String> = Vec::new();
                if let Ok(a2) = args.cast::<ICoreWebView2WebMessageReceivedEventArgs2>() {
                    if let Ok(list) = a2.AdditionalObjects() {
                        let mut n = 0u32;
                        let _ = list.Count(&mut n);
                        for i in 0..n {
                            let path = list
                                .GetValueAtIndex(i)
                                .ok()
                                .and_then(|o| o.cast::<ICoreWebView2File>().ok())
                                .and_then(|f| {
                                    let mut s = PWSTR::null();
                                    f.Path(&mut s).ok().map(|_| webview2_com::take_pwstr(s))
                                })
                                .unwrap_or_default();
                            paths.push(path);
                        }
                    }
                }
                let _ = app.emit_to(tauri::EventTarget::webview_window(&label), "cdt:file-paths", serde_json::json!({ "id": id, "paths": paths }));
                Ok(())
            }));
            let mut token = 0i64;
            let _ = core.add_WebMessageReceived(&handler, &mut token);
        });
    }
}
