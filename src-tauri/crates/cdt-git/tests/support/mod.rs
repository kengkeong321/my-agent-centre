// Port of test/support/git-repos.js: scratch git repositories shared by the git test files.
#![allow(dead_code)]
use cdt_git::git::{Git, Trash};
use cdt_git::npath;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;

pub fn has_git() -> bool {
    Command::new("git").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
}

/// A fresh folder under the OS temp dir, by its real path; removed when dropped.
pub struct Tmp(pub tempfile::TempDir, pub String);
impl Tmp {
    pub fn new(prefix: &str) -> Self {
        let t = tempfile::Builder::new().prefix(prefix).tempdir().expect("temp dir");
        let p = npath::realpath(&t.path().to_string_lossy()).expect("realpath");
        Tmp(t, p)
    }
    pub fn path(&self) -> &str {
        &self.1
    }
    pub fn join(&self, n: &str) -> String {
        npath::join(&self.1, n)
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        // git's pack files are read-only: clear that so the folder can go.
        for e in walk(&self.1) {
            if let Ok(m) = std::fs::metadata(&e) {
                let mut p = m.permissions();
                #[allow(clippy::permissions_set_readonly_false)]
                p.set_readonly(false);
                let _ = std::fs::set_permissions(&e, p);
            }
        }
    }
}
fn walk(d: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(d) {
        for e in rd.flatten() {
            let p = e.path();
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                out.extend(walk(&p.to_string_lossy()));
            }
            out.push(p);
        }
    }
    out
}

/// git in dir; panics with git's message when it fails.
pub fn sh(dir: &str, args: &[&str]) -> String {
    let o = Command::new("git").args(args).current_dir(dir).output().expect("git runs");
    assert!(o.status.success(), "git {} failed: {}", args.join(" "), String::from_utf8_lossy(&o.stderr));
    String::from_utf8_lossy(&o.stdout).into_owned()
}
/// git in dir; Ok(stdout) or Err(stderr).
pub fn try_sh(dir: &str, args: &[&str]) -> Result<String, String> {
    let o = Command::new("git").args(args).current_dir(dir).output().expect("git runs");
    if o.status.success() {
        Ok(String::from_utf8_lossy(&o.stdout).into_owned())
    } else {
        Err(String::from_utf8_lossy(&o.stderr).into_owned())
    }
}

pub fn write(dir: &str, n: &str, t: impl AsRef<[u8]>) {
    let f = npath::join(dir, n);
    std::fs::create_dir_all(npath::dirname(&f)).expect("mkdir");
    std::fs::write(f, t).expect("write");
}
pub fn read(dir: &str, n: &str) -> String {
    std::fs::read_to_string(npath::join(dir, n)).expect("read")
}
pub fn exists(dir: &str, n: &str) -> bool {
    std::path::Path::new(&npath::join(dir, n)).exists()
}

/// A trash that deletes (the JS tests' fs.rmSync).
pub fn rm_trash() -> Trash {
    Arc::new(|p: PathBuf| {
        Box::pin(async move {
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(&p);
            } else {
                let _ = std::fs::remove_file(&p);
            }
            Ok(())
        })
    })
}
pub fn git() -> Git {
    Git::with_trash(Arc::new(cdt_core::Null), rm_trash())
}
pub fn v(s: &str) -> Value {
    Value::String(s.to_string())
}

pub fn init_repo(dir: &str) {
    sh(dir, &["init", "-q", "-b", "main"]);
    sh(dir, &["config", "user.name", "Test"]);
    sh(dir, &["config", "user.email", "t@example.com"]);
    sh(dir, &["config", "commit.gpgsign", "false"]);
    sh(dir, &["config", "core.autocrlf", "false"]);
}

/// A scratch repository with commits one..five, each adding its own file.
pub struct History {
    pub tmp: Tmp,
    pub dir: String,
    pub g: Git,
    pub shas: HashMap<&'static str, String>,
}
impl History {
    pub fn sh(&self, args: &[&str]) -> String {
        sh(&self.dir, args)
    }
    pub fn subjects(&self) -> Vec<String> {
        self.sh(&["log", "--format=%s"]).trim().split('\n').map(str::to_string).collect()
    }
    pub fn sha(&self, n: &str) -> String {
        self.shas[n].clone()
    }
    pub fn head(&self, rev: &str) -> String {
        self.sh(&["rev-parse", rev]).trim().to_string()
    }
}
pub fn history_repo(prefix: &str) -> History {
    let tmp = Tmp::new(prefix);
    let dir = tmp.path().to_string();
    init_repo(&dir);
    let mut shas = HashMap::new();
    for n in ["one", "two", "three", "four", "five"] {
        write(&dir, &format!("{n}.txt"), format!("{n}\n"));
        sh(&dir, &["add", "-A"]);
        sh(&dir, &["commit", "-qm", n, "-m", &format!("body of {n}")]);
        shas.insert(n, sh(&dir, &["rev-parse", "HEAD"]).trim().to_string());
    }
    History { tmp, dir, g: git(), shas }
}

/// history_repo's one..five pushed to a bare origin (main), with a helper to commit one file.
pub struct Remote {
    pub h: History,
    pub remote_tmp: Tmp,
    pub remote: String,
}
impl std::ops::Deref for Remote {
    type Target = History;
    fn deref(&self) -> &History {
        &self.h
    }
}
impl Remote {
    pub fn commit(&self, n: &str, t: &str, msg: Option<&str>) -> String {
        write(&self.dir, n, t);
        self.sh(&["add", "-A"]);
        self.sh(&["commit", "-qm", msg.unwrap_or(n)]);
        self.head("HEAD")
    }
}
pub fn remote_repo(prefix: &str) -> Remote {
    let h = history_repo(prefix);
    let remote_tmp = Tmp::new(&format!("{prefix}bare-"));
    let remote = remote_tmp.path().to_string();
    sh(&remote, &["init", "-q", "--bare", "-b", "main"]);
    h.sh(&["remote", "add", "origin", &remote]);
    h.sh(&["push", "-q", "-u", "origin", "main"]);
    Remote { h, remote_tmp, remote }
}

/// value["k"] as a string.
pub fn s(v: &Value, k: &str) -> String {
    v[k].as_str().unwrap_or("").to_string()
}
pub fn ok(v: &Value) -> bool {
    v["ok"] == Value::Bool(true)
}
#[macro_export]
macro_rules! assert_ok {
    ($v:expr) => {{
        let v = &$v;
        assert!(v["ok"] == serde_json::Value::Bool(true), "{}", v);
    }};
}
