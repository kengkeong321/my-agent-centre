//! Downloads started in the page (a player's Download item): which ones are a file already on this
//! computer, the name a new one is saved under, and the percent shown while it arrives. The app crate
//! wires these to the webview (src/downloads.rs).
use crate::media;
use std::path::{Path, PathBuf};

const ORIGIN: &str = "http://dtmedia.localhost";

/// The file on disk behind a dtmedia URL, under the same rules that serve it. None for any other URL.
pub fn local_source(uri: &str) -> Option<Result<PathBuf, &'static str>> {
    let path = uri.strip_prefix(ORIGIN).filter(|p| p.starts_with('/'))?;
    let path = path.split(['?', '#']).next().unwrap_or(path);
    Some(media::resolve(path).map(|(p, _)| p).map_err(|r| r.reason))
}

/// `dir\name`, or `dir\stem (1).ext`, `(2)`… when that name is taken.
pub fn free_path(dir: &Path, name: &str) -> PathBuf {
    let first = dir.join(name);
    if !first.exists() {
        return first;
    }
    let p = Path::new(name);
    let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = p.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    (1u32..).map(|n| dir.join(format!("{stem} ({n}){ext}"))).find(|p| !p.exists()).unwrap_or(first)
}

/// Whole percent received, or None when the size is unknown.
pub fn percent(received: i64, total: i64) -> Option<u32> {
    (total > 0).then(|| (received.clamp(0, total) as i128 * 100 / total as i128) as u32)
}

/// Why a download failed, in words, from WebView2's COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON.
pub fn failure(reason: i32) -> &'static str {
    match reason {
        3 => "the disk is full",
        6 | 8 | 9 => "Windows blocked the file",
        1..=11 if reason != 10 => "the file could not be saved",
        10 | 12..=15 | 24 => "the connection was lost",
        19 => "the file is not on the server",
        20 | 22 => "the server refused it",
        21 => "the server's certificate is not valid",
        16..=18 | 23 | 25 => "the server did not send the file",
        _ => "it was interrupted",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_dtmedia_url_is_its_file_and_other_urls_are_not() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("my clip.mp4");
        std::fs::write(&f, [1]).unwrap();
        let enc = f.to_string_lossy().replace(':', "%3A").replace('\\', "%5C").replace(' ', "%20");
        assert_eq!(local_source(&format!("{ORIGIN}/{enc}")), Some(Ok(f.clone())));
        assert_eq!(local_source(&format!("{ORIGIN}/{enc}?x=1#t=2")), Some(Ok(f)));
        assert!(matches!(local_source(&format!("{ORIGIN}/C%3A%5CWindows%5Cnotepad.exe")), Some(Err(_))));
        assert_eq!(local_source("https://example.com/a.mp4"), None);
        assert_eq!(local_source("http://dtmedia.localhost.evil.com/a.mp4"), None);
    }

    #[test]
    fn a_taken_name_gets_a_number() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path();
        assert_eq!(free_path(d, "a.b.mp4"), d.join("a.b.mp4"));
        std::fs::write(d.join("a.b.mp4"), []).unwrap();
        std::fs::write(d.join("a.b (1).mp4"), []).unwrap();
        assert_eq!(free_path(d, "a.b.mp4"), d.join("a.b (2).mp4"));
    }

    #[test]
    fn failures_in_words() {
        assert_eq!(failure(19), "the file is not on the server"); // SERVER_BAD_CONTENT: a 404
        assert_eq!(failure(24), "the connection was lost"); // SERVER_CONTENT_LENGTH_MISMATCH: cut off mid-way
        assert_eq!(failure(10), "the connection was lost");
        assert_eq!(failure(2), "the file could not be saved");
        assert_eq!(failure(3), "the disk is full");
        assert_eq!(failure(0), "it was interrupted");
    }

    #[test]
    fn percents() {
        assert_eq!(percent(0, 10), Some(0));
        assert_eq!(percent(999, 1000), Some(99));
        assert_eq!(percent(20, 10), Some(100));
        assert_eq!(percent(5, 0), None);
        assert_eq!(percent(5, -1), None);
    }
}
