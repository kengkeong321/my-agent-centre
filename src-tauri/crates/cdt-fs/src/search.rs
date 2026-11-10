//! Port of main/search.js. Search: the engine behind the Search side view (Ctrl+Shift+F). Finds a
//! query in every text file under a root folder and replaces matches on disk. One instance per window
//! ([`SearchHub`], main.js searchFor), so a new search from a window cancels that window's previous
//! one without touching another window's.
//!
//! The file list: inside a git repository, `git ls-files --cached --others --exclude-standard` (what
//! .gitignore leaves); elsewhere a walk that skips the Explorer's excluded names and the usual build
//! and dependency folders. Files are read with the Explorer's rules: too large, a NUL in the first
//! 8 KB, or not UTF-8 means not searched.
use crate::explorer::{decode_text, Explorer};
use crate::node::{self, field, truthy};
use crate::GitPort;
use cdt_logic::search_query::{self as sq, GlobMatcher};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

/// Over every file: past this the answer says limitHit.
pub const MAX_MATCHES: usize = 20000;
pub const MAX_PER_FILE: usize = 1000;
/// Files between breaks, so the process keeps serving other windows.
const YIELD_EVERY: usize = 40;
/// Files read at once.
const PARALLEL: usize = 8;
/// Characters of old text kept to undo a replace; past this, no undo.
pub const UNDO_CAP: usize = 64 * 1024 * 1024;
/// Never walked into outside a repository: dependencies, build output, tool caches.
const SKIP_DIRS: &[&str] = &["node_modules", "bin", "obj", "build", "dist", "out", ".dart_tool", ".gradle", ".idea", ".vs", ".next", ".nuxt", "coverage", "__pycache__", ".venv", "venv", "Pods", "packages"];
const CASELESS: bool = true; // win32

pub const CHANNELS: &[&str] = &["search:find", "search:cancel", "search:replace", "search:undo"];

/// A file's text with its BOM noted, or None when it is missing, too large, binary or not UTF-8 — the
/// same rules as Explorer.read, so Search never offers a file the editor would refuse to open.
pub struct FileText {
    pub text: String,
    pub bom: bool,
    pub mtime_ms: f64,
}
pub fn read_text(abs: &str, max_bytes: u64) -> Option<FileText> {
    let st = std::fs::metadata(abs).ok()?;
    if !st.is_file() || st.len() > max_bytes {
        return None;
    }
    let buf = std::fs::read(abs).ok()?;
    let t = decode_text(&buf)?;
    Some(FileText { text: t.text, bom: t.bom, mtime_ms: node::mtime_ms(&st) })
}

struct UndoFile {
    abs: String,
    before: String,
    mtime_ms: f64,
    size: u64,
}
struct UndoBatch {
    id: u64,
    files: Vec<UndoFile>,
}

pub struct Search {
    /// Root checks and config (exclude, maxFileBytes).
    explorer: Arc<Explorer>,
    git: Option<Arc<dyn GitPort>>,
    seq: AtomicU64,
    /// The last replace batch, so it can be undone.
    undo_batch: Mutex<Option<UndoBatch>>,
    undo_seq: AtomicU64,
    pub undo_cap: usize,
}

fn keep(inc: &Option<GlobMatcher>, exc: &Option<GlobMatcher>, rel: &str) -> bool {
    inc.as_ref().is_none_or(|m| m.test(rel)) && !exc.as_ref().is_some_and(|m| m.test(rel))
}

impl Search {
    pub fn new(explorer: Arc<Explorer>, git: Option<Arc<dyn GitPort>>) -> Self {
        Search { explorer, git, seq: AtomicU64::new(0), undo_batch: Mutex::new(None), undo_seq: AtomicU64::new(0), undo_cap: UNDO_CAP }
    }

    /// Stops the search in progress; its find() answers { ok: false, canceled: true }.
    pub fn cancel(&self) -> Value {
        self.seq.fetch_add(1, Ordering::SeqCst);
        json!({ "ok": true })
    }

    // ───── Find ────────────────────────────────────────────────────
    /// req: { root, query, regex, matchCase, wholeWord, include, exclude }. Answers { ok, files: [{ path,
    /// rel, mtimeMs, matches, more }], fileCount, matchCount, searched, limitHit, ms } or { ok: false, error }.
    pub async fn find(&self, req: &Value) -> Value {
        let my = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let canceled = || json!({ "ok": false, "canceled": true });
        let t0 = std::time::Instant::now();
        let re = match sq::build_regex(req) {
            Ok(re) => re,
            Err(e) => return json!({ "ok": false, "error": e.error, "empty": e.empty }),
        };
        let w = match self.explorer.within_of(field(req, "root"), &Value::Null) {
            Ok(w) => w,
            Err(e) => return e,
        };
        let rels = self.files(&w.root, req).await;
        if my != self.seq.load(Ordering::SeqCst) {
            return canceled();
        }
        let max = self.explorer.cfg().max_file_bytes;
        let mut files: Vec<Value> = Vec::new();
        let (mut match_count, mut limit_hit, mut searched) = (0usize, false, 0usize);
        let mut i = 0;
        while i < rels.len() && !limit_hit {
            if i > 0 && i % YIELD_EVERY < PARALLEL {
                tokio::task::yield_now().await;
            }
            if my != self.seq.load(Ordering::SeqCst) {
                return canceled();
            }
            let batch: Vec<String> = rels[i..(i + PARALLEL).min(rels.len())].to_vec();
            i += PARALLEL;
            let tasks: Vec<_> = batch
                .into_iter()
                .map(|rel| {
                    let abs = node::join(&[&w.root, &rel]);
                    let re = re.clone();
                    tokio::task::spawn_blocking(move || {
                        let f = read_text(&abs, max)?;
                        let r = sq::find_in_text(&f.text, &re, MAX_PER_FILE);
                        Some((abs, rel, f.mtime_ms, r.matches, r.more))
                    })
                })
                .collect();
            let mut found = Vec::new();
            for t in tasks {
                found.push(t.await.ok().flatten());
            }
            // `searched` counts every file read as text, matched or not.
            searched += found.iter().filter(|f| f.is_some()).count();
            for f in found.into_iter().flatten() {
                let (abs, rel, mtime, mut matches, more) = f;
                if matches.is_empty() {
                    continue;
                }
                if match_count + matches.len() > MAX_MATCHES {
                    matches.truncate(MAX_MATCHES - match_count);
                    limit_hit = true;
                }
                if more {
                    limit_hit = true;
                }
                if matches.is_empty() {
                    continue;
                }
                match_count += matches.len();
                files.push(json!({ "path": abs, "rel": rel.replace('\\', "/"), "mtimeMs": node::ms_value(mtime), "matches": matches, "more": more }));
                if limit_hit {
                    break;
                }
            }
        }
        if my != self.seq.load(Ordering::SeqCst) {
            return canceled();
        }
        files.sort_by(|a, b| node::collate(a["rel"].as_str().unwrap_or(""), b["rel"].as_str().unwrap_or("")));
        json!({
            "ok": true, "root": w.root, "fileCount": files.len(), "files": files, "matchCount": match_count,
            "searched": searched, "limitHit": limit_hit, "ms": t0.elapsed().as_millis() as u64,
        })
    }

    /// The relative paths to search, with the include / exclude boxes applied.
    async fn files(&self, root: &str, req: &Value) -> Vec<String> {
        let inc = sq::glob_matcher(&node::str_or_empty(field(req, "include")), CASELESS);
        let exc = sq::glob_matcher(&node::str_or_empty(field(req, "exclude")), CASELESS);
        if let Some(list) = self.git_files(root).await {
            return list.into_iter().filter(|r| keep(&inc, &exc, r)).collect();
        }
        let mut skip = self.explorer.cfg().exclude;
        skip.extend(SKIP_DIRS.iter().map(|s| s.to_lowercase()));
        let root = root.to_string();
        tokio::task::spawn_blocking(move || {
            let mut rels = Vec::new();
            walk(&root, "", &skip, &inc, &exc, &mut rels);
            rels
        })
        .await
        .unwrap_or_default()
    }

    /// Files git would track under root (tracked plus untracked, not ignored), or None when root is
    /// not inside a repository or git is missing.
    async fn git_files(&self, root: &str) -> Option<Vec<String>> {
        let git = self.git.as_ref()?;
        let r = git.run(root, &["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).await;
        if r.code != 0 || r.too_big {
            return None;
        }
        // --cached lists a file once per conflict stage; a deleted file still listed fails its read later.
        let mut seen = HashSet::new();
        Some(r.stdout.split('\0').filter(|s| !s.is_empty() && seen.insert(s.to_string())).map(str::to_string).collect())
    }
    // ─────────────────────────────────────────────────────────

    // ───── Replace ────────────────────────────────────────────────────
    /// req: { root, query, regex, matchCase, wholeWord, replacement, files: [{ path, mtimeMs, offsets }] }.
    /// offsets (optional): replace only the matches starting there (one result row, or a file with
    /// rows dismissed). A file changed since the search (mtimeMs differs) is left alone and reported
    /// stale. The old text of every file written is kept as one batch, which undo() puts back. A new
    /// replace drops the earlier batch. Answers { ok, results: [{ path, ok, count, stale, error }],
    /// count, undoId } (undoId null when nothing was written or the old text was too large to keep).
    pub async fn replace(&self, req: &Value) -> Value {
        let re = match sq::build_regex(req) {
            Ok(re) => re,
            Err(e) => return json!({ "ok": false, "error": if e.error.is_empty() { "Nothing to replace.".to_string() } else { e.error } }),
        };
        let max = self.explorer.cfg().max_file_bytes;
        let regex = truthy(field(req, "regex"));
        let replacement = match field(req, "replacement") {
            Value::Null => String::new(),
            v => node::js_string(v),
        };
        let (mut results, mut undo, mut kept, mut count) = (Vec::new(), Vec::new(), 0usize, 0u64);
        *self.undo_batch.lock().unwrap_or_else(|e| e.into_inner()) = None;
        let list = field(req, "files").as_array().cloned().unwrap_or_default();
        for f in &list {
            let w = match self.explorer.within_of(field(req, "root"), field(f, "path")) {
                Ok(w) => w,
                Err(e) => {
                    results.push(json!({ "path": field(f, "path"), "ok": false, "error": e["error"] }));
                    continue;
                }
            };
            let Some(cur) = read_text(&w.abs, max) else {
                results.push(json!({ "path": w.abs, "ok": false, "error": "The file can no longer be read as text." }));
                continue;
            };
            let want = field(f, "mtimeMs");
            if !want.is_null() && (cur.mtime_ms - want.as_f64().unwrap_or(f64::NAN)).abs() > 1.0 {
                results.push(json!({ "path": w.abs, "ok": false, "stale": true, "error": "The file changed on disk since the search." }));
                continue;
            }
            let offsets: Option<Vec<i64>> = field(f, "offsets").as_array().map(|a| a.iter().filter_map(|x| x.as_f64().map(|n| n as i64)).collect());
            let r = sq::replace_text(&cur.text, &re, &replacement, regex, offsets.as_deref());
            if r.count == 0 {
                results.push(json!({ "path": w.abs, "ok": true, "count": 0 }));
                continue;
            }
            let bom = if cur.bom { "\u{feff}" } else { "" };
            let written = std::fs::write(&w.abs, format!("{bom}{}", r.text)).and_then(|_| std::fs::metadata(&w.abs));
            match written {
                Ok(st) => {
                    let m = node::mtime_ms(&st);
                    results.push(json!({ "path": w.abs, "ok": true, "count": r.count, "mtimeMs": node::ms_value(m) }));
                    count += r.count as u64;
                    kept += node::utf16_len(&cur.text);
                    undo.push(UndoFile { abs: w.abs.clone(), before: format!("{bom}{}", cur.text), mtime_ms: m, size: st.len() });
                }
                Err(e) => results.push(json!({ "path": w.abs, "ok": false, "error": node::err_msg(&e, "open", &w.abs) })),
            }
        }
        let mut undo_id = Value::Null;
        if !undo.is_empty() && kept <= self.undo_cap {
            let id = self.undo_seq.fetch_add(1, Ordering::SeqCst) + 1;
            undo_id = json!(id);
            *self.undo_batch.lock().unwrap_or_else(|e| e.into_inner()) = Some(UndoBatch { id, files: undo });
        }
        json!({ "ok": true, "results": results, "count": count, "undoId": undo_id })
    }

    /// req: { id } from replace(). Writes back the old text of every file in that batch, except a file
    /// changed on disk since the replace (mtime or size differs), which is left alone and reported
    /// stale. The batch is used up either way. Answers { ok, results: [{ path, ok, stale, error }], count }.
    pub async fn undo(&self, req: &Value) -> Value {
        let b = {
            let mut slot = self.undo_batch.lock().unwrap_or_else(|e| e.into_inner());
            match slot.as_ref() {
                Some(b) if field(req, "id").as_f64() == Some(b.id as f64) => slot.take(),
                _ => None,
            }
        };
        let Some(b) = b else { return json!({ "ok": false, "error": "Nothing to undo." }) };
        let (mut results, mut count) = (Vec::new(), 0);
        for f in b.files {
            let Ok(st) = std::fs::metadata(&f.abs) else {
                results.push(json!({ "path": f.abs, "ok": false, "error": "The file is gone." }));
                continue;
            };
            if (node::mtime_ms(&st) - f.mtime_ms).abs() > 1.0 || st.len() != f.size {
                results.push(json!({ "path": f.abs, "ok": false, "stale": true, "error": "Changed on disk since the replace." }));
                continue;
            }
            match std::fs::write(&f.abs, &f.before) {
                Ok(()) => {
                    results.push(json!({ "path": f.abs, "ok": true }));
                    count += 1;
                }
                Err(e) => results.push(json!({ "path": f.abs, "ok": false, "error": node::err_msg(&e, "open", &f.abs) })),
            }
        }
        json!({ "ok": true, "results": results, "count": count })
    }
    // ─────────────────────────────────────────────────────────

    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> cdt_core::CallResult {
        let req = match node::arg(args, 0) {
            Value::Null => json!({}),
            v => v,
        };
        Ok(match name {
            "search:find" => self.find(&req).await,
            "search:cancel" => self.cancel(),
            "search:replace" => self.replace(&req).await,
            "search:undo" => self.undo(&req).await,
            _ => return Err(crate::unknown(name)),
        })
    }
}

/// Folders are not followed through links: a link back up the tree would never end.
fn walk(dir: &str, pre: &str, skip: &HashSet<String>, inc: &Option<GlobMatcher>, exc: &Option<GlobMatcher>, out: &mut Vec<String>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for d in rd.flatten() {
        let name = d.file_name().to_string_lossy().into_owned();
        if skip.contains(&name.to_lowercase()) {
            continue;
        }
        let rel = if pre.is_empty() { name.clone() } else { format!("{pre}/{name}") };
        let Ok(t) = d.file_type() else { continue };
        if t.is_dir() {
            if !exc.as_ref().is_some_and(|m| m.test(&format!("{rel}/"))) {
                walk(&node::join(&[dir, &name]), &rel, skip, inc, exc, out);
            }
        } else if t.is_file() && keep(inc, exc, &rel) {
            out.push(rel);
        }
    }
}

// ───── Per-window hub (main.js searchFor) ────────────────────────────────────────────────────
/// The Search side view, one engine per window: a new search cancels only that window's previous one.
pub struct SearchHub {
    explorer: Arc<Explorer>,
    git: Option<Arc<dyn GitPort>>,
    searches: Mutex<HashMap<String, Arc<Search>>>,
}

impl SearchHub {
    pub fn new(explorer: Arc<Explorer>, git: Option<Arc<dyn GitPort>>) -> Self {
        SearchHub { explorer, git, searches: Mutex::default() }
    }

    pub fn search_for(&self, label: &str) -> Arc<Search> {
        let mut m = self.searches.lock().unwrap_or_else(|e| e.into_inner());
        m.entry(label.to_string()).or_insert_with(|| Arc::new(Search::new(self.explorer.clone(), self.git.clone()))).clone()
    }

    /// The window closed: its search is canceled and dropped.
    pub fn window_closed(&self, label: &str) {
        if let Some(s) = self.searches.lock().unwrap_or_else(|e| e.into_inner()).remove(label) {
            s.cancel();
        }
    }

    pub async fn call(&self, name: &str, args: &[Value], window: &str) -> cdt_core::CallResult {
        self.search_for(window).call(name, args, window).await
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests;
