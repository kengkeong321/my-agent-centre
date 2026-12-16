//! Files and folders of the main process: the transcript watcher (watcher.rs), the folder picker
//! and quick list (folders.js), the Explorer's tree / editor I/O (explorer.js), the Search side view's
//! engine (search.js), chat attachments (attachments.js), the send queue (send-queue.js) and the
//! defined agent types (defined-agents.js). One Rust module per JS module.
//!
//! What the app owns is injected: the native folder dialog ([`PickFn`]), the shell's open / reveal
//! ([`Shell`]), git ([`GitPort`]) and the live config ([`GetConfig`]).
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

pub mod attachments;
pub mod defined_agents;
pub mod downloads;
pub mod explorer;
pub mod folders;
pub mod media;
pub mod node;
pub mod search;
pub mod send_queue;
pub mod watcher;

pub type BoxFut<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// `() => config`: the current config.json, re-read on config:reload.
pub type GetConfig = Arc<dyn Fn() -> Value + Send + Sync>;

/// `folders.validate`: realpath + is-a-folder, answering { ok, path, name } or { ok: false, error }.
pub type ValidateFn = Arc<dyn Fn(&Value) -> Value + Send + Sync>;

/// The native folder dialog: (window label, default path) -> the chosen folder, None when canceled.
/// Title 'Choose a project folder to watch', openDirectory (folders.rs pick).
pub type PickFn = Arc<dyn Fn(String, Option<String>) -> BoxFut<'static, Option<String>> + Send + Sync>;

/// The OS shell (open / reveal / trash), done by the app (tauri-plugin-opener).
pub trait Shell: Send + Sync {
    /// shell.openPath: the folder or file in its default app.
    fn open_path(&self, path: &str);
    /// shell.openExternal: Err carries the message shown after "Could not open VS Code: ".
    fn open_external(&self, url: &str) -> Result<(), String>;
    /// shell.showItemInFolder
    fn show_item_in_folder(&self, path: &str);
}

/// A Shell that does nothing (tests, screenshot runs).
pub struct NoShell;
impl Shell for NoShell {
    fn open_path(&self, _: &str) {}
    fn open_external(&self, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn show_item_in_folder(&self, _: &str) {}
}

/// git's output as Git::run answers it.
#[derive(Debug, Clone, Default)]
pub struct GitRun {
    pub code: i32,
    pub stdout: String,
    /// The output passed git.js's size cap and was cut.
    pub too_big: bool,
}

/// The two Git (dt-git) calls the Explorer and Search make. The app hands in its shared Git.
pub trait GitPort: Send + Sync {
    /// Git.statusMap(path): { ok, repo, files, dirs, reason }.
    fn status_map<'a>(&'a self, path: &'a str) -> BoxFut<'a, Value>;
    /// Git.run(cwd, args).
    fn run<'a>(&'a self, cwd: &'a str, args: &'a [&'a str]) -> BoxFut<'a, GitRun>;
}

/// The answer to a channel name a module does not handle.
pub(crate) fn unknown(ch: &str) -> String {
    format!("dt-fs: no handler for {ch}")
}

// ───── dt-git ────────────────────────────────────────────────────
/// The app's shared Git (dt-git) answers the Explorer's badges and Search's file list.
impl GitPort for dt_git::Git {
    fn status_map<'a>(&'a self, path: &'a str) -> BoxFut<'a, Value> {
        Box::pin(dt_git::Git::status_map(self, path))
    }
    fn run<'a>(&'a self, cwd: &'a str, args: &'a [&'a str]) -> BoxFut<'a, GitRun> {
        Box::pin(async move {
            let r = dt_git::Git::run(self, cwd, args, dt_git::git::RunOpts::default()).await;
            GitRun { code: r.code, stdout: r.stdout, too_big: r.too_big }
        })
    }
}
// ─────────────────────────────────────────────────────────
