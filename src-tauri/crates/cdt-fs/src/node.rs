//! Stand-ins for the parts of Node the JS modules lean on: win32 `path` (resolve, relative, join,
//! basename, extname), Node's fs error messages ("ENOENT: no such file or directory, open 'x'"),
//! JS truthiness and String(), Intl.Collator's numeric, case-blind compare and encodeURI. Not a JS
//! module of its own; every module in this crate shares it.
use serde_json::Value;
use std::cmp::Ordering;
use std::path::Path;
use std::time::UNIX_EPOCH;

// ───── JS values ────────────────────────────────────────────────────
/// `!!v` in JS.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(true),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// `String(v)` for the values a page sends.
pub fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => num_string(n),
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(|x| if x.is_null() { String::new() } else { js_string(x) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

fn num_string(n: &serde_json::Number) -> String {
    if let Some(i) = n.as_i64() {
        return i.to_string();
    }
    if let Some(u) = n.as_u64() {
        return u.to_string();
    }
    let f = n.as_f64().unwrap_or(0.0);
    if f.fract() == 0.0 && f.abs() < 1e21 {
        format!("{f:.0}")
    } else {
        f.to_string()
    }
}

/// `String(v || '')`.
pub fn str_or_empty(v: &Value) -> String {
    if truthy(v) {
        js_string(v)
    } else {
        String::new()
    }
}

/// `String(v || '')` for an optional argument.
pub fn arg_str(args: &[Value], i: usize) -> String {
    args.get(i).map(str_or_empty).unwrap_or_default()
}

/// The i-th argument, or null when the page sent fewer.
pub fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Null)
}

/// `(o || {})[key]` as a Value (null when missing).
pub fn field<'a>(o: &'a Value, key: &str) -> &'a Value {
    static NULL: Value = Value::Null;
    o.get(key).unwrap_or(&NULL)
}

/// String.prototype.trim: Unicode white space plus the BOM.
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// Length in UTF-16 code units, as JS counts `.length`.
pub fn utf16_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `s.slice(0, n)` counted in UTF-16 code units (a surrogate pair is not split here).
pub fn utf16_prefix(s: &str, n: usize) -> &str {
    let mut units = 0;
    for (i, c) in s.char_indices() {
        if units + c.len_utf16() > n {
            return &s[..i];
        }
        units += c.len_utf16();
    }
    s
}
// ─────────────────────────────────────────────────────────

// ───── win32 path ────────────────────────────────────────────────────
fn is_sep(c: char) -> bool {
    c == '\\' || c == '/'
}

/// path.win32.isAbsolute
pub fn is_absolute(p: &str) -> bool {
    let b: Vec<char> = p.chars().take(3).collect();
    match b.as_slice() {
        [c, ..] if is_sep(*c) => true,
        [d, ':', s] if d.is_ascii_alphabetic() && is_sep(*s) => true,
        _ => false,
    }
}

/// (root, rest): "\\\\server\\share\\", "C:\\", "C:", "\\" or "" for a relative path.
fn split_root(p: &str) -> (String, String) {
    let s = p.replace('/', "\\");
    if let Some(rest) = s.strip_prefix("\\\\") {
        // UNC: \\server\share\...
        let mut it = rest.splitn(3, '\\');
        let server = it.next().unwrap_or("");
        let share = it.next().unwrap_or("");
        if !server.is_empty() && !share.is_empty() {
            return (format!("\\\\{server}\\{share}\\"), it.next().unwrap_or("").to_string());
        }
        return ("\\".into(), rest.to_string());
    }
    let cs: Vec<char> = s.chars().collect();
    if cs.len() >= 2 && cs[0].is_ascii_alphabetic() && cs[1] == ':' {
        if cs.len() >= 3 && cs[2] == '\\' {
            return (format!("{}:\\", cs[0]), s[3..].to_string());
        }
        return (format!("{}:", cs[0]), s[2..].to_string());
    }
    if let Some(rest) = s.strip_prefix('\\') {
        return ("\\".into(), rest.to_string());
    }
    (String::new(), s)
}

/// Joins segments under a root, folding '.' and '..' (never above the root of an absolute path).
fn fold(root: &str, rest: &str) -> String {
    let mut out: Vec<&str> = Vec::new();
    let absolute = root.ends_with('\\');
    for seg in rest.split('\\') {
        match seg {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|l| *l != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            s => out.push(s),
        }
    }
    let body = out.join("\\");
    if root.is_empty() && body.is_empty() {
        ".".into()
    } else {
        format!("{root}{body}")
    }
}

/// path.win32.normalize, without the trailing separator (only a root keeps one).
pub fn normalize(p: &str) -> String {
    let (root, rest) = split_root(p);
    fold(&root, &rest)
}

/// path.win32.join
pub fn join(parts: &[&str]) -> String {
    let s: Vec<&str> = parts.iter().copied().filter(|p| !p.is_empty()).collect();
    if s.is_empty() {
        return ".".into();
    }
    normalize(&s.join("\\"))
}

fn same_drive(a: &str, b: &str) -> bool {
    a.chars().next().map(|c| c.to_ascii_lowercase()) == b.chars().next().map(|c| c.to_ascii_lowercase())
}

/// path.win32.resolve(base, p). `base` is absolute; a drive-relative "D:x" on another drive resolves
/// from that drive's root.
pub fn resolve(base: &str, p: &str) -> String {
    let (root, rest) = split_root(p);
    if root.ends_with('\\') && root.len() > 1 {
        return fold(&root, &rest); // C:\..., \\server\share\...
    }
    let (broot, brest) = split_root(base);
    if root == "\\" {
        return fold(&broot, &rest); // root of base's drive
    }
    if root.len() == 2 {
        // "C:x": relative to that drive
        if same_drive(&root, &broot) {
            return fold(&broot, &format!("{brest}\\{rest}"));
        }
        return fold(&format!("{root}\\"), &rest);
    }
    fold(&broot, &format!("{brest}\\{rest}"))
}

/// path.resolve(p) from the process's working folder.
pub fn resolve_cwd(p: &str) -> String {
    let cwd = std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_else(|_| "C:\\".into());
    resolve(&cwd, p)
}

/// path.win32.relative(from, to): both absolute. A different root answers `to` itself.
pub fn relative(from: &str, to: &str) -> String {
    let f = resolve(from, "");
    let t = resolve(from, to);
    if f.eq_ignore_ascii_case(&t) || f.to_lowercase() == t.to_lowercase() {
        return String::new();
    }
    let (fr, frest) = split_root(&f);
    let (tr, trest) = split_root(&t);
    if fr.to_lowercase() != tr.to_lowercase() {
        return t;
    }
    let fs: Vec<&str> = frest.split('\\').filter(|s| !s.is_empty()).collect();
    let ts: Vec<&str> = trest.split('\\').filter(|s| !s.is_empty()).collect();
    let mut i = 0;
    while i < fs.len() && i < ts.len() && fs[i].to_lowercase() == ts[i].to_lowercase() {
        i += 1;
    }
    let mut out: Vec<&str> = vec![".."; fs.len() - i];
    out.extend_from_slice(&ts[i..]);
    out.join("\\")
}

/// path.win32.dirname
pub fn dirname(p: &str) -> String {
    let (root, rest) = split_root(p);
    let rest = rest.trim_end_matches('\\');
    match rest.rfind('\\') {
        Some(i) => format!("{root}{}", &rest[..i]),
        None if !root.is_empty() => root,
        None => ".".into(),
    }
}

/// path.win32.basename
pub fn basename(p: &str) -> String {
    let (_, rest) = split_root(p);
    let rest = rest.trim_end_matches('\\');
    rest.rsplit('\\').next().unwrap_or("").to_string()
}

/// path.extname: from the last '.', '' when there is none or the name starts with its only dot.
pub fn extname(p: &str) -> String {
    let b = basename(p);
    if b == ".." {
        return String::new();
    }
    match b.rfind('.') {
        Some(0) | None => String::new(),
        Some(i) => b[i..].to_string(),
    }
}

/// fs.realpathSync.native: the final path with links followed, without the \\?\ prefix.
pub fn realpath(p: &str) -> std::io::Result<String> {
    dunce::canonicalize(p).map(|x| x.to_string_lossy().into_owned())
}
// ─────────────────────────────────────────────────────────

// ───── fs errors ────────────────────────────────────────────────────
/// Node's error code for an OS error (libuv's Windows mapping for the common ones).
pub fn err_code(e: &std::io::Error) -> &'static str {
    use std::io::ErrorKind as K;
    if let Some(n) = e.raw_os_error() {
        return match n {
            2 | 3 | 15 | 123 | 161 | 1392 => "ENOENT",
            5 | 1314 => "EPERM",
            19 => "EROFS",
            32 | 33 | 170 => "EBUSY",
            17 => "EXDEV",
            80 | 183 => "EEXIST",
            112 => "ENOSPC",
            145 => "ENOTEMPTY",
            206 => "ENAMETOOLONG",
            267 => "ENOTDIR",
            1920 | 1921 => "ELOOP",
            _ => "UNKNOWN",
        };
    }
    match e.kind() {
        K::NotFound => "ENOENT",
        K::PermissionDenied => "EPERM",
        K::AlreadyExists => "EEXIST",
        _ => "UNKNOWN",
    }
}

fn err_desc(code: &str) -> &'static str {
    match code {
        "ENOENT" => "no such file or directory",
        "EPERM" => "operation not permitted",
        "EROFS" => "read-only file system",
        "EBUSY" => "resource busy or locked",
        "EXDEV" => "cross-device link not permitted",
        "EEXIST" => "file already exists",
        "ENOSPC" => "no space left on device",
        "ENOTEMPTY" => "directory not empty",
        "ENAMETOOLONG" => "name too long",
        "ENOTDIR" => "not a directory",
        "ELOOP" => "too many symbolic links encountered",
        _ => "unknown error",
    }
}

/// e.message of a failed fs call: "ENOENT: no such file or directory, open 'C:\x'".
pub fn err_msg(e: &std::io::Error, syscall: &str, path: &str) -> String {
    let code = err_code(e);
    if code == "UNKNOWN" {
        return format!("{e}, {syscall} '{path}'");
    }
    format!("{code}: {}, {syscall} '{path}'", err_desc(code))
}

/// e.message of a failed fs.rename.
pub fn rename_err_msg(e: &std::io::Error, from: &str, to: &str) -> String {
    let code = err_code(e);
    if code == "UNKNOWN" {
        return format!("{e}, rename '{from}' -> '{to}'");
    }
    format!("{code}: {}, rename '{from}' -> '{to}'", err_desc(code))
}
// ─────────────────────────────────────────────────────────

// ───── Stats ────────────────────────────────────────────────────
/// stat.mtimeMs: milliseconds since 1970 with the sub-millisecond part kept.
pub fn mtime_ms(m: &std::fs::Metadata) -> f64 {
    match m.modified() {
        // Node's msFromTimeSpec: sec * 1e3 + nsec / 1e6, so the value matches the Electron build's bit
        // for bit (history-index.json is shared).
        Ok(t) => match t.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_secs() as f64 * 1e3 + d.subsec_nanos() as f64 / 1e6,
            Err(e) => -(e.duration().as_secs() as f64 * 1e3 + e.duration().subsec_nanos() as f64 / 1e6),
        },
        Err(_) => 0.0,
    }
}

/// Date.now()
pub fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

/// A file's mtime as a JSON number.
pub fn ms_value(ms: f64) -> Value {
    serde_json::Number::from_f64(ms).map(Value::Number).unwrap_or(Value::Null)
}

pub fn path_str(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}
// ─────────────────────────────────────────────────────────

// ───── Collation ────────────────────────────────────────────────────
// Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare, approximated: digit runs
// compare as numbers, case does not count, and punctuation < digits < letters as in ICU's root order.
fn class(c: char) -> u8 {
    if c.is_numeric() {
        1
    } else if c.is_alphabetic() {
        2
    } else {
        0
    }
}

fn fold_char(c: char) -> char {
    let l = c.to_lowercase().next().unwrap_or(c);
    match l {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => 'a',
        'ç' => 'c',
        'è' | 'é' | 'ê' | 'ë' => 'e',
        'ì' | 'í' | 'î' | 'ï' => 'i',
        'ñ' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' => 'o',
        'ù' | 'ú' | 'û' | 'ü' => 'u',
        'ý' | 'ÿ' => 'y',
        x => x,
    }
}

pub fn collate(a: &str, b: &str) -> Ordering {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        if a[i].is_ascii_digit() && b[j].is_ascii_digit() {
            let si = i;
            while i < a.len() && a[i].is_ascii_digit() {
                i += 1;
            }
            let sj = j;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            let na: String = a[si..i].iter().collect::<String>().trim_start_matches('0').to_string();
            let nb: String = b[sj..j].iter().collect::<String>().trim_start_matches('0').to_string();
            let o = na.len().cmp(&nb.len()).then_with(|| na.cmp(&nb));
            if o != Ordering::Equal {
                return o;
            }
            continue;
        }
        let (x, y) = (fold_char(a[i]), fold_char(b[j]));
        if x != y {
            return class(x).cmp(&class(y)).then_with(|| x.cmp(&y));
        }
        i += 1;
        j += 1;
    }
    (a.len() - i).cmp(&(b.len() - j))
}
// ─────────────────────────────────────────────────────────

// ───── URLs ────────────────────────────────────────────────────
/// encodeURI
pub fn encode_uri(s: &str) -> String {
    const KEEP: &str = ";,/?:@&=+$-_.!~*'()#";
    let mut out = String::new();
    for c in s.chars() {
        if c.is_ascii_alphanumeric() || KEEP.contains(c) {
            out.push(c);
        } else {
            let mut buf = [0u8; 4];
            for b in c.encode_utf8(&mut buf).bytes() {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    out
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_match_node_win32() {
        assert_eq!(resolve("C:\\a\\b", "src/a.txt"), "C:\\a\\b\\src\\a.txt");
        assert_eq!(resolve("C:\\a\\b", ""), "C:\\a\\b");
        assert_eq!(resolve("C:\\a\\b", "../x"), "C:\\a\\x");
        assert_eq!(resolve("C:\\a", "..\\..\\..\\x"), "C:\\x");
        assert_eq!(resolve("C:\\a", "D:\\y\\"), "D:\\y");
        assert_eq!(resolve("C:\\a", "\\y"), "C:\\y");
        assert_eq!(resolve("C:\\", ""), "C:\\");
        assert_eq!(relative("C:\\a\\b", "C:\\a\\b\\src\\a.txt"), "src\\a.txt");
        assert_eq!(relative("C:\\a\\b", "c:\\A\\B"), "");
        assert_eq!(relative("C:\\a\\b", "C:\\a\\x"), "..\\x");
        assert_eq!(relative("C:\\a", "D:\\x"), "D:\\x");
        assert_eq!(dirname("C:\\a\\b"), "C:\\a");
        assert_eq!(dirname("C:\\a"), "C:\\");
        assert_eq!(basename("C:\\a\\b.txt"), "b.txt");
        assert_eq!(basename("C:\\"), "");
        for (s, e) in [(".bashrc", ""), ("..x", ".x"), ("a.", "."), ("..", ""), ("...", "."), ("a..b", ".b"), (".a.b", ".b"), ("x", "")] {
            assert_eq!(extname(s), e, "{s}");
        }
        assert!(is_absolute("C:\\x") && is_absolute("\\x") && !is_absolute("C:x") && !is_absolute("x"));
        assert_eq!(join(&["C:\\a", "b", "c.txt"]), "C:\\a\\b\\c.txt");
    }

    #[test]
    fn collate_is_numeric_and_caseless() {
        let mut v = vec!["b", "A", "a10", "a2", "_x", "Z"];
        v.sort_by(|a, b| collate(a, b));
        assert_eq!(v, ["_x", "A", "a2", "a10", "b", "Z"]);
        assert_eq!(collate("README", "readme"), Ordering::Equal);
    }

    #[test]
    fn encode_uri_like_js() {
        assert_eq!(encode_uri("C:/a b/é#x"), "C:/a%20b/%C3%A9#x");
    }
}
