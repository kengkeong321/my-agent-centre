//! Node's `path` (win32) on plain strings, for the parts git.js and github-repos.js use: resolve, relative,
//! join, basename, dirname, isAbsolute; and `fs.realpathSync.native`.
use std::path::Path;

fn is_root(s: &str) -> bool {
    let b = s.as_bytes();
    s == "\\" || (b.len() == 3 && b[1] == b':' && b[2] == b'\\')
}
fn tidy(s: String) -> String {
    let mut s = s.replace('/', "\\");
    if let Some(rest) = s.strip_prefix("\\\\?\\") {
        if rest.as_bytes().get(1) == Some(&b':') {
            s = rest.to_string();
        }
    }
    while s.len() > 1 && s.ends_with('\\') && !is_root(&s) {
        s.pop();
    }
    s
}

/// `path.resolve(p)`: absolute, `.` and `..` folded, backslashes, no trailing separator.
pub fn resolve(p: &str) -> String {
    let abs = if p.is_empty() {
        std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default()
    } else {
        std::path::absolute(p).map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|_| p.to_string())
    };
    tidy(abs)
}
/// `path.resolve(base, p)`
pub fn resolve2(base: &str, p: &str) -> String {
    if p.is_empty() {
        return resolve(base);
    }
    resolve(&Path::new(base).join(p.replace('/', "\\")).to_string_lossy())
}

/// `path.isAbsolute(p)` (win32: a leading separator, or a drive and a separator).
pub fn is_absolute(p: &str) -> bool {
    let b = p.as_bytes();
    matches!(b.first(), Some(b'\\') | Some(b'/')) || (b.len() >= 3 && b[1] == b':' && matches!(b[2], b'\\' | b'/'))
}

/// `path.relative(from, to)`, compared without case as win32 does; '' for the same folder, the resolved
/// `to` when the two share no root.
pub fn relative(from: &str, to: &str) -> String {
    let f = resolve(from);
    let t = resolve(to);
    if f.to_lowercase() == t.to_lowercase() {
        return String::new();
    }
    let fp: Vec<&str> = f.split('\\').filter(|s| !s.is_empty()).collect();
    let tp: Vec<&str> = t.split('\\').filter(|s| !s.is_empty()).collect();
    let mut common = 0;
    while common < fp.len() && common < tp.len() && fp[common].to_lowercase() == tp[common].to_lowercase() {
        common += 1;
    }
    if common == 0 {
        return t;
    }
    let mut parts: Vec<&str> = vec![".."; fp.len() - common];
    parts.extend(&tp[common..]);
    parts.join("\\")
}

/// `path.join(a, b)` for a folder and a relative name or posix path.
pub fn join(a: &str, b: &str) -> String {
    let b = b.replace('/', "\\");
    let b = b.trim_start_matches('\\');
    if b.is_empty() {
        return a.to_string();
    }
    if a.ends_with('\\') || a.ends_with('/') {
        format!("{a}{b}")
    } else {
        format!("{a}\\{b}")
    }
}

/// `path.basename(p)`
pub fn basename(p: &str) -> String {
    let t = p.trim_end_matches(['\\', '/']);
    t.rsplit(['\\', '/']).next().unwrap_or("").to_string()
}
/// `path.dirname(p)` of a resolved path.
pub fn dirname(p: &str) -> String {
    let t = p.trim_end_matches(['\\', '/']);
    match t.rfind(['\\', '/']) {
        Some(i) if is_root(&t[..=i]) => t[..=i].to_string(),
        Some(0) => "\\".into(),
        Some(i) => t[..i].to_string(),
        None => ".".into(),
    }
}

/// `p.split(path.sep).join('/')`
pub fn posix(p: &str) -> String {
    p.replace('\\', "/")
}

/// `fs.realpathSync.native(p)`: links followed, the real case of every name.
pub fn realpath(p: &str) -> std::io::Result<String> {
    dunce::canonicalize(p).map(|d| tidy(d.to_string_lossy().into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn like_node() {
        assert_eq!(resolve("C:\\a\\b\\..\\c\\"), "C:\\a\\c");
        assert_eq!(resolve("C:/"), "C:\\");
        assert_eq!(resolve2("C:\\repo", "src/a.txt"), "C:\\repo\\src\\a.txt");
        assert_eq!(resolve2("C:\\repo", "../x"), "C:\\x");
        assert_eq!(relative("C:\\repo", "C:\\repo\\src\\a.txt"), "src\\a.txt");
        assert_eq!(relative("C:\\Repo", "c:\\repo"), "");
        assert_eq!(relative("C:\\repo\\src", "C:\\repo\\b.txt"), "..\\b.txt");
        assert_eq!(relative("C:\\repo", "D:\\x"), "D:\\x");
        assert!(is_absolute("c:/x"));
        assert!(!is_absolute("x/y"));
        assert_eq!(basename("C:\\a\\b\\"), "b");
        assert_eq!(dirname("C:\\a\\b"), "C:\\a");
        assert_eq!(dirname("C:\\a"), "C:\\");
        assert_eq!(join("C:\\a", "b/c.txt"), "C:\\a\\b\\c.txt");
    }
}
