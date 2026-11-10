//! Port of main/attachments.js. Files pasted or dropped into the chat. A real file on disk is used
//! where it is; data with no file behind it (a screenshot on the clipboard) is saved under
//! <userData>/attachments/<date>/, and day folders older than KEEP_DAYS are removed on start. Messages
//! carry images and PDFs inline and every file as a path (see Chats.content in claude.js).
//!
//! IPC payloads are JSON here: `bytes` arrives as a number array (renderer/stage-tauri.js `plain`) and
//! image() answers its bytes the same way.
use crate::node::{self, field, truthy};
use crate::Shell;
use cdt_core::file_types;
use serde_json::{json, Value};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const KEEP_DAYS: i64 = 14;
pub const MAX_BYTES: usize = 200 * 1024 * 1024;
pub const IMAGE_VIEW_MAX: u64 = 25 * 1024 * 1024;

/// The channels call() answers.
pub const CHANNELS: &[&str] = &["attach:save", "attach:info", "attach:image", "attach:open"];

/// FileTypes.mimeOf(p) || 'application/octet-stream'
pub fn type_of(p: &str) -> String {
    file_types::mime_of(p).unwrap_or("application/octet-stream").to_string()
}

/// new Date().toISOString().slice(0, 10): the UTC day.
fn day(t: chrono::DateTime<chrono::Utc>) -> String {
    t.format("%Y-%m-%d").to_string()
}

/// Buffer.from(bytes || []): a number array (each value & 255), a string (UTF-8), or an object keyed
/// by index (a typed array that went through JSON as-is).
fn bytes_of(v: &Value) -> Vec<u8> {
    match v {
        Value::Array(a) => a.iter().map(|x| x.as_f64().map(|f| (f as i64 & 255) as u8).unwrap_or(0)).collect(),
        Value::String(s) => s.as_bytes().to_vec(),
        Value::Object(o) => {
            let mut out: Vec<(usize, u8)> = o.iter().filter_map(|(k, x)| Some((k.parse().ok()?, x.as_f64().map(|f| (f as i64 & 255) as u8)?))).collect();
            out.sort_by_key(|x| x.0);
            out.into_iter().map(|x| x.1).collect()
        }
        _ => Vec::new(),
    }
}

/// /[^\w.\- ]+/g -> '_'
fn safe_name(name: &str) -> String {
    let mut out = String::new();
    let mut run = false;
    for c in name.chars() {
        if c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-' || c == ' ' {
            out.push(c);
            run = false;
        } else if !run {
            out.push('_');
            run = true;
        }
    }
    out
}

pub struct Attachments {
    pub root: PathBuf,
    shell: Arc<dyn Shell>,
}

impl Attachments {
    pub fn new(user_dir: &Path, shell: Arc<dyn Shell>) -> Self {
        Attachments { root: user_dir.join("attachments"), shell }
    }

    /// save({ name, type, bytes }). An unexpected write error is Err (main.js turns it into
    /// { ok: false, error }).
    pub fn save(&self, item: &Value) -> Result<Value, String> {
        let buf = bytes_of(field(item, "bytes"));
        if buf.is_empty() {
            return Ok(json!({ "ok": false, "error": "The pasted item was empty." }));
        }
        if buf.len() > MAX_BYTES {
            return Ok(json!({ "ok": false, "error": "That item is larger than 200 MB." }));
        }
        let ty = node::str_or_empty(field(item, "type"));
        let mut safe = node::utf16_prefix(node::js_trim(&safe_name(&node::str_or_empty(field(item, "name")))), 80).to_string();
        if safe.is_empty() || node::extname(&safe).is_empty() {
            let ext = file_types::ext_for(&ty).unwrap_or("bin");
            safe = format!("{}.{ext}", if safe.is_empty() { "pasted" } else { &safe });
        }
        let dir = self.root.join(day(chrono::Utc::now()));
        let dir_s = node::path_str(&dir);
        std::fs::create_dir_all(&dir).map_err(|e| node::err_msg(&e, "mkdir", &dir_s))?;
        // HHMMSS-name; two pastes with one name in the same second get -2, -3… and never overwrite each
        // other (create_new fails on an existing file, so two saves at once cannot both take one name).
        let stem = format!("{}-{safe}", chrono::Local::now().format("%H%M%S"));
        let ext = node::extname(&stem);
        let mut file = None;
        for n in 1..1000 {
            let name = if n == 1 { stem.clone() } else { format!("{}-{n}{ext}", &stem[..stem.len() - ext.len()]) };
            let f = node::join(&[&dir_s, &name]);
            match std::fs::OpenOptions::new().write(true).create_new(true).open(&f) {
                Ok(mut h) => {
                    h.write_all(&buf).map_err(|e| node::err_msg(&e, "write", &f))?;
                    file = Some(f);
                    break;
                }
                Err(e) if node::err_code(&e) == "EEXIST" => continue,
                Err(e) => return Err(node::err_msg(&e, "open", &f)),
            }
        }
        let Some(file) = file else {
            return Ok(json!({ "ok": false, "error": "Too many attachments with that name this second." }));
        };
        let ty = if ty.is_empty() { type_of(&file) } else { ty };
        Ok(json!({ "ok": true, "path": file, "name": safe, "type": ty, "size": buf.len() }))
    }

    pub fn info(&self, p: &str) -> Value {
        match std::fs::metadata(p) {
            Ok(st) if !st.is_file() => json!({ "ok": false, "error": "That is a folder, not a file." }),
            Ok(st) => json!({ "ok": true, "path": p, "name": node::basename(p), "type": type_of(p), "size": st.len() }),
            Err(_) => json!({ "ok": false, "error": "That file no longer exists." }),
        }
    }

    /// An image's bytes for the page's viewer (a sent message's chip). Images only, up to IMAGE_VIEW_MAX.
    pub fn image(&self, p: &str) -> Value {
        let i = self.info(p);
        if !truthy(&i["ok"]) {
            return i;
        }
        let ty = i["type"].as_str().unwrap_or("");
        if !ty.starts_with("image/") {
            return json!({ "ok": false, "error": "That file is not an image." });
        }
        if i["size"].as_u64().unwrap_or(0) > IMAGE_VIEW_MAX {
            return json!({ "ok": false, "error": "That image is larger than 25 MB." });
        }
        match std::fs::read(p) {
            Ok(bytes) => json!({ "ok": true, "path": i["path"], "name": i["name"], "type": ty, "bytes": bytes }),
            Err(_) => json!({ "ok": false, "error": "Could not read that image." }),
        }
    }

    pub fn prune(&self) {
        let cutoff = day(chrono::Utc::now() - chrono::Duration::days(KEEP_DAYS));
        let Ok(rd) = std::fs::read_dir(&self.root) else { return };
        let date = regex::Regex::new(r"^\d{4}-\d{2}-\d{2}$").ok();
        for d in rd.flatten() {
            let name = d.file_name().to_string_lossy().into_owned();
            if date.as_ref().is_some_and(|r| r.is_match(&name)) && name < cutoff {
                // In use: next start.
                let p = d.path();
                if std::fs::remove_dir_all(&p).is_err() {
                    let _ = std::fs::remove_file(&p);
                }
            }
        }
    }

    // ───── IPC ────────────────────────────────────────────────────
    /// main.js attach:* handlers, with the page's raw arguments.
    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> cdt_core::CallResult {
        let p = node::arg_str(args, 0);
        match name {
            "attach:save" => {
                let item = node::arg(args, 0);
                Ok(self.save(&item).unwrap_or_else(|e| json!({ "ok": false, "error": e })))
            }
            "attach:info" => Ok(self.info(&p)),
            "attach:image" => Ok(self.image(&p)),
            "attach:open" => {
                let i = self.info(&p);
                if truthy(&i["ok"]) {
                    self.shell.show_item_in_folder(i["path"].as_str().unwrap_or(""));
                }
                Ok(i)
            }
            _ => Err(crate::unknown(name)),
        }
    }
    // ─────────────────────────────────────────────────────────
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NoShell;

    #[test]
    fn two_pastes_with_one_name_in_the_same_second_keep_both_files() {
        let dir = tempfile::tempdir().unwrap();
        let a = Attachments::new(dir.path(), Arc::new(NoShell));
        let saved: Vec<Value> = [1u8, 2, 3].iter().map(|n| a.save(&json!({ "name": "image.png", "type": "image/png", "bytes": [n] })).unwrap()).collect();
        for r in &saved {
            assert_eq!(r["ok"], true, "{r}");
        }
        let paths: Vec<&str> = saved.iter().map(|r| r["path"].as_str().unwrap()).collect();
        assert_eq!(paths.iter().collect::<std::collections::HashSet<_>>().len(), 3);
        assert_eq!(paths.iter().map(|p| std::fs::read(p).unwrap()[0]).collect::<Vec<_>>(), [1, 2, 3]);
        let base = |p: &str| node::basename(p);
        if base(paths[0])[..6] == base(paths[2])[..6] {
            let re = regex::Regex::new(r"^\d{6}-image-2\.png$").unwrap();
            assert!(re.is_match(&base(paths[1])), "{}", base(paths[1]));
            let re = regex::Regex::new(r"^\d{6}-image-3\.png$").unwrap();
            assert!(re.is_match(&base(paths[2])));
        }
    }

    #[test]
    fn names_types_and_refusals() {
        let dir = tempfile::tempdir().unwrap();
        let a = Attachments::new(dir.path(), Arc::new(NoShell));
        assert_eq!(a.save(&json!({ "bytes": [] })).unwrap()["error"], "The pasted item was empty.");
        let r = a.save(&json!({ "name": "my shot?.", "type": "image/jpeg", "bytes": [1] })).unwrap();
        assert_eq!(r["name"], "my shot_.");
        let r = a.save(&json!({ "name": "", "type": "", "bytes": [1, 2] })).unwrap();
        assert_eq!(r["name"], "pasted.bin");
        assert_eq!(r["type"], "application/octet-stream");
        assert_eq!(r["size"], 2);
        let r = a.save(&json!({ "name": "a b", "type": "image/png", "bytes": [1] })).unwrap();
        assert_eq!(r["name"], "a b.png");
        let p = r["path"].as_str().unwrap().to_string();
        let i = a.info(&p);
        assert_eq!(i["type"], "image/png");
        assert_eq!(i["size"], 1);
        assert_eq!(a.image(&p)["bytes"], json!([1]));
        assert_eq!(a.info(&dir.path().to_string_lossy())["error"], "That is a folder, not a file.");
        assert_eq!(a.info("C:\\nope\\x.png")["error"], "That file no longer exists.");
        let txt = dir.path().join("t.txt");
        std::fs::write(&txt, "x").unwrap();
        assert_eq!(a.image(&txt.to_string_lossy())["error"], "That file is not an image.");
    }

    #[test]
    fn prune_removes_old_day_folders_only() {
        let dir = tempfile::tempdir().unwrap();
        let a = Attachments::new(dir.path(), Arc::new(NoShell));
        let old = a.root.join("2000-01-01");
        let other = a.root.join("keep-me");
        let today = a.root.join(day(chrono::Utc::now()));
        for d in [&old, &other, &today] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(old.join("x.png"), "x").unwrap();
        a.prune();
        assert!(!old.exists());
        assert!(other.exists() && today.exists());
    }
}
