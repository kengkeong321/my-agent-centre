//! Port of renderer/lib/file-types.js (the parts the main process uses).
pub const MIME: &[(&str, &str)] = &[
    ("png", "image/png"), ("jpg", "image/jpeg"), ("jpeg", "image/jpeg"), ("gif", "image/gif"), ("webp", "image/webp"), ("bmp", "image/bmp"),
    ("ico", "image/x-icon"), ("svg", "image/svg+xml"), ("avif", "image/avif"),
    ("pdf", "application/pdf"),
    ("mp4", "video/mp4"), ("mov", "video/quicktime"), ("webm", "video/webm"), ("mkv", "video/x-matroska"), ("avi", "video/x-msvideo"), ("m4v", "video/mp4"),
    ("mp3", "audio/mpeg"), ("wav", "audio/wav"), ("m4a", "audio/mp4"), ("ogg", "audio/ogg"), ("oga", "audio/ogg"), ("flac", "audio/flac"),
    ("txt", "text/plain"), ("md", "text/markdown"), ("json", "application/json"), ("csv", "text/csv"),
    ("zip", "application/zip"), ("apk", "application/vnd.android.package-archive"),
];
pub const IMAGE_PREVIEW: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif"];

/// The last extension of a name or path, lower case; '' when there is none.
pub fn ext_of(name: &str) -> String {
    let i = name.rfind(['\\', '/']).map(|i| i + 1).unwrap_or(0);
    let file = &name[i..];
    match file.rfind('.') {
        Some(d) => file[d + 1..].to_lowercase(),
        None => String::new(),
    }
}
pub fn mime(ext: &str) -> Option<&'static str> {
    MIME.iter().find(|(e, _)| *e == ext).map(|(_, m)| *m)
}
pub fn mime_of(name: &str) -> Option<&'static str> {
    mime(&ext_of(name))
}
pub fn image_mime(name: &str) -> Option<&'static str> {
    let e = ext_of(name);
    if IMAGE_PREVIEW.contains(&e.as_str()) {
        mime(&e)
    } else {
        None
    }
}
pub fn ext_for(mime: &str) -> Option<&'static str> {
    MIME.iter().find(|(_, m)| *m == mime).map(|(e, _)| *e)
}
/// 512 B, 1.5 KB, 2.0 KB, 3.0 MB.
pub fn fmt_bytes(n: u64) -> String {
    if n < 1024 {
        format!("{n} B")
    } else if n < 1_048_576 {
        format!("{:.1} KB", n as f64 / 1024.0)
    } else {
        format!("{:.1} MB", n as f64 / 1_048_576.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matches_js() {
        assert_eq!(ext_of("a\\.git"), "git");
        assert_eq!(ext_of("README"), "");
        assert_eq!(ext_of("C:\\x.y\\Photo.JPG"), "jpg");
        assert_eq!(image_mime("a.svg"), Some("image/svg+xml"));
        assert_eq!(image_mime("a.pdf"), None);
        assert_eq!(ext_for("image/jpeg"), Some("jpg"));
        assert_eq!(mime_of("a.OGG"), Some("audio/ogg"));
        assert_eq!(mime_of("a.flac"), Some("audio/flac"));
        assert_eq!(mime_of("a.m4v"), Some("video/mp4"));
        assert_eq!(ext_for("video/mp4"), Some("mp4"));
        assert_eq!(ext_for("audio/ogg"), Some("ogg"));
        assert_eq!(fmt_bytes(0), "0 B");
        assert_eq!(fmt_bytes(1536), "1.5 KB");
        assert_eq!(fmt_bytes(3 * 1_048_576), "3.0 MB");
    }
}
