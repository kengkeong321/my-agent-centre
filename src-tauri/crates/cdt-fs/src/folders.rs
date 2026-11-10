//! Port of main/folders.js. Project folder choice: native dialog (injected, the app owns it), path
//! validation, and the quick list (config repos, folders that already have Claude transcripts,
//! recently used).
use crate::node::{self, field, truthy};
use crate::watcher::{ignore_regex, projects_root};
use crate::{GetConfig, PickFn, Shell};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

pub const CHANNELS: &[&str] = &["folders:pick", "folders:validate", "folders:known", "folders:exists", "folders:hide", "folders:unhide", "folders:open"];

/// One spelling per folder: case and trailing slashes do not make a different folder on Windows.
pub fn folder_key(p: &Value) -> String {
    match p {
        Value::String(s) => node::js_trim(s).to_lowercase().trim_end_matches(['\\', '/']).to_string(),
        _ => String::new(),
    }
}

/// validate(p): { ok, path (the real path), name } or { ok: false, error }.
pub fn validate(p: &Value) -> Value {
    let s = node::str_or_empty(p);
    let mut raw = node::js_trim(&s).to_string();
    // /^"(.*)"$/: '.' stops at line ends, so a quoted value with one inside keeps its quotes.
    if raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"') && !raw[1..raw.len() - 1].contains(['\n', '\r', '\u{2028}', '\u{2029}']) {
        raw = raw[1..raw.len() - 1].to_string();
    }
    if raw.is_empty() {
        return json!({ "ok": false, "error": "Enter a folder path." });
    }
    let Ok(full) = node::realpath(&node::resolve_cwd(&raw)) else {
        return json!({ "ok": false, "error": "That folder does not exist." });
    };
    match std::fs::metadata(&full) {
        Ok(m) if !m.is_dir() => json!({ "ok": false, "error": "That path is a file, not a folder." }),
        Ok(_) => json!({ "ok": true, "path": full, "name": node::basename(&full) }),
        Err(_) => json!({ "ok": false, "error": "That folder does not exist." }),
    }
}

pub struct Folders {
    pub recent_path: PathBuf,
    pub hidden_path: PathBuf,
    /// ~/.claude/projects (PROJECTS_ROOT); tests point it elsewhere.
    pub projects_root: PathBuf,
    get_config: GetConfig,
    pick: PickFn,
    shell: Arc<dyn Shell>,
    cwd_cache: Mutex<HashMap<String, Option<String>>>,
}

impl Folders {
    pub fn new(user_dir: &Path, get_config: GetConfig, pick: PickFn, shell: Arc<dyn Shell>) -> Self {
        Folders {
            recent_path: user_dir.join("recent.json"),
            hidden_path: user_dir.join("hidden-folders.json"),
            projects_root: projects_root(),
            get_config,
            pick,
            shell,
            cwd_cache: Mutex::default(),
        }
    }

    /// The dialog in `window`; a choice is validated, and choosing a removed folder again brings it
    /// back to the list. null when canceled.
    pub async fn pick(&self, window: &str, default_path: &Value) -> Value {
        let def = Some(node::str_or_empty(default_path)).filter(|s| !s.is_empty());
        let Some(chosen) = (self.pick)(window.to_string(), def).await else { return Value::Null };
        let v = self.validate(&Value::String(chosen));
        if truthy(&v["ok"]) {
            self.unhide(&v["path"]);
        }
        v
    }

    pub fn validate(&self, p: &Value) -> Value {
        validate(p)
    }

    /// Which of these paths are folders that exist now: one boolean per path, in order. Lets a list
    /// built from session history (renderer) leave out folders that were deleted or moved.
    pub async fn exists(&self, paths: &Value) -> Value {
        let list = paths.as_array().cloned().unwrap_or_default();
        let mut out = Vec::with_capacity(list.len());
        for p in list {
            let ok = match p.as_str() {
                Some(s) if !s.is_empty() => tokio::fs::metadata(s).await.map(|m| m.is_dir()).unwrap_or(false),
                _ => false,
            };
            out.push(Value::Bool(ok));
        }
        Value::Array(out)
    }

    pub fn recent(&self) -> Vec<String> {
        read_strings(&self.recent_path).unwrap_or_default()
    }

    /// Folders the user removed from the quick list. Stored as keys (lower case, no trailing slash),
    /// so a folder stays removed whichever list (recent, config, has sessions) would have offered it.
    /// Removing never touches the config repos or the transcripts; choosing the folder again
    /// un-removes it.
    pub fn hidden(&self) -> BTreeSet<String> {
        read_strings(&self.hidden_path).unwrap_or_default().into_iter().collect()
    }

    fn save_hidden(&self, set: &BTreeSet<String>) -> Result<(), String> {
        let dir = node::path_str(self.hidden_path.parent().unwrap_or(Path::new(".")));
        std::fs::create_dir_all(&dir).map_err(|e| node::err_msg(&e, "mkdir", &dir))?;
        let list: Vec<&String> = set.iter().collect();
        let text = serde_json::to_string_pretty(&list).unwrap_or_else(|_| "[]".into());
        std::fs::write(&self.hidden_path, text).map_err(|e| node::err_msg(&e, "open", &node::path_str(&self.hidden_path)))
    }

    pub fn hide(&self, p: &Value) -> Value {
        let key = folder_key(p);
        if key.is_empty() {
            return json!({ "ok": false, "error": "No folder given." });
        }
        let mut set = self.hidden();
        set.insert(key);
        match self.save_hidden(&set) {
            Ok(()) => json!({ "ok": true }),
            Err(e) => json!({ "ok": false, "error": format!("Could not save the folder list: {e}") }),
        }
    }

    pub fn unhide(&self, p: &Value) -> Value {
        let key = folder_key(p);
        let mut set = self.hidden();
        if key.is_empty() || !set.remove(&key) {
            return json!({ "ok": true });
        }
        match self.save_hidden(&set) {
            Ok(()) => json!({ "ok": true }),
            Err(e) => json!({ "ok": false, "error": format!("Could not save the folder list: {e}") }),
        }
    }

    /// A transcript folder name loses information (every ':' '\' '/' becomes '-'), so read the real
    /// cwd out of the newest transcript instead of decoding the name.
    pub fn cwd_of_project_dir(&self, dir_name: &str) -> Option<String> {
        if let Some(c) = self.cwd_cache.lock().unwrap_or_else(|e| e.into_inner()).get(dir_name) {
            return c.clone();
        }
        let cwd = (|| -> Option<String> {
            let dir = self.projects_root.join(dir_name);
            let mut newest: Option<(PathBuf, std::time::SystemTime)> = None;
            for e in std::fs::read_dir(&dir).ok()? {
                let e = e.ok()?;
                if !e.file_name().to_string_lossy().ends_with(".jsonl") {
                    continue;
                }
                let t = std::fs::metadata(e.path()).ok()?.modified().ok()?; // one unreadable: folder unknown
                if newest.as_ref().is_none_or(|n| t > n.1) {
                    newest = Some((e.path(), t));
                }
            }
            let (file, _) = newest?;
            let mut buf = vec![0u8; 65536];
            let mut f = std::fs::File::open(file).ok()?;
            let mut len = 0;
            while len < buf.len() {
                match f.read(&mut buf[len..]) {
                    Ok(0) => break,
                    Ok(n) => len += n,
                    Err(_) => return None,
                }
            }
            // The first cwd; strict: a value that does not decode leaves the folder unknown.
            cdt_logic::record_facts::cwd_in(&String::from_utf8_lossy(&buf[..len]), false, true)
        })();
        self.cwd_cache.lock().unwrap_or_else(|e| e.into_inner()).insert(dir_name.to_string(), cwd.clone());
        cwd
    }

    pub fn known(&self) -> Value {
        let mut seen: std::collections::HashSet<String> = self.hidden().into_iter().collect(); // a removed folder counts as already listed
        let mut out = Vec::new();
        let mut add = |p: &str, name: Option<&Value>, kind: &str| {
            if p.is_empty() {
                return;
            }
            let key = folder_key(&Value::String(p.to_string()));
            if !seen.insert(key) {
                return;
            }
            let name = name.filter(|n| truthy(n)).cloned().unwrap_or_else(|| Value::String(node::basename(p)));
            out.push(json!({ "path": p, "name": name, "kind": kind, "exists": Path::new(p).exists() }));
        };
        for p in self.recent() {
            add(&p, None, "recent");
        }
        let cfg = (self.get_config)();
        if let Value::Array(repos) = field(&cfg, "repos") {
            for r in repos {
                if let Some(p) = r.get("path").filter(|p| truthy(p)) {
                    add(&node::js_string(p), r.get("name"), "repo");
                }
            }
        }
        let ignore = ignore_regex(&cfg);
        if let Ok(rd) = std::fs::read_dir(&self.projects_root) {
            for d in rd.flatten() {
                let name = d.file_name().to_string_lossy().into_owned();
                if d.file_type().is_ok_and(|t| t.is_dir()) && !ignore.as_ref().is_some_and(|r| r.test(&name)) {
                    if let Some(c) = self.cwd_of_project_dir(&name) {
                        add(&c, None, "claude");
                    }
                }
            }
        }
        Value::Array(out)
    }

    // ───── IPC ────────────────────────────────────────────────────
    pub async fn call(&self, name: &str, args: &[Value], window: &str) -> cdt_core::CallResult {
        let a = node::arg(args, 0);
        Ok(match name {
            "folders:pick" => self.pick(window, &a).await,
            "folders:validate" => self.validate(&a),
            "folders:known" => self.known(),
            "folders:exists" => self.exists(&a).await,
            "folders:hide" => self.hide(&a),
            "folders:unhide" => self.unhide(&a),
            "folders:open" => {
                let v = self.validate(&a);
                if truthy(&v["ok"]) {
                    self.shell.open_path(v["path"].as_str().unwrap_or(""));
                }
                v
            }
            _ => return Err(crate::unknown(name)),
        })
    }
    // ─────────────────────────────────────────────────────────
}

/// A JSON array's strings; None when the file is missing, corrupt or not an array.
fn read_strings(file: &Path) -> Option<Vec<String>> {
    let v: Value = serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()?;
    Some(v.as_array()?.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NoShell;

    fn folders(dir: &Path, cfg: Value, pick: Option<String>) -> Folders {
        let p: PickFn = Arc::new(move |_, _| {
            let c = pick.clone();
            Box::pin(async move { c })
        });
        let mut f = Folders::new(dir, Arc::new(move || cfg.clone()), p, Arc::new(NoShell));
        f.projects_root = dir.join("projects");
        f
    }

    #[tokio::test]
    async fn exists_answers_one_boolean_per_path_in_order() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join("a.txt");
        std::fs::write(&file, "x").unwrap();
        let f = folders(d.path(), json!({}), None);
        let missing = d.path().join("gone");
        let got = f.exists(&json!([d.path().to_string_lossy(), missing.to_string_lossy(), file.to_string_lossy(), "", null])).await;
        assert_eq!(got, json!([true, false, false, false, false]));
        assert_eq!(f.exists(&Value::Null).await, json!([]), "a non-array asks about nothing");
    }

    #[tokio::test]
    async fn validate_pick_hide_and_known() {
        let d = tempfile::tempdir().unwrap();
        let real = node::realpath(&d.path().to_string_lossy()).unwrap();
        let repo = node::join(&[&real, "Repo"]);
        std::fs::create_dir(&repo).unwrap();
        std::fs::write(node::join(&[&real, "f.txt"]), "x").unwrap();
        assert_eq!(validate(&json!("")), json!({ "ok": false, "error": "Enter a folder path." }));
        assert_eq!(validate(&json!(format!("\"{}\"", repo.to_lowercase()))), json!({ "ok": true, "path": repo, "name": "Repo" }));
        assert_eq!(validate(&json!(node::join(&[&real, "f.txt"])))["error"], "That path is a file, not a folder.");
        assert_eq!(validate(&json!(node::join(&[&real, "nope"])))["error"], "That folder does not exist.");

        // A transcript folder whose newest transcript names the folder.
        let pdir = d.path().join("projects").join("C--x-Repo");
        std::fs::create_dir_all(&pdir).unwrap();
        let line = json!({ "type": "user", "cwd": repo }).to_string();
        std::fs::write(pdir.join("a.jsonl"), format!("{line}\n")).unwrap();
        std::fs::create_dir_all(d.path().join("projects").join("skip-me")).unwrap();
        let other = node::join(&[&real, "other"]);
        std::fs::write(&d.path().join("recent.json"), json!([other, 5]).to_string()).unwrap();
        let f = folders(d.path(), json!({ "repos": [{ "path": repo.to_uppercase(), "name": "Mine" }], "watcher": { "ignoreProjectRegex": "^SKIP" } }), Some(repo.clone()));
        let k = f.known();
        assert_eq!(k, json!([
            { "path": other, "name": "other", "kind": "recent", "exists": false },
            { "path": repo.to_uppercase(), "name": "Mine", "kind": "repo", "exists": true },
        ]), "the transcript folder is the same folder as the repo, by key");

        assert_eq!(f.hide(&json!(format!("{}\\", other))), json!({ "ok": true }));
        assert_eq!(f.hide(&json!("  ")), json!({ "ok": false, "error": "No folder given." }));
        assert_eq!(f.known().as_array().unwrap().len(), 1);
        assert_eq!(std::fs::read_to_string(&f.hidden_path).unwrap(), format!("[\n  {}\n]", json!(other.to_lowercase())));
        f.hide(&json!(repo));
        assert_eq!(f.known(), json!([]), "a hidden repo is not offered again as a transcript folder either");
        let v = f.call("folders:pick", &[Value::Null], "main").await.unwrap();
        assert_eq!(v["path"], repo.as_str());
        assert_eq!(f.known().as_array().unwrap().len(), 1, "picking a removed folder brings it back");
        assert_eq!(folders(d.path(), json!({}), None).pick("main", &Value::Null).await, Value::Null);
    }
}
