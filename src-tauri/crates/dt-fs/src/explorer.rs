//! Explorer: the file tree and editor behind the Explorer side view. Lists
//! folders, reads and writes files, creates / renames / trashes entries, reports git status, and
//! watches a root folder for changes. Tree calls name the root (the session's folder) and refuse paths
//! outside it; editor calls take a file's absolute path.
//!
//! [`ExplorerHub`] is the app's side of it: the shared, stateless Explorer for the tree and editor
//! calls, plus one watching Explorer per window (explorerFor), whose 'changed' events go to that
//! window only.
use crate::node::{self, field, truthy};
use crate::{GetConfig, GitPort, Shell, ValidateFn};
use base64::Engine;
use dt_core::{file_types, Emitter};
use notify::Watcher as _;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

pub const IMAGE_MAX: u64 = 20 * 1024 * 1024;
pub const DEBOUNCE_MS: u64 = 150;

/// The shared Explorer's channels (forwarded by prefix), then the per-window watcher's.
pub const CHANNELS: &[&str] = &[
    "explorer:list", "explorer:create", "explorer:rename", "explorer:trash", "explorer:restore", "explorer:read", "explorer:stat",
    "explorer:write", "explorer:gitStatus", "explorer:openVs", "explorer:reveal", "explorer:watch", "explorer:unwatch",
];

/// /[\\/:*?"<>|\u0000-\u001f]/
fn bad_char(c: char) -> bool {
    matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || (c as u32) < 0x20
}

/// A name typed into New File / New Folder / Rename. Slashes are allowed for New File and New Folder
/// (a/b/c.txt creates the folders on the way), never for Rename.
fn check_name(raw: &Value, allow_path: bool) -> Result<Vec<String>, &'static str> {
    let n = node::js_trim(&node::str_or_empty(raw)).to_string();
    if n.is_empty() {
        return Err("Enter a name.");
    }
    let parts: Vec<String> = if allow_path { n.split(['\\', '/']).filter(|s| !s.is_empty()).map(str::to_string).collect() } else { vec![n] };
    if parts.is_empty() {
        return Err("Enter a name.");
    }
    for part in &parts {
        if part == "." || part == ".." {
            return Err("A name cannot be . or ..");
        }
        if part.chars().any(bad_char) {
            return Err("A name cannot contain \\ / : * ? \" < > |");
        }
        if part.ends_with('.') || part.ends_with(' ') {
            return Err("A name cannot end with a space or a dot.");
        }
    }
    Ok(parts)
}

/// The Recycle Bin side of Explorer.restore. Deleted-at times are whole seconds, so since allows 2 s of
/// slack; of several items once at abs, the newest wins.
#[cfg(any(target_os = "windows", all(unix, not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android"))))]
fn restore_item(abs: &str, since: i64) -> Result<(), String> {
    let key = |s: &str| s.replace('/', "\\").trim_end_matches('\\').to_lowercase();
    let want = key(abs);
    let items = trash::os_limited::list().map_err(|e| format!("Could not read the Recycle Bin: {e}"))?;
    let item = items
        .into_iter()
        .filter(|i| i.time_deleted >= since - 2 && key(&i.original_path().to_string_lossy()) == want)
        .max_by_key(|i| i.time_deleted)
        .ok_or_else(|| format!("{} is not in the Recycle Bin any more.", node::basename(abs)))?;
    match trash::os_limited::restore_all([item]) {
        Ok(()) => Ok(()),
        Err(trash::Error::RestoreCollision { .. }) => Err(format!("{} already exists.", node::basename(abs))),
        Err(e) => Err(format!("Could not restore {}: {e}", node::basename(abs))),
    }
}
#[cfg(not(any(target_os = "windows", all(unix, not(target_os = "macos"), not(target_os = "ios"), not(target_os = "android")))))]
fn restore_item(_abs: &str, _since: i64) -> Result<(), String> {
    Err("Restoring from the trash is not supported on this system.".into())
}

/// A path resolved under a root folder.
#[derive(Debug, Clone)]
pub struct Within {
    pub root: String,
    pub abs: String,
    pub rel: String,
}
impl Within {
    pub fn to_value(&self) -> Value {
        json!({ "ok": true, "root": self.root, "abs": self.abs, "rel": self.rel })
    }
}

/// The explorer section of config.json.
pub struct Cfg {
    pub exclude: HashSet<String>,
    pub max_file_bytes: u64,
    pub git_decorations: bool,
}

fn stat_err(e: &std::io::Error, syscall: &str, p: &str) -> Value {
    let missing = node::err_code(e) == "ENOENT";
    json!({ "ok": false, "error": if missing { "File not found.".to_string() } else { node::err_msg(e, syscall, p) }, "missing": missing })
}

#[derive(Default)]
struct WatchState {
    watcher: Option<notify::RecommendedWatcher>,
    root: Option<String>,
    /// Bumped by unwatch, so a timer or event from an older watch drops its work.
    gen: u64,
    pending: Option<tokio::task::AbortHandle>,
    paths: Vec<String>,
    seen: HashSet<String>,
    all: bool,
    git: bool,
}

pub struct Explorer {
    get_config: GetConfig,
    /// folders.validate: realpath + is-a-folder.
    validate_root: ValidateFn,
    /// The Git (dt-git) that answers gitStatus; the app passes its shared one.
    pub git: Arc<dyn GitPort>,
    shell: Arc<dyn Shell>,
    /// Where 'changed' goes: (emitter, window label). None for the shared, non-watching Explorer.
    sink: Option<(Emitter, String)>,
    w: Arc<Mutex<WatchState>>,
}

impl Explorer {
    pub fn new(get_config: GetConfig, validate_root: ValidateFn, git: Arc<dyn GitPort>, shell: Arc<dyn Shell>) -> Self {
        Explorer { get_config, validate_root, git, shell, sink: None, w: Arc::default() }
    }

    /// A watching Explorer whose 'changed' events go to one window.
    pub fn for_window(mut self, emitter: Emitter, label: &str) -> Self {
        self.sink = Some((emitter, label.to_string()));
        self
    }

    fn lock(&self) -> MutexGuard<'_, WatchState> {
        self.w.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn cfg(&self) -> Cfg {
        let c = (self.get_config)();
        let c = field(&c, "explorer");
        let exclude = match field(c, "exclude") {
            Value::Array(a) => a.iter().map(|s| node::js_string(s).to_lowercase()).collect(),
            _ => HashSet::new(),
        };
        let n = match field(c, "maxFileBytes") {
            Value::Number(n) => n.as_f64().unwrap_or(0.0),
            Value::String(s) => s.trim().parse().unwrap_or(0.0),
            _ => 0.0,
        };
        Cfg { exclude, max_file_bytes: if n > 0.0 { n as u64 } else { 5_000_000 }, git_decorations: field(c, "gitDecorations") != &Value::Bool(false) }
    }

    fn validate(&self, root: &Value) -> Result<String, Value> {
        let v = (self.validate_root)(root);
        if truthy(field(&v, "ok")) {
            Ok(node::str_or_empty(field(&v, "path")))
        } else {
            Err(v)
        }
    }

    /// Resolves p under root; refuses anything outside it.
    pub fn within_of(&self, root: &Value, p: &Value) -> Result<Within, Value> {
        let root = self.validate(root)?;
        let abs = node::resolve(&root, &node::str_or_empty(p));
        let rel = node::relative(&root, &abs);
        if rel.starts_with("..") || node::is_absolute(&rel) {
            return Err(json!({ "ok": false, "error": "That path is outside the folder." }));
        }
        Ok(Within { root, abs, rel })
    }

    /// within as the IPC layer sees it: { ok, root, abs, rel } or { ok: false, error }.
    pub fn within(&self, root: &Value, p: &Value) -> Value {
        self.within_of(root, p).map(|w| w.to_value()).unwrap_or_else(|e| e)
    }

    /// within for an existing entry, with links followed: a symlink or junction inside the folder that
    /// points outside it is refused. The result names the entry's real path.
    pub fn within_real_of(&self, root: &Value, p: &Value) -> Result<Within, Value> {
        let w = self.within_of(root, p)?;
        let real = node::realpath(&w.abs).map_err(|e| {
            json!({ "ok": false, "error": if node::err_code(&e) == "ENOENT" { "File not found.".to_string() } else { node::err_msg(&e, "realpath", &w.abs) } })
        })?;
        self.within_of(root, &Value::String(real))
    }

    pub fn within_real(&self, root: &Value, p: &Value) -> Value {
        self.within_real_of(root, p).map(|w| w.to_value()).unwrap_or_else(|e| e)
    }

    // ───── Tree ────────────────────────────────────────────────────
    pub async fn list(&self, root: &Value, dir: &Value) -> Value {
        let w = match self.within_of(root, dir) {
            Ok(w) => w,
            Err(e) => return e,
        };
        let exclude = self.cfg().exclude;
        let mut rd = match tokio::fs::read_dir(&w.abs).await {
            Ok(rd) => rd,
            Err(e) => {
                let missing = node::err_code(&e) == "ENOENT";
                return json!({ "ok": false, "error": if missing { "Folder not found.".to_string() } else { node::err_msg(&e, "scandir", &w.abs) }, "missing": missing });
            }
        };
        let mut out: Vec<(String, String, bool, bool)> = Vec::new();
        while let Ok(Some(d)) = rd.next_entry().await {
            let name = d.file_name().to_string_lossy().into_owned();
            if exclude.contains(&name.to_lowercase()) {
                continue;
            }
            let full = node::join(&[&w.abs, &name]);
            let ft = d.file_type().await.ok();
            let mut is_dir = ft.as_ref().is_some_and(|t| t.is_dir());
            let symlink = ft.as_ref().is_some_and(|t| t.is_symlink());
            if symlink {
                // A dangling link is listed as a file.
                if let Ok(m) = tokio::fs::metadata(&full).await {
                    is_dir = m.is_dir();
                }
            }
            out.push((name, full, is_dir, symlink));
        }
        out.sort_by(|a, b| if a.2 != b.2 { b.2.cmp(&a.2) } else { node::collate(&a.0, &b.0) });
        let entries: Vec<Value> = out.into_iter().map(|(name, path, dir, symlink)| json!({ "name": name, "path": path, "dir": dir, "symlink": symlink })).collect();
        json!({ "ok": true, "root": w.root, "path": w.abs, "entries": entries })
    }

    pub async fn create(&self, root: &Value, parent: &Value, name: &Value, kind: &Value) -> Value {
        let w = match self.within_of(root, parent) {
            Ok(w) => w,
            Err(e) => return e,
        };
        let parts = match check_name(name, true) {
            Ok(p) => p,
            Err(e) => return json!({ "ok": false, "error": e }),
        };
        let mut all: Vec<&str> = vec![&w.abs];
        all.extend(parts.iter().map(String::as_str));
        let target = node::join(&all);
        let r: Result<(), (std::io::Error, &str, String)> = async {
            if kind == "dir" {
                let r = if parts.len() > 1 { tokio::fs::create_dir_all(&target).await } else { tokio::fs::create_dir(&target).await };
                r.map_err(|e| (e, "mkdir", target.clone()))
            } else {
                if parts.len() > 1 {
                    let d = node::dirname(&target);
                    tokio::fs::create_dir_all(&d).await.map_err(|e| (e, "mkdir", d.clone()))?;
                }
                tokio::fs::OpenOptions::new().write(true).create_new(true).open(&target).await.map(|_| ()).map_err(|e| (e, "open", target.clone()))
            }
        }
        .await;
        match r {
            Ok(()) => json!({ "ok": true, "path": target }),
            Err((e, _, _)) if node::err_code(&e) == "EEXIST" => json!({ "ok": false, "error": format!("{} already exists.", parts[parts.len() - 1]) }),
            Err((e, sys, p)) => json!({ "ok": false, "error": node::err_msg(&e, sys, &p) }),
        }
    }

    pub async fn rename(&self, root: &Value, from: &Value, name: &Value) -> Value {
        let w = match self.within_of(root, from) {
            Ok(w) => w,
            Err(e) => return e,
        };
        if w.abs == w.root {
            return json!({ "ok": false, "error": "The root folder cannot be renamed here." });
        }
        let parts = match check_name(name, false) {
            Ok(p) => p,
            Err(e) => return json!({ "ok": false, "error": e }),
        };
        let to = node::join(&[&node::dirname(&w.abs), &parts[0]]);
        if to == w.abs {
            return json!({ "ok": true, "path": to, "unchanged": true });
        }
        // A case-only rename (readme → README) is allowed; anything else must not overwrite.
        if to.to_lowercase() != w.abs.to_lowercase() && std::path::Path::new(&to).exists() {
            return json!({ "ok": false, "error": format!("{} already exists.", parts[0]) });
        }
        match tokio::fs::rename(&w.abs, &to).await {
            Ok(()) => json!({ "ok": true, "path": to }),
            Err(e) => json!({ "ok": false, "error": node::rename_err_msg(&e, &w.abs, &to) }),
        }
    }

    pub async fn trash(&self, root: &Value, p: &Value) -> Value {
        let w = match self.within_of(root, p) {
            Ok(w) => w,
            Err(e) => return e,
        };
        if w.abs == w.root {
            return json!({ "ok": false, "error": "The root folder cannot be deleted here." });
        }
        let abs = w.abs.clone();
        // at: when the entry went to the Recycle Bin (unix seconds), which restore takes back as since.
        let at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
        let r = tokio::task::spawn_blocking(move || trash::delete(&abs).map_err(|e| e.to_string())).await.unwrap_or_else(|e| Err(e.to_string()));
        match r {
            Ok(()) => json!({ "ok": true, "at": at }),
            Err(e) => json!({ "ok": false, "error": format!("Could not move to the Recycle Bin: {e}") }),
        }
    }

    /// Explorer Undo of a delete: puts back the newest Recycle Bin item that was at p and went there at
    /// or after since (trash's at). It never overwrites: an entry now at p refuses the restore.
    pub async fn restore(&self, root: &Value, p: &Value, since: &Value) -> Value {
        let w = match self.within_of(root, p) {
            Ok(w) => w,
            Err(e) => return e,
        };
        if w.abs == w.root {
            return json!({ "ok": false, "error": "The root folder cannot be restored here." });
        }
        let since = since.as_i64().or_else(|| since.as_f64().map(|f| f as i64)).unwrap_or(0);
        let abs = w.abs.clone();
        let r = tokio::task::spawn_blocking(move || restore_item(&abs, since)).await.unwrap_or_else(|e| Err(e.to_string()));
        match r {
            Ok(()) => json!({ "ok": true, "path": w.abs }),
            Err(e) => json!({ "ok": false, "error": e }),
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Files ────────────────────────────────────────────────────
    fn abs_file(p: &Value) -> Option<String> {
        let raw = node::js_trim(&node::str_or_empty(p)).to_string();
        if raw.is_empty() || !node::is_absolute(&raw) {
            return None;
        }
        Some(node::resolve_cwd(&raw))
    }

    pub async fn stat(&self, p: &Value) -> Value {
        let Some(abs) = Self::abs_file(p) else { return json!({ "ok": false, "error": "Not a file path." }) };
        match tokio::fs::metadata(&abs).await {
            Ok(st) => json!({ "ok": true, "path": abs, "mtimeMs": node::ms_value(node::mtime_ms(&st)), "size": st.len(), "dir": st.is_dir() }),
            Err(e) => stat_err(&e, "stat", &abs),
        }
    }

    /// Text comes back with its BOM and line-ending style noted so a save writes the same shape back.
    pub async fn read(&self, p: &Value) -> Value {
        let Some(abs) = Self::abs_file(p) else { return json!({ "ok": false, "error": "Not a file path." }) };
        let st = match tokio::fs::metadata(&abs).await {
            Ok(st) => st,
            Err(e) => return stat_err(&e, "stat", &abs),
        };
        if st.is_dir() {
            return json!({ "ok": false, "error": "That is a folder." });
        }
        let mut base = json!({ "ok": true, "path": abs, "size": st.len(), "mtimeMs": node::ms_value(node::mtime_ms(&st)) });
        let with = |mut b: Value, extra: Value| {
            if let (Some(o), Value::Object(x)) = (b.as_object_mut(), extra) {
                o.extend(x);
            }
            b
        };
        if let Some(mime) = file_types::image_mime(&abs) {
            if st.len() > IMAGE_MAX {
                return with(base, json!({ "tooLarge": true }));
            }
            return match tokio::fs::read(&abs).await {
                Ok(buf) => with(base, json!({ "image": true, "dataUrl": format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&buf)) })),
                Err(e) => json!({ "ok": false, "error": node::err_msg(&e, "open", &abs) }),
            };
        }
        if st.len() > self.cfg().max_file_bytes {
            return with(base, json!({ "tooLarge": true }));
        }
        let buf = match tokio::fs::read(&abs).await {
            Ok(b) => b,
            Err(e) => return json!({ "ok": false, "error": node::err_msg(&e, "open", &abs) }),
        };
        let Some(t) = decode_text(&buf) else {
            base["binary"] = Value::Bool(true);
            return base;
        };
        let crlf = t.text.matches("\r\n").count();
        let lf = t.text.matches('\n').count() - crlf;
        let eol = if crlf > lf { "\r\n" } else if lf > 0 { "\n" } else { "\r\n" };
        with(base, json!({ "text": t.text, "bom": t.bom, "eol": eol }))
    }

    pub async fn write(&self, req: &Value) -> Value {
        let Some(abs) = Self::abs_file(field(req, "path")) else { return json!({ "ok": false, "error": "Not a file path." }) };
        let mtime = field(req, "mtimeMs");
        if !truthy(field(req, "force")) && !mtime.is_null() {
            if let Ok(st) = tokio::fs::metadata(&abs).await {
                let want = mtime.as_f64().unwrap_or(f64::NAN);
                if (node::mtime_ms(&st) - want).abs() > 1.0 {
                    return json!({ "ok": false, "conflict": true, "error": "The file changed on disk since it was opened." });
                }
            }
        }
        let text = match field(req, "text") {
            Value::Null => String::new(),
            v => node::js_string(v),
        };
        let body = if truthy(field(req, "bom")) { format!("\u{feff}{text}") } else { text };
        if let Err(e) = tokio::fs::write(&abs, body).await {
            return json!({ "ok": false, "error": node::err_msg(&e, "open", &abs) });
        }
        match tokio::fs::metadata(&abs).await {
            Ok(st) => json!({ "ok": true, "mtimeMs": node::ms_value(node::mtime_ms(&st)), "size": st.len() }),
            Err(e) => json!({ "ok": false, "error": node::err_msg(&e, "stat", &abs) }),
        }
    }

    pub async fn open_vs(&self, p: &Value) -> Value {
        let abs = Self::abs_file(p).filter(|a| std::path::Path::new(a).exists());
        let Some(abs) = abs else { return json!({ "ok": false, "error": "File not found." }) };
        match self.shell.open_external(&format!("vscode://file/{}", node::encode_uri(&abs.replace('\\', "/")))) {
            Ok(()) => json!({ "ok": true }),
            Err(e) => json!({ "ok": false, "error": format!("Could not open VS Code: {e}") }),
        }
    }

    pub fn reveal(&self, p: &Value) -> Value {
        let abs = Self::abs_file(p).filter(|a| std::path::Path::new(a).exists());
        let Some(abs) = abs else { return json!({ "ok": false, "error": "File not found." }) };
        self.shell.show_item_in_folder(&abs);
        json!({ "ok": true })
    }
    // ─────────────────────────────────────────────────────────

    // ───── Git status ────────────────────────────────────────────────────
    /// The tree's badges come from Git.statusMap (dt-git): files: rel (posix, lower-case) ->
    /// letter; dirs: the same for folders, where I is an ignored folder and any other letter is
    /// inherited from its children. deleted: the files for the tree's ghost rows, without the names
    /// the tree hides (exclude). Off in settings, or no repository: empty maps and a reason.
    pub async fn git_status(&self, root: &Value) -> Value {
        let path = match self.validate(root) {
            Ok(p) => p,
            Err(e) => return e,
        };
        let cfg = self.cfg();
        if !cfg.git_decorations {
            return json!({ "ok": true, "repo": null, "files": {}, "dirs": {}, "reason": "off" });
        }
        let mut r = self.git.status_map(&path).await;
        if let Some(list) = r.get_mut("deleted").and_then(Value::as_array_mut) {
            list.retain(|d| !node::str_or_empty(field(d, "rel")).split('/').any(|n| cfg.exclude.contains(&n.to_lowercase())));
        }
        r
    }
    // ─────────────────────────────────────────────────────────

    // ───── Watching ────────────────────────────────────────────────────
    /// One recursive watcher on the root. Changes are collected for 150 ms and sent as one 'changed'
    /// event: the paths touched (parent folders are enough to re-list), a git flag when the
    /// repository's index or refs moved, or all:true after a storm (an npm install, a build) so the
    /// page re-lists every open folder instead.
    pub fn watch(&self, root: &Value) -> Value {
        let path = match self.validate(root) {
            Ok(p) => p,
            Err(e) => return e,
        };
        {
            let st = self.lock();
            if st.watcher.is_some() && st.root.as_ref().is_some_and(|r| r.to_lowercase() == path.to_lowercase()) {
                return json!({ "ok": true, "path": path });
            }
        }
        self.unwatch();
        let gen = self.lock().gen;
        let rt = tokio::runtime::Handle::try_current().ok();
        let (w, sink, root_s) = (self.w.clone(), self.sink.clone(), path.clone());
        let handler = move |res: notify::Result<notify::Event>| match res {
            Ok(ev) => {
                if ev.need_rescan() || ev.paths.is_empty() {
                    on_fs(&w, &sink, rt.as_ref(), gen, &root_s, None);
                }
                for p in &ev.paths {
                    let rel = rel_under(&root_s, &node::path_str(p));
                    on_fs(&w, &sink, rt.as_ref(), gen, &root_s, rel.as_deref().filter(|r| !r.is_empty()));
                }
            }
            Err(e) => {
                let old = {
                    let mut st = w.lock().unwrap_or_else(|e| e.into_inner());
                    if st.gen != gen {
                        return;
                    }
                    reset(&mut st)
                };
                // Dropped off this thread: the watcher is the one calling us.
                std::thread::spawn(move || drop(old));
                if let Some((em, label)) = &sink {
                    em.emit_to(label, "changed", json!({ "root": root_s, "paths": [], "git": false, "all": false, "lost": e.to_string() }));
                }
            }
        };
        let made = notify::recommended_watcher(handler).and_then(|mut x| x.watch(std::path::Path::new(&path), notify::RecursiveMode::Recursive).map(|_| x));
        match made {
            Ok(x) => {
                let mut st = self.lock();
                st.watcher = Some(x);
                st.root = Some(path.clone());
                json!({ "ok": true, "path": path })
            }
            Err(e) => json!({ "ok": true, "path": path, "lost": e.to_string() }),
        }
    }

    pub fn unwatch(&self) -> Value {
        let old = reset(&mut self.lock());
        drop(old); // outside the lock: its thread may be waiting on it
        json!({ "ok": true })
    }

    /// Whether a watcher is running (tests).
    pub fn watching(&self) -> bool {
        self.lock().watcher.is_some()
    }
    // ─────────────────────────────────────────────────────────

    // ───── IPC ────────────────────────────────────────────────────
    /// The shared Explorer's channels (safe: a failure answers { ok: false, error }).
    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> dt_core::CallResult {
        let a = |i| node::arg(args, i);
        let o = a(0);
        let f = |k: &str| field(&o, k).clone();
        Ok(match name {
            "explorer:list" => self.list(&a(0), &a(1)).await,
            "explorer:create" => self.create(&f("root"), &f("parent"), &f("name"), &f("kind")).await,
            "explorer:rename" => self.rename(&f("root"), &f("from"), &f("name")).await,
            "explorer:trash" => self.trash(&f("root"), &f("path")).await,
            "explorer:restore" => self.restore(&f("root"), &f("path"), &f("since")).await,
            "explorer:read" => self.read(&a(0)).await,
            "explorer:stat" => self.stat(&a(0)).await,
            "explorer:write" => self.write(&a(0)).await,
            "explorer:gitStatus" => self.git_status(&a(0)).await,
            "explorer:openVs" => self.open_vs(&a(0)).await,
            "explorer:reveal" => self.reveal(&a(0)),
            "explorer:watch" => self.watch(&a(0)),
            "explorer:unwatch" => self.unwatch(),
            _ => return Err(crate::unknown(name)),
        })
    }
    // ─────────────────────────────────────────────────────────
}

impl Drop for Explorer {
    fn drop(&mut self) {
        self.unwatch();
    }
}

/// Clears the watch state; answers the watcher for the caller to drop outside the lock.
fn reset(st: &mut WatchState) -> Option<notify::RecommendedWatcher> {
    if let Some(h) = st.pending.take() {
        h.abort();
    }
    st.paths.clear();
    st.seen.clear();
    st.git = false;
    st.all = false;
    st.gen += 1;
    st.root = None;
    st.watcher.take()
}

/// p relative to root (native separators), None when it is not under it.
fn rel_under(root: &str, p: &str) -> Option<String> {
    let r = root.trim_end_matches('\\');
    if p.len() < r.len() || !p.is_char_boundary(r.len()) || !p[..r.len()].eq_ignore_ascii_case(r) && p[..r.len()].to_lowercase() != r.to_lowercase() {
        return None;
    }
    let rest = &p[r.len()..];
    if rest.is_empty() {
        return Some(String::new());
    }
    rest.strip_prefix('\\').map(str::to_string)
}

fn git_inside(rel: &str) -> Option<String> {
    // /(?:^|\/)\.git(?:\/(.*))?$/
    let re = regex::Regex::new(r"(?:^|/)\.git(?:/(.*))?$").ok()?;
    re.captures(rel).map(|c| c.get(1).map(|m| m.as_str().to_string()).unwrap_or_default())
}

fn on_fs(w: &Arc<Mutex<WatchState>>, sink: &Option<(Emitter, String)>, rt: Option<&tokio::runtime::Handle>, gen: u64, root: &str, name: Option<&str>) {
    let mut st = w.lock().unwrap_or_else(|e| e.into_inner());
    if st.gen != gen {
        return;
    }
    match name {
        None => {
            st.all = true;
            st.git = true;
        }
        Some(name) => {
            let rel = name.replace('\\', "/");
            if let Some(inside) = git_inside(&rel) {
                let moved = ["index", "HEAD", "ORIG_HEAD", "MERGE_HEAD", "CHERRY_PICK_HEAD", "packed-refs", "refs/", "rebase-"];
                if inside.is_empty() || moved.iter().any(|m| inside.starts_with(m)) {
                    st.git = true;
                } else {
                    return; // objects, logs, hooks: nothing the tree shows
                }
            } else if st.seen.len() >= 1000 {
                st.all = true;
                st.paths.clear();
                st.seen.clear();
            } else if !st.all {
                let p = node::join(&[root, name]);
                if st.seen.insert(p.clone()) {
                    st.paths.push(p);
                }
            }
        }
    }
    if st.pending.is_none() {
        let Some(rt) = rt else { return };
        let (w2, sink, root) = (w.clone(), sink.clone(), root.to_string());
        let task = rt.spawn(async move {
            tokio::time::sleep(Duration::from_millis(DEBOUNCE_MS)).await;
            let ev = {
                let mut st = w2.lock().unwrap_or_else(|e| e.into_inner());
                if st.gen != gen {
                    return;
                }
                st.pending = None;
                st.seen.clear();
                let ev = json!({ "root": root, "paths": std::mem::take(&mut st.paths), "git": st.git, "all": st.all });
                st.git = false;
                st.all = false;
                ev
            };
            if ev["paths"].as_array().is_some_and(|a| !a.is_empty()) || ev["git"] == true || ev["all"] == true {
                if let Some((em, label)) = &sink {
                    em.emit_to(label, "changed", ev);
                }
            }
        });
        st.pending = Some(task.abort_handle());
    }
}

/// A file's text with its BOM noted. None when a NUL sits in the first 8 KB or it is not UTF-8:
/// the editor's binary rule, shared with Search.
pub struct Text {
    pub text: String,
    pub bom: bool,
}
pub fn decode_text(buf: &[u8]) -> Option<Text> {
    if buf[..buf.len().min(8192)].contains(&0) {
        return None;
    }
    let bom = buf.len() >= 3 && buf[..3] == [0xef, 0xbb, 0xbf];
    let s = std::str::from_utf8(if bom { &buf[3..] } else { buf }).ok()?;
    // TextDecoder drops a leading BOM of its own as well.
    let s = s.strip_prefix('\u{feff}').unwrap_or(s);
    Some(Text { text: s.to_string(), bom })
}

// ───── Per-window hub (explorerFor) ────────────────────────────────────────────────────
/// File-tree watchers, one per window: two windows on different folders must not steal one watcher
/// from each other. The shared Explorer serves the stateless calls (list, read, write, git).
pub struct ExplorerHub {
    pub shared: Arc<Explorer>,
    make: Box<dyn Fn() -> Explorer + Send + Sync>,
    emitter: Emitter,
    watchers: Mutex<HashMap<String, Arc<Explorer>>>,
}

impl ExplorerHub {
    pub fn new(get_config: GetConfig, validate_root: ValidateFn, git: Arc<dyn GitPort>, shell: Arc<dyn Shell>, emitter: Emitter) -> Self {
        let (c, v, g, s) = (get_config.clone(), validate_root.clone(), git.clone(), shell.clone());
        ExplorerHub {
            shared: Arc::new(Explorer::new(get_config, validate_root, git, shell)),
            make: Box::new(move || Explorer::new(c.clone(), v.clone(), g.clone(), s.clone())),
            emitter,
            watchers: Mutex::default(),
        }
    }

    fn explorer_for(&self, label: &str) -> Arc<Explorer> {
        let mut m = self.watchers.lock().unwrap_or_else(|e| e.into_inner());
        m.entry(label.to_string()).or_insert_with(|| Arc::new((self.make)().for_window(self.emitter.clone(), label))).clone()
    }

    /// The window closed: its watcher stops.
    pub fn window_closed(&self, label: &str) {
        let x = self.watchers.lock().unwrap_or_else(|e| e.into_inner()).remove(label);
        if let Some(x) = x {
            x.unwatch();
        }
    }

    /// Quit: every window's watcher stops.
    pub fn stop(&self) {
        let all: Vec<Arc<Explorer>> = self.watchers.lock().unwrap_or_else(|e| e.into_inner()).values().cloned().collect();
        for x in all {
            x.unwatch();
        }
    }

    pub async fn call(&self, name: &str, args: &[Value], window: &str) -> dt_core::CallResult {
        match name {
            "explorer:watch" | "explorer:unwatch" => self.explorer_for(window).call(name, args, window).await,
            _ => self.shared.call(name, args, window).await,
        }
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{BoxFut, GitRun, NoShell};
    use dt_core::Recorder;
    use std::path::Path;

    struct FakeGit(Mutex<Vec<String>>);
    impl GitPort for FakeGit {
        fn status_map<'a>(&'a self, path: &'a str) -> BoxFut<'a, Value> {
            self.0.lock().unwrap().push(path.to_string());
            Box::pin(async { json!({ "ok": true, "repo": "R", "files": { "a": "M" }, "dirs": {} }) })
        }
        fn run<'a>(&'a self, _: &'a str, _: &'a [&'a str]) -> BoxFut<'a, GitRun> {
            Box::pin(async { GitRun { code: 1, ..Default::default() } })
        }
    }

    fn fixed(root: String) -> ValidateFn {
        Arc::new(move |_| json!({ "ok": true, "path": root }))
    }
    fn explorer(cfg: Value, v: ValidateFn) -> Explorer {
        Explorer::new(Arc::new(move || cfg.clone()), v, Arc::new(FakeGit(Mutex::default())), Arc::new(NoShell))
    }
    fn real_tmp() -> (tempfile::TempDir, String) {
        let d = tempfile::tempdir().unwrap();
        let p = node::realpath(&d.path().to_string_lossy()).unwrap();
        (d, p)
    }

    #[tokio::test]
    async fn git_status_asks_the_injected_git() {
        let git = Arc::new(FakeGit(Mutex::default()));
        let on = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let on2 = on.clone();
        let cfg: GetConfig = Arc::new(move || json!({ "explorer": { "gitDecorations": on2.load(std::sync::atomic::Ordering::SeqCst) } }));
        let v: ValidateFn = Arc::new(|p| if p == "bad" { json!({ "ok": false, "error": "nope" }) } else { json!({ "ok": true, "path": format!("/real/{}", p.as_str().unwrap()) }) });
        let x = Explorer::new(cfg, v, git.clone(), Arc::new(NoShell));
        assert_eq!(x.git_status(&json!("proj")).await, json!({ "ok": true, "repo": "R", "files": { "a": "M" }, "dirs": {} }));
        assert_eq!(*git.0.lock().unwrap(), ["/real/proj"]);
        assert_eq!(x.git_status(&json!("bad")).await, json!({ "ok": false, "error": "nope" }));
        on.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(x.git_status(&json!("proj")).await, json!({ "ok": true, "repo": null, "files": {}, "dirs": {}, "reason": "off" }));
        assert_eq!(git.0.lock().unwrap().len(), 1);
    }

    /// The ghost rows leave out what the tree hides: an excluded name, or anything under an excluded folder.
    #[tokio::test]
    async fn git_status_leaves_excluded_names_out_of_deleted() {
        struct Deleted;
        impl GitPort for Deleted {
            fn status_map<'a>(&'a self, _: &'a str) -> BoxFut<'a, Value> {
                let d = |rel: &str| json!({ "rel": rel, "path": rel, "staged": false });
                let list = json!([d("src/a.txt"), d("Thumbs.db"), d("src/THUMBS.DB"), d("Vendor/x/b.txt"), d("vendors/c.txt")]);
                Box::pin(async move { json!({ "ok": true, "repo": "R", "files": {}, "dirs": {}, "deleted": list }) })
            }
            fn run<'a>(&'a self, _: &'a str, _: &'a [&'a str]) -> BoxFut<'a, GitRun> {
                Box::pin(async { GitRun { code: 1, ..Default::default() } })
            }
        }
        let cfg = json!({ "explorer": { "exclude": ["Thumbs.db", "vendor"] } });
        let x = Explorer::new(Arc::new(move || cfg.clone()), fixed("/r".into()), Arc::new(Deleted), Arc::new(NoShell));
        let r = x.git_status(&json!("proj")).await;
        let rels: Vec<&str> = r["deleted"].as_array().unwrap().iter().map(|d| d["rel"].as_str().unwrap()).collect();
        assert_eq!(rels, ["src/a.txt", "vendors/c.txt"]);
    }

    /// Explorer.within guards every path the page names, and the GitHub window's "open this conflicted
    /// file" request: resolved under the folder's real path, nothing outside it.
    #[test]
    fn within_resolves_under_the_folder_and_refuses_outside() {
        let root = node::resolve(&std::env::temp_dir().to_string_lossy(), "within-root");
        let r2 = root.clone();
        let v: ValidateFn = Arc::new(move |p| if p == "gone" { json!({ "ok": false, "error": "That folder does not exist." }) } else { json!({ "ok": true, "path": r2 }) });
        let x = explorer(json!({}), v);
        let inside = x.within(&json!("repo"), &json!("src/a.txt"));
        assert_eq!(inside["ok"], true);
        assert_eq!(inside["root"], root.as_str());
        assert_eq!(inside["abs"], node::join(&[&root, "src", "a.txt"]));
        assert_eq!(inside["rel"], "src\\a.txt");
        assert_eq!(x.within(&json!("repo"), &json!(""))["rel"], "", "the folder itself: callers that need a file check rel");
        for p in ["../x.txt".to_string(), "src/../../x.txt".to_string(), node::resolve(&root, "..\\other\\x.txt")] {
            assert_eq!(x.within(&json!("repo"), &json!(p)), json!({ "ok": false, "error": "That path is outside the folder." }), "{p}");
        }
        assert_eq!(x.within(&json!("gone"), &json!("a.txt")), json!({ "ok": false, "error": "That folder does not exist." }));
    }

    /// withinReal follows links: a junction inside the folder that points outside it is refused,
    /// which within alone (path text only) lets through.
    #[test]
    fn within_real_refuses_a_link_that_leads_outside() {
        let (_d, base) = real_tmp();
        let root = node::join(&[&base, "repo"]);
        let outside = node::join(&[&base, "outside"]);
        std::fs::create_dir_all(node::join(&[&root, "src"])).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(node::join(&[&root, "src", "a.txt"]), "a").unwrap();
        std::fs::write(node::join(&[&outside, "secret.txt"]), "s").unwrap();
        let link = node::join(&[&root, "link"]);
        let ok = std::process::Command::new("cmd").args(["/c", "mklink", "/J", &link, &outside]).output().unwrap();
        assert!(ok.status.success(), "mklink /J failed");
        let x = explorer(json!({}), fixed(root.clone()));
        let r = x.within_real(&json!("repo"), &json!("src/a.txt"));
        assert_eq!(r["ok"], true);
        assert_eq!(r["abs"], node::join(&[&root, "src", "a.txt"]));
        assert_eq!(r["rel"], "src\\a.txt");
        assert_eq!(x.within(&json!("repo"), &json!("link/secret.txt"))["ok"], true, "within checks the path text only");
        assert_eq!(x.within_real(&json!("repo"), &json!("link/secret.txt")), json!({ "ok": false, "error": "That path is outside the folder." }));
        assert_eq!(x.within_real(&json!("repo"), &json!("src/missing.txt")), json!({ "ok": false, "error": "File not found." }));
        assert_eq!(x.within_real(&json!("repo"), &json!("../outside/secret.txt")), json!({ "ok": false, "error": "That path is outside the folder." }));
    }

    #[tokio::test]
    async fn tree_create_rename_list_and_names() {
        let (_d, root) = real_tmp();
        let x = explorer(json!({ "explorer": { "exclude": ["Skip"] } }), fixed(root.clone()));
        let r = json!("r");
        assert_eq!(x.create(&r, &json!(""), &json!("a/b/c.txt"), &json!("file")).await["path"], node::join(&[&root, "a", "b", "c.txt"]));
        assert_eq!(x.create(&r, &json!(""), &json!("a/b/c.txt"), &json!("file")).await["error"], "c.txt already exists.");
        assert_eq!(x.create(&r, &json!(""), &json!("dir2"), &json!("dir")).await["ok"], true);
        assert_eq!(x.create(&r, &json!(""), &json!("dir2"), &json!("dir")).await["error"], "dir2 already exists.");
        assert_eq!(x.create(&r, &json!(""), &json!("skip"), &json!("dir")).await["ok"], true);
        for (n, e) in [("  ", "Enter a name."), ("a/..", "A name cannot be . or .."), ("x:y", "A name cannot contain \\ / : * ? \" < > |"), ("x.", "A name cannot end with a space or a dot.")] {
            assert_eq!(x.create(&r, &json!(""), &json!(n), &json!("file")).await["error"], e, "{n}");
        }
        std::fs::write(node::join(&[&root, "file10.txt"]), "").unwrap();
        std::fs::write(node::join(&[&root, "File2.txt"]), "").unwrap();
        let l = x.list(&r, &json!("")).await;
        let names: Vec<&str> = l["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["a", "dir2", "File2.txt", "file10.txt"], "folders first, numeric, caseless, excluded hidden");
        assert_eq!(x.list(&r, &json!("nope")).await, json!({ "ok": false, "error": "Folder not found.", "missing": true }));
        // Case-only rename is allowed; onto another entry is not; the root never.
        assert_eq!(x.rename(&r, &json!("file10.txt"), &json!("FILE10.txt")).await["ok"], true);
        assert!(std::fs::read_dir(&root).unwrap().any(|e| e.unwrap().file_name() == "FILE10.txt"));
        assert_eq!(x.rename(&r, &json!("FILE10.txt"), &json!("File2.txt")).await["error"], "File2.txt already exists.");
        assert_eq!(x.rename(&r, &json!("File2.txt"), &json!("File2.txt")).await["unchanged"], true);
        assert_eq!(x.rename(&r, &json!(""), &json!("x")).await["error"], "The root folder cannot be renamed here.");
        assert_eq!(x.rename(&r, &json!("File2.txt"), &json!("a/b")).await["error"], "A name cannot contain \\ / : * ? \" < > |");
        assert_eq!(x.trash(&r, &json!("")).await["error"], "The root folder cannot be deleted here.");
    }

    /// Explorer Undo of a delete goes through the real Recycle Bin: trash answers at, restore takes it
    /// back as since and puts the same entry back, contents and all; it never overwrites.
    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn restore_brings_a_trashed_entry_back_and_never_overwrites() {
        let (_d, root) = real_tmp();
        let x = explorer(json!({}), fixed(root.clone()));
        let r = json!("r");
        let f = node::join(&[&root, "undo-me.txt"]);
        std::fs::write(&f, "keep").unwrap();
        let t = x.trash(&r, &json!("undo-me.txt")).await;
        assert_eq!(t["ok"], true, "{t}");
        assert!(!Path::new(&f).exists());
        let at = t["at"].clone();
        assert!(at.as_i64().unwrap() > 0);
        let back = x.restore(&r, &json!("undo-me.txt"), &at).await;
        assert_eq!(back, json!({ "ok": true, "path": f }));
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "keep");

        // A folder, with what is inside it.
        std::fs::create_dir_all(node::join(&[&root, "dir", "sub"])).unwrap();
        std::fs::write(node::join(&[&root, "dir", "sub", "a.txt"]), "a").unwrap();
        let t = x.trash(&r, &json!("dir")).await;
        assert_eq!(x.restore(&r, &json!("dir"), &t["at"]).await["ok"], true);
        assert_eq!(std::fs::read_to_string(node::join(&[&root, "dir", "sub", "a.txt"])).unwrap(), "a");

        // Something new at the path refuses the restore, and the item stays in the bin for a retry.
        let t = x.trash(&r, &json!("undo-me.txt")).await;
        std::fs::write(&f, "new").unwrap();
        assert_eq!(x.restore(&r, &json!("undo-me.txt"), &t["at"]).await, json!({ "ok": false, "error": "undo-me.txt already exists." }));
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "new");
        std::fs::remove_file(&f).unwrap();
        assert_eq!(x.restore(&r, &json!("undo-me.txt"), &t["at"]).await["ok"], true);
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "keep");

        // Nothing in the bin for that path since then; the root and outside paths are refused.
        assert_eq!(x.restore(&r, &json!("never.txt"), &t["at"]).await, json!({ "ok": false, "error": "never.txt is not in the Recycle Bin any more." }));
        assert_eq!(x.restore(&r, &json!(""), &t["at"]).await["error"], "The root folder cannot be restored here.");
        assert_eq!(x.restore(&r, &json!("../x.txt"), &t["at"]).await["error"], "That path is outside the folder.");
    }

    #[tokio::test]
    async fn read_write_keep_the_shape_and_detect_conflicts() {
        let (_d, root) = real_tmp();
        let x = explorer(json!({ "explorer": { "maxFileBytes": 50 } }), fixed(root.clone()));
        let f = node::join(&[&root, "a.txt"]);
        std::fs::write(&f, b"\xef\xbb\xbfone\r\ntwo\r\n").unwrap();
        let r = x.read(&json!(f)).await;
        assert_eq!((r["text"].as_str(), &r["bom"], r["eol"].as_str()), (Some("one\r\ntwo\r\n"), &json!(true), Some("\r\n")));
        assert_eq!(x.read(&json!("a.txt")).await["error"], "Not a file path.");
        assert_eq!(x.read(&json!(root)).await["error"], "That is a folder.");
        let gone = x.read(&json!(node::join(&[&root, "gone.txt"]))).await;
        assert_eq!((gone["error"].as_str(), &gone["missing"]), (Some("File not found."), &json!(true)));
        let one = node::join(&[&root, "one.txt"]);
        std::fs::write(&one, "x").unwrap();
        assert_eq!(x.read(&json!(one)).await["eol"], "\r\n", "no line ending: the Windows default");
        let bin = node::join(&[&root, "b.dat"]);
        std::fs::write(&bin, [104, 0, 1]).unwrap();
        assert_eq!(x.read(&json!(bin)).await["binary"], true);
        let big = node::join(&[&root, "big.txt"]);
        std::fs::write(&big, "y".repeat(60)).unwrap();
        assert_eq!(x.read(&json!(big)).await["tooLarge"], true);
        let png = node::join(&[&root, "p.png"]);
        std::fs::write(&png, [1, 2, 3]).unwrap();
        assert_eq!(x.read(&json!(png)).await["dataUrl"], "data:image/png;base64,AQID");

        let w = x.write(&json!({ "path": f, "text": "new\n", "bom": true, "mtimeMs": r["mtimeMs"] })).await;
        assert_eq!(w["ok"], true, "{w}");
        assert_eq!(std::fs::read(&f).unwrap(), b"\xef\xbb\xbfnew\n");
        let c = x.write(&json!({ "path": f, "text": "z", "mtimeMs": 5 })).await;
        assert_eq!(c, json!({ "ok": false, "conflict": true, "error": "The file changed on disk since it was opened." }));
        assert_eq!(x.write(&json!({ "path": f, "text": "z", "mtimeMs": 5, "force": true })).await["ok"], true);
        let s = x.stat(&json!(f)).await;
        assert_eq!((s["size"].as_u64(), &s["dir"]), (Some(1), &json!(false)));
        assert_eq!(x.reveal(&json!(node::join(&[&root, "nope"]))), json!({ "ok": false, "error": "File not found." }));
    }

    async fn until(cond: impl Fn() -> bool) {
        let end = std::time::Instant::now() + Duration::from_secs(10);
        while !cond() && std::time::Instant::now() < end {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_window_watcher_reports_changes_to_its_window_once_debounced() {
        let (_d, root) = real_tmp();
        let rec = Recorder::new();
        let hub = ExplorerHub::new(Arc::new(|| json!({})), fixed(root.clone()), Arc::new(FakeGit(Mutex::default())), Arc::new(NoShell), rec.clone());
        assert_eq!(hub.call("explorer:watch", &[json!("r")], "main").await.unwrap(), json!({ "ok": true, "path": root }));
        assert_eq!(hub.call("explorer:watch", &[json!("r")], "main").await.unwrap(), json!({ "ok": true, "path": root }));
        std::fs::write(Path::new(&root).join("new.txt"), "x").unwrap();
        until(|| !rec.events().is_empty()).await;
        let evs = rec.events();
        assert_eq!(evs[0].0.as_deref(), Some("main"));
        assert_eq!(evs[0].1, "changed");
        assert_eq!(evs[0].2["root"], root.as_str());
        assert!(evs[0].2["paths"].as_array().unwrap().iter().any(|p| p == &json!(node::join(&[&root, "new.txt"]))), "{}", evs[0].2);
        // A .git object write is nothing the tree shows; a ref move is a git change.
        rec.clear();
        std::fs::create_dir_all(Path::new(&root).join(".git").join("objects")).unwrap();
        until(|| !rec.events().is_empty()).await;
        rec.clear();
        std::fs::write(Path::new(&root).join(".git").join("objects").join("ab"), "x").unwrap();
        std::fs::write(Path::new(&root).join(".git").join("HEAD"), "ref").unwrap();
        until(|| !rec.events().is_empty()).await;
        let ev = &rec.events()[0].2;
        assert_eq!(ev["git"], true);
        assert!(ev["paths"].as_array().unwrap().is_empty(), "{ev}");
        hub.window_closed("main");
        rec.clear();
        std::fs::write(Path::new(&root).join("later.txt"), "x").unwrap();
        tokio::time::sleep(Duration::from_millis(400)).await;
        assert!(rec.events().is_empty(), "a closed window's watcher is gone");
    }

    #[test]
    fn git_paths_are_sorted_out() {
        assert_eq!(git_inside(".git").as_deref(), Some(""));
        assert_eq!(git_inside("sub/.git/refs/heads/main").as_deref(), Some("refs/heads/main"));
        assert_eq!(git_inside("a/.gitignore"), None);
        assert_eq!(rel_under("C:\\R", "c:\\r\\a\\b.txt").as_deref(), Some("a\\b.txt"));
        assert_eq!(rel_under("C:\\R", "C:\\Rx\\b"), None);
    }
}
