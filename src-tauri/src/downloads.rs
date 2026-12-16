// Downloads started in a main window's page, such as the Download item of an online video in the chat.
// The file is saved in the Downloads folder, the page hears how far it is, and File Explorer opens on it
// when it is done. WebView2's own download pop-up is off.
//
// A file already on this computer (the dtmedia scheme) is never copied: File Explorer opens on it.
//
// WebView2 retries a dropped download by itself, up to five times, and announces each try as a new one. A
// retry keeps the id and the name of the first try, so the page sees one download that ends once.
//
// Event "download:state" { id, url, name, state: 'progress' | 'done' | 'failed', pct (null: size unknown),
// path (once done), error }.
use dt_fs::downloads::{failure, free_path, local_source, percent};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2DownloadOperation, COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NONE};

static NEXT: AtomicU64 = AtomicU64::new(1);

/// A download that has not ended, with the operation of each try, the newest last. All are held to the end:
/// WebView2 stops sending a download's events once an operation of it, even an earlier try's, is released.
struct Live {
    ops: Vec<ICoreWebView2DownloadOperation>,
    job: Job,
    to: PathBuf,
}
thread_local! {
    // WebView2 objects and their events stay on the UI thread.
    static LIVE: RefCell<Vec<Live>> = const { RefCell::new(Vec::new()) };
}

/// Takes the earlier try of this address out of LIVE: one in the same window that was interrupted but did not end.
fn take_retried(label: &str, url: &str) -> Option<Live> {
    LIVE.with(|l| {
        let mut l = l.borrow_mut();
        let at = l.iter().position(|x| {
            let mut why = COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NONE;
            if let Some(op) = x.ops.last() {
                let _ = unsafe { op.InterruptReason(&mut why) };
            }
            x.job.label == label && x.job.url == url && why != COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NONE
        })?;
        Some(l.remove(at))
    })
}

fn ended(id: u64) {
    let gone = LIVE.with(|l| {
        let mut l = l.borrow_mut();
        l.iter().position(|x| x.job.id == id).map(|at| l.remove(at))
    });
    drop(gone); // after the borrow ends: releasing an operation can run WebView2 code
}

// ───── One download ────────────────────────────────────────────────────
#[derive(Clone)]
struct Job {
    app: AppHandle,
    label: String,
    id: u64,
    url: String,
    name: String,
}

impl Job {
    fn send(&self, state: &str, more: Value) {
        let mut v = json!({ "id": self.id, "url": self.url, "name": self.name, "state": state, "pct": null, "path": null, "error": null });
        if let (Some(v), Value::Object(m)) = (v.as_object_mut(), more) {
            v.extend(m);
        }
        let _ = self.app.emit_to(tauri::EventTarget::webview_window(&self.label), "download:state", v);
    }
    fn progress(&self, pct: Option<u32>) {
        self.send("progress", json!({ "pct": pct }));
    }
    fn failed(&self, why: &str) {
        self.send("failed", json!({ "error": why }));
    }
    fn done(&self, path: PathBuf) {
        self.send("done", json!({ "pct": 100, "path": path.to_string_lossy() }));
        reveal(&self.app, path);
    }
}

/// Selects the file in File Explorer. Off the UI thread: the shell can take a moment to open the folder.
fn reveal(app: &AppHandle, path: PathBuf) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        use tauri_plugin_opener::OpenerExt;
        let _ = app.opener().reveal_item_in_dir(&path);
    });
}

fn file_name(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default()
}
// ─────────────────────────────────────────────────────────

// ───── WebView2 ────────────────────────────────────────────────────
pub fn attach(w: &WebviewWindow) {
    let app = w.app_handle().clone();
    let label = w.label().to_string();
    let _ = w.with_webview(move |wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_4, COREWEBVIEW2_DOWNLOAD_STATE, COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED, COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS,
        };
        use webview2_com::{take_pwstr, BytesReceivedChangedEventHandler, DownloadStartingEventHandler, StateChangedEventHandler};
        use windows::core::{Interface, HSTRING, PWSTR};
        let Ok(core) = wv.controller().CoreWebView2().and_then(|c| c.cast::<ICoreWebView2_4>()) else { return };
        let handler = DownloadStartingEventHandler::create(Box::new(move |_, args| {
            let Some(args) = args else { return Ok(()) };
            let op = args.DownloadOperation()?;
            let mut s = PWSTR::null();
            op.Uri(&mut s)?;
            let uri = take_pwstr(s);
            let mut s = PWSTR::null();
            args.ResultFilePath(&mut s)?;
            let proposed = PathBuf::from(take_pwstr(s));
            let dir = proposed.parent().map(Path::to_path_buf).unwrap_or_default();
            let job = |name: String| Job { app: app.clone(), label: label.clone(), id: NEXT.fetch_add(1, Ordering::Relaxed), url: uri.clone(), name };
            args.SetHandled(true)?;

            if let Some(src) = local_source(&uri) {
                args.SetCancel(true)?;
                match src {
                    Err(why) => job(file_name(&proposed)).failed(why),
                    Ok(file) => reveal(&app, file),
                }
                return Ok(());
            }

            let mut live = take_retried(&label, &uri).unwrap_or_else(|| {
                let to = free_path(&dir, &file_name(&proposed));
                Live { ops: Vec::new(), job: job(file_name(&to)), to }
            });
            live.ops.push(op.clone());
            let (job, to) = (live.job.clone(), live.to.clone());
            LIVE.with(|l| l.borrow_mut().push(live));
            args.SetResultFilePath(&HSTRING::from(to.as_path()))?;
            let mut total = 0i64;
            op.TotalBytesToReceive(&mut total)?;
            job.progress(percent(0, total));
            let (tick, mut last) = (job.clone(), percent(0, total));
            let mut token = 0i64;
            op.add_BytesReceivedChanged(
                &BytesReceivedChangedEventHandler::create(Box::new(move |op, _| {
                    let Some(op) = op else { return Ok(()) };
                    let (mut got, mut total) = (0i64, 0i64);
                    op.BytesReceived(&mut got)?;
                    op.TotalBytesToReceive(&mut total)?;
                    let pct = percent(got, total);
                    if pct != last {
                        last = pct;
                        tick.progress(pct);
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            op.add_StateChanged(
                &StateChangedEventHandler::create(Box::new(move |op, _| {
                    let Some(op) = op else { return Ok(()) };
                    let mut state = COREWEBVIEW2_DOWNLOAD_STATE::default();
                    op.State(&mut state)?;
                    if state == COREWEBVIEW2_DOWNLOAD_STATE_IN_PROGRESS {
                        return Ok(());
                    }
                    ended(job.id);
                    if state == COREWEBVIEW2_DOWNLOAD_STATE_COMPLETED {
                        job.done(to.clone());
                    } else {
                        let mut why = COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON_NONE;
                        op.InterruptReason(&mut why)?;
                        job.failed(failure(why.0));
                    }
                    Ok(())
                })),
                &mut token,
            )?;
            Ok(())
        }));
        let mut token = 0i64;
        let _ = core.add_DownloadStarting(&handler, &mut token);
    });
}
// ─────────────────────────────────────────────────────────
