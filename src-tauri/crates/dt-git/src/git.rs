//! Git: the backend of the GitHub tab (a GitHub Desktop-style view). Runs the system
//! git for one repository at a time: status, diffs (text, line hunks, pictures), whole files at a version,
//! commit (whole files or picked lines, co-author trailers), discard, branches, merge, fetch / pull / push,
//! history, stash, undo and revert, and GitHub Desktop's history operations (cherry-pick, squash and reorder
//! as non-interactive rebases with their undo, reset to commit, checkout commit, tags), and its branch work
//! (compare, merge previews from git merge-tree, squash and merge, rebase, the default branch, pull request
//! preview and checkout), and its Repository settings (remote URL, .gitignore, local / global identity) and
//! the git half of Publish repository. Every method answers { ok, ... } or { ok: false, error } and never
//! fails. The page's arguments reach the methods as they are, so an options object may be
//! null and a list may be anything: each method defaults them itself (`&Value` parameters).
//! Writes to one repository run one after another (a queue per repository), so two quick clicks never
//! collide on .git/index.lock.
use crate::js::{self, field, jnum, str_or, string, truthy, truthy_opt, NULL};
use crate::npath;
use base64::Engine as _;
use dt_core::{CallResult, Emitter};
use futures_util::future::{join_all, BoxFuture};
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use sha1::{Digest, Sha1};
use std::collections::{HashMap, HashSet, VecDeque};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Notify;

pub const LOCAL_MS: u64 = 60 * 1000;
pub const NET_MS: u64 = 10 * 60 * 1000;
/// The waits before the second and third try of a fetch / pull whose connection to the remote failed.
pub const NET_RETRY_MS: [u64; 2] = [2000, 5000];
/// The Explorer's badges: a refresh comes along soon anyway.
pub const STATUS_MS: u64 = 15 * 1000;
const MAX_OUT: usize = 64 * 1024 * 1024;
const MAX_DIFF: u64 = 2 * 1024 * 1024;
/// View file: the whole file, read-only.
const MAX_VIEW: u64 = 5 * 1024 * 1024;
const IMAGE_MAX: u64 = 20 * 1024 * 1024;
const US: char = '\x1f';
const RS: char = '\x1e';

macro_rules! re {
    ($name:ident, $pat:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($pat).expect("static regex"));
    };
}

/// The image types the diff shows as pictures (2-up), as GitHub Desktop does (FileTypes.IMAGE_PREVIEW).
fn mime_of(p: &str) -> Option<&'static str> {
    dt_core::file_types::image_mime(p)
}
fn data_url(mime: &str, buf: &[u8]) -> String {
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(buf))
}
// A commit, HEAD or a stash entry, or its parent (^, for a file it deleted): the revisions the page may name.
re!(REV_RE, r"(?i)^(?:[0-9a-f]{4,64}|HEAD|stash@\{[0-9]+\})\^?$");
re!(SHA_RE, r"(?i)^[0-9a-f]{4,64}$");
re!(SHA40_RE, r"(?i)^[0-9a-f]{40}$");
re!(STASH_REF_RE, r"^stash@\{[0-9]+\}$");

fn fail(msg: impl Into<String>) -> Value {
    json!({ "ok": false, "error": msg.into() })
}
/// `{ ...a, ...b }`
fn spread(a: Value, b: Value) -> Value {
    let mut m = match a {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    if let Value::Object(b) = b {
        for (k, v) in b {
            m.insert(k, v);
        }
    }
    Value::Object(m)
}
fn lossy(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}
fn mtime_ms(p: &Path) -> Option<f64> {
    let m = std::fs::metadata(p).ok()?.modified().ok()?;
    Some(m.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs_f64() * 1000.0)
}
/// Math.random().toString(36).slice(2)-like: n base-36 characters.
fn rand36(n: usize) -> String {
    use std::hash::{BuildHasher, Hasher};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let mut s = String::new();
    while s.len() < n {
        let mut h = std::collections::hash_map::RandomState::new().build_hasher();
        h.write_u64(SEQ.fetch_add(1, Ordering::Relaxed));
        h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0));
        let mut v = h.finish();
        while v > 0 && s.len() < n {
            s.push(char::from_digit((v % 36) as u32, 36).unwrap_or('0'));
            v /= 36;
        }
    }
    s
}
fn tmpdir() -> String {
    npath::resolve(&std::env::temp_dir().to_string_lossy())
}
fn now_ms() -> String {
    js::num_str(js::now_ms())
}
/// `s.replace(/^#.*$/gm, '')`: every line that starts with # emptied (JS ends a line at \n, \r, U+2028, U+2029).
fn strip_comment_lines(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut at_start = true;
    let mut skipping = false;
    for c in s.chars() {
        let term = matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
        if term {
            skipping = false;
            at_start = true;
            out.push(c);
            continue;
        }
        if at_start && c == '#' {
            skipping = true;
        }
        at_start = false;
        if !skipping {
            out.push(c);
        }
    }
    out
}
/// `s.split(/\s+/).filter(Boolean)`
fn words(s: &str) -> Vec<String> {
    s.split_whitespace().map(str::to_string).collect()
}
// ─────────────────────────────────────────────────────────

// ───── Parsers ────────────────────────────────────────────────────
/// One letter per file, as GitHub Desktop shows it: A new, M modified, D deleted, R renamed, C conflict
/// (and I for an ignored entry, which only statusMap asks for).
fn letter_of(x: &str, y: &str, kind: char) -> &'static str {
    if kind == 'u' {
        return "C";
    }
    if kind == '?' {
        return "A";
    }
    if kind == '!' {
        return "I";
    }
    if x == "R" || y == "R" || kind == '2' {
        return "R";
    }
    if x == "A" {
        return "A";
    }
    if x == "D" || y == "D" {
        return "D";
    }
    "M"
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StatusFile {
    pub path: String,
    pub old_path: Option<String>,
    pub x: String,
    pub y: String,
    pub status: String,
    pub untracked: bool,
    pub ignored: bool,
    pub conflicted: bool,
    pub staged: bool,
    pub unstaged: bool,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Status {
    pub oid: Option<String>,
    pub branch: Option<String>,
    pub detached: bool,
    pub upstream: Option<String>,
    pub ahead: i64,
    pub behind: i64,
    pub stash: i64,
    pub files: Vec<StatusFile>,
}

re!(AB_RE, r"\+([0-9]+) -([0-9]+)");
/// `git status --porcelain=v2 --branch --show-stash -z` → branch headers and one entry per file.
pub fn parse_status_v2(out: &str) -> Status {
    let mut r = Status::default();
    let recs: Vec<&str> = out.split('\0').collect();
    let mut i = 0;
    while i < recs.len() {
        let line = recs[i];
        i += 1;
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("# ") {
            let (key, val) = match rest.find(' ') {
                Some(sp) => (&rest[..sp], &rest[sp + 1..]),
                None => (rest, ""),
            };
            match key {
                "branch.oid" => r.oid = if val == "(initial)" { None } else { Some(val.to_string()) },
                "branch.head" => {
                    if val == "(detached)" {
                        r.detached = true;
                    } else {
                        r.branch = Some(val.to_string());
                    }
                }
                "branch.upstream" => r.upstream = Some(val.to_string()),
                "branch.ab" => {
                    if let Some(m) = AB_RE.captures(val) {
                        r.ahead = m[1].parse().unwrap_or(0);
                        r.behind = m[2].parse().unwrap_or(0);
                    }
                }
                "stash" => {
                    let n = js::number(Some(&Value::String(val.to_string())));
                    r.stash = if n.is_finite() && n != 0.0 { n as i64 } else { 0 };
                }
                _ => {}
            }
            continue;
        }
        let kind = line.chars().next().unwrap_or(' ');
        let parts: Vec<&str> = line.split(' ').collect();
        let from = |n: usize| parts.get(n..).map(|s| s.join(" ")).unwrap_or_default();
        let xy1 = parts.get(1).copied().unwrap_or("").to_string();
        let (xy, p, old_path) = match kind {
            '1' => (xy1, from(8), None),
            '2' => {
                let old = recs.get(i).filter(|s| !s.is_empty()).map(|s| s.to_string());
                i += 1;
                (xy1, from(9), old)
            }
            'u' => (xy1, from(10), None),
            '?' => ("??".to_string(), line.get(2..).unwrap_or("").to_string(), None),
            // only with --ignored (the Explorer's statusMap)
            '!' => ("!!".to_string(), line.get(2..).unwrap_or("").to_string(), None),
            _ => continue,
        };
        let mut cs = xy.chars();
        let x = cs.next().map(String::from).unwrap_or_default();
        let y = cs.next().map(String::from).unwrap_or_default();
        r.files.push(StatusFile {
            status: letter_of(&x, &y, kind).to_string(),
            untracked: kind == '?',
            ignored: kind == '!',
            conflicted: kind == 'u',
            staged: kind != '?' && kind != 'u' && kind != '!' && x != ".",
            unstaged: kind == '?' || kind == 'u' || (kind != '!' && y != "."),
            path: p,
            old_path,
            x,
            y,
        });
    }
    r
}

/// The Explorer tree's letter for one status entry, as VS Code shows it: U untracked, A added, M modified,
/// D deleted, R renamed, C conflict, I ignored; None when there is nothing to show (a copy). xy is the
/// entry's two status letters ('??' untracked, '!!' ignored). A folder carries the strongest letter
/// among its children, by badge_rank.
pub fn badge_of(xy: &str) -> Option<&'static str> {
    let c: Vec<char> = xy.chars().collect();
    let at = |i: usize| c.get(i).copied().unwrap_or('\0');
    if xy == "!!" {
        return Some("I");
    }
    if xy == "??" {
        return Some("U");
    }
    if xy.contains('U') || xy == "AA" || xy == "DD" {
        return Some("C");
    }
    if at(0) == 'R' || at(1) == 'R' {
        return Some("R");
    }
    if at(0) == 'D' || at(1) == 'D' {
        return Some("D");
    }
    if at(0) == 'A' {
        return Some("A");
    }
    if xy.contains('M') || xy.contains('T') {
        return Some("M");
    }
    None
}
fn badge_rank(c: &str) -> i32 {
    match c {
        "C" => 6,
        "D" => 5,
        "M" | "R" => 4,
        "A" => 3,
        "U" => 2,
        _ => 0,
    }
}

/// The log format below: fields split by US, commits by RS.
pub const LOG_FORMAT: &str = "%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b%x1e";

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Commit {
    pub sha: String,
    pub short: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub date: Value,
    pub refs: Vec<String>,
    pub summary: String,
    pub body: String,
}

pub fn parse_log(out: &str) -> Vec<Commit> {
    let mut commits = Vec::new();
    for rec in out.split(RS) {
        let t = rec.trim_start();
        if t.is_empty() {
            continue;
        }
        let f: Vec<&str> = t.split(US).collect();
        if f.len() < 9 {
            continue;
        }
        commits.push(Commit {
            sha: f[0].into(),
            short: f[1].into(),
            parents: if f[2].is_empty() { vec![] } else { f[2].split(' ').map(str::to_string).collect() },
            author: f[3].into(),
            email: f[4].into(),
            date: jnum(js::number(Some(&Value::String(f[5].into()))) * 1000.0),
            refs: if f[6].is_empty() { vec![] } else { f[6].split(", ").filter(|s| !s.is_empty()).map(str::to_string).collect() },
            summary: f[7].into(),
            body: f[8].trim_end().into(),
        });
    }
    commits
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NameStatus {
    pub status: String,
    pub old_path: Option<String>,
    pub path: String,
}

/// `--name-status -z` output → [{ status, path, oldPath }]. Renames and copies carry two paths.
pub fn parse_name_status(out: &str) -> Vec<NameStatus> {
    let recs: Vec<&str> = out.split('\0').collect();
    let mut files = Vec::new();
    let mut i = 0;
    while i < recs.len() {
        let s = recs[i];
        if s.is_empty() {
            i += 1;
            continue;
        }
        let code = s.chars().next().unwrap_or(' ');
        let get = |n: usize| recs.get(n).map(|x| x.to_string());
        if code == 'R' || code == 'C' {
            if let Some(p) = get(i + 2).filter(|p| !p.is_empty()) {
                files.push(NameStatus { status: "R".into(), old_path: get(i + 1), path: p });
            }
            i += 3;
        } else {
            let st = match code {
                'A' => "A",
                'D' => "D",
                'U' => "C",
                _ => "M",
            };
            if let Some(p) = get(i + 1).filter(|p| !p.is_empty()) {
                files.push(NameStatus { status: st.into(), old_path: None, path: p });
            }
            i += 2;
        }
    }
    files
}

re!(NUMSTAT_RE, r"^([0-9]+)\t([0-9]+)\t");
/// `--numstat` output → (added, removed) line totals. Binary files (`-\t-`) count nothing, like GitHub.
pub fn sum_numstat(out: &str) -> (i64, i64) {
    let (mut a, mut r) = (0i64, 0i64);
    for l in out.split('\n') {
        let l = l.strip_suffix('\r').unwrap_or(l);
        if let Some(m) = NUMSTAT_RE.captures(l) {
            a += m[1].parse::<i64>().unwrap_or(0);
            r += m[2].parse::<i64>().unwrap_or(0);
        }
    }
    (a, r)
}

re!(SCP_RE, r"^[A-Za-z0-9_.-]+@([A-Za-z0-9_.-]+):(.+)$");
re!(URL_RE, r"(?i)^(?:ssh|git|https?)://(?:[^@/]+@)?([A-Za-z0-9_.-]+)(?::[0-9]+)?/(.+)$");
re!(GIT_SUFFIX_RE, r"\.git/?$");
re!(SLASHES_END_RE, r"/+$");
re!(OWNER_REPO_RE, r"^[^/]+/[^/]+");
/// A remote URL as a web page: git@github.com:o/r.git, ssh://git@host/o/r, https://user@host/o/r.git
/// all become https://host/o/r. None when the URL is not a host/owner/repo shape (a local path).
pub fn web_url(url: &str) -> Option<String> {
    let u = url.trim();
    let (host, rest) = if let Some(m) = SCP_RE.captures(u).filter(|m| !m[2].starts_with('/')) {
        (m[1].to_string(), m[2].to_string())
    } else {
        let m = URL_RE.captures(u)?;
        (m[1].to_string(), m[2].to_string())
    };
    let rest = GIT_SUFFIX_RE.replace(&rest, "");
    let rest = SLASHES_END_RE.replace(&rest, "");
    if !OWNER_REPO_RE.is_match(&rest) {
        return None;
    }
    Some(format!("https://{host}/{rest}"))
}
fn web_url_v(url: &str) -> Value {
    web_url(url).map(Value::String).unwrap_or(Value::Null)
}

/// One line of a hunk: { t: ' ' | '+' | '-', text, o (old line number), n (new line number), k (its
/// index among the file's added and deleted lines, the number a selection names), noEol }.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub t: String,
    pub text: String,
    pub o: Option<i64>,
    pub n: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub k: Option<i64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub no_eol: bool,
}
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    pub old_start: i64,
    pub old_count: i64,
    pub new_start: i64,
    pub new_count: i64,
    pub title: String,
    pub lines: Vec<DiffLine>,
}

// JS `.` stops at \r,   and   as well as \n: a title with one of those makes the header no header.
re!(HUNK_RE, "^@@ -([0-9]+)(?:,([0-9]+))? \\+([0-9]+)(?:,([0-9]+))? @@([^\n\r\u{2028}\u{2029}]*)$");
/// A unified diff (git diff -U3) → its hunks, for the Changes view's line selection, and the number of
/// changed lines. Headers before the first @@ are skipped.
pub fn parse_diff(out: &str) -> (Vec<Hunk>, i64) {
    let mut hunks: Vec<Hunk> = Vec::new();
    let mut open = false;
    let (mut o, mut n, mut k) = (0i64, 0i64, 0i64);
    let mut has_last = false;
    // Split on \n only: a CRLF file's lines keep their \r, which the patch must give back as it was.
    for line in out.split('\n') {
        if let Some(m) = HUNK_RE.captures(line) {
            let num = |i: usize, d: i64| m.get(i).map(|x| x.as_str().parse::<i64>().unwrap_or(0)).unwrap_or(d);
            let h = Hunk { old_start: num(1, 0), old_count: num(2, 1), new_start: num(3, 0), new_count: num(4, 1), title: m[5].trim().to_string(), lines: vec![] };
            o = h.old_start;
            n = h.new_start;
            hunks.push(h);
            open = true;
            has_last = false;
            continue;
        }
        if !open {
            continue;
        }
        let Some(h) = hunks.last_mut() else { continue };
        let c = line.chars().next();
        let text = || line.get(1..).unwrap_or("").to_string();
        match c {
            Some('\\') => {
                if has_last {
                    if let Some(l) = h.lines.last_mut() {
                        l.no_eol = true;
                    }
                }
            }
            Some(' ') => {
                h.lines.push(DiffLine { t: " ".into(), text: text(), o: Some(o), n: Some(n), k: None, no_eol: false });
                o += 1;
                n += 1;
                has_last = true;
            }
            Some('-') => {
                h.lines.push(DiffLine { t: "-".into(), text: text(), o: Some(o), n: None, k: Some(k), no_eol: false });
                o += 1;
                k += 1;
                has_last = true;
            }
            Some('+') => {
                h.lines.push(DiffLine { t: "+".into(), text: text(), o: None, n: Some(n), k: Some(k), no_eol: false });
                n += 1;
                k += 1;
                has_last = true;
            }
            None => continue, // the output's last newline
            _ => open = false, // the next file's header (not expected: one file per diff)
        }
    }
    (hunks, k)
}

/// The patch that stages only the selected lines of one file, GitHub Desktop's formatPatch
/// (app/src/lib/patch-formatter.ts): context and selected lines go in as they are; an unselected added
/// line is dropped; an unselected deleted line stays as context; in a new file unselected lines are
/// dropped. Hunks left with no change are skipped. → the patch text, or None when nothing is selected.
pub fn format_patch(path: &str, is_new: bool, hunks: &[Hunk], selected: impl Fn(i64) -> bool) -> Option<String> {
    let mut body = String::new();
    for h in hunks {
        let mut buf = String::new();
        let (mut oc, mut nc) = (0, 0);
        let mut any = false;
        for l in &h.lines {
            if l.t == " " {
                buf += &format!(" {}\n", l.text);
                oc += 1;
                nc += 1;
            } else if selected(l.k.unwrap_or(-1)) {
                buf += &format!("{}{}\n", l.t, l.text);
                if l.t == "+" {
                    nc += 1;
                } else {
                    oc += 1;
                }
                any = true;
            } else if is_new || l.t == "+" {
                continue;
            } else {
                buf += &format!(" {}\n", l.text);
                oc += 1;
                nc += 1;
            }
            if l.no_eol {
                buf += "\\ No newline at end of file\n";
            }
        }
        if !any {
            continue;
        }
        let oc_s = if oc == 1 { String::new() } else { format!(",{oc}") };
        let nc_s = if nc == 1 { String::new() } else { format!(",{nc}") };
        body += &format!("@@ -{}{} +{}{} @@\n{}", h.old_start, oc_s, h.new_start, nc_s, buf);
    }
    if body.is_empty() {
        return None;
    }
    let from = if is_new { "/dev/null".to_string() } else { format!("a/{path}") };
    Some(format!("--- {from}\n+++ b/{path}\n{body}"))
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct CoAuthor {
    pub name: String,
    pub email: String,
}
re!(CO_FULL_RE, r"^(.+?)\s*<\s*([^<>\s@]+@[^<>\s@]+)\s*>$");
re!(CO_BARE_RE, r"^<?([^<>\s@]+@[^<>\s@]+)>?$");
/// A co-author as GitHub reads it: "Name <email>" → { name, email }; a bare email borrows its local part
/// as the name. None for anything else (a @handle is looked up by the page first, github_repos).
pub fn parse_co_author(s: &str) -> Option<CoAuthor> {
    let t = s.trim();
    if let Some(m) = CO_FULL_RE.captures(t) {
        return Some(CoAuthor { name: m[1].trim().into(), email: m[2].into() });
    }
    if let Some(m) = CO_BARE_RE.captures(t) {
        return Some(CoAuthor { name: m[1].split('@').next().unwrap_or("").into(), email: m[1].into() });
    }
    None
}

re!(PARA_RE, "\n[ \t]*\n");
re!(TRAILER_RE, r"^[A-Za-z0-9-]+: \S");
/// Appends Co-authored-by trailers to a commit message, after a blank line, or inside the message's own
/// trailer block when its last paragraph already is one. Trailers it already has are not repeated.
pub fn with_co_authors(message: &str, list: &[CoAuthor]) -> String {
    let text = message.trim_end();
    let mut have: HashSet<String> = text.split('\n').map(|l| l.trim().to_lowercase()).collect();
    let mut add = Vec::new();
    for a in list {
        let t = format!("Co-authored-by: {} <{}>", a.name, a.email);
        if have.insert(t.to_lowercase()) {
            add.push(t);
        }
    }
    if add.is_empty() {
        return format!("{text}\n");
    }
    let paras: Vec<&str> = PARA_RE.split(text).collect();
    let last = if paras.len() > 1 { paras[paras.len() - 1] } else { "" };
    let block = !last.is_empty() && last.split('\n').all(|l| TRAILER_RE.is_match(l));
    format!("{text}{}{}\n", if block { "\n" } else { "\n\n" }, add.join("\n"))
}

/// The page's coAuthors: ['Name <email>'] or [{ name, email }].
fn co_authors(list: Option<&Value>) -> Result<Vec<CoAuthor>, String> {
    let mut out = Vec::new();
    for c in js::array(list) {
        let a = match c {
            Value::String(s) => parse_co_author(s),
            _ if truthy(c) && truthy_opt(c.get("name")) && truthy_opt(c.get("email")) => {
                parse_co_author(&format!("{} <{}>", string(&c["name"]), string(&c["email"])))
            }
            _ => None,
        };
        match a {
            Some(a) => out.push(a),
            None => {
                let shown = match c {
                    Value::String(s) => s.clone(),
                    _ => c.to_string(),
                };
                return Err(format!("\"{shown}\" is not a co-author. Write Name <email> or @username."));
            }
        }
    }
    Ok(out)
}

re!(IGNORED_HEAD_RE, r"^The following paths are ignored by one of your \.gitignore files:");
re!(HINT_RE, r"(?i)^hint:");
re!(QUOTED_RE, r#"^"(.*)"$"#);
/// The entries a failed `git add` named in "The following paths are ignored by one of your .gitignore
/// files:" (a tracked file inside an ignored folder makes git list the folder and exit 1), or None when
/// the add failed for another reason. Entries may be folders; under_any matches the files inside them.
fn ignored_paths(r: &RunResult) -> Option<Vec<String>> {
    let lines: Vec<&str> = r.stderr.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let at = lines.iter().position(|l| IGNORED_HEAD_RE.is_match(l.trim()))?;
    let mut out = Vec::new();
    for l in &lines[at + 1..] {
        let t = l.trim();
        if t.is_empty() || HINT_RE.is_match(t) {
            break;
        }
        let t = QUOTED_RE.replace(t, "$1");
        out.push(t.trim_end_matches('/').to_string());
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}
fn under_any(p: &str, list: &[String]) -> bool {
    list.iter().any(|e| p == e || p.starts_with(&format!("{e}/")))
}

re!(
    NET_ERR_RE,
    r"(?i)failed to connect to|could(n't| not) connect to server|could(n't| not) resolve host|connection (timed out|refused|reset|was reset)|operation timed out|network is unreachable|recv failure|send failure|ssl_error_syscall|failed to receive handshake|empty reply from server|transfer closed|early eof|the remote end hung up unexpectedly|rpc failed|returned error: 50[234]|ssh: connect to host"
);
/// Whether git failed because the connection to the remote dropped or never opened (worth another try),
/// not because of authentication, a missing repository or a merge.
pub fn is_net_error(r: &RunResult) -> bool {
    r.code != 0 && !r.canceled && !r.timed_out && r.spawn_error.is_none() && NET_ERR_RE.is_match(&r.stderr)
}

re!(NOISE_RE, r"^(remote: )?(Counting|Compressing|Writing|Receiving|Resolving|Enumerating|Total) ");
/// git's own message, without hints and blank lines: the first few lines are what the user needs.
pub fn err_text(r: &RunResult, fallback: Option<&str>) -> String {
    if let Some(e) = &r.spawn_error {
        return if e.not_found { "git is not installed or not on PATH.".into() } else { e.message.clone() };
    }
    if r.timed_out {
        return "git took too long and was stopped.".into();
    }
    if r.canceled {
        return "Canceled.".into();
    }
    let all = format!("{}\n{}", r.stderr, if r.code != 0 { r.stdout.as_str() } else { "" });
    let lines: Vec<&str> = all
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l).trim())
        .filter(|l| !l.is_empty() && !HINT_RE.is_match(l) && !NOISE_RE.is_match(l))
        .take(6)
        .collect();
    if !lines.is_empty() {
        return lines.join("\n");
    }
    match fallback {
        Some(f) if !f.is_empty() => f.into(),
        _ => format!("git exited with code {}.", r.code),
    }
}

/// Under the git folder: a squash's message and editor until the rebase ends.
const SQUASH_DIR: &str = "dt-rewrite";
re!(REVERT_TODO_RE, r"^\s*(revert|r)\s");
/// The operation in progress in a repository whose git folder is gd: 'rebase', 'merge', 'cherry-pick',
/// 'revert' or None. A cherry-pick of several commits whose stopped commit was committed by hand has no
/// CHERRY_PICK_HEAD but still has git's sequencer, which names what it was doing.
pub fn op_state(gd: &str) -> Option<&'static str> {
    let has = |f: &str| Path::new(&npath::join(gd, f)).exists();
    if has("rebase-merge") || has("rebase-apply") {
        return Some("rebase");
    }
    if has("MERGE_HEAD") {
        return Some("merge");
    }
    if has("CHERRY_PICK_HEAD") {
        return Some("cherry-pick");
    }
    if has("REVERT_HEAD") {
        return Some("revert");
    }
    let todo = std::fs::read(npath::join(gd, "sequencer\\todo")).ok()?;
    let todo = lossy(&todo);
    let first = todo.split('\n').find(|l| !l.trim().is_empty() && !l.starts_with('#'))?;
    Some(if REVERT_TODO_RE.is_match(first) { "revert" } else { "cherry-pick" })
}

#[derive(Clone, Debug, PartialEq)]
pub struct TodoCommit {
    pub sha: String,
    pub summary: String,
}
/// The todo lists GitHub Desktop writes for its non-interactive rebases. commits: the commits after the
/// base, oldest first. Each answers the todo text, or Err when a commit it needs is not among them
/// (going on would drop commits).
/// Squash (app/src/lib/git/squash.ts): to_squash are folded into onto, at onto's place in history. Those
/// older than onto move up to just after it; the first one after onto is picked, the rest squashed.
pub fn squash_todo(commits: &[TodoCommit], to_squash: &[String], onto: &str) -> Result<String, String> {
    let sq: HashSet<&str> = to_squash.iter().map(String::as_str).collect();
    if sq.is_empty() {
        return Err("Choose commits to squash.".into());
    }
    if sq.contains(onto) {
        return Err("A commit cannot be squashed onto itself.".into());
    }
    let line = |cmd: &str, c: &TodoCommit| format!("{cmd} {} {}", c.sha, c.summary).trim_end().to_string();
    let mut out = Vec::new();
    let mut before: Vec<&TodoCommit> = Vec::new();
    let mut after = Vec::new();
    let mut found = false;
    for c in commits {
        if c.sha == onto {
            found = true;
            out.push(line("pick", c));
            for b in before.iter().copied() {
                out.push(line("squash", b));
            }
        } else if sq.contains(c.sha.as_str()) {
            if found {
                out.push(line("squash", c));
            } else {
                before.push(c);
            }
        } else if found {
            after.push(c);
        } else {
            out.push(line("pick", c));
        }
    }
    if !found {
        return Err("The commit to squash onto is not on this branch.".into());
    }
    for c in after {
        out.push(line("pick", c));
    }
    Ok(format!("{}\n", out.join("\n")))
}
/// Reorder (app/src/lib/git/reorder.ts): to_move are replayed just before before_sha (so in a newest-first
/// list they sit right below it); before_sha None moves them to the top (newest).
pub fn reorder_todo(commits: &[TodoCommit], to_move: &[String], before_sha: Option<&str>) -> Result<String, String> {
    let mv: HashSet<&str> = to_move.iter().map(String::as_str).collect();
    if mv.is_empty() {
        return Err("Choose commits to move.".into());
    }
    if let Some(b) = before_sha {
        if mv.contains(b) {
            return Err("A commit cannot be moved next to itself.".into());
        }
    }
    let line = |c: &TodoCommit| format!("pick {} {}", c.sha, c.summary).trim_end().to_string();
    let mut out = Vec::new();
    let mut held: Vec<&TodoCommit> = Vec::new();
    let mut after = Vec::new();
    let mut found = false;
    for c in commits {
        if mv.contains(c.sha.as_str()) {
            if found {
                out.push(line(c));
            } else {
                held.push(c);
            }
        } else if before_sha == Some(c.sha.as_str()) {
            found = true;
            after.push(c);
            for h in held.drain(..) {
                out.push(line(h));
            }
        } else if found {
            after.push(c);
        } else {
            out.push(line(c));
        }
    }
    if before_sha.is_some() && !found {
        return Err("The place to move the commits to is not on this branch.".into());
    }
    for c in after {
        out.push(line(c));
    }
    for h in held {
        out.push(line(h)); // before_sha None: to the top
    }
    Ok(format!("{}\n", out.join("\n")))
}
/// sh-quoted forward-slash path (git runs its editors through its own sh, Git for Windows' too).
fn sh_path(p: &str) -> String {
    let mut s = String::from("\"");
    for c in npath::posix(p).chars() {
        if matches!(c, '"' | '$' | '`' | '\\') {
            s.push('\\');
        }
        s.push(c);
    }
    s.push('"');
    s
}

re!(BAD_REF_RE, r"[\s~^:?*\[\\\x00-\x1f\x7f]|\.\.|@\{|//|^@$");
/// What checking out a pull request fetches, as GitHub Desktop's checkoutPullRequest: a branch of this
/// repository comes from the remote into its remote-tracking branch and is checked out tracking it; a
/// fork's (or one whose fork is gone) comes from the base repository's refs/pull/<n>/head into a local
/// branch pr/<n>. pr: { number, headRef, fork }. → { refspec, branch, start, track } | { error }
pub fn pr_fetch_spec(pr: &Value, remote: &str) -> Value {
    let pr = if truthy(pr) { Some(pr) } else { None };
    let n = js::number(if pr.is_some() { field(pr, "number") } else { pr });
    if !(n.is_finite() && n == n.trunc() && n > 0.0) {
        return json!({ "error": "Unknown pull request." });
    }
    let n = js::num_str(n);
    if truthy_opt(field(pr, "fork")) || !truthy_opt(field(pr, "headRef")) {
        return json!({ "refspec": format!("refs/pull/{n}/head"), "branch": format!("pr/{n}"), "start": "FETCH_HEAD", "track": false });
    }
    let r = js::string_opt(field(pr, "headRef"));
    if r.starts_with('-') || r.starts_with('/') || r.ends_with('/') || r.ends_with(".lock") || BAD_REF_RE.is_match(&r) {
        return json!({ "error": format!("\"{r}\" is not a branch name git can check out.") });
    }
    json!({ "refspec": format!("+refs/heads/{r}:refs/remotes/{remote}/{r}"), "branch": r, "start": format!("{remote}/{r}"), "track": true })
}

/// The root .gitignore as GitHub Desktop reads it (lib/git/gitignore.ts): its text, or None when there is
/// none. A symbolic link is refused, so saving never writes through one to a file outside the repository.
async fn read_ignore(top: &str) -> Result<Option<String>, String> {
    let file = npath::join(top, ".gitignore");
    match tokio::fs::symlink_metadata(&file).await {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.to_string()),
        Ok(m) if m.file_type().is_symlink() => return Err("Cannot use a symbolic link as the root .gitignore file".into()),
        Ok(_) => {}
    }
    match tokio::fs::read(&file).await {
        Ok(b) => Ok(Some(lossy(&b))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
/// Saves the whole root .gitignore, as Desktop's saveGitIgnore: '' deletes the file; otherwise the text ends
/// with a newline, and with core.autocrlf and core.safecrlf both true every line ends CRLF (else adding the
/// file fails). A file that used CRLF keeps it (a text box hands back LF only).
async fn save_ignore(top: &str, text: &str, autocrlf: Option<String>, safecrlf: Option<String>) -> Result<(), String> {
    let file = npath::join(top, ".gitignore");
    let cur = read_ignore(top).await?;
    if text.is_empty() {
        if cur.is_some() {
            tokio::fs::remove_file(&file).await.map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    // text.replace(/\r\n|\n\r|\r/g, '\n')
    let cs: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < cs.len() {
        let next = cs.get(i + 1).copied();
        match (cs[i], next) {
            ('\r', Some('\n')) | ('\n', Some('\r')) => {
                out.push('\n');
                i += 2;
            }
            ('\r', _) => {
                out.push('\n');
                i += 1;
            }
            (c, _) => {
                out.push(c);
                i += 1;
            }
        }
    }
    let lone_lf = |s: &str| {
        let b = s.as_bytes();
        b.iter().enumerate().any(|(i, &c)| c == b'\n' && (i == 0 || b[i - 1] != b'\r'))
    };
    let crlf = (autocrlf.as_deref() == Some("true") && safecrlf.as_deref() == Some("true"))
        || cur.as_deref().map(|c| c.contains("\r\n") && !lone_lf(c)).unwrap_or(false);
    if !out.ends_with('\n') {
        out.push('\n');
    }
    if crlf {
        out = out.replace('\n', "\r\n");
    }
    tokio::fs::write(&file, out).await.map_err(|e| e.to_string())
}
re!(CRUD_RE, r#"^[\x00-\x20.,:;<>"\\']+$"#);
re!(MULTILINE_RE, r"[\r\n\x00]");
/// Git refuses a user.name made only of these characters (Desktop's identifier-rules, after git's ident.c).
fn id_error(name: Option<&Value>, email: Option<&Value>) -> Option<&'static str> {
    let given = |v: Option<&Value>| v.filter(|v| !v.is_null()).map(string);
    if let Some(n) = given(name) {
        if !n.trim().is_empty() && CRUD_RE.is_match(&n) {
            return Some("Name is invalid, it consists only of disallowed characters.");
        }
    }
    if [given(name), given(email)].iter().flatten().any(|v| MULTILINE_RE.is_match(v)) {
        return Some("A name or email cannot span lines.");
    }
    None
}
/// git init's .git/description, which Desktop treats as no description.
const DEFAULT_DESCRIPTION: &str = "Unnamed repository; edit this file 'description' to name the repository.\n";
/// GitHub Desktop's sanitizedRepositoryName: emoji and anything but letters, digits, _ . - become '-'.
/// (As in JS, a character outside the emoji ranges that takes two UTF-16 units becomes two '-'.)
pub fn sanitized_repo_name(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars() {
        let u = c as u32;
        if (0x1F300..=0x1F3FF).contains(&u) || (0x1F400..=0x1F64F).contains(&u) || (0x1F680..=0x1F6FF).contains(&u) {
            out.push('-');
        } else if c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-' {
            out.push(c);
        } else {
            for _ in 0..c.len_utf16() {
                out.push('-');
            }
        }
    }
    out
}
// ─────────────────────────────────────────────────────────

// ───── Running git ────────────────────────────────────────────────────
/// A progress line from git's stderr (fetch / pull / push / clone), as a string Value.
pub type Progress = Arc<dyn Fn(Value) + Send + Sync>;
/// Moves a file or folder to the Recycle Bin; Err is the error message.
pub type Trash = Arc<dyn Fn(PathBuf) -> BoxFuture<'static, Result<(), String>> + Send + Sync>;

/// What `run` takes: { input, timeout, onProgress, key (for Cancel), literal, env }.
#[derive(Clone, Default)]
pub struct RunOpts {
    pub input: Option<Vec<u8>>,
    pub timeout: Option<u64>,
    pub on_progress: Option<Progress>,
    pub key: Option<String>,
    pub literal: bool,
    pub env: Vec<(String, String)>,
}
impl RunOpts {
    fn input(s: impl Into<String>) -> Self {
        RunOpts { input: Some(s.into().into_bytes()), literal: true, ..Default::default() }
    }
    fn literal() -> Self {
        RunOpts { literal: true, ..Default::default() }
    }
    fn env(pairs: &[(&str, &str)]) -> Self {
        RunOpts { env: pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), ..Default::default() }
    }
    fn timeout(mut self, ms: u64) -> Self {
        self.timeout = Some(ms);
        self
    }
}

#[derive(Clone, Debug)]
pub struct SpawnError {
    /// ENOENT: git is not on PATH.
    pub not_found: bool,
    pub message: String,
}

/// git's answer: exit code (-1 when it never ran), stdout as bytes and as text, stderr, and why it stopped.
#[derive(Clone, Debug, Default)]
pub struct RunResult {
    pub code: i32,
    pub buf: Vec<u8>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    pub too_big: bool,
    pub spawn_error: Option<SpawnError>,
    pub canceled: bool,
}
impl RunResult {
    fn ok0() -> Self {
        RunResult::default()
    }
}

struct Running {
    id: u64,
    canceled: AtomicBool,
    kill: Notify,
}
impl Running {
    fn cancel(&self) {
        self.canceled.store(true, Ordering::SeqCst);
        self.kill.notify_one();
    }
}

/// One fetchMany / pullMany in flight: cancelMany stops it.
#[derive(Default)]
struct Many {
    canceled: AtomicBool,
    keys: Mutex<HashSet<String>>,
}

/// push's options from the page: the tags made here and not pushed yet, a force-with-lease push, and the
/// lease (the upstream sha recorded when the history was rewritten).
#[derive(Clone, Debug, Default)]
pub struct PushOpts {
    pub tags: Vec<String>,
    pub force: bool,
    pub lease: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum AllowDirty {
    No,
    Yes,
    Defer,
}
struct Ready {
    s: Status,
    gd: String,
    dirty_error: Option<Value>,
}
struct Range {
    base: Option<String>,
    commits: Vec<TodoCommit>,
    pushed: Vec<String>,
    full: Vec<String>,
    upstream: Option<String>,
}
struct WorkDiff {
    hunks: Vec<Hunk>,
    changes: i64,
    id: String,
    is_new: bool,
}
struct PartFile {
    path: String,
    old_path: Option<String>,
    status: String,
    untracked: bool,
    id: String,
    excluded: Vec<f64>,
}

/// `match` on a Result whose Err is the method's answer.
macro_rules! tri {
    ($e:expr) => {
        match $e {
            Ok(v) => v,
            Err(e) => return Ok(e),
        }
    };
}
// ─────────────────────────────────────────────────────────

// ───── Git ────────────────────────────────────────────────────
pub struct Git {
    trash: Trash,
    emitter: Emitter,
    queues: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    running: Mutex<HashMap<String, Arc<Running>>>,
    many: Mutex<Vec<Arc<Many>>>,
    next_id: AtomicU64,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Git {
    /// emitter: where call() sends 'git:progress' (to the calling window only). Files go to the Recycle
    /// Bin through the trash crate.
    pub fn new(emitter: Emitter) -> Self {
        let trash: Trash = Arc::new(|p: PathBuf| {
            Box::pin(async move {
                tokio::task::spawn_blocking(move || trash::delete(&p).map_err(|e| e.to_string())).await.map_err(|e| e.to_string())?
            })
        });
        Self::with_trash(emitter, trash)
    }
    /// Tests pass their own trash.
    pub fn with_trash(emitter: Emitter, trash: Trash) -> Self {
        Git { trash, emitter, queues: Mutex::default(), running: Mutex::default(), many: Mutex::default(), next_id: AtomicU64::new(1) }
    }
    pub fn emitter(&self) -> &Emitter {
        &self.emitter
    }

    /// Runs git and collects its output. o: { input, timeout, onProgress, key (for Cancel), literal, env }.
    pub fn run<S: AsRef<str>>(&self, cwd: &str, args: &[S], o: RunOpts) -> impl Future<Output = RunResult> + Send + '_ {
        let args: Vec<String> = args.iter().map(|a| a.as_ref().to_string()).collect();
        self.run_owned(cwd.to_string(), args, o)
    }
    async fn run_owned(&self, cwd: String, args: Vec<String>, o: RunOpts) -> RunResult {
        // Command-line config beats the repository's own .git/config, which a downloaded folder controls: its
        // fsmonitor would run on every status, its external diff and textconv programs on every diff.
        let mut full: Vec<String> = ["-c", "core.quotepath=false", "-c", "color.ui=false", "-c", "core.fsmonitor=false"].iter().map(|s| s.to_string()).collect();
        if o.literal {
            full.push("--literal-pathspecs".into());
        }
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        if args.first() == Some(&"diff") {
            full.extend(["diff", "--no-ext-diff", "--no-textconv"].map(String::from));
            full.extend(args[1..].iter().map(|s| s.to_string()));
        } else {
            full.extend(args.iter().map(|s| s.to_string()));
        }
        let mut cmd = dt_core::proc::command("git");
        cmd.args(&full)
            .current_dir(&cwd)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in &o.env {
            cmd.env(k, v);
        }
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let not_found = e.kind() == std::io::ErrorKind::NotFound;
                return RunResult { code: -1, spawn_error: Some(SpawnError { not_found, message: e.to_string() }), ..Default::default() };
            }
        };
        let ctl = Arc::new(Running { id: self.next_id.fetch_add(1, Ordering::Relaxed), canceled: AtomicBool::new(false), kill: Notify::new() });
        if let Some(k) = &o.key {
            lock(&self.running).insert(k.clone(), ctl.clone());
        }
        let big = Notify::new();
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let input = o.input.clone();
        // What the readers have so far: kept outside their futures, so a run whose pipes a grandchild holds
        // open after git was stopped still answers with what came before.
        let out_buf: Mutex<Vec<u8>> = Mutex::default();
        let err_buf: Mutex<String> = Mutex::default();
        let too_big = AtomicBool::new(false);
        let write = async move {
            if let Some(mut s) = stdin {
                if let Some(i) = input {
                    let _ = s.write_all(&i).await; // git closed stdin early
                }
                drop(s);
            }
        };
        let read_out = async {
            let mut size = 0usize;
            if let Some(mut s) = stdout {
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    match s.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            size += n;
                            if size > MAX_OUT {
                                if !too_big.swap(true, Ordering::SeqCst) {
                                    big.notify_one();
                                }
                            } else {
                                lock(&out_buf).extend_from_slice(&buf[..n]);
                            }
                        }
                    }
                }
            }
        };
        let progress = o.on_progress.clone();
        let read_err = async {
            if let Some(mut s) = stderr {
                let mut buf = vec![0u8; 16 * 1024];
                loop {
                    match s.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let chunk = String::from_utf8_lossy(&buf[..n]).into_owned();
                            {
                                let mut text = lock(&err_buf);
                                text.push_str(&chunk);
                                if text.len() > 256 * 1024 {
                                    let mut cut = text.len() - 128 * 1024;
                                    while !text.is_char_boundary(cut) {
                                        cut += 1;
                                    }
                                    *text = text[cut..].to_string();
                                }
                            }
                            if let Some(p) = &progress {
                                for l in chunk.split(['\r', '\n']) {
                                    if !l.trim().is_empty() {
                                        p(Value::String(l.trim().to_string()));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        };
        let io = async {
            tokio::join!(write, read_out, read_err);
        };
        tokio::pin!(io);
        let timeout = o.timeout.unwrap_or(LOCAL_MS);
        let sleep = tokio::time::sleep(Duration::from_millis(timeout));
        tokio::pin!(sleep);
        let mut timed_out = false;
        let mut killed = false;
        let mut io_done = false;
        let status = loop {
            tokio::select! {
                st = child.wait() => break st,
                _ = &mut io, if !io_done => { io_done = true; }
                _ = &mut sleep, if !timed_out => { timed_out = true; killed = true; let _ = child.start_kill(); }
                _ = ctl.kill.notified() => { killed = true; let _ = child.start_kill(); }
                _ = big.notified() => { killed = true; let _ = child.start_kill(); }
            }
        };
        if !io_done {
            if killed {
                // A child git started (a hook, a remote helper) may still hold the pipes: give it a moment.
                let _ = tokio::time::timeout(Duration::from_millis(1000), &mut io).await;
            } else {
                (&mut io).await;
            }
        }
        if let Some(k) = &o.key {
            let mut running = lock(&self.running);
            if running.get(k).map(|c| c.id == ctl.id).unwrap_or(false) {
                running.remove(k);
            }
        }
        let code = status.ok().and_then(|s| s.code()).unwrap_or(-1);
        let buf = std::mem::take(&mut *lock(&out_buf));
        let stderr = std::mem::take(&mut *lock(&err_buf));
        RunResult { code, stdout: lossy(&buf), buf, stderr, timed_out, too_big: too_big.load(Ordering::SeqCst), spawn_error: None, canceled: ctl.canceled.load(Ordering::SeqCst) }
    }
    fn run0<S: AsRef<str>>(&self, cwd: &str, args: &[S]) -> impl Future<Output = RunResult> + Send + '_ {
        self.run(cwd, args, RunOpts::default())
    }

    /// Runs a fetch / pull and tries again when the connection to the remote failed: three tries, waiting
    /// NET_RETRY_MS between them. Any other failure answers at once. Cancel (o.key) also stops a wait.
    async fn run_net(&self, cwd: &str, args: &[&str], o: RunOpts) -> RunResult {
        let mut r = self.run(cwd, args, o.clone()).await;
        for ms in NET_RETRY_MS {
            if !is_net_error(&r) {
                break;
            }
            if self.net_wait(o.key.as_deref(), ms).await {
                return RunResult { code: -1, canceled: true, ..Default::default() };
            }
            r = self.run(cwd, args, o.clone()).await;
        }
        r
    }
    /// Waits ms before a retry, registered under key like a running git so cancel / cancelMany reach it.
    /// → true when it was canceled.
    async fn net_wait(&self, key: Option<&str>, ms: u64) -> bool {
        let ctl = Arc::new(Running { id: self.next_id.fetch_add(1, Ordering::Relaxed), canceled: AtomicBool::new(false), kill: Notify::new() });
        if let Some(k) = key {
            lock(&self.running).insert(k.to_string(), ctl.clone());
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(ms)) => {}
            _ = ctl.kill.notified() => {}
        }
        if let Some(k) = key {
            let mut running = lock(&self.running);
            if running.get(k).map(|c| c.id == ctl.id).unwrap_or(false) {
                running.remove(k);
            }
        }
        ctl.canceled.load(Ordering::SeqCst)
    }

    /// Serialises writes per repository.
    async fn queue<T>(&self, repo: &str, fut: impl Future<Output = T>) -> T {
        let k = repo.to_lowercase();
        let m = lock(&self.queues).entry(k.clone()).or_default().clone();
        let out = {
            let _g = m.lock().await;
            fut.await
        };
        let mut q = lock(&self.queues);
        if Arc::strong_count(&m) == 2 {
            q.remove(&k);
        }
        out
    }

    /// The repository's top-level folder for any folder inside it; Err is the answer to give.
    fn top_of(&self, raw: &str) -> impl Future<Output = Result<String, Value>> + Send + '_ {
        let raw = raw.to_string();
        async move { self.top_owned(&raw).await }
    }
    async fn top_owned(&self, raw: &str) -> Result<String, Value> {
        let raw = raw.trim();
        if raw.is_empty() {
            return Err(fail("No repository selected."));
        }
        let dir = match npath::realpath(&npath::resolve(raw)) {
            Ok(d) => d,
            Err(_) => return Err(fail("That folder does not exist.")),
        };
        match std::fs::metadata(&dir) {
            Ok(m) if m.is_dir() => {}
            Ok(_) => return Err(fail("That path is not a folder.")),
            Err(_) => return Err(fail("That folder does not exist.")),
        }
        let r = self.run0(&dir, &["rev-parse", "--show-toplevel"]).await;
        if r.code != 0 {
            let error = if r.spawn_error.is_some() { err_text(&r, None) } else { "This folder is not a git repository.".into() };
            return Err(json!({ "ok": false, "error": error, "notRepo": r.spawn_error.is_none() }));
        }
        Ok(npath::resolve(r.stdout.trim()))
    }
    /// git:top
    pub async fn top(&self, p: &Value) -> Value {
        match self.top_of(&str_or(Some(p))).await {
            Ok(repo) => json!({ "ok": true, "repo": repo }),
            Err(e) => e,
        }
    }

    /// Resolves the repository, then runs f(top) — inside the write queue when write is true. Err from f is
    /// a thrown error: { ok: false, error }.
    async fn with<'a, F, Fut>(&'a self, repo: &Value, write: bool, f: F) -> Value
    where
        F: FnOnce(String) -> Fut,
        Fut: Future<Output = Result<Value, String>> + 'a,
    {
        let top = match self.top_of(&str_or(Some(repo))).await {
            Ok(t) => t,
            Err(e) => return e,
        };
        let r = if write { self.queue(&top, f(top.clone())).await } else { f(top.clone()).await };
        r.unwrap_or_else(fail)
    }

    /// A path from the page, relative to the repository (posix). Refuses anything outside it.
    fn rel(&self, repo: &str, p: Option<&Value>) -> Result<String, String> {
        let abs = npath::resolve2(repo, &str_or(p));
        let r = npath::relative(repo, &abs);
        if r.is_empty() || r.starts_with("..") || npath::is_absolute(&r) {
            return Err(format!("Path is outside the repository: {}", js::string_opt(p)));
        }
        Ok(npath::posix(&r))
    }

    async fn check_ref(&self, repo: &str, name: Option<&Value>) -> Result<String, Value> {
        let n = str_or(name).trim().to_string();
        if n.is_empty() {
            return Err(fail("Enter a branch name."));
        }
        let r = self.run0(repo, &["check-ref-format", "--branch", &n]).await;
        if r.code == 0 {
            Ok(r.stdout.trim().to_string())
        } else {
            Err(fail(format!("\"{n}\" is not a valid branch name.")))
        }
    }

    async fn git_dir(&self, repo: &str) -> String {
        let r = self.run0(repo, &["rev-parse", "--absolute-git-dir"]).await;
        if r.code == 0 {
            npath::resolve(r.stdout.trim())
        } else {
            npath::join(repo, ".git")
        }
    }
    async fn head_ok(&self, top: &str) -> bool {
        self.run0(top, &["rev-parse", "--verify", "-q", "HEAD"]).await.code == 0
    }

    // ── Read
    /// Everything the toolbar and the Changes list need in one call.
    pub async fn info(&self, repo: &Value) -> Value {
        self.with(repo, false, |top| async move {
            let (st, gd, remotes, pull_rebase, user_name, user_email) = tokio::join!(
                self.run0(&top, &["status", "--porcelain=v2", "--branch", "--show-stash", "-z", "--untracked-files=all", "--find-renames"]),
                self.git_dir(&top),
                self.run0(&top, &["remote", "-v"]),
                self.run0(&top, &["config", "--get", "pull.rebase"]),
                self.run0(&top, &["config", "--get", "user.name"]),
                self.run0(&top, &["config", "--get", "user.email"]),
            );
            if st.code != 0 {
                return Ok(fail(err_text(&st, None)));
            }
            let s = parse_status_v2(&st.stdout);
            let state = op_state(&gd);
            let read_msg = |f: &str| std::fs::read(npath::join(&gd, f)).ok().map(|b| strip_comment_lines(&lossy(&b)).trim().to_string());
            let mut merge_msg: Option<String> = None;
            if state.is_some() {
                merge_msg = read_msg("MERGE_MSG");
            }
            // A squash and merge waiting for its commit (git merge --squash leaves no MERGE_HEAD, only SQUASH_MSG).
            let mut squash = false;
            if state.is_none() {
                if let Some(m) = read_msg("SQUASH_MSG") {
                    merge_msg = Some(m);
                    squash = true;
                }
            }
            let last_fetched = mtime_ms(Path::new(&npath::join(&gd, "FETCH_HEAD")));
            let list = remote_list(&remotes.stdout);
            let origin = list.iter().find(|x| x.0 == "origin").or(list.first());
            let conflicted = s.files.iter().filter(|f| f.conflicted).count();
            let remotes_v: Vec<Value> = list.iter().map(|(name, url)| json!({ "name": name, "url": url, "web": web_url_v(url) })).collect();
            let opt = |r: &RunResult| {
                let t = r.stdout.trim();
                if t.is_empty() { Value::Null } else { Value::String(t.to_string()) }
            };
            let head = json!({ "ok": true, "repo": top, "name": npath::basename(&top) });
            let body = json!({
                "state": state, "squash": squash, "mergeMsg": merge_msg, "lastFetched": last_fetched.map(Value::from).unwrap_or(Value::Null),
                "conflicted": conflicted,
                "remotes": remotes_v, "remote": origin.map(|o| o.0.clone()), "webUrl": origin.map(|o| web_url_v(&o.1)).unwrap_or(Value::Null),
                "pullRebase": opt(&pull_rebase),
                "userName": opt(&user_name), "userEmail": opt(&user_email), // who commits here
            });
            Ok(spread(spread(head, serde_json::to_value(&s).unwrap_or(Value::Null)), body))
        })
        .await
    }

    /// The Explorer tree's badges for the folder dir (a repository's top level or any folder inside it).
    /// → { ok, repo, files, dirs, branch, detached, oid }: branch / detached / oid are HEAD (the Explorer
    /// header's branch chip; branch is null on a detached HEAD, oid null before the first commit); files maps a path under dir (posix, lower-case) to its letter (badge_of);
    /// dirs the same for folders, where I is an ignored folder and any other letter is the strongest among
    /// its children (a deleted child counts as M: the folder itself is still on disk). Entries elsewhere in the repository are left out.
    /// deleted: the D files HEAD still has, for the tree's ghost rows: [{ rel (under dir, posix, as git spells it),
    /// path (the same file from the repository's top), staged (edits were staged before the file went, so the index
    /// holds more than HEAD) }]. A file added and deleted before any commit is not in HEAD and is left out. Not a repository, or no git:
    /// { ok: true, repo: null, files: {}, dirs: {}, reason }. Read-only and outside the write queue;
    /// GIT_OPTIONAL_LOCKS=0 (run) keeps status from rewriting .git/index, which the Explorer's watcher
    /// would otherwise see as a change and ask for another status: a loop.
    pub async fn status_map(&self, dir: &str) -> Value {
        let none = |reason: String| json!({ "ok": true, "repo": null, "files": {}, "dirs": {}, "reason": reason });
        let base = npath::resolve(dir);
        let repo = match self.top_of(&base).await {
            Ok(r) => r,
            Err(t) => {
                let installed = t.get("notRepo") == Some(&Value::Bool(false)) && t["error"].as_str().unwrap_or("").contains("not installed");
                return none(if installed { "git is not installed".into() } else { "not a git repository".into() });
            }
        };
        let st = self.run(&repo, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all", "--ignored=matching"], RunOpts::default().timeout(STATUS_MS)).await;
        if st.code != 0 {
            let reason = if st.stderr.trim().is_empty() { err_text(&st, None) } else { st.stderr.trim().to_string() };
            return spread(none(reason), json!({ "repo": repo }));
        }
        let mut files = Map::new();
        let mut dirs = Map::new();
        let mut deleted = Vec::new();
        let parsed = parse_status_v2(&st.stdout);
        for f in parsed.files {
            let Some(code) = badge_of(&format!("{}{}", f.x, f.y)) else { continue };
            let shown = npath::posix(&npath::relative(&base, &npath::resolve2(&repo, &f.path)));
            let rel = shown.to_lowercase();
            if rel.starts_with("../") || rel == ".." || npath::is_absolute(&rel) {
                continue; // elsewhere in the repo
            }
            if code == "D" && f.x != "A" && f.x != "C" {
                deleted.push(json!({ "rel": shown, "path": f.path, "staged": f.x == "M" || f.x == "T" }));
            }
            let is_dir = f.path.ends_with('/');
            let key = if is_dir { rel.strip_suffix('/').unwrap_or(&rel).to_string() } else { rel.clone() };
            if is_dir {
                dirs.insert(key.clone(), json!(code));
            } else {
                files.insert(key.clone(), json!(code));
            }
            if code == "I" {
                continue; // ignored entries do not colour their folders
            }
            // A folder on disk is never deleted: a deletion inside it shows as a change (M), not a strikethrough.
            let up = if code == "D" { "M" } else { code };
            let parts: Vec<&str> = key.split('/').collect();
            for n in (1..parts.len()).rev() {
                let anc = parts[..n].join("/");
                let cur = dirs.get(&anc).and_then(Value::as_str).map(str::to_string);
                match cur {
                    Some(c) if c != "I" && badge_rank(up) <= badge_rank(&c) => {}
                    _ => {
                        dirs.insert(anc, json!(up));
                    }
                }
            }
        }
        json!({
            "ok": true, "repo": repo, "files": files, "dirs": dirs, "deleted": deleted,
            "branch": parsed.branch, "detached": parsed.detached, "oid": parsed.oid,
        })
    }

    /// Commits to pull / push for many repositories, from the last fetch (no network), for the repository menu.
    /// → { ok, map: { [path]: { behind, ahead, changed, stashed } } }; a path with no upstream, no changes and
    /// no stash, or no repository, is left out.
    pub async fn ahead_behind(&self, paths: &Value) -> Value {
        let list: Vec<String> = js::array(Some(paths)).iter().filter(|p| truthy(p)).filter_map(|p| p.as_str().map(str::to_string)).collect();
        let results = join_all(list.iter().map(|p| async move {
            if !std::fs::metadata(p).map(|m| m.is_dir()).unwrap_or(false) {
                return None;
            }
            // changed: uncommitted changes (untracked files count, ignored ones do not), for the menu's blue dot.
            // stashed: at least one stash, for the menu's orange dot.
            let (r, s, st) = tokio::join!(
                self.run0(p, &["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]),
                self.run0(p, &["status", "--porcelain", "--untracked-files=normal"]),
                self.run0(p, &["rev-parse", "--verify", "-q", "refs/stash"]),
            );
            let m = if r.code == 0 { two_counts(&r.stdout) } else { None };
            let changed = s.code == 0 && !s.stdout.trim().is_empty();
            let stashed = st.code == 0 && !st.stdout.trim().is_empty();
            if m.is_some() || changed || stashed {
                let (behind, ahead) = m.unwrap_or((0, 0));
                Some((p.clone(), json!({ "behind": behind, "ahead": ahead, "changed": changed, "stashed": stashed })))
            } else {
                None
            }
        }))
        .await;
        let mut map = Map::new();
        for (p, v) in results.into_iter().flatten() {
            map.insert(p, v);
        }
        json!({ "ok": true, "map": map })
    }

    /// A blob at rev:path, or None when it is not there.
    async fn blob(&self, repo: &str, spec: &str) -> Option<Vec<u8>> {
        let r = self.run0(repo, &["cat-file", "blob", spec]).await;
        if r.code == 0 {
            Some(r.buf)
        } else {
            None
        }
    }

    /// Both sides of one file's change, for the diff view.
    /// mode 'work': HEAD (or the old path of a rename) against the working file.
    /// mode 'commit': the commit's first parent against the commit. mode 'stash': the stash's base
    /// against the stash (untracked files live in the stash's third parent).
    /// An image (FileTypes.IMAGE_PREVIEW) answers { image: true, mime, before, after }, each side { dataUrl, size } or null.
    /// lines: true (mode 'work' only) adds git's hunks for line selection: { hunks, changes, diffId } where
    /// diffId names this exact diff (commit() refuses a selection made on another); ws: true shows the diff
    /// with whitespace ignored (git diff -w), while diffId stays the full diff's.
    pub async fn diff(&self, repo: &Value, opts: &Value) -> Value {
        let req = if truthy(opts) { Some(opts) } else { None };
        self.with(repo, false, |top| async move {
            let p = self.rel(&top, field(req, "path"))?;
            let old = if truthy_opt(field(req, "oldPath")) { self.rel(&top, field(req, "oldPath"))? } else { p.clone() };
            let status = { let s = str_or(field(req, "status")); if s.is_empty() { "M".to_string() } else { s } };
            let mime = mime_of(&p);
            let limit = if mime.is_some() { IMAGE_MAX } else { MAX_DIFF };
            let mut a: Option<Vec<u8>> = None;
            let mut b: Option<Vec<u8>> = None;
            let mode = field(req, "mode").and_then(Value::as_str).unwrap_or("");
            let work = mode != "commit" && mode != "stash" && mode != "range";
            if !work {
                let rev = str_or(field(req, "sha"));
                if !SHA_RE.is_match(&rev) && !STASH_REF_RE.is_match(&rev) {
                    return Ok(fail("Unknown commit."));
                }
                // mode 'range': base (a commit, the merge base of Preview pull request) against sha.
                let from = if mode == "range" { str_or(field(req, "base")) } else { format!("{rev}^") };
                if mode == "range" && !SHA_RE.is_match(&from) {
                    return Ok(fail("Unknown commit."));
                }
                if status != "A" {
                    a = self.blob(&top, &format!("{from}:{old}")).await;
                }
                if status != "D" {
                    b = self.blob(&top, &format!("{rev}:{p}")).await;
                    if b.is_none() && mode == "stash" {
                        b = self.blob(&top, &format!("{rev}^3:{p}")).await;
                    }
                }
            } else {
                if !truthy_opt(field(req, "untracked")) && status != "A" {
                    a = self.blob(&top, &format!("HEAD:{old}")).await;
                }
                if status != "D" {
                    let abs = npath::join(&top, &p);
                    match tokio::fs::metadata(&abs).await {
                        Ok(st) if st.len() > limit => return Ok(json!({ "ok": true, "tooLarge": true })),
                        Ok(_) => b = tokio::fs::read(&abs).await.ok(),
                        Err(_) => b = None,
                    }
                }
            }
            let big = |x: &Option<Vec<u8>>| x.as_ref().map(|x| x.len() as u64 > limit).unwrap_or(false);
            if big(&a) || big(&b) {
                return Ok(json!({ "ok": true, "tooLarge": true }));
            }
            if let Some(mime) = mime {
                let side = |x: &Option<Vec<u8>>| x.as_ref().map(|x| json!({ "dataUrl": data_url(mime, x), "size": x.len() })).unwrap_or(Value::Null);
                return Ok(json!({ "ok": true, "image": true, "mime": mime, "before": side(&a), "after": side(&b) }));
            }
            let bin = |x: &Option<Vec<u8>>| x.as_ref().map(|x| x[..x.len().min(8000)].contains(&0)).unwrap_or(false);
            if bin(&a) || bin(&b) {
                return Ok(json!({ "ok": true, "binary": true }));
            }
            let text = |x: &Option<Vec<u8>>| x.as_ref().map(|x| lossy(x)).unwrap_or_default();
            let mut out = json!({ "ok": true, "original": text(&a), "modified": text(&b) });
            if work && truthy_opt(field(req, "lines")) {
                let f = PartFile { path: p.clone(), old_path: Some(old.clone()), status: status.clone(), untracked: truthy_opt(field(req, "untracked")), id: String::new(), excluded: vec![] };
                // When git cannot diff it (an added file since deleted from disk), the page shows the plain diff.
                let full = self.work_diff(&top, &f, false).await;
                let w = match (&full, truthy_opt(field(req, "ws"))) {
                    (Ok(_), true) => Some(self.work_diff(&top, &f, true).await),
                    _ => None,
                };
                if let Ok(full) = &full {
                    if !matches!(w, Some(Err(_))) {
                        let w = w.and_then(Result::ok);
                        out["diffId"] = json!(full.id);
                        out["changes"] = json!(full.changes);
                        out["hunks"] = json!(w.as_ref().map(|w| &w.hunks).unwrap_or(&full.hunks));
                        out["ws"] = json!(w.is_some());
                    }
                }
            }
            Ok(out)
        })
        .await
    }

    /// git's diff of one changed file against HEAD, as the Changes view shows it and a partial commit
    /// stages it: new files (untracked, added, or before the first commit) against nothing, a staged
    /// rename against the old path's HEAD content, anything else `git diff HEAD` (which runs the file
    /// through git's own filters, so CRLF checkouts diff as git stores them).
    /// f: { path, oldPath, status, untracked } relative and checked. Err is the answer { ok: false, error }.
    async fn work_diff(&self, top: &str, f: &PartFile, ws: bool) -> Result<WorkDiff, Value> {
        let is_new = f.untracked || f.status == "A" || !self.head_ok(top).await;
        let mut opts = vec!["--no-ext-diff", "--no-textconv", "--no-color", "-U3"];
        if ws {
            opts.push("-w");
        }
        let old = f.old_path.as_deref().filter(|o| *o != f.path);
        let r = if is_new {
            let mut a = vec!["diff", "--no-index"];
            a.extend(&opts);
            a.extend(["--", "/dev/null", f.path.as_str()]);
            self.run(top, &a, RunOpts::literal()).await
        } else if let (true, Some(old)) = (f.status == "R", old) {
            let blob = self.blob(top, &format!("HEAD:{old}")).await.unwrap_or_default();
            let tmp = npath::join(&tmpdir(), &format!("dt-old-{}-{}-{}", std::process::id(), now_ms(), rand36(11)));
            let r = match tokio::fs::write(&tmp, &blob).await {
                Ok(()) => {
                    let mut a = vec!["diff", "--no-index"];
                    a.extend(&opts);
                    a.extend(["--", tmp.as_str(), f.path.as_str()]);
                    self.run(top, &a, RunOpts::default()).await
                }
                Err(e) => {
                    let _ = tokio::fs::remove_file(&tmp).await;
                    return Err(fail(e.to_string()));
                }
            };
            let _ = tokio::fs::remove_file(&tmp).await;
            r
        } else {
            let mut a = vec!["diff"];
            a.extend(&opts);
            a.extend(["HEAD", "--", f.path.as_str()]);
            self.run(top, &a, RunOpts::literal()).await
        };
        if r.code != 0 && r.code != 1 {
            return Err(fail(err_text(&r, None)));
        }
        let (hunks, changes) = parse_diff(&r.stdout);
        let id = format!("{:x}", Sha1::digest(serde_json::to_string(&hunks).unwrap_or_default().as_bytes()));
        Ok(WorkDiff { hunks, changes, id, is_new })
    }

    /// One file's whole content at one version, for View file: rev null / '' is the working tree, else a
    /// commit, sha^ (its parent, for a file the commit deleted), HEAD, or a stash entry (whose untracked
    /// files live in its third parent). → { ok, path, size, text | image + dataUrl | binary | tooLarge }
    pub async fn file_at(&self, repo: &Value, opts: &Value) -> Value {
        let req = if truthy(opts) { Some(opts) } else { None };
        self.with(repo, false, |top| async move {
            let p = self.rel(&top, field(req, "path"))?;
            let rev = str_or(field(req, "rev"));
            if !rev.is_empty() && !REV_RE.is_match(&rev) {
                return Ok(fail("Unknown commit."));
            }
            let mime = mime_of(&p);
            let limit = if mime.is_some() { IMAGE_MAX } else { MAX_VIEW };
            let buf: Vec<u8>;
            if rev.is_empty() {
                let abs = npath::join(&top, &p);
                match tokio::fs::metadata(&abs).await {
                    Ok(st) if st.is_dir() => return Ok(fail("That is a folder.")),
                    Ok(st) if st.len() > limit => return Ok(json!({ "ok": true, "path": p, "size": st.len(), "tooLarge": true })),
                    Ok(_) => match tokio::fs::read(&abs).await {
                        Ok(b) => buf = b,
                        Err(_) => return Ok(fail("The file is not in the working tree.")),
                    },
                    Err(_) => return Ok(fail("The file is not in the working tree.")),
                }
            } else {
                let mut b = self.blob(&top, &format!("{rev}:{p}")).await;
                if b.is_none() && (field(req, "mode").and_then(Value::as_str) == Some("stash") || STASH_REF_RE.is_match(&rev)) {
                    b = self.blob(&top, &format!("{rev}^3:{p}")).await;
                }
                let Some(b) = b else { return Ok(fail("The file is not in that version.")) };
                if b.len() as u64 > limit {
                    return Ok(json!({ "ok": true, "path": p, "size": b.len(), "tooLarge": true }));
                }
                buf = b;
            }
            let base = json!({ "ok": true, "path": p, "size": buf.len() });
            if let Some(mime) = mime {
                return Ok(spread(base, json!({ "image": true, "mime": mime, "dataUrl": data_url(mime, &buf) })));
            }
            if buf[..buf.len().min(8000)].contains(&0) {
                return Ok(spread(base, json!({ "binary": true })));
            }
            let bom = buf.len() >= 3 && buf[0] == 0xef && buf[1] == 0xbb && buf[2] == 0xbf;
            Ok(spread(base, json!({ "text": lossy(&buf[if bom { 3 } else { 0 }..]) })))
        })
        .await
    }

    /// History: newest first, `limit` at a time. unpushed: the shas not on the upstream (or on no remote).
    pub async fn log(&self, repo: &Value, opts: &Value) -> Value {
        let o = if truthy(opts) { Some(opts) } else { None };
        let skip = field(o, "skip").cloned().unwrap_or(json!(0));
        let limit = field(o, "limit").cloned().unwrap_or(json!(100));
        self.with(repo, false, |top| async move {
            if !self.head_ok(&top).await {
                return Ok(json!({ "ok": true, "commits": [], "unpushed": [], "more": false }));
            }
            let l = js::number(Some(&limit));
            let n = 1f64.max(500f64.min(if l.is_nan() || l == 0.0 { 100.0 } else { l }));
            let s = js::number(Some(&skip));
            let s = 0f64.max(if s.is_nan() { 0.0 } else { s });
            let r = self
                .run0(&top, &["log".to_string(), format!("--format={LOG_FORMAT}"), format!("--skip={}", js::num_str(s)), format!("--max-count={}", js::num_str(n + 1.0)), "HEAD".into()])
                .await;
            if r.code != 0 {
                return Ok(fail(err_text(&r, None)));
            }
            let mut commits = parse_log(&r.stdout);
            let more = commits.len() as f64 > n;
            let mut unpushed: Vec<String> = vec![];
            if !truthy(&skip) {
                let up = self.run0(&top, &["rev-parse", "--verify", "-q", "@{u}"]).await;
                let u = if up.code == 0 {
                    self.run0(&top, &["rev-list", "--max-count=1000", "@{u}..HEAD"]).await
                } else {
                    self.run0(&top, &["rev-list", "--max-count=1000", "HEAD", "--not", "--remotes"]).await
                };
                if u.code == 0 {
                    unpushed = words(&u.stdout);
                }
            }
            commits.truncate(n as usize);
            Ok(json!({ "ok": true, "commits": commits, "unpushed": unpushed, "more": more }))
        })
        .await
    }

    /// The files one commit changed (against its first parent), its full message, and its line totals
    /// (added/removed are null when numstat fails; the header then leaves them out).
    pub async fn commit_files(&self, repo: &Value, sha: &Value) -> Value {
        let sha = string(sha);
        self.with(repo, false, |top| async move {
            if !SHA_RE.is_match(&sha) {
                return Ok(fail("Unknown commit."));
            }
            let par = self.run0(&top, &["rev-list", "--parents", "-n", "1", &sha]).await;
            if par.code != 0 {
                return Ok(fail(err_text(&par, None)));
            }
            let parents: Vec<String> = words(&par.stdout).into_iter().skip(1).collect();
            let parent = format!("{sha}^");
            let diff_args = |fmt: &[&'static str]| -> Vec<String> {
                let mut a: Vec<String> = if parents.is_empty() { vec!["diff-tree".into(), "--root".into(), "-r".into()] } else { vec!["diff".into()] };
                a.extend(fmt.iter().map(|s| s.to_string()));
                a.push("-M".into());
                if parents.is_empty() {
                    a.extend(["--no-commit-id".to_string(), sha.clone()]);
                } else {
                    a.extend([parent.clone(), sha.clone()]);
                }
                a
            };
            let (r, num) = tokio::join!(self.run0(&top, &diff_args(&["--name-status", "-z"])), self.run0(&top, &diff_args(&["--numstat"])));
            if r.code != 0 {
                return Ok(fail(err_text(&r, None)));
            }
            let body = self.run0(&top, &["log", "-1", "--format=%B", &sha]).await;
            let (added, removed) = if num.code == 0 {
                let (a, r) = sum_numstat(&num.stdout);
                (json!(a), json!(r))
            } else {
                (Value::Null, Value::Null)
            };
            Ok(json!({ "ok": true, "files": parse_name_status(&r.stdout), "message": body.stdout.trim_end(), "parents": parents, "added": added, "removed": removed }))
        })
        .await
    }

    /// Local branches (with upstream and ahead/behind), remote branches, and the recently checked-out ones.
    pub async fn branches(&self, repo: &Value) -> Value {
        self.with(repo, false, |top| async move {
            let fmt = "%(refname)%1f%(refname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(committerdate:unix)%1f%(HEAD)%1f%(objectname)%1e";
            let (r, rl) = tokio::join!(
                self.run0(&top, &["for-each-ref", &format!("--format={fmt}"), "--sort=-committerdate", "refs/heads", "refs/remotes"]),
                self.run0(&top, &["log", "-g", "--format=%gs", "-n", "300", "HEAD"]),
            );
            if r.code != 0 {
                return Ok(fail(err_text(&r, None)));
            }
            static AHEAD: LazyLock<Regex> = LazyLock::new(|| Regex::new("ahead ([0-9]+)").expect("static regex"));
            static BEHIND: LazyLock<Regex> = LazyLock::new(|| Regex::new("behind ([0-9]+)").expect("static regex"));
            let mut local = Vec::new();
            let mut remote = Vec::new();
            let mut names = HashSet::new();
            for rec in r.stdout.split(RS) {
                let f: Vec<&str> = rec.trim_start().split(US).collect();
                if f.len() < 7 {
                    continue;
                }
                let (rf, short, upstream, track, date, head, sha) = (f[0], f[1], f[2], f[3], f[4], f[5], f[6]);
                let date = jnum(js::number(Some(&json!(date))) * 1000.0);
                if rf.starts_with("refs/heads/") {
                    let n = |re: &Regex| re.captures(track).and_then(|m| m[1].parse::<i64>().ok()).unwrap_or(0);
                    names.insert(short.to_string());
                    local.push(json!({
                        "name": short, "upstream": if upstream.is_empty() { Value::Null } else { json!(upstream) }, "gone": track.contains("gone"),
                        "ahead": n(&AHEAD), "behind": n(&BEHIND), "date": date, "current": head == "*", "sha": sha,
                    }));
                } else if let Some(rest) = rf.strip_prefix("refs/remotes/").filter(|_| !rf.ends_with("/HEAD")) {
                    let Some(i) = rest.find('/') else { continue };
                    remote.push(json!({ "name": rest, "remote": &rest[..i], "branch": &rest[i + 1..], "date": date, "sha": sha }));
                }
            }
            static MOVING: LazyLock<Regex> = LazyLock::new(|| Regex::new("^checkout: moving from .+ to (.+)$").expect("static regex"));
            let mut recent: Vec<String> = Vec::new();
            for l in rl.stdout.split('\n') {
                if let Some(m) = MOVING.captures(l.trim()) {
                    let b = m[1].to_string();
                    if names.contains(&b) && !recent.contains(&b) {
                        recent.push(b);
                    }
                }
                if recent.len() >= 5 {
                    break;
                }
            }
            Ok(json!({ "ok": true, "local": local, "remote": remote, "recent": recent }))
        })
        .await
    }

    pub async fn stash_list(&self, repo: &Value) -> Value {
        self.with(repo, false, |top| async move {
            let r = self.run0(&top, &["stash".to_string(), "list".into(), format!("--format=%gd{US}%H{US}%s{US}%ct{RS}")]).await;
            if r.code != 0 {
                return Ok(fail(err_text(&r, None)));
            }
            let list: Vec<Value> = r
                .stdout
                .split(RS)
                .map(|x| x.trim_start().split(US).collect::<Vec<_>>())
                .filter(|f| f.len() >= 4)
                .map(|f| json!({ "ref": f[0], "sha": f[1], "message": f[2], "date": jnum(js::number(Some(&json!(f[3]))) * 1000.0) }))
                .collect();
            Ok(json!({ "ok": true, "list": list }))
        })
        .await
    }

    /// ref: a stash@{N}, or a stash's sha (stash_list's sha); undefined is stash@{0}.
    pub async fn stash_files(&self, repo: &Value, r#ref: Option<&Value>) -> Value {
        let rf = r#ref.map(string).unwrap_or_else(|| "stash@{0}".into());
        self.with(repo, false, |top| async move {
            if !STASH_REF_RE.is_match(&rf) && !SHA40_RE.is_match(&rf) {
                return Ok(fail("Unknown stash."));
            }
            let r = self.run0(&top, &["stash", "show", "--name-status", "-z", "-M", "--include-untracked", &rf]).await;
            if r.code != 0 {
                return Ok(fail(err_text(&r, None)));
            }
            Ok(json!({ "ok": true, "files": parse_name_status(&r.stdout) }))
        })
        .await
    }

    // ── Changes
    /// Commits exactly the given files (GitHub Desktop's ticked files), with their working-tree content.
    /// Staged changes in other files stay staged. With no files and amend, only the message changes.
    /// During a merge every file goes in (git refuses a partial commit then).
    /// partial: files committed only in part, GitHub Desktop's line selection: [{ path, oldPath, status,
    /// untracked, id (diff's diffId), excluded: [k] }] (k as in parse_diff). Their selected lines are staged
    /// as a patch (format_patch) in a temporary index; a file whose diff changed since answers { stale }.
    /// coAuthors: ['Name <email>'] (or { name, email }), appended as Co-authored-by trailers.
    pub async fn commit(&self, repo: &Value, opts: &Value) -> Value {
        let req = if truthy(opts) { Some(opts) } else { None };
        self.with(repo, true, |top| async move {
            let summary = str_or(field(req, "summary")).trim().to_string();
            if summary.is_empty() {
                return Ok(fail("Enter a summary."));
            }
            let desc = str_or(field(req, "description")).trim_end().to_string();
            let co = match co_authors(field(req, "coAuthors")) {
                Ok(c) => c,
                Err(e) => return Ok(fail(e)),
            };
            let message = with_co_authors(&if desc.is_empty() { summary } else { format!("{summary}\n\n{desc}") }, &co);
            let mut partial = Vec::new();
            for x in js::array(field(req, "partial")) {
                let x = Some(x);
                let path = self.rel(&top, if truthy_opt(x) { field(x, "path") } else { x })?;
                let old_path = if truthy_opt(field(x, "oldPath")) { Some(self.rel(&top, field(x, "oldPath"))?) } else { None };
                let status = { let s = str_or(field(x, "status")); if s.is_empty() { "M".to_string() } else { s } };
                partial.push(PartFile {
                    path,
                    old_path,
                    status,
                    untracked: truthy_opt(field(x, "untracked")),
                    id: str_or(field(x, "id")),
                    excluded: js::array(field(x, "excluded")).iter().map(|k| js::number(Some(k))).collect(),
                });
            }
            let in_part: HashSet<String> = partial.iter().map(|f| f.path.clone()).collect();
            let mut paths: Vec<String> = Vec::new();
            match field(req, "paths") {
                Some(Value::Array(a)) => {
                    for p in a {
                        let r = self.rel(&top, Some(p))?;
                        if !paths.contains(&r) {
                            paths.push(r);
                        }
                    }
                }
                v if !truthy_opt(v) => {}
                _ => return Err("(req.paths || []).map is not a function".into()),
            }
            paths.retain(|p| !in_part.contains(p));
            let gd = self.git_dir(&top).await;
            let merging = Path::new(&npath::join(&gd, "MERGE_HEAD")).exists();
            let amend = truthy_opt(field(req, "amend"));
            if !partial.is_empty() && merging {
                return Ok(fail("During a merge every changed line goes into the commit."));
            }
            // A merge commit may have nothing left to change (the conflicts were resolved to one side).
            if paths.is_empty() && partial.is_empty() && !amend && !merging {
                return Ok(fail("Select at least one file to commit."));
            }
            let msg_file = npath::join(&tmpdir(), &format!("dt-commit-{}-{}.txt", std::process::id(), now_ms()));
            tokio::fs::write(&msg_file, &message).await.map_err(|e| e.to_string())?;
            let r = if !partial.is_empty() {
                self.commit_partial(&top, &gd, paths, partial, &msg_file, amend).await
            } else {
                self.commit_whole(&top, paths, &msg_file, amend, merging).await
            };
            let _ = tokio::fs::remove_file(&msg_file).await;
            Ok(r)
        })
        .await
    }

    async fn commit_whole(&self, top: &str, mut paths: Vec<String>, msg_file: &str, amend: bool, merging: bool) -> Value {
        // Files on disk are added; missing ones are deletions (git add fails on a path that is in
        // neither the working tree nor the index, e.g. after git rm).
        let mut on_disk: Vec<String> = paths.iter().filter(|p| Path::new(&npath::join(top, p)).exists()).cloned().collect();
        let mut gone: Vec<String> = paths.iter().filter(|p| !on_disk.contains(p)).cloned().collect();
        let mut skipped: Vec<String> = vec![];
        let add_args = ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"];
        if !on_disk.is_empty() {
            let mut add = self.run(top, &add_args, RunOpts::input(on_disk.join("\0"))).await;
            let ign = if add.code != 0 && !merging { ignored_paths(&add) } else { None };
            if let Some(ign) = ign {
                // Files under a gitignored folder (tracked ones git still refuses to add by name) are left
                // out of this commit. git staged them before it gave up, so their index entries go back.
                skipped = paths.iter().filter(|p| under_any(p, &ign)).cloned().collect();
                if !skipped.is_empty() {
                    let undo: &[&str] = if self.head_ok(top).await {
                        &["reset", "-q", "HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"]
                    } else {
                        &["rm", "--cached", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"]
                    };
                    self.run(top, undo, RunOpts::input(skipped.join("\0"))).await;
                    paths.retain(|p| !skipped.contains(p));
                    on_disk.retain(|p| !skipped.contains(p));
                    gone.retain(|p| !skipped.contains(p));
                    if paths.is_empty() && !amend {
                        return json!({ "ok": false, "skipped": skipped, "error": format!("Nothing committed: the selected files are ignored by .gitignore ({}).", ign.join(", ")) });
                    }
                    add = if on_disk.is_empty() { RunResult::ok0() } else { self.run(top, &add_args, RunOpts::input(on_disk.join("\0"))).await };
                }
            }
            if add.code != 0 {
                return json!({ "ok": false, "skipped": skipped, "error": err_text(&add, None) });
            }
        }
        if !gone.is_empty() {
            let rm = self.run(top, &["rm", "--cached", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], RunOpts::input(gone.join("\0"))).await;
            if rm.code != 0 {
                return fail(err_text(&rm, None));
            }
        }
        let mut args = vec!["commit", "-F", msg_file, "--cleanup=whitespace"];
        if amend {
            args.push("--amend");
        }
        let mut o = RunOpts::literal().timeout(NET_MS); // hooks can be slow
        if !merging {
            args.push("--only");
            if !paths.is_empty() {
                args.extend(["--pathspec-from-file=-", "--pathspec-file-nul"]);
                o.input = Some(paths.join("\0").into_bytes());
            }
        }
        let r = self.run(top, &args, o).await;
        if r.code != 0 {
            return json!({ "ok": false, "skipped": skipped, "error": err_text(&r, Some("Commit failed.")) });
        }
        let sha = self.run0(top, &["rev-parse", "HEAD"]).await;
        json!({ "ok": true, "sha": sha.stdout.trim(), "skipped": skipped })
    }

    /// commit() with some files in part. The commit is built in a temporary index (what `commit --only`
    /// does inside git): HEAD's tree, the whole files added, each partial file's patch applied with
    /// `git apply --cached` as GitHub Desktop's applyPatchToIndex does. Afterwards the real index takes the
    /// new HEAD's version of every committed path, so the lines left out show as changes still; staged
    /// changes in other files stay staged.
    async fn commit_partial(&self, top: &str, gd: &str, paths: Vec<String>, partial: Vec<PartFile>, msg_file: &str, amend: bool) -> Value {
        let mut patches = Vec::new();
        for f in &partial {
            let d = match self.work_diff(top, f, false).await {
                Ok(d) => d,
                Err(e) => return e,
            };
            if d.id != f.id {
                return json!({ "ok": false, "stale": f.path, "error": format!("{} changed after its lines were picked. Check the selected lines and commit again.", f.path) });
            }
            if let Some(patch) = format_patch(&f.path, d.is_new, &d.hunks, |k| !f.excluded.contains(&(k as f64))) {
                patches.push((f, patch, d.is_new));
            }
        }
        if paths.is_empty() && patches.is_empty() && !amend {
            return fail("Select at least one line to commit.");
        }
        let index = npath::join(gd, &format!("dt-index-{}-{}", std::process::id(), now_ms()));
        let r = self.commit_in_index(top, &index, paths, &partial, patches, msg_file, amend).await;
        let _ = tokio::fs::remove_file(&index).await;
        let _ = tokio::fs::remove_file(format!("{index}.lock")).await;
        r
    }
    #[allow(clippy::too_many_arguments)]
    async fn commit_in_index(&self, top: &str, index: &str, mut paths: Vec<String>, partial: &[PartFile], patches: Vec<(&PartFile, String, bool)>, msg_file: &str, amend: bool) -> Value {
        let env = vec![("GIT_INDEX_FILE".to_string(), index.to_string())];
        let opts = |input: Option<String>, timeout: Option<u64>| RunOpts { input: input.map(String::into_bytes), timeout, literal: true, env: env.clone(), on_progress: None, key: None };
        let step = |args: Vec<String>, input: Option<String>, fail_msg: Option<String>, timeout: Option<u64>| {
            let o = opts(input, timeout);
            async move {
                let r = self.run(top, &args, o).await;
                if r.code == 0 { None } else { Some(fail(err_text(&r, fail_msg.as_deref()))) }
            }
        };
        let sv = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<String>>();
        let born = self.head_ok(top).await;
        let read_tree = if born { sv(&["read-tree", "HEAD"]) } else { sv(&["read-tree", "--empty"]) };
        if let Some(e) = step(read_tree.clone(), None, None, None).await {
            return e;
        }
        let mut on_disk: Vec<String> = paths.iter().filter(|p| Path::new(&npath::join(top, p)).exists()).cloned().collect();
        let mut gone: Vec<String> = paths.iter().filter(|p| !on_disk.contains(p)).cloned().collect();
        let mut skipped: Vec<String> = vec![];
        let add_args = ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"];
        if !on_disk.is_empty() {
            let mut add = self.run(top, &add_args, opts(Some(on_disk.join("\0")), None)).await;
            let ign = if add.code != 0 { ignored_paths(&add) } else { None };
            if let Some(ign) = ign {
                // As in commit(): files under a gitignored folder stay out. This index is temporary, so it is
                // simply rebuilt from HEAD before the rest are added again.
                skipped = paths.iter().filter(|p| under_any(p, &ign)).cloned().collect();
                if !skipped.is_empty() {
                    paths.retain(|p| !skipped.contains(p));
                    on_disk.retain(|p| !skipped.contains(p));
                    gone.retain(|p| !skipped.contains(p));
                    if paths.is_empty() && patches.is_empty() && !amend {
                        return json!({ "ok": false, "skipped": skipped, "error": format!("Nothing committed: the selected files are ignored by .gitignore ({}).", ign.join(", ")) });
                    }
                    if let Some(e) = step(read_tree.clone(), None, None, None).await {
                        return e;
                    }
                    add = if on_disk.is_empty() { RunResult::ok0() } else { self.run(top, &add_args, opts(Some(on_disk.join("\0")), None)).await };
                }
            }
            if add.code != 0 {
                return json!({ "ok": false, "skipped": skipped, "error": err_text(&add, None) });
            }
        }
        if !gone.is_empty() {
            if let Some(e) = step(sv(&["rm", "--cached", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"]), Some(gone.join("\0")), None, None).await {
                return e;
            }
        }
        for (f, patch, is_new) in patches {
            if let (false, "R", Some(old)) = (is_new, f.status.as_str(), f.old_path.as_deref().filter(|o| *o != f.path)) {
                // The rename again, as `git mv` would: the old path out, its HEAD content in under the new name.
                if let Some(e) = step(sv(&["rm", "--cached", "-q", "--ignore-unmatch", "--", old]), None, None, None).await {
                    return e;
                }
                let ls = self.run(top, &["ls-tree", "HEAD", "--", old], RunOpts::literal()).await;
                static LS_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^([0-9]+) blob ([0-9a-f]+)\t").expect("static regex"));
                let Some(m) = LS_RE.captures(&ls.stdout) else { return fail(format!("{old} is not in the last commit.")) };
                if let Some(e) = step(sv(&["update-index", "--add", "--cacheinfo", &m[1], &m[2], &f.path]), None, None, None).await {
                    return e;
                }
            }
            let msg = format!("Could not stage the selected lines of {}.", f.path);
            if let Some(e) = step(sv(&["apply", "--cached", "--unidiff-zero", "--whitespace=nowarn", "-"]), Some(patch), Some(msg), None).await {
                return e;
            }
        }
        let mut args = sv(&["commit", "-F", msg_file, "--cleanup=whitespace"]);
        if amend {
            args.push("--amend".into());
        }
        if let Some(e) = step(args, None, Some("Commit failed.".to_string()), Some(NET_MS)).await {
            return spread(e, json!({ "skipped": skipped }));
        }
        let mut all: Vec<String> = Vec::new();
        for p in paths.iter().cloned().chain(partial.iter().flat_map(|f| std::iter::once(f.path.clone()).chain(f.old_path.clone()))) {
            if !all.contains(&p) {
                all.push(p);
            }
        }
        self.run(top, &["reset", "-q", "HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"], RunOpts::input(all.join("\0"))).await;
        let sha = self.run0(top, &["rev-parse", "HEAD"]).await;
        json!({ "ok": true, "sha": sha.stdout.trim(), "skipped": skipped })
    }

    /// Copies the worktree files a Discard is about to reset into one folder, "<repo> discarded <date time>",
    /// and moves that folder to the Recycle Bin, so the edits can be got back from there. Only regular files
    /// are copied (a submodule or symlink entry is a pointer, and HEAD has it). Err when the copy or the
    /// move fails; the caller then resets nothing. The temporary parent is always removed.
    async fn backup(&self, top: &str, rels: &[String]) -> Result<(), String> {
        let have: Vec<&String> = rels.iter().filter(|p| std::fs::symlink_metadata(npath::join(top, p)).map(|m| m.is_file()).unwrap_or(false)).collect();
        if have.is_empty() {
            return Ok(());
        }
        let stamp = chrono::Local::now().format("%Y-%m-%d %H-%M-%S").to_string();
        let parent = mkdtemp(&npath::join(&tmpdir(), "dt-discard-"))?;
        let dir = npath::join(&parent, &format!("{} discarded {stamp}", npath::basename(top)));
        let r: Result<(), String> = async {
            for p in have {
                let to = npath::join(&dir, p);
                tokio::fs::create_dir_all(npath::dirname(&to)).await.map_err(|e| e.to_string())?;
                tokio::fs::copy(npath::join(top, p), &to).await.map_err(|e| e.to_string())?;
            }
            (self.trash)(PathBuf::from(&dir)).await
        }
        .await;
        let _ = tokio::fs::remove_dir_all(&parent).await;
        r
    }

    /// Throws away changes. Files in HEAD go back to HEAD, after a copy of each goes to the Recycle Bin
    /// (backup above); new files go to the Recycle Bin themselves.
    /// files: [{ path, oldPath, status, untracked }].
    pub async fn discard(&self, repo: &Value, list: &Value) -> Value {
        let files = js::array(Some(list));
        self.with(repo, true, |top| async move {
            let born = self.head_ok(&top).await;
            let mut restore = Vec::new();
            let mut fresh = Vec::new();
            for f in files {
                let f = Some(f);
                let p = self.rel(&top, field(f, "path"))?;
                let status = field(f, "status").and_then(Value::as_str);
                if !born || truthy_opt(field(f, "untracked")) || status == Some("A") {
                    fresh.push(p);
                } else if status == Some("R") {
                    fresh.push(p);
                    if truthy_opt(field(f, "oldPath")) {
                        restore.push(self.rel(&top, field(f, "oldPath"))?);
                    }
                } else {
                    restore.push(p);
                }
            }
            if !restore.is_empty() {
                if let Err(e) = self.backup(&top, &restore).await {
                    return Ok(fail(format!("Could not copy the changes to the Recycle Bin, so nothing was discarded: {e}")));
                }
                let r = self.run(&top, &["restore", "--source=HEAD", "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"], RunOpts::input(restore.join("\0"))).await;
                if r.code != 0 {
                    return Ok(fail(err_text(&r, None)));
                }
            }
            if !fresh.is_empty() {
                self.run(&top, &["rm", "--cached", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], RunOpts::input(fresh.join("\0"))).await;
                for p in &fresh {
                    let abs = npath::join(&top, p);
                    if Path::new(&abs).exists() {
                        (self.trash)(PathBuf::from(abs)).await?;
                    }
                }
            }
            Ok(json!({ "ok": true }))
        })
        .await
    }

    /// Adds a line to the repository's .gitignore.
    pub async fn ignore(&self, repo: &Value, pattern: &Value) -> Value {
        let line = str_or(Some(pattern)).trim().to_string();
        self.with(repo, true, |top| async move {
            if line.is_empty() || line.contains(['\r', '\n']) {
                return Ok(fail("Nothing to ignore."));
            }
            let file = npath::join(&top, ".gitignore");
            let cur = tokio::fs::read(&file).await.map(|b| lossy(&b)).unwrap_or_default();
            if cur.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).any(|l| l == line) {
                return Ok(json!({ "ok": true }));
            }
            let nl = if cur.contains("\r\n") { "\r\n" } else { "\n" };
            let sep = if !cur.is_empty() && !cur.ends_with('\n') { nl } else { "" };
            tokio::fs::write(&file, format!("{cur}{sep}{line}{nl}")).await.map_err(|e| e.to_string())?;
            Ok(json!({ "ok": true }))
        })
        .await
    }

    // ── Repository settings (GitHub Desktop's Repository settings dialog and Options → Git)
    async fn config_get(&self, top: &str, scope: &str, key: &str) -> Option<String> {
        let r = self.run0(top, &["config", scope, "--get", key]).await;
        if r.code == 0 {
            Some(strip_one_newline(&r.stdout))
        } else {
            None
        }
    }
    /// What the dialog shows: the primary remote (origin, else the first) or null; the root .gitignore's text
    /// (null when there is none); this repository's own user.name / user.email (null when unset, which is
    /// Desktop's "Use my global Git config") and the global ones; .git/description for Publish repository.
    pub async fn settings(&self, repo: &Value) -> Value {
        self.with(repo, false, |top| async move {
            let (remotes, ln, le, gn, ge, gd) = tokio::join!(
                self.run0(&top, &["remote", "-v"]),
                self.config_get(&top, "--local", "user.name"),
                self.config_get(&top, "--local", "user.email"),
                self.config_get(&top, "--global", "user.name"),
                self.config_get(&top, "--global", "user.email"),
                self.git_dir(&top),
            );
            let list = remote_list(&remotes.stdout);
            let name = list.iter().find(|x| x.0 == "origin").or(list.first());
            let ignore = match read_ignore(&top).await {
                Ok(i) => i,
                Err(e) => return Ok(fail(format!("Could not read the root .gitignore: {e}"))),
            };
            let mut description = String::new();
            if let Ok(d) = tokio::fs::read(npath::join(&gd, "description")).await {
                let d = lossy(&d);
                if d != DEFAULT_DESCRIPTION {
                    description = d.trim().to_string();
                }
            }
            Ok(json!({
                "ok": true, "repo": top,
                "remote": name.map(|(n, u)| json!({ "name": n, "url": u, "web": web_url_v(u) })),
                "ignore": ignore,
                "local": { "name": ln, "email": le }, "global": { "name": gn.unwrap_or_default(), "email": ge.unwrap_or_default() }, "description": description,
            }))
        })
        .await
    }

    /// Saves the dialog, as Desktop's onSubmit: only what changed is sent. req: { remoteUrl (set-url on the
    /// primary remote, or add origin when there is none), ignore (the whole .gitignore; '' deletes it),
    /// config: { location: 'global' (drop this repository's user.name / user.email) | 'local', name, email } }.
    /// Every part is tried; the failures come back together. → { ok, error?, added? }
    pub async fn save_settings(&self, repo: &Value, req: &Value) -> Value {
        let r = if truthy(req) { Some(req) } else { None };
        self.with(repo, true, |top| async move {
            let mut errors: Vec<String> = Vec::new();
            let mut added = false;
            if let Some(u) = field(r, "remoteUrl").filter(|v| !v.is_null()) {
                let url = string(u).trim().to_string();
                if url.is_empty() || url.starts_with('-') || url.chars().any(char::is_whitespace) {
                    errors.push("Enter a remote URL.".into());
                } else {
                    let name = self.remote_of(&top).await;
                    let x = match &name {
                        Some(n) => self.run0(&top, &["remote", "set-url", n, &url]).await,
                        None => self.run0(&top, &["remote", "add", "origin", &url]).await,
                    };
                    if x.code != 0 {
                        errors.push(format!("Failed setting the remote URL: {}", err_text(&x, None)));
                    } else {
                        added = name.is_none();
                    }
                }
            }
            if let Some(i) = field(r, "ignore").filter(|v| !v.is_null()) {
                let get = |k: &'static str| {
                    let top = top.clone();
                    async move {
                        let x = self.run0(&top, &["config", "--get", k]).await;
                        if x.code == 0 { Some(x.stdout.trim().to_string()) } else { None }
                    }
                };
                let (a, s) = tokio::join!(get("core.autocrlf"), get("core.safecrlf"));
                if let Err(e) = save_ignore(&top, &string(i), a, s).await {
                    errors.push(format!("Failed saving the .gitignore file: {e}"));
                }
            }
            let c = field(r, "config").filter(|c| truthy(c));
            let location = field(c, "location").and_then(Value::as_str);
            if location == Some("global") {
                for k in ["user.name", "user.email"] {
                    let x = self.run0(&top, &["config", "--local", "--unset-all", k]).await;
                    if x.code != 0 && x.code != 5 {
                        errors.push(err_text(&x, None)); // 5: it was not set
                    }
                }
            } else if location == Some("local") {
                if let Some(bad) = id_error(field(c, "name"), field(c, "email")) {
                    errors.push(bad.into());
                } else {
                    for (k, v) in [("user.name", field(c, "name")), ("user.email", field(c, "email"))] {
                        let Some(v) = v.filter(|v| !v.is_null()) else { continue };
                        let x = self.run0(&top, &["config", "--local", k, string(v).trim()]).await;
                        if x.code != 0 {
                            errors.push(err_text(&x, None));
                        }
                    }
                }
            }
            Ok(if errors.is_empty() { json!({ "ok": true, "added": added }) } else { json!({ "ok": false, "error": errors.join("\n"), "added": added }) })
        })
        .await
    }

    async fn global_get(&self, k: &str) -> String {
        let home = dt_core::dirs::home().to_string_lossy().into_owned();
        let r = self.run0(&home, &["config", "--global", "--get", k]).await;
        if r.code == 0 {
            strip_one_newline(&r.stdout)
        } else {
            String::new()
        }
    }
    /// The global user.name / user.email (Options → Git, and the Configure Git prompt before a first commit).
    pub async fn global_identity(&self) -> Value {
        let (name, email) = tokio::join!(self.global_get("user.name"), self.global_get("user.email"));
        json!({ "ok": true, "name": name, "email": email })
    }

    /// Sets the global user.name / user.email, as Desktop's Configure Git: an empty or unchanged value is left alone.
    pub async fn set_global_identity(&self, req: &Value) -> Value {
        let r = if truthy(req) { Some(req) } else { None };
        if let Some(bad) = id_error(field(r, "name"), field(r, "email")) {
            return fail(bad);
        }
        let (cur_name, cur_email) = tokio::join!(self.global_get("user.name"), self.global_get("user.email"));
        let home = dt_core::dirs::home().to_string_lossy().into_owned();
        for (k, v, old) in [("user.name", field(r, "name"), cur_name), ("user.email", field(r, "email"), cur_email)] {
            let val = str_or(v).trim().to_string();
            if val.is_empty() || val == old {
                continue;
            }
            let x = self.run0(&home, &["config", "--global", k, &val]).await;
            if x.code != 0 {
                return fail(err_text(&x, None));
            }
        }
        spread(json!({ "ok": true }), self.global_identity().await)
    }

    /// Marks a conflicted file resolved (stages it as it is now).
    pub async fn mark_resolved(&self, repo: &Value, list: &Value) -> Value {
        let paths = js::array(Some(list));
        self.with(repo, true, |top| async move {
            let ps = paths.iter().map(|p| self.rel(&top, Some(p))).collect::<Result<Vec<_>, _>>()?;
            let r = self.run(&top, &["add", "--pathspec-from-file=-", "--pathspec-file-nul"], RunOpts::input(ps.join("\0"))).await;
            Ok(if r.code == 0 { json!({ "ok": true }) } else { fail(err_text(&r, None)) })
        })
        .await
    }

    /// Abandons a merge, rebase, cherry-pick or revert in progress.
    pub async fn abort(&self, repo: &Value) -> Value {
        self.with(repo, true, |top| async move {
            let gd = self.git_dir(&top).await;
            let Some(cmd) = op_state(&gd) else {
                // A squash and merge not committed yet: back to HEAD as git merge --abort would (reset --merge).
                if !Path::new(&npath::join(&gd, "SQUASH_MSG")).exists() {
                    return Ok(json!({ "ok": true }));
                }
                let s = self.run0(&top, &["reset", "--merge", "-q"]).await;
                if s.code != 0 {
                    return Ok(fail(err_text(&s, None)));
                }
                let _ = tokio::fs::remove_file(npath::join(&gd, "SQUASH_MSG")).await;
                return Ok(json!({ "ok": true }));
            };
            let r = self.run0(&top, &[cmd, "--abort"]).await;
            if r.code != 0 {
                return Ok(fail(err_text(&r, None)));
            }
            let _ = tokio::fs::remove_dir_all(npath::join(&gd, SQUASH_DIR)).await;
            Ok(json!({ "ok": true }))
        })
        .await
    }

    // ── Branches
    /// Switches branch. A remote branch with no local one gets a local tracking branch.
    /// dirty: true when local changes would be overwritten (the page offers to stash them first).
    /// detach: name is a commit, checked out on no branch (GitHub Desktop's Checkout commit).
    pub async fn checkout(&self, repo: &Value, name: &Value, opts: &Value) -> Value {
        let o = if truthy(opts) { Some(opts) } else { None };
        let remote = truthy_opt(field(o, "remote"));
        let detach = truthy_opt(field(o, "detach"));
        let n = str_or(Some(name)).trim().to_string();
        self.with(repo, true, |top| async move {
            static DIRTY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)would be overwritten|commit your changes or stash").expect("static regex"));
            if n.is_empty() || n.starts_with('-') {
                return Ok(fail("Unknown branch."));
            }
            if detach {
                let Some(full) = self.commit_of(&top, Some(&json!(n))).await else { return Ok(fail("Unknown commit.")) };
                let d = self.run0(&top, &["switch", "--detach", &full]).await;
                if d.code == 0 {
                    return Ok(json!({ "ok": true }));
                }
                return Ok(json!({ "ok": false, "error": err_text(&d, None), "dirty": DIRTY_RE.is_match(&d.stderr) }));
            }
            let r = if remote { self.run0(&top, &["switch", "--track", &n]).await } else { self.run0(&top, &["switch", &n]).await };
            if r.code == 0 {
                return Ok(json!({ "ok": true }));
            }
            let error = err_text(&r, None);
            if remote && error.contains("already exists") {
                let local = n.find('/').map(|i| &n[i + 1..]).unwrap_or(&n);
                let r2 = self.run0(&top, &["switch", local]).await;
                if r2.code == 0 {
                    return Ok(json!({ "ok": true }));
                }
                return Ok(json!({ "ok": false, "error": err_text(&r2, None), "dirty": r2.stderr.contains("would be overwritten") }));
            }
            Ok(json!({ "ok": false, "error": error, "dirty": DIRTY_RE.is_match(&r.stderr) }))
        })
        .await
    }

    pub async fn create_branch(&self, repo: &Value, name: &Value, opts: &Value) -> Value {
        let o = if truthy(opts) { Some(opts) } else { None };
        let from = field(o, "from").filter(|v| truthy(v)).map(string);
        let checkout = field(o, "checkout").map(truthy).unwrap_or(true);
        self.with(repo, true, |top| async move {
            let c = tri!(self.check_ref(&top, Some(name)).await);
            if let Some(s) = &from {
                if s.starts_with('-') || s.chars().any(char::is_whitespace) {
                    return Ok(fail("Unknown start point."));
                }
            }
            let mut args: Vec<&str> = if checkout { vec!["switch", "-c", &c] } else { vec!["branch", &c] };
            if let Some(s) = &from {
                args.push(s);
            }
            let r = self.run0(&top, &args).await;
            Ok(if r.code == 0 { json!({ "ok": true, "name": c }) } else { fail(err_text(&r, None)) })
        })
        .await
    }

    pub async fn rename_branch(&self, repo: &Value, from: &Value, to: &Value) -> Value {
        self.with(repo, true, |top| async move {
            let c = tri!(self.check_ref(&top, Some(to)).await);
            if !truthy(from) || string(from).starts_with('-') {
                return Ok(fail("Unknown branch."));
            }
            let r = self.run0(&top, &["branch", "-m", &string(from), &c]).await;
            Ok(if r.code == 0 { json!({ "ok": true, "name": c }) } else { fail(err_text(&r, None)) })
        })
        .await
    }

    /// unmerged: true when git refused because the branch is not merged (the page asks again to force).
    pub async fn delete_branch(&self, repo: &Value, name: &Value, opts: &Value) -> Value {
        let force = truthy_opt(field(if truthy(opts) { Some(opts) } else { None }, "force"));
        let n = str_or(Some(name));
        self.with(repo, true, |top| async move {
            if n.is_empty() || n.starts_with('-') {
                return Ok(fail("Unknown branch."));
            }
            let r = self.run0(&top, &["branch", if force { "-D" } else { "-d" }, &n]).await;
            if r.code == 0 {
                return Ok(json!({ "ok": true }));
            }
            Ok(json!({ "ok": false, "error": err_text(&r, None), "unmerged": r.stderr.contains("not fully merged") }))
        })
        .await
    }

    /// Merges a branch into the current one. conflict: true when it stopped on conflicts.
    pub async fn merge(&self, repo: &Value, name: &Value) -> Value {
        let n = str_or(Some(name));
        self.with(repo, true, |top| async move {
            if n.is_empty() || n.starts_with('-') {
                return Ok(fail("Unknown branch."));
            }
            let r = self.run0(&top, &["merge", "--no-edit", &n]).await;
            if r.code == 0 {
                return Ok(json!({ "ok": true, "upToDate": r.stdout.to_lowercase().contains("already up to date") }));
            }
            Ok(json!({ "ok": false, "error": err_text(&r, None), "conflict": r.stdout.contains("CONFLICT") }))
        })
        .await
    }

    // ── Branch against branch: GitHub Desktop's compare, merge previews, squash and merge, rebase, update
    // from the default branch, pull request preview and checkout
    /// The full sha a branch (or HEAD, or a remote branch) points at, or None. Names come from the page.
    async fn ref_of(&self, top: &str, name: Option<&Value>) -> Option<String> {
        let n = str_or(name).trim().to_string();
        if n.is_empty() || n.starts_with('-') || n.chars().any(char::is_whitespace) {
            return None;
        }
        let r = self.run0(top, &["rev-parse", "--verify", "-q", &format!("{n}^{{commit}}")]).await;
        if r.code == 0 {
            Some(r.stdout.trim().to_string())
        } else {
            None
        }
    }
    fn count_of<S: AsRef<str>>(&self, top: &str, range: &[S]) -> impl Future<Output = i64> + Send + '_ {
        let mut a = vec!["rev-list".to_string(), "--count".to_string()];
        a.extend(range.iter().map(|s| s.as_ref().to_string()));
        let r = self.run0(top, &a);
        async move {
            let r = r.await;
            if r.code == 0 {
                r.stdout.trim().parse().unwrap_or(0)
            } else {
                0
            }
        }
    }

    /// The repository's default branch, as Desktop finds it: what origin's HEAD points at
    /// (refs/remotes/origin/HEAD), else main or master on the remote, else a local main or master.
    /// → { ok, name, ref (what to merge: origin/main, or the local branch when the remote has none), remote }
    pub async fn default_branch(&self, repo: &Value) -> Value {
        self.with(repo, false, |top| async move { Ok(self.default_of(&top).await) }).await
    }
    async fn default_of(&self, top: &str) -> Value {
        let remote = self.remote_of(top).await;
        let has = |r: String| async move { self.run0(top, &["rev-parse", "--verify", "-q", &format!("{r}^{{commit}}")]).await.code == 0 };
        if let Some(remote) = &remote {
            let pre = format!("refs/remotes/{remote}/");
            let h = self.run0(top, &["symbolic-ref", "-q", &format!("{pre}HEAD")]).await;
            let to = if h.code == 0 { h.stdout.trim().to_string() } else { String::new() };
            if to.starts_with(&pre) && has(to.clone()).await {
                let n = &to[pre.len()..];
                return json!({ "ok": true, "name": n, "ref": format!("{remote}/{n}"), "remote": remote });
            }
            for n in ["main", "master"] {
                if has(format!("{pre}{n}")).await {
                    return json!({ "ok": true, "name": n, "ref": format!("{remote}/{n}"), "remote": remote });
                }
            }
        }
        for n in ["main", "master"] {
            if has(format!("refs/heads/{n}")).await {
                return json!({ "ok": true, "name": n, "ref": n, "remote": null });
            }
        }
        json!({ "ok": true, "name": null, "ref": null, "remote": remote })
    }

    /// Compare to branch (Desktop's History compare): ahead the commits on the current branch that other
    /// lacks, behind the ones other has that it lacks, newest first, limit of each (0: the counts only).
    /// → { ok, branch, aheadCount, behindCount, ahead: [commit], behind: [commit] }
    pub async fn compare(&self, repo: &Value, other: Option<&Value>, opts: &Value) -> Value {
        let limit = field(if truthy(opts) { Some(opts) } else { None }, "limit").cloned().unwrap_or(json!(250));
        self.with(repo, false, |top| async move {
            let Some(o) = self.ref_of(&top, other).await else { return Ok(fail(format!("There is no branch named {}.", js::string_opt(other)))) };
            let Some(head) = self.ref_of(&top, Some(&json!("HEAD"))).await else { return Ok(fail("There are no commits yet.")) };
            let c = self.run0(&top, &["rev-list", "--left-right", "--count", &format!("{o}...{head}")]).await;
            let Some((behind_count, ahead_count)) = (if c.code == 0 { two_counts(&c.stdout) } else { None }) else { return Ok(fail(err_text(&c, None))) };
            let l = js::number(Some(&limit));
            let n = 0f64.max(1000f64.min(if l.is_nan() { 0.0 } else { l }));
            let top_ref = &top;
            let list = |range: String| async move {
                if n == 0.0 {
                    return vec![];
                }
                parse_log(&self.run0(top_ref, &["log".to_string(), format!("--format={LOG_FORMAT}"), format!("--max-count={}", js::num_str(n)), range]).await.stdout)
            };
            let empty = || async { Vec::<Commit>::new() };
            let (ahead, behind) = tokio::join!(
                async { if ahead_count > 0 { list(format!("{o}..{head}")).await } else { empty().await } },
                async { if behind_count > 0 { list(format!("{head}..{o}")).await } else { empty().await } },
            );
            Ok(json!({ "ok": true, "branch": js::string_opt(other), "aheadCount": ahead_count, "behindCount": behind_count, "ahead": ahead, "behind": behind }))
        })
        .await
    }

    /// What merging other into the current branch would do, Desktop's merge preview, from git merge-tree
    /// (the working tree and the index are not touched). kind: 'clean' (commits: how many come in),
    /// 'upToDate', 'conflicts' (files: the conflicted paths) or 'invalid' (no common history).
    pub async fn merge_preview(&self, repo: &Value, other: Option<&Value>) -> Value {
        self.with(repo, false, |top| async move {
            let Some(o) = self.ref_of(&top, other).await else { return Ok(fail(format!("There is no branch named {}.", js::string_opt(other)))) };
            let Some(head) = self.ref_of(&top, Some(&json!("HEAD"))).await else { return Ok(fail("There are no commits yet.")) };
            let none = json!({ "commits": 0, "conflicts": 0, "files": [] });
            if self.run0(&top, &["merge-base", &head, &o]).await.code != 0 {
                return Ok(spread(json!({ "ok": true, "kind": "invalid" }), none));
            }
            let commits = self.count_of(&top, &[format!("{head}..{o}")]).await;
            if commits == 0 {
                return Ok(spread(json!({ "ok": true, "kind": "upToDate" }), none));
            }
            let mt = self.run0(&top, &["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", &head, &o]).await;
            if mt.code == 0 {
                return Ok(spread(spread(json!({ "ok": true, "kind": "clean" }), none), json!({ "commits": commits })));
            }
            if mt.code == 1 {
                let recs: Vec<&str> = mt.stdout.split('\0').collect();
                let end = recs.iter().skip(1).position(|s| s.is_empty()).map(|i| i + 1).unwrap_or(recs.len());
                let mut files: Vec<String> = Vec::new();
                for r in recs.get(1..end).unwrap_or(&[]) {
                    if !r.is_empty() && !files.iter().any(|f| f == r) {
                        files.push(r.to_string());
                    }
                }
                return Ok(json!({ "ok": true, "kind": "conflicts", "commits": commits, "conflicts": files.len(), "files": files }));
            }
            // An older git without merge-tree --write-tree: Desktop also falls back to clean.
            Ok(spread(spread(json!({ "ok": true, "kind": "clean" }), none), json!({ "commits": commits, "unknown": true })))
        })
        .await
    }

    /// Squash and merge into current branch (Desktop's): git merge --squash, the changes staged for one
    /// commit whose message (git's SQUASH_MSG) the page puts in the commit box. Refused on a dirty tree, as
    /// the commit box would take those changes along. → { ok, upToDate, message } | { conflict } | { dirty }
    pub async fn squash_merge(&self, repo: &Value, name: &Value) -> Value {
        let n = str_or(Some(name)).trim().to_string();
        self.with(repo, true, |top| async move {
            if n.is_empty() || n.starts_with('-') {
                return Ok(fail("Unknown branch."));
            }
            let rd = tri!(self.ready(&top, "squash and merge", AllowDirty::No).await);
            if rd.s.detached || rd.s.branch.is_none() {
                return Ok(fail("Check out a branch before merging."));
            }
            if self.ref_of(&top, Some(&json!(n))).await.is_none() {
                return Ok(fail(format!("There is no branch named {n}.")));
            }
            let r = self.run(&top, &["merge", "--squash", &n], RunOpts::env(&[("LC_ALL", "C"), ("LANGUAGE", "C")])).await;
            let msg_file = npath::join(&rd.gd, "SQUASH_MSG");
            let message = std::fs::read(&msg_file).map(|b| strip_comment_lines(&lossy(&b)).trim().to_string()).unwrap_or_default();
            if r.code == 0 {
                if self.run0(&top, &["diff", "--cached", "--quiet"]).await.code == 0 {
                    let _ = tokio::fs::remove_file(&msg_file).await;
                    return Ok(json!({ "ok": true, "upToDate": true }));
                }
                return Ok(json!({ "ok": true, "message": message }));
            }
            Ok(json!({ "ok": false, "error": err_text(&r, None), "conflict": r.stdout.contains("CONFLICT"), "message": message }))
        })
        .await
    }

    /// Rebase current branch (Desktop's): the current branch's own commits replayed on top of base. Refused
    /// on a dirty tree, onto itself, or when there is nothing new on base; rewriting commits already on the
    /// remote needs force: true (the page warns first, then a force push follows). Conflicts leave it in
    /// progress for continue_op / abort. → { ok, sha, undo (HEAD before), branch, base, count, rewrotePushed }
    /// | { pushed } | { conflict } | { dirty } | { upToDate }
    pub async fn rebase(&self, repo: &Value, opts: &Value) -> Value {
        let req = if truthy(opts) { Some(opts) } else { None };
        let base = str_or(field(req, "base")).trim().to_string();
        let force = truthy_opt(field(req, "force"));
        self.with(repo, true, |top| async move {
            if base.is_empty() || base.starts_with('-') {
                return Ok(fail("Choose a branch."));
            }
            let rd = tri!(self.ready(&top, "rebase", AllowDirty::Defer).await);
            let branch = match (&rd.s.branch, rd.s.detached) {
                (Some(b), false) => b.clone(),
                _ => return Ok(fail("Check out a branch before rebasing.")),
            };
            if base == branch {
                return Ok(fail("You are not able to rebase this branch onto itself."));
            }
            let invalid = "Unable to start rebase. Check you have chosen a valid branch.";
            let Some(o) = self.ref_of(&top, Some(&json!(base))).await else { return Ok(fail(invalid)) };
            if self.run0(&top, &["merge-base", "HEAD", &o]).await.code != 0 {
                return Ok(fail(invalid));
            }
            let behind = self.count_of(&top, &[format!("HEAD..{o}")]).await;
            if behind == 0 {
                return Ok(json!({ "ok": false, "upToDate": true, "error": format!("{branch} is already up to date with {base}.") }));
            }
            let ahead = self.count_of(&top, &[format!("{o}..HEAD")]).await;
            let up = self.run0(&top, &["rev-parse", "--verify", "-q", "@{u}"]).await;
            let not = if up.code == 0 { "@{u}" } else { "--remotes" };
            let unpushed = self.count_of(&top, &[format!("{o}..HEAD"), "--not".into(), not.into()]).await;
            let pushed = ahead - unpushed;
            if pushed > 0 && !force {
                return Ok(json!({ "ok": false, "pushed": true, "error": format!("Some of {branch}'s commits are already on the remote. Rebasing rewrites them: pushing afterwards needs a force push.") }));
            }
            if let Some(d) = rd.dirty_error {
                return Ok(d);
            }
            let _ = tokio::fs::remove_dir_all(npath::join(&rd.gd, SQUASH_DIR)).await;
            let r = self.run(&top, &["rebase", &o], RunOpts::env(&[("GIT_EDITOR", ":"), ("LC_ALL", "C"), ("LANGUAGE", "C")]).timeout(NET_MS)).await;
            let done = json!({ "undo": rd.s.oid, "branch": branch, "base": base, "count": ahead, "rewrotePushed": pushed > 0, "upstreamSha": if up.code == 0 { json!(up.stdout.trim()) } else { Value::Null } });
            if r.code == 0 && op_state(&rd.gd).is_none() {
                let h = self.run0(&top, &["rev-parse", "HEAD"]).await;
                return Ok(spread(json!({ "ok": true, "sha": h.stdout.trim() }), done));
            }
            if op_state(&rd.gd) == Some("rebase") {
                return Ok(spread(json!({ "ok": false, "conflict": true, "error": err_text(&r, None) }), done));
            }
            Ok(fail(err_text(&r, None)))
        })
        .await
    }

    /// Preview pull request (Desktop's): what a pull request from the current branch into base would show,
    /// GitHub's three-dot compare: the changes from their merge base to HEAD.
    /// → { ok, base, head, mergeBase, commits, files, added, removed } | { ok, unrelated: true }
    pub async fn pr_preview(&self, repo: &Value, base: Option<&Value>) -> Value {
        self.with(repo, false, |top| async move {
            let Some(o) = self.ref_of(&top, base).await else { return Ok(fail(format!("There is no branch named {}.", js::string_opt(base)))) };
            let Some(head) = self.ref_of(&top, Some(&json!("HEAD"))).await else { return Ok(fail("There are no commits yet.")) };
            let mb = self.run0(&top, &["merge-base", &head, &o]).await;
            if mb.code != 0 {
                return Ok(json!({ "ok": true, "base": js::string_opt(base), "head": head, "mergeBase": null, "unrelated": true, "commits": 0, "files": [], "added": 0, "removed": 0 }));
            }
            let merge_base = mb.stdout.trim().to_string();
            let (commits, ns, num) = tokio::join!(
                self.count_of(&top, &[format!("{merge_base}..{head}")]),
                self.run0(&top, &["diff", "--name-status", "-z", "-M", &merge_base, &head]),
                self.run0(&top, &["diff", "--numstat", "-M", &merge_base, &head]),
            );
            if ns.code != 0 {
                return Ok(fail(err_text(&ns, None)));
            }
            let (added, removed) = sum_numstat(&num.stdout);
            Ok(json!({ "ok": true, "base": js::string_opt(base), "head": head, "mergeBase": merge_base, "commits": commits, "files": parse_name_status(&ns.stdout), "added": added, "removed": removed }))
        })
        .await
    }

    /// Checks out a pull request's branch (Desktop's checkoutPullRequest; pr_fetch_spec says what is fetched).
    /// A branch that is already here is switched to; pr/<n> is fast-forwarded to the fork's latest commits
    /// when it can be. dirty: true when local changes are in the way (the page offers to stash them).
    /// pr: { number, headRef, fork }. → { ok, branch }
    pub async fn checkout_pr(&self, repo: &Value, pr: &Value) -> Value {
        self.with(repo, true, |top| async move {
            let Some(remote) = self.remote_of(&top).await else { return Ok(fail("This repository has no remote.")) };
            let empty = json!({});
            let spec = pr_fetch_spec(if truthy(pr) { pr } else { &empty }, &remote);
            if let Some(e) = spec.get("error") {
                return Ok(fail(string(e)));
            }
            let s = |k: &str| spec[k].as_str().unwrap_or("").to_string();
            let (refspec, branch, start, track) = (s("refspec"), s("branch"), s("start"), spec["track"] == json!(true));
            let f = self.run(&top, &["fetch", &remote, &refspec], RunOpts { timeout: Some(NET_MS), key: Some(top.to_lowercase()), ..Default::default() }).await;
            if f.code != 0 {
                return Ok(fail(err_text(&f, None)));
            }
            let fetched = if track { None } else { Some(self.run0(&top, &["rev-parse", "--verify", "-q", "FETCH_HEAD^{commit}"]).await.stdout.trim().to_string()) };
            let local = self.run0(&top, &["rev-parse", "--verify", "-q", &format!("refs/heads/{branch}")]).await.code == 0;
            let r = if local {
                self.run0(&top, &["switch", &branch]).await
            } else if track {
                self.run0(&top, &["switch", "-c", &branch, "--track", &start]).await
            } else {
                self.run0(&top, &["switch", "-c", &branch, fetched.as_deref().unwrap_or("")]).await
            };
            if r.code != 0 {
                static DIRTY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)would be overwritten|commit your changes or stash").expect("static regex"));
                return Ok(json!({ "ok": false, "error": err_text(&r, None), "dirty": DIRTY_RE.is_match(&r.stderr) }));
            }
            if let (true, Some(sha)) = (local, fetched.as_deref().filter(|s| !s.is_empty())) {
                self.run0(&top, &["merge", "--ff-only", "-q", sha]).await;
            }
            Ok(json!({ "ok": true, "branch": branch }))
        })
        .await
    }

    // ── Remote
    async fn remote_of(&self, top: &str) -> Option<String> {
        let r = self.run0(top, &["remote"]).await;
        let list: Vec<&str> = r.stdout.split('\n').map(str::trim).filter(|s| !s.is_empty()).collect();
        if list.contains(&"origin") {
            Some("origin".into())
        } else {
            list.first().map(|s| s.to_string())
        }
    }

    pub async fn fetch(&self, repo: &Value, progress: Option<Progress>) -> Value {
        self.with(repo, true, |top| async move {
            if self.remote_of(&top).await.is_none() {
                return Ok(fail("This repository has no remote."));
            }
            let r = self.run_net(&top, &["fetch", "--all", "--prune", "--progress"], RunOpts { timeout: Some(NET_MS), on_progress: progress, key: Some(top.to_lowercase()), ..Default::default() }).await;
            Ok(if r.code == 0 { json!({ "ok": true }) } else { fail(err_text(&r, None)) })
        })
        .await
    }

    fn many_start(&self) -> Arc<Many> {
        let run = Arc::new(Many::default());
        lock(&self.many).push(run.clone());
        run
    }
    fn many_end(&self, run: &Arc<Many>) {
        lock(&self.many).retain(|r| !Arc::ptr_eq(r, run));
    }

    /// Fetches every repository in paths, four at a time, for "Fetch origin" fetching all known repositories.
    /// exclude: the repository the page fetches itself. Folders that are gone, are not repositories or have
    /// no remote are skipped. → { ok, fetched: [repo], failed: [{ repo, error }], canceled }
    pub async fn fetch_many(&self, paths: &Value, opts: &Value) -> Value {
        let exclude = field(if truthy(opts) { Some(opts) } else { None }, "exclude").filter(|v| truthy(v)).cloned();
        let run = self.many_start();
        let skip = match &exclude {
            Some(e) => self.top_of(&str_or(Some(e))).await.ok(),
            None => None,
        };
        let list: Vec<&Value> = js::array(Some(paths)).iter().filter(|p| truthy(p)).collect();
        let tops = join_all(list.iter().map(|p| self.top_of(&str_or(Some(p))))).await;
        let mut seen: Vec<(String, String)> = Vec::new();
        for t in tops.into_iter().flatten() {
            if skip.as_ref().map(|s| s.to_lowercase() == t.to_lowercase()).unwrap_or(false) {
                continue;
            }
            let k = t.to_lowercase();
            match seen.iter_mut().find(|x| x.0 == k) {
                Some(x) => x.1 = t,
                None => seen.push((k, t)),
            }
        }
        let mut todo = VecDeque::new();
        for (_, repo) in seen {
            if self.remote_of(&repo).await.is_some() {
                todo.push_back(repo);
            }
        }
        let todo = Mutex::new(todo);
        let fetched = Mutex::new(Vec::<String>::new());
        let failed = Mutex::new(Vec::<Value>::new());
        let worker = || async {
            loop {
                if run.canceled.load(Ordering::SeqCst) {
                    break;
                }
                let Some(repo) = lock(&todo).pop_front() else { break };
                lock(&run.keys).insert(repo.to_lowercase());
                let r = self.fetch(&json!(repo), None).await;
                lock(&run.keys).remove(&repo.to_lowercase());
                if r["ok"] == json!(true) {
                    lock(&fetched).push(repo);
                } else if r["error"] != json!("Canceled.") {
                    lock(&failed).push(json!({ "repo": repo, "error": r["error"] }));
                }
            }
        };
        tokio::join!(worker(), worker(), worker(), worker());
        self.many_end(&run);
        let fetched = std::mem::take(&mut *lock(&fetched));
        let failed = std::mem::take(&mut *lock(&failed));
        json!({ "ok": true, "fetched": fetched, "failed": failed, "canceled": run.canceled.load(Ordering::SeqCst) })
    }

    /// Fast-forwards every repository in paths to its upstream, four at a time, for "Pull all repositories".
    /// Never merges or rebases: a repository that is dirty, detached, mid-merge, has no upstream, is up to
    /// date or has diverged is skipped with the reason.
    /// → { ok, pulled: [{ repo, commits }], skipped: [{ repo, reason }], failed: [{ repo, error }], canceled }
    pub async fn pull_many(&self, paths: &Value, opts: &Value) -> Value {
        let exclude = field(if truthy(opts) { Some(opts) } else { None }, "exclude").filter(|v| truthy(v)).cloned();
        let run = self.many_start();
        let pulled = Mutex::new(Vec::<Value>::new());
        let skipped = Mutex::new(Vec::<(String, String)>::new());
        let failed = Mutex::new(Vec::<Value>::new());
        let first = |r: &RunResult| err_text(r, None).split('\n').next().unwrap_or("").to_string();
        let skip = match &exclude {
            Some(e) => self.top_of(&str_or(Some(e))).await.ok(),
            None => None,
        };
        let same = |a: &str, b: &str| a.to_lowercase() == b.to_lowercase();
        let list: Vec<&Value> = js::array(Some(paths)).iter().filter(|p| truthy(p)).collect();
        let tops = join_all(list.iter().map(|p| self.top_of(&str_or(Some(p))))).await;
        let mut todo: VecDeque<String> = VecDeque::new();
        for (i, t) in tops.into_iter().enumerate() {
            match t {
                Err(t) => {
                    let err = t["error"].as_str().unwrap_or("").to_string();
                    let shown = string(list[i]);
                    if t.get("notRepo") == Some(&json!(true)) || err.contains("does not exist") || err.contains("not a folder") {
                        let mut s = lock(&skipped);
                        if !s.iter().any(|x| same(&x.0, &shown)) {
                            s.push((shown, "not a repository".into()));
                        }
                    } else {
                        lock(&failed).push(json!({ "repo": shown, "error": err }));
                    }
                }
                Ok(t) => {
                    if !(skip.as_ref().map(|s| same(s, &t)).unwrap_or(false)) && !todo.iter().any(|r| same(r, &t)) {
                        todo.push_back(t);
                    }
                }
            }
        }
        enum One {
            Error(String),
            Reason(String),
            Canceled,
            Commits(i64),
        }
        let one = |repo: String| {
            let run = run.clone();
            async move {
                let st = self.run0(&repo, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no"]).await;
                if st.code != 0 {
                    return One::Error(first(&st));
                }
                let s = parse_status_v2(&st.stdout);
                if s.detached {
                    return One::Reason("detached HEAD".into());
                }
                if let Some(state) = op_state(&self.git_dir(&repo).await) {
                    return One::Reason(format!("{state} in progress"));
                }
                if s.upstream.is_none() {
                    return One::Reason("no upstream".into());
                }
                if !s.files.is_empty() {
                    return One::Reason("uncommitted changes".into());
                }
                lock(&run.keys).insert(repo.to_lowercase());
                let f = self.run_net(&repo, &["fetch", "--all", "--prune", "--quiet"], RunOpts { timeout: Some(NET_MS), key: Some(repo.to_lowercase()), ..Default::default() }).await;
                lock(&run.keys).remove(&repo.to_lowercase());
                if f.canceled || run.canceled.load(Ordering::SeqCst) {
                    return One::Canceled;
                }
                if f.code != 0 {
                    return One::Error(first(&f));
                }
                let ab = self.run0(&repo, &["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]).await;
                let Some((behind, ahead)) = (if ab.code == 0 { two_counts(&ab.stdout) } else { None }) else {
                    return One::Error(if ab.code == 0 { "Could not count commits behind the upstream.".into() } else { first(&ab) });
                };
                if behind == 0 {
                    return One::Reason("up to date".into());
                }
                if ahead != 0 {
                    return One::Reason("diverged".into());
                }
                let mg = self.run0(&repo, &["merge", "--ff-only", "--quiet", "@{u}"]).await;
                if mg.code != 0 {
                    return One::Error(first(&mg));
                }
                One::Commits(behind)
            }
        };
        let todo = Mutex::new(todo);
        let worker = || async {
            loop {
                if run.canceled.load(Ordering::SeqCst) {
                    break;
                }
                let Some(repo) = lock(&todo).pop_front() else { break };
                match self.queue(&repo, one(repo.clone())).await {
                    One::Canceled => continue,
                    One::Error(e) => lock(&failed).push(json!({ "repo": repo, "error": e })),
                    One::Reason(r) => lock(&skipped).push((repo, r)),
                    One::Commits(n) => lock(&pulled).push(json!({ "repo": repo, "commits": n })),
                }
            }
        };
        tokio::join!(worker(), worker(), worker(), worker());
        self.many_end(&run);
        let skipped: Vec<Value> = std::mem::take(&mut *lock(&skipped)).into_iter().map(|(repo, reason)| json!({ "repo": repo, "reason": reason })).collect();
        let pulled = std::mem::take(&mut *lock(&pulled));
        let failed = std::mem::take(&mut *lock(&failed));
        json!({ "ok": true, "pulled": pulled, "skipped": skipped, "failed": failed, "canceled": run.canceled.load(Ordering::SeqCst) })
    }

    /// Stops every fetchMany and pullMany: the running fetches are killed and the queued ones never start.
    pub fn cancel_many(&self) -> Value {
        let many: Vec<Arc<Many>> = lock(&self.many).clone();
        for run in many {
            run.canceled.store(true, Ordering::SeqCst);
            let keys: Vec<String> = lock(&run.keys).iter().cloned().collect();
            for k in keys {
                if let Some(c) = lock(&self.running).get(&k).cloned() {
                    c.cancel();
                }
            }
        }
        json!({ "ok": true })
    }

    /// Pull merges unless the user's own git config says rebase (GitHub Desktop's default too).
    pub async fn pull(&self, repo: &Value, progress: Option<Progress>) -> Value {
        self.with(repo, true, |top| async move {
            let cfg = self.run0(&top, &["config", "--get", "pull.rebase"]).await;
            let mut args = vec!["pull", "--progress"];
            if cfg.stdout.trim().is_empty() {
                args.push("--no-rebase");
            }
            // English output, so the CONFLICT check holds whatever language git is installed in.
            let o = RunOpts { timeout: Some(NET_MS), on_progress: progress, key: Some(top.to_lowercase()), ..RunOpts::env(&[("LC_ALL", "C"), ("LANGUAGE", "C")]) };
            let r = self.run_net(&top, &args, o).await;
            if r.code == 0 {
                return Ok(json!({ "ok": true }));
            }
            let conflict = r.stdout.contains("CONFLICT") || op_state(&self.git_dir(&top).await).is_some();
            Ok(json!({ "ok": false, "error": err_text(&r, None), "conflict": conflict }))
        })
        .await
    }

    /// Push; a branch with no upstream is published (push -u <remote> <branch>).
    /// tags: tag names to push along (GitHub Desktop's tagsToPush: the tags made here and not pushed yet).
    /// force: a force push, only ever with an explicit lease — lease is the sha the upstream branch had when
    /// the history was rewritten here, so the push fails if anyone pushed since (a bare --force-with-lease
    /// would compare with the remote-tracking ref, which every Fetch moves to whatever is there now).
    pub async fn push(&self, repo: &Value, opts: PushOpts, progress: Option<Progress>) -> Value {
        self.with(repo, true, |top| async move {
            let st = parse_status_v2(&self.run0(&top, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no"]).await.stdout);
            let branch = match (&st.branch, st.detached) {
                (Some(b), false) => b.clone(),
                _ => return Ok(fail("Check out a branch before pushing.")),
            };
            if st.oid.is_none() {
                return Ok(fail("Make a commit before pushing."));
            }
            let mut tag_list: Vec<String> = Vec::new();
            for t in &opts.tags {
                let ok = self.run0(&top, &["check-ref-format", &format!("refs/tags/{t}")]).await;
                if ok.code == 0 && !t.starts_with('-') {
                    tag_list.push(t.clone());
                }
            }
            let mut args: Vec<String> = vec!["push".into(), "--progress".into()];
            if st.upstream.is_none() {
                let Some(remote) = self.remote_of(&top).await else { return Ok(fail("This repository has no remote. Add one with: git remote add origin <url>")) };
                args.extend(["--set-upstream".to_string(), remote, branch.clone()]);
                args.extend(tag_list.iter().map(|t| format!("refs/tags/{t}")));
            } else {
                let lease = opts.lease.clone().unwrap_or_default();
                if opts.force && !SHA40_RE.is_match(&lease) {
                    return Ok(fail("A force push needs the commit the remote branch was at. Fetch, then try again."));
                }
                let (rm, mg) = if opts.force || !tag_list.is_empty() {
                    let (a, b) = tokio::join!(
                        self.run0(&top, &["config", "--get", &format!("branch.{branch}.remote")]),
                        self.run0(&top, &["config", "--get", &format!("branch.{branch}.merge")]),
                    );
                    (Some(a), Some(b))
                } else {
                    (None, None)
                };
                let merge = mg.as_ref().map(|m| m.stdout.trim().to_string()).filter(|m| !m.is_empty()).unwrap_or_else(|| format!("refs/heads/{branch}"));
                if opts.force {
                    args.push(format!("--force-with-lease={merge}:{}", lease.to_lowercase()));
                }
                if !tag_list.is_empty() {
                    // Naming tags means naming the branch too: its remote and the branch it merges with there.
                    let configured = rm.as_ref().map(|r| r.stdout.trim().to_string()).unwrap_or_default();
                    let remote = if configured.is_empty() { self.remote_of(&top).await.unwrap_or_else(|| "null".into()) } else { configured };
                    args.extend(["--".to_string(), remote, format!("refs/heads/{branch}:{merge}")]);
                    args.extend(tag_list.iter().map(|t| format!("refs/tags/{t}")));
                }
            }
            let r = self.run(&top, &args, RunOpts { timeout: Some(NET_MS), on_progress: progress, key: Some(top.to_lowercase()), ..Default::default() }).await;
            if r.code == 0 {
                return Ok(json!({ "ok": true, "published": st.upstream.is_none(), "tags": tag_list }));
            }
            let error = err_text(&r, None);
            static REJECTED: LazyLock<Regex> = LazyLock::new(|| Regex::new("(?i)rejected|fetch first|non-fast-forward").expect("static regex"));
            Ok(json!({ "ok": false, "rejected": REJECTED.is_match(&error), "error": error }))
        })
        .await
    }

    /// The git half of Publish repository (GitHub Desktop's _publishRepository), once the repository exists on
    /// GitHub: adds origin, pushes the default branch first when another branch is checked out, then the
    /// current branch with its upstream, and sets origin/HEAD from the remote (remote set-head -a). An unborn
    /// or detached HEAD is not pushed. → { ok, pushed: [branch], error? }
    pub async fn publish_to(&self, repo: &Value, url: &Value, progress: Option<Progress>) -> Value {
        let u = str_or(Some(url)).trim().to_string();
        if u.is_empty() || u.starts_with('-') || u.chars().any(char::is_whitespace) {
            return fail("GitHub gave no clone URL.");
        }
        let prep = self
            .with(repo, true, |top| {
                let u = u.clone();
                async move {
                    if self.remote_of(&top).await.is_some() {
                        return Ok(fail("This repository already has a remote."));
                    }
                    let add = self.run0(&top, &["remote", "add", "origin", &u]).await;
                    if add.code != 0 {
                        return Ok(fail(err_text(&add, None)));
                    }
                    let st = parse_status_v2(&self.run0(&top, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no"]).await.stdout);
                    let valid = st.oid.is_some() && st.branch.is_some() && !st.detached;
                    let init = self.run0(&top, &["config", "--global", "--get", "init.defaultBranch"]).await; // Desktop reads the global one only
                    let def = { let d = init.stdout.trim(); if d.is_empty() { "main".to_string() } else { d.to_string() } };
                    let other = valid && Some(&def) != st.branch.as_ref() && self.run0(&top, &["rev-parse", "--verify", "-q", &format!("refs/heads/{def}")]).await.code == 0;
                    Ok(json!({ "ok": true, "top": top, "branch": if valid { json!(st.branch) } else { Value::Null }, "def": if other { json!(def) } else { Value::Null } }))
                }
            })
            .await;
        if prep["ok"] != json!(true) {
            return prep;
        }
        let top = prep["top"].as_str().unwrap_or("").to_string();
        let mut pushed: Vec<String> = Vec::new();
        if let Some(def) = prep["def"].as_str() {
            let o = RunOpts { timeout: Some(NET_MS), on_progress: progress.clone(), key: Some(top.to_lowercase()), ..Default::default() };
            let d = self.queue(&top, self.run(&top, &["push", "--progress", "--set-upstream", "origin", &format!("refs/heads/{def}:refs/heads/{def}")], o)).await;
            if d.code != 0 {
                return json!({ "ok": false, "error": err_text(&d, None), "pushed": pushed });
            }
            pushed.push(def.to_string());
        }
        if let Some(branch) = prep["branch"].as_str() {
            let p = self.push(&json!(top), PushOpts::default(), progress).await;
            if p["ok"] != json!(true) {
                return json!({ "ok": false, "error": p["error"], "pushed": pushed });
            }
            pushed.push(branch.to_string());
        }
        if !pushed.is_empty() {
            self.queue(&top, self.run(&top, &["remote", "set-head", "origin", "-a"], RunOpts::default().timeout(NET_MS))).await;
        }
        json!({ "ok": true, "pushed": pushed })
    }

    /// Stops the fetch / pull / push / clone running for that repository.
    pub fn cancel(&self, repo: &Value) -> Value {
        let s = str_or(Some(repo));
        let c = {
            let running = lock(&self.running);
            running.get(&s.to_lowercase()).or_else(|| running.get(&npath::resolve(&s).to_lowercase())).cloned()
        };
        match c {
            None => fail("Nothing is running."),
            Some(c) => {
                c.cancel();
                json!({ "ok": true })
            }
        }
    }

    /// Clones into parent\name (name defaults to the repository's name in the URL).
    pub async fn clone(&self, url: Option<&Value>, parent: Option<&Value>, name: Option<&Value>, progress: Option<Progress>) -> Value {
        let u = str_or(url).trim().to_string();
        if u.is_empty() || u.starts_with('-') || u.chars().any(char::is_whitespace) {
            return fail("Enter a repository URL.");
        }
        let Ok(dir) = npath::realpath(&npath::resolve(&str_or(parent))) else { return fail("Choose a folder to clone into.") };
        let trimmed = u.trim_end_matches(['\\', '/']);
        let trimmed = trimmed.strip_suffix(".git").unwrap_or(trimmed);
        let guess = trimmed.rsplit(['\\', '/', ':']).next().unwrap_or("").to_string();
        let n = if truthy_opt(name) { str_or(name) } else { guess }.trim().to_string();
        if n.is_empty() || n.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|']) || n == "." || n == ".." {
            return fail("Enter a folder name.");
        }
        let dest = npath::join(&dir, &n);
        if Path::new(&dest).exists() {
            match std::fs::read_dir(&dest) {
                Ok(mut d) => {
                    if d.next().is_some() {
                        return fail(format!("{dest} already exists and is not empty."));
                    }
                }
                Err(e) => return fail(e.to_string()),
            }
        }
        let r = self.run(&dir, &["clone", "--progress", "--", &u, &dest], RunOpts { timeout: Some(NET_MS), on_progress: progress, key: Some(dest.to_lowercase()), ..Default::default() }).await;
        if r.code == 0 {
            json!({ "ok": true, "repo": dest })
        } else {
            // git removes a failed clone itself, but not one that was stopped (the time limit, Cancel). The
            // folder was empty or missing before, so what is in it is the partial clone; left there, it would
            // refuse the next try. git's helpers can hold its files for a moment after git is gone.
            if r.timed_out || r.canceled {
                for _ in 0..15 {
                    if !Path::new(&dest).exists() || tokio::fs::remove_dir_all(&dest).await.is_ok() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(200)).await;
                }
            }
            fail(err_text(&r, None))
        }
    }

    /// git init in a folder that is not already a repository's top level.
    pub async fn init(&self, dir: &Value) -> Value {
        let Ok(d) = npath::realpath(&npath::resolve(&str_or(Some(dir)))) else { return fail("That folder does not exist.") };
        if let Ok(t) = self.top_of(&d).await {
            if t.to_lowercase() == d.to_lowercase() {
                return json!({ "ok": true, "repo": t, "existed": true });
            }
        }
        let r = self.run0(&d, &["init"]).await;
        if r.code == 0 {
            json!({ "ok": true, "repo": d })
        } else {
            fail(err_text(&r, None))
        }
    }

    // ── Stash
    /// → { ok, sha }: sha names the new stash (none: there was nothing to stash, so no sha). Pop and drop
    /// take that sha, never a stash@{N}, which shifts whenever another stash is pushed on top.
    pub async fn stash(&self, repo: &Value, message: &Value) -> Value {
        let message = if truthy(message) { Some(js::take_chars(&string(message), 200)) } else { None };
        self.with(repo, true, |top| async move {
            let mut args = vec!["stash", "push", "--include-untracked"];
            if let Some(m) = &message {
                args.extend(["-m", m.as_str()]);
            }
            let before = self.run0(&top, &["rev-parse", "--verify", "-q", "refs/stash"]).await.stdout.trim().to_string();
            let r = self.run0(&top, &args).await;
            if r.code != 0 {
                return Ok(fail(err_text(&r, None)));
            }
            let after = self.run0(&top, &["rev-parse", "--verify", "-q", "refs/stash"]).await.stdout.trim().to_string();
            if after.is_empty() || after == before {
                return Ok(json!({ "ok": true, "none": true }));
            }
            Ok(json!({ "ok": true, "none": false, "sha": after }))
        })
        .await
    }

    /// The stash@{N} that sha is now (git's pop and drop refuse a bare sha: "not a stash reference"), or
    /// None when no stash has that sha any more. Run inside the repository lock.
    async fn stash_index(&self, top: &str, sha: &Value) -> Option<String> {
        let sha = str_or(Some(sha));
        if !SHA40_RE.is_match(&sha) {
            return None;
        }
        let r = self.run0(top, &["stash", "list", "--format=%H"]).await;
        if r.code != 0 {
            return None;
        }
        let i = words(&r.stdout).iter().position(|h| h.to_lowercase() == sha.to_lowercase())?;
        Some(format!("stash@{{{i}}}"))
    }

    pub async fn stash_pop(&self, repo: &Value, sha: &Value) -> Value {
        self.with(repo, true, |top| async move {
            let Some(rf) = self.stash_index(&top, sha).await else { return Ok(fail("That stash no longer exists.")) };
            let r = self.run0(&top, &["stash", "pop", &rf]).await;
            if r.code == 0 {
                return Ok(json!({ "ok": true }));
            }
            Ok(json!({ "ok": false, "error": err_text(&r, None), "conflict": r.stdout.contains("CONFLICT") }))
        })
        .await
    }

    pub async fn stash_drop(&self, repo: &Value, sha: &Value) -> Value {
        self.with(repo, true, |top| async move {
            let Some(rf) = self.stash_index(&top, sha).await else { return Ok(fail("That stash no longer exists.")) };
            let r = self.run0(&top, &["stash", "drop", &rf]).await;
            Ok(if r.code == 0 { json!({ "ok": true }) } else { fail(err_text(&r, None)) })
        })
        .await
    }

    /// Combines the stashes with these shas (two or more) into one named message, on the newest one's base
    /// commit; the others stay. Built from git's objects alone, so the working tree and the index are not
    /// touched. The new stash is stored before the old ones are dropped: a failure on the way leaves one
    /// stash too many, never one too few.
    /// → { ok, sha } | { ok, sha, error } (an old one could not be dropped) | { ok: false, conflict, files }
    /// when they change the same lines, with every stash left as it was.
    pub async fn stash_combine(&self, repo: &Value, shas: &Value, message: &Value) -> Value {
        let want: Vec<String> = shas.as_array().map(|a| a.iter().map(|x| str_or(Some(x)).to_lowercase()).collect()).unwrap_or_default();
        let name = js::take_chars(str_or(Some(message)).split_whitespace().collect::<Vec<_>>().join(" ").as_str(), 200);
        self.with(repo, true, |top| async move {
            if name.is_empty() {
                return Ok(fail("Enter a name for the stash."));
            }
            let l = self.run0(&top, &["stash", "list", "--format=%H"]).await;
            let picked: Vec<String> = words(&l.stdout).iter().map(|h| h.to_lowercase()).filter(|h| want.contains(h)).collect(); // newest first
            if want.iter().any(|h| !picked.contains(h)) {
                return Ok(fail("That stash no longer exists."));
            }
            if picked.len() < 2 {
                return Ok(fail("Pick at least two stashes."));
            }
            let index = npath::join(&self.git_dir(&top).await, &format!("dt-index-{}-{}", std::process::id(), now_ms()));
            let made = Box::pin(self.stash_combined(&top, &picked, &name, &index)).await;
            let _ = tokio::fs::remove_file(&index).await;
            let _ = tokio::fs::remove_file(format!("{index}.lock")).await;
            let sha = match made {
                Ok(s) => s,
                Err(e) => return Ok(e),
            };
            let st = self.run0(&top, &["stash", "store", "-m", &self.subject_of(&top, &sha).await, &sha]).await;
            if st.code != 0 || self.stash_index(&top, &json!(sha)).await.is_none() {
                return Ok(fail(err_text(&st, Some("The combined stash could not be saved."))));
            }
            for old in &picked {
                let Some(rf) = self.stash_index(&top, &json!(old)).await else { continue };
                let r = self.run0(&top, &["stash", "drop", &rf]).await;
                if r.code != 0 {
                    return Ok(json!({ "ok": true, "sha": sha, "error": format!("The stashes were combined, but an old one could not be removed: {}", err_text(&r, None)) }));
                }
            }
            Ok(json!({ "ok": true, "sha": sha }))
        })
        .await
    }
    async fn subject_of(&self, top: &str, sha: &str) -> String {
        self.run0(top, &["log", "-1", "--format=%s", sha]).await.stdout.trim().to_string()
    }
    /// The combined stash's commit, in the shape git stash makes: parents are the base commit, the index and,
    /// when a stash has them, the untracked files. picked: shas, newest first.
    async fn stash_combined(&self, top: &str, picked: &[String], name: &str, index: &str) -> Result<String, Value> {
        let clash = |files: Vec<String>| json!({ "ok": false, "conflict": true, "files": files, "error": format!("These stashes change the same part of {}, so they cannot be combined. Nothing was changed.", files.join(", ")) });
        let out = |r: RunResult| if r.code == 0 { Ok(r.stdout.trim().to_string()) } else { Err(fail(err_text(&r, None))) };
        let raw = |r: RunResult| if r.code == 0 { Ok(r.stdout) } else { Err(fail(err_text(&r, None))) };
        let newest = &picked[0];
        let base = out(self.run0(top, &["rev-parse", "--verify", "-q", &format!("{newest}^1")]).await)?;
        // The stashed files (side "") and what was staged (side "^2") are each merged, stash by stash.
        let mut trees: Vec<String> = Vec::new();
        for side in ["", "^2"] {
            let mut acc = format!("{newest}{side}");
            for s in &picked[1..] {
                let mt = self.run0(top, &["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", &format!("--merge-base={s}^1"), &acc, &format!("{s}{side}")]).await;
                let recs: Vec<&str> = mt.stdout.split('\0').collect();
                if mt.code == 1 && recs.len() > 1 {
                    let mut files: Vec<String> = recs[1..].iter().filter(|r| !r.is_empty()).map(|r| r.to_string()).collect();
                    files.dedup();
                    return Err(clash(files));
                }
                if mt.code != 0 {
                    return Err(fail(err_text(&mt, Some("Combining stashes needs a newer Git (2.45 or later)."))));
                }
                acc = recs[0].trim().to_string();
            }
            trees.push(acc);
        }
        // Untracked files: every stash's together. The same path twice must hold the same content, and none
        // may sit where a stashed tracked file (or its folder) is, or git could not restore the stash.
        let mut un: std::collections::BTreeMap<String, String> = Default::default();
        let mut bad: Vec<String> = Vec::new();
        for s in picked {
            if self.run0(top, &["rev-parse", "--verify", "-q", &format!("{s}^3")]).await.code != 0 {
                continue;
            }
            for rec in raw(self.run0(top, &["ls-tree", "-r", "-z", &format!("{s}^3")]).await)?.split('\0') {
                let Some((meta, path)) = rec.split_once('\t') else { continue };
                if un.insert(path.to_string(), meta.to_string()).is_some_and(|m| m != meta) {
                    bad.push(path.to_string());
                }
            }
        }
        if !un.is_empty() {
            let tracked = raw(self.run0(top, &["ls-tree", "-r", "-z", "--name-only", &trees[0]]).await)?;
            let tracked: HashSet<&str> = tracked.split('\0').filter(|p| !p.is_empty()).collect();
            let above = |p: &str| p.match_indices('/').map(|(i, _)| p[..i].to_string()).collect::<Vec<_>>();
            bad.extend(un.keys().filter(|p| tracked.contains(p.as_str()) || above(p).iter().any(|d| tracked.contains(d.as_str()) || un.contains_key(d))).cloned());
            bad.extend(tracked.iter().flat_map(|p| above(p)).filter(|d| un.contains_key(d)));
        }
        if !bad.is_empty() {
            bad.sort();
            bad.dedup();
            return Err(clash(bad));
        }
        // "On <branch>: <name>", as git names a stash; the branch is the newest one's.
        static ON_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new("^(?:WIP on|On) (.+?): ").expect("static regex"));
        let subject = self.subject_of(top, newest).await;
        let branch = ON_RE.captures(&subject).map(|m| m[1].to_string()).unwrap_or_else(|| "(no branch)".into());
        let staged = out(self.run0(top, &["commit-tree", &format!("{}^{{tree}}", trees[1]), "-p", &base, "-m", &format!("index on {branch}: {name}")]).await)?;
        let mut args: Vec<String> = ["commit-tree", &trees[0], "-p", &base, "-p", &staged].iter().map(|x| x.to_string()).collect();
        if !un.is_empty() {
            let env = [("GIT_INDEX_FILE", index)];
            let list: String = un.iter().map(|(p, meta)| format!("{meta}\t{p}\0")).collect();
            out(self.run(top, &["update-index", "-z", "--index-info"], RunOpts { input: Some(list.into_bytes()), ..RunOpts::env(&env) }).await)?;
            let tree = out(self.run(top, &["write-tree"], RunOpts::env(&env)).await)?;
            args.extend(["-p".to_string(), out(self.run0(top, &["commit-tree", &tree, "-m", &format!("untracked files on {branch}: {name}")]).await)?]);
        }
        args.extend(["-m".to_string(), format!("On {branch}: {name}")]);
        out(self.run0(top, &args).await)
    }

    // ── History actions
    /// Undo the last commit: its changes stay in the working tree and the message comes back for editing.
    /// Refused once the commit is on a remote.
    pub async fn undo_last_commit(&self, repo: &Value) -> Value {
        self.with(repo, true, |top| async move {
            if !self.head_ok(&top).await {
                return Ok(fail("There is no commit to undo."));
            }
            let on = self.run0(&top, &["branch", "-r", "--contains", "HEAD"]).await;
            if !on.stdout.trim().is_empty() {
                return Ok(fail("That commit is already pushed. Revert it instead."));
            }
            let gd = self.git_dir(&top).await;
            if Path::new(&npath::join(&gd, "MERGE_HEAD")).exists() {
                return Ok(fail("Finish or abort the merge first."));
            }
            let msg = self.run0(&top, &["log", "-1", "--format=%B", "HEAD"]).await;
            let par = self.run0(&top, &["rev-list", "--parents", "-n", "1", "HEAD"]).await;
            let has_parent = par.stdout.split_whitespace().count() > 1;
            let r = if has_parent { self.run0(&top, &["reset", "--soft", "HEAD~1"]).await } else { self.run0(&top, &["update-ref", "-d", "HEAD"]).await };
            if r.code != 0 {
                return Ok(fail(err_text(&r, None)));
            }
            let text = msg.stdout.trim_end();
            let (summary, description) = match text.find('\n') {
                None => (text.to_string(), String::new()),
                Some(nl) => (text[..nl].to_string(), strip_leading_blank(&text[nl + 1..])),
            };
            Ok(json!({ "ok": true, "summary": summary, "description": description }))
        })
        .await
    }

    pub async fn revert(&self, repo: &Value, sha: &Value) -> Value {
        let sha = string(sha);
        self.with(repo, true, |top| async move {
            if !SHA_RE.is_match(&sha) {
                return Ok(fail("Unknown commit."));
            }
            let par = self.run0(&top, &["rev-list", "--parents", "-n", "1", &sha]).await;
            let mut args = vec!["revert", "--no-edit"];
            if par.stdout.split_whitespace().count() > 2 {
                args.extend(["-m", "1"]);
            }
            args.push(&sha);
            let r = self.run0(&top, &args).await;
            if r.code == 0 {
                return Ok(json!({ "ok": true }));
            }
            Ok(json!({ "ok": false, "error": err_text(&r, None), "conflict": r.stdout.contains("CONFLICT") }))
        })
        .await
    }

    /// Reset to commit, GitHub Desktop's mixed reset: the branch moves to sha and everything after it stays
    /// in the working tree as uncommitted changes.
    pub async fn reset_to(&self, repo: &Value, sha: &Value) -> Value {
        self.with(repo, true, |top| async move {
            tri!(self.ready(&top, "reset", AllowDirty::Yes).await);
            let Some(full) = self.commit_of(&top, Some(sha)).await else { return Ok(fail("Unknown commit.")) };
            let up = self.run0(&top, &["rev-parse", "--verify", "-q", "@{u}"]).await;
            let r = self.run0(&top, &["reset", "-q", &full]).await;
            Ok(if r.code == 0 {
                json!({ "ok": true, "sha": full, "upstreamSha": if up.code == 0 { json!(up.stdout.trim()) } else { Value::Null } })
            } else {
                fail(err_text(&r, None))
            })
        })
        .await
    }

    /// A tag on a commit, annotated with an empty message as GitHub Desktop makes them (so a push can
    /// carry it along). → { ok, name }
    pub async fn create_tag(&self, repo: &Value, name: &Value, sha: &Value) -> Value {
        let n = str_or(Some(name)).trim().to_string();
        self.with(repo, true, |top| async move {
            if n.is_empty() {
                return Ok(fail("Enter a tag name."));
            }
            let c = self.run0(&top, &["check-ref-format", &format!("refs/tags/{n}")]).await;
            if c.code != 0 || n.starts_with('-') {
                return Ok(fail(format!("\"{n}\" is not a valid tag name.")));
            }
            let Some(full) = self.commit_of(&top, Some(sha)).await else { return Ok(fail("Unknown commit.")) };
            if self.run0(&top, &["rev-parse", "--verify", "-q", &format!("refs/tags/{n}")]).await.code == 0 {
                return Ok(fail(format!("A tag named {n} already exists.")));
            }
            let r = self.run0(&top, &["tag", "-a", "-m", "", &n, &full]).await;
            Ok(if r.code == 0 { json!({ "ok": true, "name": n }) } else { fail(err_text(&r, None)) })
        })
        .await
    }

    /// Deletes a tag on this computer (a copy already pushed stays on the remote).
    pub async fn delete_tag(&self, repo: &Value, name: &Value) -> Value {
        let n = str_or(Some(name)).trim().to_string();
        self.with(repo, true, |top| async move {
            if n.is_empty() || n.starts_with('-') {
                return Ok(fail("Unknown tag."));
            }
            let r = self.run0(&top, &["tag", "-d", &n]).await;
            Ok(if r.code == 0 { json!({ "ok": true }) } else { fail(err_text(&r, None)) })
        })
        .await
    }

    // ── History rewrites: GitHub Desktop's cherry-pick, squash and reorder
    /// The full sha of a commit the page names, or None.
    async fn commit_of(&self, top: &str, sha: Option<&Value>) -> Option<String> {
        let s = str_or(sha);
        if !SHA_RE.is_match(&s) {
            return None;
        }
        let r = self.run0(top, &["rev-parse", "--verify", "-q", &format!("{s}^{{commit}}")]).await;
        if r.code == 0 {
            Some(r.stdout.trim().to_string())
        } else {
            None
        }
    }

    /// What every history operation checks first, as Desktop does: a commit to work on, nothing in progress,
    /// and (unless allowed) a clean working tree, refused with Desktop's "Unable to <op> when changes are
    /// present on your branch." and dirty: true, so the page can offer to stash the changes and go on.
    /// Defer: changes in the working tree do not fail here but come back as dirty_error, for the caller to
    /// return after its own checks. A rewrite asks about pushed commits first, so the offer to stash comes
    /// last and nothing is stashed before every question has been answered.
    async fn ready(&self, top: &str, op: &str, allow: AllowDirty) -> Result<Ready, Value> {
        let st = self.run0(top, &["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]).await;
        if st.code != 0 {
            return Err(fail(err_text(&st, None)));
        }
        let s = parse_status_v2(&st.stdout);
        let gd = self.git_dir(top).await;
        if let Some(state) = op_state(&gd) {
            return Err(fail(format!("Finish or abort the {state} in progress first.")));
        }
        if s.oid.is_none() {
            return Err(fail("There are no commits yet."));
        }
        let dirty = if s.files.is_empty() {
            None
        } else {
            let files: Vec<&str> = s.files.iter().take(50).map(|f| f.path.as_str()).collect();
            Some(json!({ "ok": false, "dirty": true, "files": files, "error": format!("Unable to {op} when changes are present on your branch.") }))
        };
        if let (Some(d), AllowDirty::No) = (&dirty, allow) {
            return Err(d.clone());
        }
        Ok(Ready { s, gd, dirty_error: if allow == AllowDirty::Defer { dirty } else { None } })
    }

    /// The commits a rewrite of shas replays: from the oldest of them (Desktop's lastRetainedCommitRef is
    /// its parent; None for the first commit, rebased with --root) to HEAD, oldest first. pushed: the ones
    /// already on the upstream (or on any remote when there is none), which only a force push replaces.
    async fn rewrite_range(&self, top: &str, shas: &[Value]) -> Result<Range, Value> {
        let mut full: Vec<String> = Vec::new();
        for x in shas {
            let Some(f) = self.commit_of(top, Some(x)).await else { return Err(fail("Unknown commit.")) };
            if self.run0(top, &["merge-base", "--is-ancestor", &f, "HEAD"]).await.code != 0 {
                return Err(fail(format!("{} is not on the current branch.", &f[..f.len().min(7)])));
            }
            if !full.contains(&f) {
                full.push(f);
            }
        }
        let mut oldest = String::from("null");
        let mut most = -1i64;
        for f in &full {
            let n = self.run0(top, &["rev-list", "--count", &format!("{f}..HEAD")]).await.stdout.trim().parse::<i64>().unwrap_or(0);
            if n > most {
                most = n;
                oldest = f.clone();
            }
        }
        let par = self.run0(top, &["rev-list", "--parents", "-n", "1", &oldest]).await;
        let parents: Vec<String> = words(&par.stdout).into_iter().skip(1).collect();
        if parents.len() > 1 {
            return Err(fail("Merge commits cannot be squashed or reordered."));
        }
        let base = parents.first().cloned();
        let spec = match &base {
            Some(b) => format!("{b}..HEAD"),
            None => "HEAD".into(),
        };
        let lg = self.run0(top, &["log".to_string(), "--reverse".into(), "--topo-order".into(), format!("--format=%H{US}%P{US}%s{RS}"), spec.clone()]).await;
        if lg.code != 0 {
            return Err(fail(err_text(&lg, None)));
        }
        let mut commits = Vec::new();
        let mut merge = false;
        for x in lg.stdout.split(RS) {
            let f: Vec<&str> = x.trim_start().split(US).collect();
            if f.len() < 3 {
                continue;
            }
            if f[1].split(' ').filter(|s| !s.is_empty()).count() > 1 {
                merge = true;
            }
            commits.push(TodoCommit { sha: f[0].into(), summary: f[2].into() });
        }
        if merge {
            return Err(fail("The commits since then include a merge commit: squash and reorder only work on a straight line of commits."));
        }
        let up = self.run0(top, &["rev-parse", "--verify", "-q", "@{u}"]).await;
        let not = if up.code == 0 { "@{u}" } else { "--remotes" };
        let un = self.run0(top, &["rev-list", &spec, "--not", not]).await;
        let unpushed: HashSet<String> = words(&un.stdout).into_iter().collect();
        let pushed = commits.iter().filter(|c| !unpushed.contains(&c.sha)).map(|c| c.sha.clone()).collect();
        Ok(Range { base, commits, pushed, full, upstream: if up.code == 0 { Some(up.stdout.trim().to_string()) } else { None } })
    }

    /// Runs a rebase with a todo list written beforehand, GitHub Desktop's rebaseInteractive: the sequence
    /// editor copies the list over git's own, so nothing opens. message: the squash's message, put in by an
    /// editor script only where git asks for a squash's combined message (a conflicted pick resumed later
    /// keeps its own). The files stay under the git folder until the rebase ends, for continue_op.
    /// → { ok, sha } | { ok: false, conflict, error }
    async fn rebase_with(&self, top: &str, gd: &str, base: Option<&str>, todo: &str, message: Option<&str>) -> Value {
        let dir = npath::join(gd, SQUASH_DIR);
        let _ = tokio::fs::remove_dir_all(&dir).await;
        let written: std::io::Result<()> = async {
            tokio::fs::create_dir_all(&dir).await?;
            tokio::fs::write(npath::join(&dir, "todo"), todo).await?;
            if let Some(m) = message {
                tokio::fs::write(npath::join(&dir, "message"), m).await?;
                let script = format!("#!/bin/sh\nif grep -q '^# This is a combination of' \"$1\"; then cat {} > \"$1\"; fi\nexit 0\n", sh_path(&npath::join(&dir, "message")));
                tokio::fs::write(npath::join(&dir, "editor.sh"), script).await?;
            }
            Ok(())
        }
        .await;
        if let Err(e) = written {
            return fail(e.to_string());
        }
        let seq = format!("cat {} >", sh_path(&npath::join(&dir, "todo")));
        let editor = self.rewrite_editor(gd);
        let o = RunOpts::env(&[("GIT_SEQUENCE_EDITOR", &seq), ("GIT_EDITOR", &editor), ("LC_ALL", "C"), ("LANGUAGE", "C")]).timeout(NET_MS);
        let r = self.run(top, &["rebase", "-i", base.unwrap_or("--root")], o).await;
        if r.code == 0 {
            let _ = tokio::fs::remove_dir_all(&dir).await;
            let h = self.run0(top, &["rev-parse", "HEAD"]).await;
            return json!({ "ok": true, "sha": h.stdout.trim() });
        }
        if op_state(gd) == Some("rebase") {
            return json!({ "ok": false, "conflict": true, "error": err_text(&r, None) });
        }
        let _ = tokio::fs::remove_dir_all(&dir).await;
        fail(err_text(&r, None))
    }
    /// The editor a rewrite runs git with: the squash's message script while one is pending, else none (:).
    fn rewrite_editor(&self, gd: &str) -> String {
        let sh = npath::join(&npath::join(gd, SQUASH_DIR), "editor.sh");
        if Path::new(&sh).exists() {
            format!("sh {}", sh_path(&sh))
        } else {
            ":".into()
        }
    }

    /// Squash: shas folded into onto, with one new message (summary, description, coAuthors as in
    /// commit()). Refused on a dirty tree; commits already pushed need force: true (the page warns first,
    /// as Desktop does). → { ok, sha, undo (HEAD before), branch, count } | { pushed } | { conflict } | { dirty }
    pub async fn squash(&self, repo: &Value, opts: &Value) -> Value {
        let req = if truthy(opts) { Some(opts) } else { None };
        self.with(repo, true, |top| async move {
            let summary = str_or(field(req, "summary")).trim().to_string();
            if summary.is_empty() {
                return Ok(fail("Enter a summary."));
            }
            let co = match co_authors(field(req, "coAuthors")) {
                Ok(c) => c,
                Err(e) => return Ok(fail(e)),
            };
            let desc = str_or(field(req, "description")).trim_end().to_string();
            let message = with_co_authors(&if desc.is_empty() { summary } else { format!("{summary}\n\n{desc}") }, &co);
            let rd = tri!(self.ready(&top, "squash", AllowDirty::Defer).await);
            let branch = match (&rd.s.branch, rd.s.detached) {
                (Some(b), false) => b.clone(),
                _ => return Ok(fail("Check out a branch before squashing.")),
            };
            let Some(onto) = self.commit_of(&top, field(req, "onto")).await else { return Ok(fail("Unknown commit.")) };
            let mut list: Vec<Value> = js::array(field(req, "shas")).to_vec();
            list.push(json!(onto));
            let rng = tri!(self.rewrite_range(&top, &list).await);
            let to_squash: Vec<String> = rng.full.iter().filter(|s| **s != onto).cloned().collect();
            if to_squash.is_empty() {
                return Ok(fail("Choose at least one other commit to squash."));
            }
            if !rng.pushed.is_empty() && !truthy_opt(field(req, "force")) {
                return Ok(json!({ "ok": false, "pushed": true, "error": "Some of these commits are already on the remote. Squashing them rewrites history there: pushing afterwards needs a force push." }));
            }
            if let Some(d) = rd.dirty_error {
                return Ok(d);
            }
            let todo = match squash_todo(&rng.commits, &to_squash, &onto) {
                Ok(t) => t,
                Err(e) => return Ok(fail(e)),
            };
            let r = self.rebase_with(&top, &rd.gd, rng.base.as_deref(), &todo, Some(&message)).await;
            Ok(spread(r, json!({ "undo": rd.s.oid, "branch": branch, "count": to_squash.len() + 1, "rewrotePushed": !rng.pushed.is_empty(), "upstreamSha": rng.upstream })))
        })
        .await
    }

    /// Reorder: shas moved to just before `before` in history (in a newest-first list: right below it);
    /// before null moves them to the top. Same checks as squash. → as squash, or { ok, noop } when
    /// nothing would move.
    pub async fn reorder(&self, repo: &Value, opts: &Value) -> Value {
        let req = if truthy(opts) { Some(opts) } else { None };
        self.with(repo, true, |top| async move {
            let rd = tri!(self.ready(&top, "reorder", AllowDirty::Defer).await);
            let branch = match (&rd.s.branch, rd.s.detached) {
                (Some(b), false) => b.clone(),
                _ => return Ok(fail("Check out a branch before reordering.")),
            };
            let mut list: Vec<Value> = js::array(field(req, "shas")).to_vec();
            if list.is_empty() {
                return Ok(fail("Choose commits to move."));
            }
            let before = if truthy_opt(field(req, "before")) { self.commit_of(&top, field(req, "before")).await } else { None };
            if truthy_opt(field(req, "before")) && before.is_none() {
                return Ok(fail("Unknown commit."));
            }
            if let Some(b) = &before {
                list.push(json!(b));
            }
            let rng = tri!(self.rewrite_range(&top, &list).await);
            let to_move: Vec<String> = rng.full.iter().filter(|s| Some(*s) != before.as_ref()).cloned().collect();
            let todo = match reorder_todo(&rng.commits, &to_move, before.as_deref()) {
                Ok(t) => t,
                Err(e) => return Ok(fail(e)),
            };
            let same = rng.commits.iter().map(|c| format!("pick {} {}", c.sha, c.summary).trim_end().to_string()).collect::<Vec<_>>().join("\n");
            if todo.trim_end() == same {
                return Ok(rd.dirty_error.unwrap_or_else(|| json!({ "ok": true, "noop": true })));
            }
            if !rng.pushed.is_empty() && !truthy_opt(field(req, "force")) {
                return Ok(json!({ "ok": false, "pushed": true, "error": "Some of these commits are already on the remote. Reordering them rewrites history there: pushing afterwards needs a force push." }));
            }
            if let Some(d) = rd.dirty_error {
                return Ok(d);
            }
            let r = self.rebase_with(&top, &rd.gd, rng.base.as_deref(), &todo, None).await;
            Ok(spread(r, json!({ "undo": rd.s.oid, "branch": branch, "count": to_move.len(), "rewrotePushed": !rng.pushed.is_empty(), "upstreamSha": rng.upstream })))
        })
        .await
    }

    /// Cherry-pick: copies shas (oldest first) onto branch. As GitHub Desktop does, it switches to that
    /// branch first and stays there; conflicts stop it there with the cherry-pick in progress (continue_op,
    /// abort). → { ok, sha, from (the branch it came from), to, undo (to's tip before), count } |
    /// { ok: false, conflict, from, to, undo, count } | { dirty }
    pub async fn cherry_pick(&self, repo: &Value, opts: &Value) -> Value {
        let req = if truthy(opts) { Some(opts) } else { None };
        let to = str_or(field(req, "branch")).trim().to_string();
        self.with(repo, true, |top| async move {
            if to.is_empty() || to.starts_with('-') {
                return Ok(fail("Choose a branch."));
            }
            let rd = tri!(self.ready(&top, "cherry-pick", AllowDirty::No).await);
            if rd.s.branch.as_deref() == Some(to.as_str()) {
                return Ok(fail(format!("The commits are on {to} already: choose another branch.")));
            }
            let tip = self.run0(&top, &["rev-parse", "--verify", "-q", &format!("refs/heads/{to}")]).await;
            if tip.code != 0 {
                return Ok(fail(format!("There is no branch named {to}.")));
            }
            let mut shas: Vec<String> = Vec::new();
            for x in js::array(field(req, "shas")) {
                let Some(f) = self.commit_of(&top, Some(x)).await else { return Ok(fail("Unknown commit.")) };
                if !shas.contains(&f) {
                    shas.push(f);
                }
            }
            if shas.is_empty() {
                return Ok(fail("Choose commits to cherry-pick."));
            }
            let from = rd.s.branch.clone();
            let base = json!({ "from": from, "to": to, "undo": tip.stdout.trim(), "count": shas.len() });
            let sw = self.run0(&top, &["switch", &to]).await;
            if sw.code != 0 {
                return Ok(fail(err_text(&sw, None)));
            }
            let mut args = vec!["cherry-pick", "--empty=keep", "-m", "1"];
            args.extend(shas.iter().map(String::as_str));
            let r = self.run(&top, &args, RunOpts::env(&[("GIT_EDITOR", ":")]).timeout(NET_MS)).await;
            if r.code == 0 {
                let h = self.run0(&top, &["rev-parse", "HEAD"]).await;
                return Ok(spread(json!({ "ok": true, "sha": h.stdout.trim() }), base));
            }
            if op_state(&rd.gd) == Some("cherry-pick") {
                return Ok(spread(json!({ "ok": false, "conflict": true, "error": err_text(&r, None) }), base));
            }
            // It never started: back to where it was.
            match &from {
                Some(b) => self.run0(&top, &["switch", b]).await,
                None => self.run0(&top, &["switch", rd.s.oid.as_deref().unwrap_or(""), "--detach"]).await,
            };
            Ok(fail(err_text(&r, None)))
        })
        .await
    }

    /// Goes on with the rebase or cherry-pick (or revert) stopped on conflicts once they are resolved, as
    /// Desktop's continueRebase / continueCherryPick: tracked changes are staged; with nothing left to commit
    /// a rebase skips the commit and a cherry-pick keeps it empty. → { ok, sha, done } | { conflict }
    pub async fn continue_op(&self, repo: &Value) -> Value {
        self.with(repo, true, |top| async move {
            let gd = self.git_dir(&top).await;
            let Some(state) = op_state(&gd) else { return Ok(json!({ "ok": true, "done": true })) };
            if state == "merge" {
                return Ok(fail("Commit to finish the merge."));
            }
            let st = parse_status_v2(&self.run0(&top, &["status", "--porcelain=v2", "-z", "--untracked-files=no"]).await.stdout);
            if st.files.iter().any(|f| f.conflicted) {
                return Ok(fail("Resolve every conflicted file first."));
            }
            let add = self.run0(&top, &["add", "-u"]).await;
            if add.code != 0 {
                return Ok(fail(err_text(&add, None)));
            }
            let nothing = self.run0(&top, &["diff", "--cached", "--quiet"]).await.code == 0;
            let editor = if state == "rebase" { self.rewrite_editor(&gd) } else { ":".into() };
            let env = || RunOpts::env(&[("GIT_EDITOR", &editor), ("LC_ALL", "C"), ("LANGUAGE", "C")]).timeout(NET_MS);
            let r = if state == "rebase" {
                self.run(&top, &["rebase", if nothing { "--skip" } else { "--continue" }], env()).await
            } else {
                let pending = Path::new(&npath::join(&gd, if state == "revert" { "REVERT_HEAD" } else { "CHERRY_PICK_HEAD" })).exists();
                if pending && nothing {
                    let mut r = self.run(&top, &["commit", "--allow-empty", "--no-edit", "--cleanup=strip"], env()).await;
                    if r.code == 0 && op_state(&gd).is_some() {
                        r = self.run(&top, &[state, "--continue"], env()).await;
                    }
                    r
                } else {
                    self.run(&top, &[state, "--continue"], env()).await
                }
            };
            let left = op_state(&gd);
            if left.is_none() {
                let _ = tokio::fs::remove_dir_all(npath::join(&gd, SQUASH_DIR)).await;
            }
            let h = self.run0(&top, &["rev-parse", "HEAD"]).await;
            if r.code == 0 && left.is_none() {
                return Ok(json!({ "ok": true, "done": true, "sha": h.stdout.trim() }));
            }
            if let Some(left) = left {
                return Ok(json!({ "ok": false, "conflict": true, "error": err_text(&r, Some(&format!("The {left} stopped again."))) }));
            }
            Ok(fail(err_text(&r, None)))
        })
        .await
    }

    /// Undo of a squash, reorder or cherry-pick (Desktop's undoMultiCommitOperation): branch goes back to
    /// sha with a hard reset, then to back (the branch a cherry-pick came from). Refused when the working
    /// tree has changes (they would be lost), when another branch is checked out, or when the branch moved
    /// on from head since.
    pub async fn undo_rewrite(&self, repo: &Value, opts: &Value) -> Value {
        let req = if truthy(opts) { Some(opts) } else { None };
        self.with(repo, true, |top| async move {
            let rd = tri!(self.ready(&top, "undo", AllowDirty::Yes).await);
            if !rd.s.files.is_empty() {
                return Ok(fail("Undo would lose the changes in your working tree. Commit or stash them first."));
            }
            let branch = field(req, "branch");
            let same_branch = matches!((branch, &rd.s.branch), (Some(Value::String(b)), Some(cur)) if b == cur);
            if !truthy_opt(branch) || !same_branch {
                let shown = if truthy_opt(branch) { str_or(branch) } else { "that branch".into() };
                return Ok(fail(format!("You are no longer on {shown}: undo is not available.")));
            }
            let head = field(req, "head");
            if truthy_opt(head) && head.and_then(Value::as_str) != rd.s.oid.as_deref() {
                return Ok(fail(format!("{} has changed since: undo is not available.", str_or(branch))));
            }
            let Some(to) = self.commit_of(&top, field(req, "sha")).await else { return Ok(fail("Unknown commit.")) };
            let r = self.run0(&top, &["reset", "--hard", "-q", &to]).await;
            if r.code != 0 {
                return Ok(fail(err_text(&r, None)));
            }
            let back = field(req, "back");
            if truthy_opt(back) && back != branch {
                let b = self.run0(&top, &["switch", &string(back.unwrap_or(&NULL))]).await;
                if b.code != 0 {
                    return Ok(json!({ "ok": true, "error": err_text(&b, None) }));
                }
            }
            Ok(json!({ "ok": true }))
        })
        .await
    }
    // ─────────────────────────────────────────────────────────

    // ───── IPC ────────────────────────────────────────────────────
    /// The page's git:* channels (forwarded by prefix, plus fetch / pull / push / clone, which ipc.rs
    /// routes by hand to stream 'git:progress' { repo, op, line } to the calling window). name is the
    /// channel ('git:info') or the bare method name ('info'); args are the page's arguments as they came.
    /// The group is "safe": a failure answers { ok: false, error } rather than an Err.
    pub async fn call(&self, name: &str, args: &[Value], window: &str) -> CallResult {
        let a = |i: usize| args.get(i).unwrap_or(&NULL);
        let name = name.strip_prefix("git:").unwrap_or(name);
        let progress = |repo: Value, op: &'static str| -> Option<Progress> {
            let emitter = self.emitter.clone();
            let window = window.to_string();
            Some(Arc::new(move |line: Value| emitter.emit_to(&window, "git:progress", json!({ "repo": repo, "op": op, "line": line }))))
        };
        Ok(match name {
            "top" => self.top(a(0)).await,
            "info" => self.info(a(0)).await,
            "aheadBehind" => self.ahead_behind(a(0)).await,
            "diff" => self.diff(a(0), a(1)).await,
            "fileAt" => self.file_at(a(0), a(1)).await,
            "log" => self.log(a(0), a(1)).await,
            "commitFiles" => self.commit_files(a(0), a(1)).await,
            "branches" => self.branches(a(0)).await,
            "stashList" => self.stash_list(a(0)).await,
            "stashFiles" => self.stash_files(a(0), args.get(1)).await,
            "commit" => self.commit(a(0), a(1)).await,
            "discard" => self.discard(a(0), a(1)).await,
            "ignore" => self.ignore(a(0), a(1)).await,
            "markResolved" => self.mark_resolved(a(0), a(1)).await,
            "abort" => self.abort(a(0)).await,
            "checkout" => self.checkout(a(0), a(1), a(2)).await,
            "createBranch" => self.create_branch(a(0), a(1), a(2)).await,
            "renameBranch" => self.rename_branch(a(0), a(1), a(2)).await,
            "deleteBranch" => self.delete_branch(a(0), a(1), a(2)).await,
            "merge" => self.merge(a(0), a(1)).await,
            "stash" => self.stash(a(0), a(1)).await,
            "stashPop" => self.stash_pop(a(0), a(1)).await,
            "stashDrop" => self.stash_drop(a(0), a(1)).await,
            "stashCombine" => self.stash_combine(a(0), a(1), a(2)).await,
            "undo" | "undoLastCommit" => self.undo_last_commit(a(0)).await,
            "revert" => self.revert(a(0), a(1)).await,
            "init" => self.init(a(0)).await,
            "cancel" => self.cancel(a(0)),
            "fetchMany" => self.fetch_many(a(0), a(1)).await,
            "pullMany" => self.pull_many(a(0), a(1)).await,
            "cancelMany" => self.cancel_many(),
            "resetTo" => self.reset_to(a(0), a(1)).await,
            "createTag" => self.create_tag(a(0), a(1), a(2)).await,
            "deleteTag" => self.delete_tag(a(0), a(1)).await,
            "squash" => self.squash(a(0), a(1)).await,
            "reorder" => self.reorder(a(0), a(1)).await,
            "cherryPick" => self.cherry_pick(a(0), a(1)).await,
            "continueOp" => self.continue_op(a(0)).await,
            "undoRewrite" => self.undo_rewrite(a(0), a(1)).await,
            "defaultBranch" => self.default_branch(a(0)).await,
            "compare" => self.compare(a(0), args.get(1), a(2)).await,
            "mergePreview" => self.merge_preview(a(0), args.get(1)).await,
            "squashMerge" => self.squash_merge(a(0), a(1)).await,
            "rebase" => self.rebase(a(0), a(1)).await,
            "prPreview" => self.pr_preview(a(0), args.get(1)).await,
            "checkoutPR" => self.checkout_pr(a(0), a(1)).await,
            "settings" => self.settings(a(0)).await,
            "saveSettings" => self.save_settings(a(0), a(1)).await,
            "globalIdentity" => self.global_identity().await,
            "setGlobalIdentity" => self.set_global_identity(a(0)).await,
            "fetch" => self.fetch(a(0), progress(a(0).clone(), "fetch")).await,
            "pull" => self.pull(a(0), progress(a(0).clone(), "pull")).await,
            "push" => {
                // { tags (strings), force, lease (a string or null) } from the page's options.
                let o = a(1);
                let opts = if truthy(o) {
                    PushOpts {
                        tags: js::array(o.get("tags")).iter().map(string).collect(),
                        force: truthy_opt(o.get("force")),
                        lease: o.get("lease").and_then(Value::as_str).map(str::to_string),
                    }
                } else {
                    PushOpts::default()
                };
                self.push(a(0), opts, progress(a(0).clone(), "push")).await
            }
            "clone" => {
                // { url, parent, name } = {} from the first argument.
                let o = args.first();
                if o.map(Value::is_null).unwrap_or(false) {
                    return Err("Cannot destructure property 'url' of 'object null' as it is null.".into());
                }
                self.clone(field(o, "url"), field(o, "parent"), field(o, "name"), progress(Value::Null, "clone")).await
            }
            _ => return Err(format!("No handler registered for 'git:{name}'")),
        })
    }
}
// ─────────────────────────────────────────────────────────

// ───── Helpers ────────────────────────────────────────────────────
re!(REMOTE_RE, r"^(\S+)\s+(\S+)\s+\(fetch\)$");
/// `git remote -v` → [(name, fetch url)], first-seen order.
fn remote_list(out: &str) -> Vec<(String, String)> {
    let mut list: Vec<(String, String)> = Vec::new();
    for l in out.split('\n') {
        if let Some(m) = REMOTE_RE.captures(l.trim()) {
            match list.iter_mut().find(|x| x.0 == m[1]) {
                Some(x) => x.1 = m[2].to_string(),
                None => list.push((m[1].to_string(), m[2].to_string())),
            }
        }
    }
    list
}
re!(TWO_RE, r"^([0-9]+)\s+([0-9]+)");
/// `rev-list --left-right --count` → (left, right).
fn two_counts(out: &str) -> Option<(i64, i64)> {
    let m = TWO_RE.captures(out.trim())?;
    Some((m[1].parse().unwrap_or(0), m[2].parse().unwrap_or(0)))
}
/// `s.replace(/\r?\n$/, '')`
fn strip_one_newline(s: &str) -> String {
    let s = s.strip_suffix('\n').map(|x| x.strip_suffix('\r').unwrap_or(x)).unwrap_or(s);
    s.to_string()
}
/// `s.replace(/^\s*\n/, '')`: the leading whitespace up to its last newline.
fn strip_leading_blank(s: &str) -> String {
    let ws_end = s.char_indices().find(|(_, c)| !c.is_whitespace()).map(|(i, _)| i).unwrap_or(s.len());
    match s[..ws_end].rfind('\n') {
        Some(i) => s[i + 1..].to_string(),
        None => s.to_string(),
    }
}
/// fs.mkdtemp(prefix): prefix plus six random characters, created.
fn mkdtemp(prefix: &str) -> Result<String, String> {
    for _ in 0..100 {
        let p = format!("{prefix}{}", rand36(6));
        match std::fs::create_dir(&p) {
            Ok(()) => return Ok(p),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    }
    Err(format!("Could not create a folder under {prefix}"))
}
// ─────────────────────────────────────────────────────────
