// The `dtmedia` scheme: chat replies show the media files they name (http://dtmedia.localhost/<path>
// on Windows). The rules and the reading live in dt_fs::media; this only hands a request to them off the
// webview's thread and turns the answer into an HTTP response.
use tauri::http::{Request, Response};
use tauri::UriSchemeResponder;

pub const SCHEME: &str = "dtmedia";

// ───── Handler ────────────────────────────────────────────────────
pub fn handle(request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let method = request.method().as_str().to_string();
    let path = request.uri().path().to_string();
    let range = request.headers().get("range").and_then(|v| v.to_str().ok()).map(str::to_string);
    tauri::async_runtime::spawn_blocking(move || {
        let r = dt_fs::media::respond(&method, &path, range.as_deref());
        let mut b = Response::builder().status(r.status);
        for (k, v) in &r.headers {
            b = b.header(*k, v.as_str());
        }
        let res = b.body(r.body).unwrap_or_else(|_| Response::builder().status(500).body(Vec::new()).expect("empty response"));
        responder.respond(res);
    });
}
// ─────────────────────────────────────────────────────────
