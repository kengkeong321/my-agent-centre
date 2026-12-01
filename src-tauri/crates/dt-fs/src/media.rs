//! The `dtmedia` scheme: a media file named in a chat reply, served to the page so an <img>, <audio> or
//! <video> can show it (http://dtmedia.localhost/<encodeURIComponent(absolute path)>). Read-only, media
//! extensions only, and Range requests answer 206 so a long video seeks without loading whole.
//!
//! Pure: [`resolve`] turns a request path into a file, [`parse_range`] reads a Range header, and
//! [`respond`] reads the bytes. The app crate wires these to the webview (src/media_scheme.rs).
use std::io::{Read, Seek, SeekFrom};
use std::path::PathBuf;

/// The most bytes one Range answer carries. A player asks for the rest with the next Range request.
pub const CHUNK_MAX: u64 = 8 * 1024 * 1024;
/// The largest file sent whole to a request with no Range (an <img>). Audio and video always send Range.
pub const WHOLE_MAX: u64 = 64 * 1024 * 1024;

/// Extensions served, with the type sent. WebView2 cannot play mkv or avi, so they are left out; ico
/// is not a chat picture.
pub const MEDIA: &[(&str, &str)] = &[
    ("png", "image/png"), ("jpg", "image/jpeg"), ("jpeg", "image/jpeg"), ("gif", "image/gif"), ("webp", "image/webp"),
    ("bmp", "image/bmp"), ("svg", "image/svg+xml"), ("avif", "image/avif"),
    ("mp4", "video/mp4"), ("webm", "video/webm"), ("mov", "video/quicktime"), ("m4v", "video/mp4"),
    ("mp3", "audio/mpeg"), ("wav", "audio/wav"), ("ogg", "audio/ogg"), ("oga", "audio/ogg"), ("m4a", "audio/mp4"), ("flac", "audio/flac"),
];

/// Why a request gets no file. `status` is the HTTP status the page sees.
#[derive(Debug, PartialEq, Eq)]
pub struct Refusal {
    pub status: u16,
    pub reason: &'static str,
}

const fn refuse(status: u16, reason: &'static str) -> Refusal {
    Refusal { status, reason }
}

/// %XX decoding of a URI path segment (UTF-8). None on a broken escape or bytes that are not UTF-8.
pub fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The served type for a path's extension, or None when it is not a media file.
pub fn media_type(path: &str) -> Option<&'static str> {
    let ext = dt_core::file_types::ext_of(path);
    MEDIA.iter().find(|(e, _)| *e == ext).map(|(_, m)| *m)
}

/// A drive-letter absolute path: `C:\…` or `C:/…`. UNC (`\\host\share`) and device (`\\?\`, `\\.\`)
/// paths are refused: opening one would make Windows send the user's credentials to that host.
fn drive_absolute(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

/// The request path (`/C%3A%5Cx%5Ca.png`, the query already gone) to the file and its type.
pub fn resolve(uri_path: &str) -> Result<(PathBuf, &'static str), Refusal> {
    let raw = uri_path.strip_prefix('/').unwrap_or(uri_path);
    let p = percent_decode(raw).ok_or(refuse(400, "bad escape"))?;
    if p.contains('\0') {
        return Err(refuse(400, "bad path"));
    }
    if !drive_absolute(&p) {
        return Err(refuse(403, "not an absolute drive path"));
    }
    let ty = media_type(&p).ok_or(refuse(403, "not a media file"))?;
    let path = PathBuf::from(&p);
    match std::fs::metadata(&path) {
        Ok(m) if m.is_file() => Ok((path, ty)),
        Ok(_) => Err(refuse(404, "not a file")),
        Err(_) => Err(refuse(404, "no such file")),
    }
}

/// A Range header against a file of `len` bytes: Ok(None) when there is no header (the whole file),
/// Ok(Some((start, end))) inclusive, Err(()) when it cannot be met (416). Only one `bytes=` range is
/// read; a header in another form is ignored, as RFC 9110 allows.
#[allow(clippy::result_unit_err)]
pub fn parse_range(header: Option<&str>, len: u64) -> Result<Option<(u64, u64)>, ()> {
    let Some(h) = header else { return Ok(None) };
    let Some(spec) = h.trim().strip_prefix("bytes=") else { return Ok(None) };
    if spec.contains(',') {
        return Ok(None);
    }
    let Some((a, b)) = spec.split_once('-') else { return Ok(None) };
    let (a, b) = (a.trim(), b.trim());
    if len == 0 {
        return Err(());
    }
    let (start, end) = if a.is_empty() {
        // bytes=-N: the last N bytes.
        let Ok(n) = b.parse::<u64>() else { return Ok(None) };
        if n == 0 {
            return Err(());
        }
        (len.saturating_sub(n), len - 1)
    } else {
        let Ok(s) = a.parse::<u64>() else { return Ok(None) };
        let e = if b.is_empty() {
            len - 1
        } else {
            let Ok(e) = b.parse::<u64>() else { return Ok(None) };
            if e < s {
                return Ok(None);
            }
            e.min(len - 1)
        };
        (s, e)
    };
    if start >= len {
        return Err(());
    }
    Ok(Some((start, end)))
}

/// One answer: status, headers and body.
#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

fn refusal_reply(r: &Refusal) -> Reply {
    Reply { status: r.status, headers: vec![("Content-Type", "text/plain".into()), ("Cache-Control", "no-store".into())], body: r.reason.as_bytes().to_vec() }
}

/// The whole request: method, path and Range header to an answer. A Range answer carries at most
/// CHUNK_MAX bytes and a whole-file answer at most WHOLE_MAX, so memory stays bounded.
pub fn respond(method: &str, uri_path: &str, range: Option<&str>) -> Reply {
    if method != "GET" && method != "HEAD" {
        return refusal_reply(&refuse(405, "GET or HEAD only"));
    }
    let (path, ty) = match resolve(uri_path) {
        Ok(x) => x,
        Err(r) => return refusal_reply(&r),
    };
    let mut f = match std::fs::File::open(&path) {
        Ok(f) => f,
        Err(_) => return refusal_reply(&refuse(404, "cannot open")),
    };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut headers = vec![("Content-Type", ty.to_string()), ("Accept-Ranges", "bytes".to_string()), ("Cache-Control", "no-store".to_string())];
    let (status, start, end) = match parse_range(range, len) {
        Err(()) => {
            headers.push(("Content-Range", format!("bytes */{len}")));
            return Reply { status: 416, headers, body: Vec::new() };
        }
        Ok(None) if len <= WHOLE_MAX => (200, 0, len.saturating_sub(1)),
        Ok(None) => return refusal_reply(&refuse(413, "too large to send whole")),
        Ok(Some((s, e))) => (206, s, e.min(s + CHUNK_MAX - 1)),
    };
    let n = if len == 0 { 0 } else { end - start + 1 };
    if status == 206 {
        headers.push(("Content-Range", format!("bytes {start}-{end}/{len}")));
    }
    headers.push(("Content-Length", n.to_string()));
    if method == "HEAD" || n == 0 {
        return Reply { status, headers, body: Vec::new() };
    }
    let mut body = vec![0u8; n as usize];
    if f.seek(SeekFrom::Start(start)).is_err() || f.read_exact(&mut body).is_err() {
        return refusal_reply(&refuse(500, "read failed"));
    }
    Reply { status, headers, body }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn enc(p: &str) -> String {
        let mut s = String::from("/");
        for b in p.bytes() {
            if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
                s.push(b as char);
            } else {
                s.push_str(&format!("%{b:02X}"));
            }
        }
        s
    }

    #[test]
    fn resolve_refuses_what_it_must() {
        assert_eq!(resolve("/a.png").unwrap_err().status, 403);
        assert_eq!(resolve(&enc("out/a.png")).unwrap_err().status, 403);
        assert_eq!(resolve(&enc(r"\\host\share\a.png")).unwrap_err().status, 403);
        assert_eq!(resolve(&enc(r"\\?\C:\a.png")).unwrap_err().status, 403);
        assert_eq!(resolve(&enc(r"C:\Windows\notepad.exe")).unwrap_err().status, 403);
        assert_eq!(resolve(&enc(r"C:\nope\missing.png")).unwrap_err().status, 404);
        assert_eq!(resolve("/C%3A%5Cbad%ZZ.png").unwrap_err().status, 400);
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join("x.png");
        std::fs::create_dir(&folder).unwrap();
        assert_eq!(resolve(&enc(&folder.to_string_lossy())).unwrap_err().status, 404);
    }

    #[test]
    fn resolve_finds_a_media_file_with_spaces_and_forward_slashes() {
        let dir = tempfile::tempdir().unwrap();
        let sub = dir.path().join("a b");
        std::fs::create_dir(&sub).unwrap();
        let f = sub.join("Shot.PNG");
        std::fs::write(&f, [1, 2, 3]).unwrap();
        let (p, ty) = resolve(&enc(&f.to_string_lossy())).unwrap();
        assert_eq!(p, f);
        assert_eq!(ty, "image/png");
        let fwd = f.to_string_lossy().replace('\\', "/");
        assert_eq!(resolve(&enc(&fwd)).unwrap().1, "image/png");
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range(None, 100), Ok(None));
        assert_eq!(parse_range(Some("bytes=0-"), 100), Ok(Some((0, 99))));
        assert_eq!(parse_range(Some("bytes=10-19"), 100), Ok(Some((10, 19))));
        assert_eq!(parse_range(Some("bytes=90-500"), 100), Ok(Some((90, 99))));
        assert_eq!(parse_range(Some("bytes=-5"), 100), Ok(Some((95, 99))));
        assert_eq!(parse_range(Some("bytes=-500"), 100), Ok(Some((0, 99))));
        assert_eq!(parse_range(Some("bytes=100-"), 100), Err(()));
        assert_eq!(parse_range(Some("bytes=-0"), 100), Err(()));
        assert_eq!(parse_range(Some("bytes=x-y"), 100), Ok(None));
        assert_eq!(parse_range(Some("items=0-5"), 100), Ok(None));
        assert_eq!(parse_range(Some("bytes=0-1,5-6"), 100), Ok(None));
        assert_eq!(parse_range(Some("bytes=9-3"), 100), Ok(None));
    }

    #[test]
    fn respond_whole_partial_head_and_refusals() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("clip.mp4");
        std::fs::write(&f, (0u8..100).collect::<Vec<_>>()).unwrap();
        let u = enc(&f.to_string_lossy());
        let h = |r: &Reply, k: &str| r.headers.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone());

        let r = respond("GET", &u, None);
        assert_eq!(r.status, 200);
        assert_eq!(r.body.len(), 100);
        assert_eq!(h(&r, "Content-Type").as_deref(), Some("video/mp4"));
        assert_eq!(h(&r, "Accept-Ranges").as_deref(), Some("bytes"));

        let r = respond("GET", &u, Some("bytes=10-19"));
        assert_eq!(r.status, 206);
        assert_eq!(r.body, (10u8..20).collect::<Vec<_>>());
        assert_eq!(h(&r, "Content-Range").as_deref(), Some("bytes 10-19/100"));

        let r = respond("HEAD", &u, None);
        assert_eq!((r.status, r.body.len()), (200, 0));
        assert_eq!(h(&r, "Content-Length").as_deref(), Some("100"));

        let r = respond("GET", &u, Some("bytes=200-"));
        assert_eq!(r.status, 416);
        assert_eq!(h(&r, "Content-Range").as_deref(), Some("bytes */100"));

        assert_eq!(respond("POST", &u, None).status, 405);
        assert_eq!(respond("GET", "/C%3A%5Cnope.png", None).status, 404);
    }

    #[test]
    fn a_big_file_comes_in_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("big.webm");
        let len = CHUNK_MAX + 10;
        std::fs::File::create(&f).unwrap().set_len(len).unwrap();
        let u = enc(&f.to_string_lossy());
        let r = respond("GET", &u, Some("bytes=0-"));
        assert_eq!(r.status, 206);
        assert_eq!(r.body.len() as u64, CHUNK_MAX);
        let r = respond("GET", &u, Some(&format!("bytes={CHUNK_MAX}-")));
        assert_eq!(r.status, 206);
        assert_eq!(r.body.len(), 10);
        let huge = dir.path().join("huge.png");
        std::fs::File::create(&huge).unwrap().set_len(WHOLE_MAX + 1).unwrap();
        assert_eq!(respond("GET", &enc(&huge.to_string_lossy()), None).status, 413);
    }
}
