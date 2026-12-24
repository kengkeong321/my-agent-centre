//! The chats that are working right now (a turn, or a background task they wait for), saved to disk as
//! that changes. A chat ends with this app, and the app can end with no warning: a crash, a kill, and
//! "Restart to update", whose installer exits the process without the quit path. So the list is not
//! written at quit; whatever it still holds at the next start was cut off, and claude.rs continues it.
use crate::claude_stream::lock;
use serde_json::{json, Value};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const FILE: &str = "working-chats.json";
/// Continued this often without finishing a turn once: something ends it every time, so it is left to the user.
pub const MAX_TRIES: u64 = 3;
/// The entrypoint the CLI writes in the transcripts of this app's chats.
const OURS: &str = "sdk-ts";
const TAIL_BYTES: u64 = 256 * 1024;

/// A working chat: what it takes to resume it as it was.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct Entry {
    pub session_id: String,
    pub cwd: String,
    pub mode: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub ultracode: bool,
    /// Times it was continued since it last finished a turn.
    pub tries: u64,
}

impl Entry {
    fn to_json(&self) -> Value {
        json!({ "sessionId": self.session_id, "cwd": self.cwd, "mode": self.mode, "model": self.model, "effort": self.effort, "ultracode": self.ultracode, "tries": self.tries })
    }
    fn from_json(v: &Value) -> Option<Entry> {
        let s = |k: &str| v[k].as_str().filter(|s| !s.is_empty()).map(String::from);
        Some(Entry {
            session_id: s("sessionId")?,
            cwd: s("cwd")?,
            mode: s("mode").unwrap_or_else(|| "default".into()),
            model: s("model"),
            effort: s("effort"),
            ultracode: v["ultracode"] == json!(true),
            tries: v["tries"].as_u64().unwrap_or(0),
        })
    }
}

/// The saved list. Without a file (tests, before the app sets one) it only lives in memory.
#[derive(Default)]
pub struct Unfinished {
    st: Mutex<(Option<PathBuf>, Vec<Entry>)>,
}

impl Unfinished {
    /// Reads what the last run left, and saves to `file` from now on.
    pub fn open(&self, file: PathBuf) {
        let left: Vec<Value> = std::fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        let mut st = lock(&self.st);
        st.1 = left.iter().filter_map(Entry::from_json).collect();
        st.0 = Some(file);
    }

    pub fn list(&self) -> Vec<Entry> {
        lock(&self.st).1.clone()
    }

    pub fn get(&self, session_id: &str) -> Option<Entry> {
        lock(&self.st).1.iter().find(|e| e.session_id == session_id).cloned()
    }

    pub fn put(&self, e: Entry) {
        let mut st = lock(&self.st);
        match st.1.iter_mut().find(|x| x.session_id == e.session_id) {
            Some(x) if *x == e => return,
            Some(x) => *x = e,
            None => st.1.push(e),
        }
        save(&st);
    }

    pub fn remove(&self, session_id: &str) {
        let mut st = lock(&self.st);
        let n = st.1.len();
        st.1.retain(|e| e.session_id != session_id);
        if st.1.len() != n {
            save(&st);
        }
    }

    pub fn clear(&self) {
        let mut st = lock(&self.st);
        if !st.1.is_empty() {
            st.1.clear();
            save(&st);
        }
    }
}

/// Written beside the file and renamed, so a kill in the middle leaves the old list whole.
fn save(st: &(Option<PathBuf>, Vec<Entry>)) {
    let Some(file) = &st.0 else { return };
    let tmp = file.with_extension("json.tmp");
    let list = Value::Array(st.1.iter().map(Entry::to_json).collect());
    if let Err(e) = std::fs::write(&tmp, list.to_string()).and_then(|_| std::fs::rename(&tmp, file)) {
        eprintln!("working chats: could not save: {e}");
    }
}

/// The session was carried on in another program (a terminal, VS Code) after this app's chat was cut off:
/// the last transcript line that names a program names another one. Continuing it here would split it.
pub fn taken_over(projects: &Path, session_id: &str) -> bool {
    let name = format!("{session_id}.jsonl");
    let Some(file) = std::fs::read_dir(projects).ok().and_then(|d| d.flatten().map(|d| d.path().join(&name)).find(|p| p.exists())) else { return false };
    let tail = || -> std::io::Result<Vec<u8>> {
        let mut f = std::fs::File::open(&file)?;
        let len = f.metadata()?.len();
        f.seek(SeekFrom::Start(len.saturating_sub(TAIL_BYTES)))?;
        let mut b = vec![];
        f.read_to_end(&mut b)?;
        Ok(b)
    };
    let tail = tail().unwrap_or_default();
    let last = String::from_utf8_lossy(&tail).lines().rev().filter_map(|l| serde_json::from_str::<Value>(l).ok()).find_map(|v| v["entrypoint"].as_str().map(String::from));
    last.is_some_and(|e| e != OURS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str) -> Entry {
        Entry { session_id: id.into(), cwd: "C:/x".into(), mode: "bypassPermissions".into(), model: Some("opus".into()), effort: None, ultracode: true, tries: 1 }
    }

    #[test]
    fn a_new_run_reads_what_the_last_one_left() {
        let d = tempfile::tempdir().unwrap();
        let file = d.path().join(FILE);
        let a = Unfinished::default();
        a.open(file.clone());
        a.put(entry("s1"));
        a.put(entry("s2"));
        a.put(Entry { mode: "plan".into(), ..entry("s1") });
        a.remove("s2");
        // No close, no quit: the file is already right.
        let b = Unfinished::default();
        b.open(file.clone());
        assert_eq!(b.list(), vec![Entry { mode: "plan".into(), ..entry("s1") }]);
        b.clear();
        a.open(file.clone());
        assert!(a.list().is_empty());
        std::fs::write(&file, "not json").unwrap();
        a.open(file);
        assert!(a.list().is_empty(), "a broken file is an empty list");
    }

    #[test]
    fn a_session_another_program_carried_on_is_taken_over() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("C--x");
        std::fs::create_dir_all(&p).unwrap();
        let write = |s: &str| std::fs::write(p.join("s1.jsonl"), s).unwrap();
        assert!(!taken_over(d.path(), "s1"), "no transcript");
        write("{\"entrypoint\":\"cli\"}\n{\"entrypoint\":\"sdk-ts\"}\n{\"type\":\"summary\"}\n");
        assert!(!taken_over(d.path(), "s1"));
        write("{\"entrypoint\":\"sdk-ts\"}\n{\"entrypoint\":\"claude-vscode\"}\n");
        assert!(taken_over(d.path(), "s1"));
    }
}
