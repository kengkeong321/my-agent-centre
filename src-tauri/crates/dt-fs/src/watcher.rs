//! Watch-only view of Claude Code sessions (VS Code extension, CLI, SDK) by
//! tailing the transcripts under ~/.claude/projects. Never writes anything there.
//!
//! Transcripts written within lookbackHours are live: their tail is read and fed every pollMs. Older
//! main transcripts (watcher.historyAll) are dormant: only their head is read, once, for the session
//! list's title / folder / last activity, and cached in indexFile across restarts. A dormant file is
//! promoted to live when it changes or when its transcript is opened; a live file that has gone quiet
//! past the lookback window is parked as dormant again so poll() stops stat-ing it.
//!
//! Nothing here blocks the app: the watcher runs on its own thread as a single-threaded event loop
//! (a tokio LocalSet), so the JS module's ordering carries over — state changes between awaits are
//! atomic, a large transcript is fed a chunk per turn, and one recursive watch (notify) on the
//! projects folder reports changed files, so the full stat sweep runs only at start and as a slow
//! fallback (watcher.fullScanMs). [`Core`] is the JS class; [`Watcher`] is the Send handle the app
//! holds, which forwards each call to that thread.
//!
//! Events: 'event' (session and agent events), 'tool-result' { sessionId, sigs }, 'interrupted'
//! { sessionId }, all to every window.
use crate::node::{self, field, truthy};
use dt_core::Emitter;
use dt_logic::classify::Classifier;
use dt_logic::interpret::{self, SessionState};
use dt_logic::jsregex::JsRegex;
use dt_logic::record_facts as facts;
use dt_logic::transcript::{self, Tools, Transcript};
use futures_util::future::{FutureExt, LocalBoxFuture, Shared};
use futures_util::stream::{self, StreamExt};
use serde_json::{json, Map, Value};
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::rc::{Rc, Weak};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::task::{spawn_local, AbortHandle};

/// Sessions whose transcripts stay fed between activity-pane reloads.
const VIEW_CACHE: usize = 8;
/// A live file's head read for titles that sit before its tail window...
const TITLE_HEAD: u64 = 2_000_000;
/// ...plus this much just before the tail window.
const TITLE_TAIL: u64 = 256_000;
/// A dormant file's head read for folder, host, titles and first prompt...
const DORMANT_HEAD: u64 = 256_000;
/// ...plus its end, where a late ai-title / custom-title sits.
const DORMANT_TAIL: u64 = 64_000;
/// Dormant heads read per tick on a cold start.
const HEADS_PER_TICK: usize = 25;
/// Dormant sessions emitted per tick from the index cache.
const CACHED_PER_TICK: usize = 400;
/// 2: firstPrompt falls back to the opening slash command (firstPromptIsCommand); older entries lack it.
/// 3: a skill command's args name the session, and the first ai-title is kept.
const INDEX_VERSION: i64 = 3;
/// Transcript bytes read and fed per turn of the loop.
pub const READ_CHUNK: u64 = 2 * 1024 * 1024;
/// Stats in flight at once during a sweep.
const STAT_CONCURRENCY: usize = 32;
/// Full sweep while the folder watcher reports changes.
const FULL_SCAN_MS: f64 = 60e3;
const CHANGE_DEBOUNCE_MS: u64 = 30;

pub const CHANNELS: &[&str] = &["transcript"];

/// ~/.claude/projects (PROJECTS_ROOT).
pub fn projects_root() -> PathBuf {
    dt_core::dirs::claude_dir().join("projects")
}

/// config.watcher.ignoreProjectRegex, case-blind; None when unset or invalid.
pub fn ignore_regex(config: &Value) -> Option<JsRegex> {
    let src = field(field(config, "watcher"), "ignoreProjectRegex");
    if !truthy(src) {
        return None;
    }
    JsRegex::new(&node::js_string(src), "i").ok()
}

/// The whole characters of a byte window cut out of a file. mid_start: the window starts inside the
/// file, so leading continuation bytes belong to a character before it and are dropped. A character
/// cut off at the end is dropped too. Neither edge then decodes to U+FFFD. (The live tail needs none
/// of this: it keeps the bytes after the last newline undecoded, see process_text.)
pub fn whole_utf8(buf: &[u8], mid_start: bool) -> String {
    let mut a = 0;
    if mid_start {
        while a < buf.len() && a < 3 && (buf[a] & 0xc0) == 0x80 {
            a += 1;
        }
    }
    let mut b = buf.len();
    let lo = a.max(b.saturating_sub(4));
    let mut i = b;
    while i > lo {
        i -= 1;
        let c = buf[i];
        if (c & 0xc0) == 0x80 {
            continue;
        }
        let need = if c >= 0xf0 { 4 } else if c >= 0xe0 { 3 } else if c >= 0xc0 { 2 } else { 1 };
        if b - i < need {
            b = i;
        }
        break;
    }
    String::from_utf8_lossy(&buf[a..b.max(a)]).into_owned()
}

/// The bytes in [start, end), fewer when the file is shorter.
async fn read_range(file: &str, start: u64, end: u64) -> std::io::Result<Vec<u8>> {
    let file = file.to_string();
    tokio::task::spawn_blocking(move || {
        use std::io::{Read, Seek, SeekFrom};
        let mut f = std::fs::File::open(&file)?;
        f.seek(SeekFrom::Start(start))?;
        let mut buf = Vec::with_capacity(end.saturating_sub(start) as usize);
        f.take(end.saturating_sub(start)).read_to_end(&mut buf)?;
        Ok(buf)
    })
    .await
    .unwrap_or_else(|e| Err(std::io::Error::other(e.to_string())))
}

async fn stat(file: &str) -> std::io::Result<(u64, f64)> {
    let m = tokio::fs::metadata(file).await?;
    Ok((m.len(), node::mtime_ms(&m)))
}

async fn read_json(file: &str) -> Option<Value> {
    let b = tokio::fs::read(file).await.ok()?;
    dt_logic::js::parse(&String::from_utf8_lossy(&b))
}

/// A plan file's text for the plans list, or None when it is missing or too large to show.
async fn read_plan(file: String) -> Option<String> {
    if tokio::fs::metadata(&file).await.ok()?.len() > 500_000 {
        return None;
    }
    tokio::fs::read(&file).await.ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

/// Runs f over items with at most `limit` calls in flight.
async fn each_limit<T, F, Fut>(items: Vec<T>, limit: usize, f: F)
where
    F: FnMut(T) -> Fut,
    Fut: Future<Output = ()>,
{
    stream::iter(items).for_each_concurrent(limit, f).await;
}

async fn tick() {
    tokio::task::yield_now().await;
}

/// `x || fallback` for a config number.
fn num_or(v: &Value, fallback: f64) -> f64 {
    v.as_f64().filter(|n| *n != 0.0 && !n.is_nan()).unwrap_or(fallback)
}

fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36 && b.iter().enumerate().all(|(i, c)| if [8, 13, 18, 23].contains(&i) { *c == b'-' } else { c.is_ascii_hexdigit() })
}

/// Which transcript a file is.
#[derive(Debug, Clone)]
pub struct Ctx {
    pub project_key: String,
    pub session_id: String,
    pub agent_id: String,
    pub meta_path: Option<String>,
}

/// A subagent transcript's context from its file name, or None when the name is not agent-<id>.jsonl.
fn subagent_ctx(project_key: &str, session_id: &str, sdir: &str, name: &str) -> Option<Ctx> {
    let id = name.strip_prefix("agent-")?.strip_suffix(".jsonl")?;
    if id.is_empty() {
        return None;
    }
    Some(Ctx { project_key: project_key.into(), session_id: session_id.into(), agent_id: id.into(), meta_path: Some(node::join(&[sdir, &format!("agent-{id}.meta.json")])) })
}

/// A live (tailed) transcript.
pub struct Live {
    pub file: String,
    pub ctx: Ctx,
    pub offset: u64,
    rest: Vec<u8>,
    meta: Option<Value>,
    busy: bool,
    head_prompt: String,
    prompted: bool,
}
type LiveRef = Rc<RefCell<Live>>;

/// A dormant (not polled) transcript; `live` keeps a parked file's read state.
pub struct Dormant {
    pub file: String,
    pub ctx: Ctx,
    pub size: u64,
    pub mtime_ms: f64,
    pub live: Option<LiveRef>,
    pub ready: bool,
}
type DormantRef = Rc<RefCell<Dormant>>;

struct Session {
    session_id: String,
    project_key: String,
    cwd: Option<String>,
    entrypoint: Option<String>,
    ai_title: Option<String>,
    custom_title: Option<String>,
    first_prompt: Option<String>,
    /// first_prompt is a slash command ("/name args"), held until a typed prompt replaces it.
    first_prompt_is_command: bool,
    state: SessionState,
}

struct ViewFile {
    offset: u64,
    meta: Option<Value>,
    transcript: Transcript,
}
#[derive(Default)]
struct View {
    tools: Tools,
    files: HashMap<String, ViewFile>,
}
type ViewRef = Rc<RefCell<View>>;

type SharedValue = Shared<LocalBoxFuture<'static, Value>>;
type SharedUnit = Shared<LocalBoxFuture<'static, ()>>;

#[derive(Default)]
struct ViewLoad {
    running: Option<SharedValue>,
    next: Option<SharedValue>,
}

/// Counters the tests read: dormant heads read from disk vs. taken from the index; pump chunks.
#[derive(Debug, Default, Clone, Copy)]
pub struct Stats {
    pub head_reads: usize,
    pub cache_hits: usize,
    pub chunks: usize,
}

/// Messages from the notify threads to the loop.
enum FsMsg {
    Root(u64, Option<String>),
    RootError(u64),
    Dir(String, u64),
    DirError(String, u64),
}

struct State {
    config: Value,
    classify: Classifier,
    /// Live files, fed by poll().
    files: HashMap<String, LiveRef>,
    /// Not polled.
    dormant: HashMap<String, DormantRef>,
    sessions: HashMap<String, Session>,
    /// `${projectKey}|${sessionId}` -> view, least recently used first.
    views: Vec<(String, ViewRef)>,
    timers: Vec<AbortHandle>,
    /// Dormant entries whose head metadata is still to be read or looked up.
    head_queue: Vec<DormantRef>,
    pumping: bool,
    idle_waiters: Vec<oneshot::Sender<()>>,
    kick_timer: Option<AbortHandle>,
    /// Project dir -> watcher (and its id), only while root_watcher is down.
    dir_watchers: HashMap<String, (notify::RecommendedWatcher, u64)>,
    /// Recursive watch on root: changed transcripts, no stat sweep.
    root_watcher: Option<(notify::RecommendedWatcher, u64)>,
    watch_seq: u64,
    /// Paths under root reported by root_watcher, not handled yet.
    changed: Vec<String>,
    changed_set: HashSet<String>,
    change_timer: Option<AbortHandle>,
    started: bool,
    /// Bumped by stop(), so async work begun before it drops its results.
    gen: u64,
    scanning: Option<SharedUnit>,
    rescan: bool,
    last_sweep: f64,
    polling: Option<SharedUnit>,
    repoll: bool,
    view_loads: HashMap<String, Rc<RefCell<ViewLoad>>>,
    stats: Stats,
    /// file -> { size, mtimeMs, cwd, entrypoint, aiTitle, customTitle, firstPrompt }
    index: Map<String, Value>,
    index_timer: Option<AbortHandle>,
    index_dirty: bool,
}

/// The JS Watcher class. Lives on one thread inside a tokio LocalSet.
pub struct Core {
    me: Weak<Core>,
    emitter: Emitter,
    pub root: String,
    index_file: Option<PathBuf>,
    fs_tx: mpsc::UnboundedSender<FsMsg>,
    st: RefCell<State>,
    fs_loop: Cell<Option<AbortHandle>>,
}

fn load_index(index_file: Option<&Path>) -> Map<String, Value> {
    let mut out = Map::new();
    let Some(f) = index_file else { return out };
    let Some(raw) = std::fs::read(f).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { return out };
    if raw.get("version").and_then(Value::as_i64) != Some(INDEX_VERSION) {
        return out;
    }
    let Some(files) = raw.get("files").and_then(Value::as_object) else { return out };
    for (file, e) in files {
        if e.get("size").is_some_and(Value::is_number) && e.get("mtimeMs").is_some_and(Value::is_number) {
            out.insert(file.clone(), e.clone());
        }
    }
    out
}

fn some_str(s: &Option<String>) -> bool {
    s.as_deref().is_some_and(|x| !x.is_empty())
}

impl Core {
    /// Must be called inside a LocalSet. root: PROJECTS_ROOT outside tests.
    pub fn new(config: Value, classify: Classifier, root: &str, index_file: Option<PathBuf>, emitter: Emitter) -> Rc<Core> {
        let (fs_tx, mut fs_rx) = mpsc::unbounded_channel();
        let index = load_index(index_file.as_deref());
        let core = Rc::new_cyclic(|me| Core {
            me: me.clone(),
            emitter,
            root: root.to_string(),
            index_file,
            fs_tx,
            fs_loop: Cell::new(None),
            st: RefCell::new(State {
                config, classify, files: HashMap::new(), dormant: HashMap::new(), sessions: HashMap::new(), views: Vec::new(),
                timers: Vec::new(), head_queue: Vec::new(), pumping: false, idle_waiters: Vec::new(), kick_timer: None,
                dir_watchers: HashMap::new(), root_watcher: None, watch_seq: 0, changed: Vec::new(), changed_set: HashSet::new(),
                change_timer: None, started: false, gen: 0, scanning: None, rescan: false, last_sweep: 0.0, polling: None,
                repoll: false, view_loads: HashMap::new(), stats: Stats::default(), index, index_timer: None, index_dirty: false,
            }),
        });
        let weak = Rc::downgrade(&core);
        let h = spawn_local(async move {
            while let Some(m) = fs_rx.recv().await {
                let Some(c) = weak.upgrade() else { break };
                c.on_fs_msg(m);
            }
        });
        core.fs_loop.set(Some(h.abort_handle()));
        core
    }

    fn rc(&self) -> Rc<Core> {
        self.me.upgrade().expect("watcher core is alive while its methods run")
    }

    // ───── Inspection (tests, the handle) ────────────────────────────────────────────────────
    pub fn stats(&self) -> Stats {
        self.st.borrow().stats
    }
    pub fn has_live(&self, file: &str) -> bool {
        self.st.borrow().files.contains_key(file)
    }
    pub fn live_count(&self) -> usize {
        self.st.borrow().files.len()
    }
    pub fn has_dormant(&self, file: &str) -> bool {
        self.st.borrow().dormant.contains_key(file)
    }
    pub fn dormant_count(&self) -> usize {
        self.st.borrow().dormant.len()
    }
    /// The dormant entry still holds a parked file's read state.
    pub fn dormant_is_parked(&self, file: &str) -> bool {
        self.st.borrow().dormant.get(file).is_some_and(|d| d.borrow().live.is_some())
    }
    pub fn view_loads(&self) -> usize {
        self.st.borrow().view_loads.len()
    }
    pub fn last_sweep(&self) -> f64 {
        self.st.borrow().last_sweep
    }
    pub fn has_root_watcher(&self) -> bool {
        self.st.borrow().root_watcher.is_some()
    }
    /// The sweep in flight, if any (JS `await w.scanning`).
    pub fn scanning(&self) -> Option<impl Future<Output = ()>> {
        self.st.borrow().scanning.clone()
    }
    // ─────────────────────────────────────────────────────────

    pub fn set_config(&self, config: Value, classify: Classifier) {
        let mut st = self.st.borrow_mut();
        st.config = config;
        st.classify = classify;
        st.views.clear(); // tool rows carry classify's state and detail
    }

    fn wcfg(&self) -> Value {
        field(&self.st.borrow().config, "watcher").clone()
    }

    /// The full sweep runs every scanMs while the folder watcher is down, every fullScanMs while it is up.
    pub fn start(&self) {
        let w = self.wcfg();
        if field(&w, "enabled") == &Value::Bool(false) {
            return;
        }
        self.st.borrow_mut().started = true;
        self.watch_root();
        drop(self.scan());
        let scan_ms = num_or(field(&w, "scanMs"), 5000.0);
        let poll_ms = num_or(field(&w, "pollMs"), 1000.0);
        let full = num_or(field(&w, "fullScanMs"), FULL_SCAN_MS);
        let weak = self.me.clone();
        let t1 = spawn_local(async move {
            let p = Duration::from_millis(scan_ms as u64);
            let mut iv = tokio::time::interval_at(tokio::time::Instant::now() + p, p);
            iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                iv.tick().await;
                let Some(c) = weak.upgrade() else { break };
                if !c.has_root_watcher() {
                    c.watch_root();
                }
                let every = if c.has_root_watcher() { full } else { 0.0 };
                if node::now_ms() - c.last_sweep() >= every {
                    drop(c.scan());
                }
            }
        });
        let weak = self.me.clone();
        let t2 = spawn_local(async move {
            let p = Duration::from_millis(poll_ms as u64);
            let mut iv = tokio::time::interval_at(tokio::time::Instant::now() + p, p);
            iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                iv.tick().await;
                let Some(c) = weak.upgrade() else { break };
                drop(c.poll());
            }
        });
        let mut st = self.st.borrow_mut();
        st.timers.push(t1.abort_handle());
        st.timers.push(t2.abort_handle());
    }

    pub fn stop(&self) {
        let waiters = {
            let mut st = self.st.borrow_mut();
            st.started = false;
            st.gen += 1;
            for t in st.timers.drain(..) {
                t.abort();
            }
            if let Some(t) = st.kick_timer.take() {
                t.abort();
            }
            if let Some(t) = st.change_timer.take() {
                t.abort();
            }
            st.changed.clear();
            st.changed_set.clear();
            st.root_watcher = None;
            st.dir_watchers.clear();
            // Heads not read yet are forgotten, so a later scan queues them again.
            let queue = std::mem::take(&mut st.head_queue);
            for d in queue {
                let file = d.borrow().file.clone();
                if st.dormant.get(&file).is_some_and(|x| Rc::ptr_eq(x, &d)) {
                    st.dormant.remove(&file);
                }
            }
            st.pumping = false;
            if let Some(t) = st.index_timer.take() {
                t.abort();
            }
            std::mem::take(&mut st.idle_waiters)
        };
        for w in waiters {
            let _ = w.send(());
        }
        self.save_index();
    }

    /// Runs poll() now (debounced), for a project folder that just changed.
    pub fn kick(&self) {
        if self.st.borrow().kick_timer.is_some() {
            return;
        }
        let weak = self.me.clone();
        let h = spawn_local(async move {
            tokio::time::sleep(Duration::from_millis(30)).await;
            if let Some(c) = weak.upgrade() {
                c.st.borrow_mut().kick_timer = None;
                drop(c.poll());
            }
        });
        self.st.borrow_mut().kick_timer = Some(h.abort_handle());
    }

    /// Resolves once every dormant session found so far has been emitted.
    pub fn idle(&self) -> impl Future<Output = ()> {
        let rx = {
            let mut st = self.st.borrow_mut();
            if !st.pumping && st.head_queue.is_empty() {
                None
            } else {
                let (tx, rx) = oneshot::channel();
                st.idle_waiters.push(tx);
                Some(rx)
            }
        };
        async move {
            if let Some(rx) = rx {
                let _ = rx.await;
            }
        }
    }

    fn resolve_idle(&self) {
        let w = std::mem::take(&mut self.st.borrow_mut().idle_waiters);
        for x in w {
            let _ = x.send(());
        }
    }

    // ───── Discovery ────────────────────────────────────────────────────
    /// A full sweep: every project folder listed, every transcript stat-ed. A scan() asked for while
    /// one runs is folded into one more sweep after it, so callers awaiting scan() see their change.
    pub fn scan(&self) -> impl Future<Output = ()> {
        let mut st = self.st.borrow_mut();
        if let Some(s) = st.scanning.clone() {
            st.rescan = true;
            return s;
        }
        let me = self.rc();
        let fut = async move {
            loop {
                me.st.borrow_mut().rescan = false;
                me.sweep().await;
                if !me.st.borrow().rescan {
                    break;
                }
            }
            me.st.borrow_mut().scanning = None;
        }
        .boxed_local()
        .shared();
        st.scanning = Some(fut.clone());
        drop(st);
        spawn_local(fut.clone());
        fut
    }

    fn cutoff_history(&self) -> (f64, bool) {
        let w = self.wcfg();
        (node::now_ms() - num_or(field(&w, "lookbackHours"), 12.0) * 3600e3, field(&w, "historyAll") != &Value::Bool(false))
    }

    async fn sweep(&self) {
        let gen = self.st.borrow().gen;
        self.st.borrow_mut().last_sweep = node::now_ms();
        let (cutoff, history) = self.cutoff_history();
        let ignore = ignore_regex(&self.st.borrow().config);
        let Ok(rd) = std::fs::read_dir(&self.root) else { return };
        let projects: Vec<(String, bool)> = rd.flatten().map(|d| (d.file_name().to_string_lossy().into_owned(), d.file_type().is_ok_and(|t| t.is_dir()))).collect();
        self.prune(cutoff).await;
        let mut seen = HashSet::new();
        for (name, is_dir) in projects {
            if gen != self.st.borrow().gen {
                return;
            }
            if !is_dir || ignore.as_ref().is_some_and(|r| r.test(&name)) {
                continue;
            }
            self.sweep_project(&name, cutoff, history, &mut seen).await;
        }
        if gen != self.st.borrow().gen {
            return;
        }
        self.forget_index(&seen);
        self.watch_dirs();
        self.queue_heads();
    }

    async fn sweep_project(&self, project_key: &str, cutoff: f64, history: bool, seen: &mut HashSet<String>) {
        let pdir = node::join(&[&self.root, project_key]);
        let Ok(rd) = std::fs::read_dir(&pdir) else { return };
        let entries: Vec<(String, std::fs::FileType)> = rd.flatten().filter_map(|d| Some((d.file_name().to_string_lossy().into_owned(), d.file_type().ok()?))).collect();
        // Main transcripts first, so the parent's Agent calls are known before its subagents are read.
        let mains: Vec<String> = entries.iter().filter(|(n, t)| t.is_file() && n.ends_with(".jsonl") && is_uuid(&n[..n.len() - 6])).map(|(n, _)| n.clone()).collect();
        let main_mtime: RefCell<HashMap<String, f64>> = RefCell::default();
        for n in &mains {
            seen.insert(node::join(&[&pdir, n]));
        }
        each_limit(mains, STAT_CONCURRENCY, |n| {
            let (pdir, main_mtime) = (&pdir, &main_mtime);
            async move {
                let id = n[..n.len() - 6].to_string();
                let file = node::join(&[pdir, &n]);
                let ctx = Ctx { project_key: project_key.into(), session_id: id.clone(), agent_id: "main".into(), meta_path: None };
                if let Some(mt) = self.discover(&file, ctx, cutoff, history).await {
                    main_mtime.borrow_mut().insert(id, mt);
                }
            }
        })
        .await;
        let mut subs = Vec::new();
        for (name, t) in &entries {
            if !t.is_dir() || !is_uuid(name) {
                continue;
            }
            // A subagent writes nothing its lead does not hear about: a lead quiet past the lookback
            // window has no running subagents, so its folder is not listed every scan (a live lead
            // reads as now).
            if main_mtime.borrow().get(name).is_some_and(|mt| *mt < cutoff) {
                continue;
            }
            let sdir = node::join(&[&pdir, name, "subagents"]);
            let Ok(rd) = std::fs::read_dir(&sdir) else { continue };
            for n in rd.flatten() {
                let n = n.file_name().to_string_lossy().into_owned();
                if let Some(ctx) = subagent_ctx(project_key, name, &sdir, &n) {
                    subs.push((node::join(&[&sdir, &n]), ctx));
                }
            }
        }
        each_limit(subs, STAT_CONCURRENCY, |(file, ctx)| async move {
            self.discover(&file, ctx, cutoff, false).await;
        })
        .await;
    }

    /// One transcript seen by a sweep or the folder watcher: live when written within the lookback
    /// window, dormant (main transcripts, historyAll) when older, promoted when a dormant one changed.
    /// Returns its mtime.
    async fn discover(&self, file: &str, ctx: Ctx, cutoff: f64, history: bool) -> Option<f64> {
        if self.has_live(file) {
            return Some(node::now_ms());
        }
        let st = stat(file).await.ok()?;
        if self.has_live(file) {
            return Some(node::now_ms()); // went live while it was stat-ed
        }
        let d = self.st.borrow().dormant.get(file).cloned();
        if let Some(d) = d {
            let changed = {
                let d = d.borrow();
                st.0 != d.size || st.1 != d.mtime_ms
            };
            if changed {
                self.promote(file, Some(st)).await;
            }
            return Some(st.1);
        }
        if st.1 >= cutoff {
            self.consider(file, ctx, cutoff, Some(st)).await;
        } else if history && ctx.agent_id == "main" {
            self.add_dormant(file, ctx, st);
        }
        Some(st.1)
    }

    fn live_is(&self, file: &str, f: &LiveRef) -> bool {
        self.st.borrow().files.get(file).is_some_and(|x| Rc::ptr_eq(x, f))
    }

    /// Starts tailing a file: its last tailBytes are replayed. The entry is claimed before the first
    /// await, and stays busy until read, so a poll or a second discover never reads the same bytes twice.
    fn consider<'a>(&'a self, file: &'a str, ctx: Ctx, cutoff: f64, st: Option<(u64, f64)>) -> LocalBoxFuture<'a, ()> {
        async move {
            if self.has_live(file) {
                return;
            }
            let is_main = ctx.agent_id == "main";
            let meta_path = ctx.meta_path.clone();
            let f = Rc::new(RefCell::new(Live { file: file.into(), ctx, offset: 0, rest: Vec::new(), meta: None, busy: true, head_prompt: String::new(), prompted: false }));
            self.st.borrow_mut().files.insert(file.into(), f.clone());
            let drop_f = || {
                if self.live_is(file, &f) {
                    self.st.borrow_mut().files.remove(file);
                }
            };
            let r: Result<bool, ()> = async {
                let st = match st {
                    Some(s) => s,
                    None => stat(file).await.map_err(|_| ())?,
                };
                if st.1 < cutoff {
                    drop_f();
                    return Ok(false);
                }
                let tail = num_or(field(&self.wcfg(), "tailBytes"), 400000.0) as u64;
                let start = st.0.saturating_sub(tail);
                if let Some(mp) = &meta_path {
                    f.borrow_mut().meta = read_json(mp).await;
                }
                if is_main && start > 0 {
                    self.read_titles(&f, start).await;
                }
                if !is_main && start > 0 {
                    f.borrow_mut().head_prompt = self.read_head_prompt(file, st.0).await;
                }
                let mut bytes = read_range(file, start, st.0).await.map_err(|_| ())?;
                f.borrow_mut().offset = start + bytes.len() as u64;
                if start > 0 {
                    bytes = match bytes.iter().position(|b| *b == b'\n') {
                        Some(nl) => bytes.split_off(nl + 1),
                        None => Vec::new(),
                    };
                }
                if self.live_is(file, &f) {
                    self.process_text(&f, &bytes, true);
                }
                Ok(true)
            }
            .await;
            f.borrow_mut().busy = false;
            match r {
                Ok(true) => self.watch_dirs(),
                Ok(false) => {}
                Err(()) => drop_f(),
            }
        }
        .boxed_local()
    }

    /// A live file quiet past the lookback window (and not shown in the activity pane) is parked as
    /// dormant with its read state, so poll() stops stat-ing it and a later change resumes where it was.
    async fn prune(&self, cutoff: f64) {
        let live: Vec<LiveRef> = {
            let st = self.st.borrow();
            st.files
                .values()
                .filter(|f| {
                    let f = f.borrow();
                    let key = format!("{}|{}", f.ctx.project_key, f.ctx.session_id);
                    !f.busy && !st.views.iter().any(|(k, _)| *k == key)
                })
                .cloned()
                .collect()
        };
        each_limit(live, STAT_CONCURRENCY, |f| async move {
            let file = f.borrow().file.clone();
            let st = match stat(&file).await {
                Ok(s) => s,
                Err(_) => {
                    if self.live_is(&file, &f) && !f.borrow().busy {
                        self.st.borrow_mut().files.remove(&file);
                    }
                    return;
                }
            };
            let (busy, offset) = (f.borrow().busy, f.borrow().offset);
            if st.1 >= cutoff || st.0 != offset || busy || !self.live_is(&file, &f) {
                return;
            }
            let ctx = f.borrow().ctx.clone();
            let mut s = self.st.borrow_mut();
            s.files.remove(&file);
            s.dormant.insert(file.clone(), Rc::new(RefCell::new(Dormant { file, ctx, size: st.0, mtime_ms: st.1, live: Some(f.clone()), ready: true })));
        })
        .await;
    }

    /// Dormant -> live. A parked file resumes from its offset, so lines added since are new (not
    /// replay); a never-read one is read like any new transcript.
    async fn promote(&self, file: &str, st: Option<(u64, f64)>) -> bool {
        let Some(d) = self.st.borrow().dormant.get(file).cloned() else { return false };
        let st = match st {
            Some(s) => s,
            None => match stat(file).await {
                Ok(s) => s,
                Err(_) => return false,
            },
        };
        if !self.st.borrow().dormant.get(file).is_some_and(|x| Rc::ptr_eq(x, &d)) {
            return self.has_live(file); // promoted meanwhile
        }
        self.st.borrow_mut().dormant.remove(file);
        let (live, ctx) = (d.borrow().live.clone(), d.borrow().ctx.clone());
        match live {
            Some(l) if st.0 >= l.borrow().offset => {
                let grew = st.0 > l.borrow().offset;
                self.st.borrow_mut().files.insert(file.into(), l);
                if grew {
                    self.kick();
                }
            }
            _ => self.consider(file, ctx, f64::NEG_INFINITY, Some(st)).await,
        }
        self.watch_dirs();
        true
    }

    /// Dormant -> live for a session named by id. Its tail is replayed like any new transcript.
    pub fn promote_session(&self, session_id: &str) -> LocalBoxFuture<'static, bool> {
        let file = self.st.borrow().dormant.iter().find(|(_, d)| {
            let d = d.borrow();
            d.ctx.session_id == session_id && d.ctx.agent_id == "main"
        }).map(|(f, _)| f.clone());
        let me = self.rc();
        async move {
            match file {
                Some(f) => me.promote(&f, None).await,
                None => false,
            }
        }
        .boxed_local()
    }

    fn add_dormant(&self, file: &str, ctx: Ctx, st: (u64, f64)) {
        let d = Rc::new(RefCell::new(Dormant { file: file.into(), ctx, size: st.0, mtime_ms: st.1, live: None, ready: false }));
        let mut s = self.st.borrow_mut();
        s.dormant.insert(file.into(), d.clone());
        s.head_queue.push(d);
    }

    fn queue_heads(&self) {
        // Newest history first.
        self.st.borrow_mut().head_queue.sort_by(|a, b| b.borrow().mtime_ms.partial_cmp(&a.borrow().mtime_ms).unwrap_or(std::cmp::Ordering::Equal));
        self.pump_heads();
    }

    /// Emits queued dormant sessions a chunk per tick, so hundreds of cold heads never block the loop.
    /// A chunk holds at most HEADS_PER_TICK disk reads (run together) or CACHED_PER_TICK index hits.
    fn pump_heads(&self) {
        let gen = {
            let mut st = self.st.borrow_mut();
            if st.pumping || st.head_queue.is_empty() {
                return;
            }
            st.pumping = true;
            st.gen
        };
        let me = self.rc();
        spawn_local(async move {
            loop {
                if me.st.borrow().head_queue.is_empty() {
                    break;
                }
                tick().await;
                if gen != me.st.borrow().gen {
                    break;
                }
                let batch = {
                    let mut st = me.st.borrow_mut();
                    let (mut batch, mut reads) = (Vec::new(), 0);
                    while !st.head_queue.is_empty() && reads < HEADS_PER_TICK && batch.len() < CACHED_PER_TICK {
                        let d = st.head_queue.remove(0);
                        let file = d.borrow().file.clone();
                        if !st.dormant.get(&file).is_some_and(|x| Rc::ptr_eq(x, &d)) {
                            continue; // promoted or dropped meanwhile
                        }
                        if cached_meta(&st.index, &d.borrow()).is_none() {
                            reads += 1;
                        }
                        batch.push(d);
                    }
                    st.stats.chunks += 1;
                    batch
                };
                let metas = futures_util::future::join_all(batch.iter().map(|d| me.dormant_meta(d.clone()))).await;
                if gen != me.st.borrow().gen {
                    break;
                }
                for (d, m) in batch.iter().zip(metas) {
                    let file = d.borrow().file.clone();
                    if !me.st.borrow().dormant.get(&file).is_some_and(|x| Rc::ptr_eq(x, d)) {
                        continue;
                    }
                    d.borrow_mut().ready = true;
                    if let Some(m) = m {
                        me.apply_dormant(d, &m);
                    }
                }
            }
            if gen != me.st.borrow().gen {
                return; // stop() already reset the pump
            }
            me.st.borrow_mut().pumping = false;
            if me.st.borrow().head_queue.is_empty() {
                me.resolve_idle();
            } else {
                me.pump_heads();
            }
        });
    }

    async fn dormant_meta(&self, d: DormantRef) -> Option<Value> {
        let cached = cached_meta(&self.st.borrow().index, &d.borrow());
        if let Some(c) = cached {
            self.st.borrow_mut().stats.cache_hits += 1;
            return Some(c);
        }
        let (file, size, mtime) = {
            let d = d.borrow();
            (d.file.clone(), d.size, d.mtime_ms)
        };
        let m = self.read_dormant_head(&file, size).await?;
        let mut entry = json!({ "size": size, "mtimeMs": node::ms_value(mtime) });
        if let (Some(e), Value::Object(m)) = (entry.as_object_mut(), m) {
            e.extend(m);
        }
        self.st.borrow_mut().index.insert(file, entry.clone());
        self.save_index_soon();
        Some(entry)
    }

    /// Folder, host, titles and first prompt of a transcript nobody is tailing: its head, plus its end
    /// for titles written late (an ai-title Claude writes after the head; /rename appends one).
    async fn read_dormant_head(&self, file: &str, size: u64) -> Option<Value> {
        self.st.borrow_mut().stats.head_reads += 1;
        let head = whole_utf8(&read_range(file, 0, size.min(DORMANT_HEAD)).await.ok()?, false);
        let end = if size > DORMANT_HEAD { whole_utf8(&read_range(file, DORMANT_HEAD.max(size.saturating_sub(DORMANT_TAIL)), size).await.ok()?, true) } else { String::new() };
        let t = facts::titles_in(&end, facts::titles_in(&head, Default::default()));
        let cwd = facts::cwd_in(&end, true, false).filter(|s| !s.is_empty()).or_else(|| facts::cwd_in(&head, true, false));
        let ep = facts::entrypoint_in(&head).filter(|s| !s.is_empty()).or_else(|| facts::entrypoint_in(&end));
        let (first, is_command) = facts::first_label_in(&head).map_or((None, false), |(p, c)| (Some(p), c));
        Some(json!({ "cwd": cwd, "entrypoint": ep, "aiTitle": t.ai_title, "customTitle": t.custom_title, "firstPrompt": first, "firstPromptIsCommand": is_command }))
    }

    /// A session this run already tailed knows better; the head only fills what is missing.
    fn apply_dormant(&self, d: &DormantRef, m: &Value) {
        let (sid, pk, mtime) = {
            let d = d.borrow();
            (d.ctx.session_id.clone(), d.ctx.project_key.clone(), d.mtime_ms)
        };
        let mut st = self.st.borrow_mut();
        let st = &mut *st;
        let s = session(&mut st.sessions, &sid, &pk);
        let fill = |slot: &mut Option<String>, k: &str| {
            if !some_str(slot) {
                if let Some(v) = m.get(k).and_then(Value::as_str).filter(|v| !v.is_empty()) {
                    *slot = Some(v.to_string());
                }
            }
        };
        fill(&mut s.cwd, "cwd");
        fill(&mut s.entrypoint, "entrypoint");
        fill(&mut s.ai_title, "aiTitle");
        fill(&mut s.custom_title, "customTitle");
        if !some_str(&s.first_prompt) {
            fill(&mut s.first_prompt, "firstPrompt");
            s.first_prompt_is_command = some_str(&s.first_prompt) && m.get("firstPromptIsCommand").and_then(Value::as_bool).unwrap_or(false);
        }
        emit_dormant(&self.emitter, &st.config, s, mtime);
    }

    /// A subagent's task is its transcript's first line; a long transcript's tail window skips it.
    async fn read_head_prompt(&self, file: &str, size: u64) -> String {
        match read_range(file, 0, size.min(256_000)).await {
            Ok(b) => facts::head_prompt_of(&whole_utf8(&b, false)),
            Err(_) => String::new(),
        }
    }

    /// Titles can sit before the tail window, so pull them out of the head (at most TITLE_HEAD) and
    /// the stretch just before the window with a cheap probe.
    async fn read_titles(&self, f: &LiveRef, end: u64) {
        let file = f.borrow().file.clone();
        let Ok(h) = read_range(&file, 0, end.min(TITLE_HEAD)).await else { return };
        let head = whole_utf8(&h, false);
        let near = if end > TITLE_HEAD {
            match read_range(&file, TITLE_HEAD.max(end.saturating_sub(TITLE_TAIL)), end).await {
                Ok(b) => whole_utf8(&b, true),
                Err(_) => return,
            }
        } else {
            String::new()
        };
        let (sid, pk) = {
            let f = f.borrow();
            (f.ctx.session_id.clone(), f.ctx.project_key.clone())
        };
        let mut st = self.st.borrow_mut();
        let s = session(&mut st.sessions, &sid, &pk);
        let t = facts::titles_in(&near, facts::titles_in(&head, Default::default()));
        if some_str(&t.custom_title) {
            s.custom_title = t.custom_title;
        }
        // The first AI name sticks: a later ai-title never renames the session.
        if some_str(&t.ai_title) && !some_str(&s.ai_title) {
            s.ai_title = t.ai_title;
        }
        if let Some(cwd) = facts::cwd_in(&head, false, false) {
            s.cwd = Some(cwd); // the first one in the head
        }
        // The tail window starts past the first prompt; the head still has it.
        if !some_str(&s.first_prompt) || s.first_prompt_is_command {
            if let Some((p, is_command)) = facts::first_label_in(&head) {
                if !is_command || !some_str(&s.first_prompt) {
                    s.first_prompt = Some(p);
                    s.first_prompt_is_command = is_command;
                }
            }
        }
        if let Some(ep) = facts::entrypoint_in(&head).filter(|e| !e.is_empty()) {
            if !some_str(&s.entrypoint) {
                s.entrypoint = Some(ep);
            }
        }
    }

    /// Reads every live file's new bytes. One poll runs at a time; a poll asked for meanwhile runs
    /// once more after it, so a kick never waits for the next pollMs tick.
    pub fn poll(&self) -> impl Future<Output = ()> {
        let mut st = self.st.borrow_mut();
        if let Some(p) = st.polling.clone() {
            st.repoll = true;
            return p;
        }
        let me = self.rc();
        let fut = async move {
            loop {
                me.st.borrow_mut().repoll = false;
                let files: Vec<LiveRef> = me.st.borrow().files.values().cloned().collect();
                each_limit(files, STAT_CONCURRENCY, |f| me.poll_file(f)).await;
                if !me.st.borrow().repoll {
                    break;
                }
            }
            me.st.borrow_mut().polling = None;
        }
        .boxed_local()
        .shared();
        st.polling = Some(fut.clone());
        drop(st);
        spawn_local(fut.clone());
        fut
    }

    /// New bytes of one live file, READ_CHUNK at a time with a turn of the loop between chunks, so a
    /// rewritten 77 MB transcript read from offset 0 never holds the loop for long.
    async fn poll_file(&self, f: LiveRef) {
        if f.borrow().busy {
            return;
        }
        f.borrow_mut().busy = true;
        let file = f.borrow().file.clone();
        async {
            let Ok(st) = stat(&file).await else { return };
            {
                let mut l = f.borrow_mut();
                if st.0 < l.offset {
                    l.offset = 0;
                    l.rest.clear();
                }
                if st.0 == l.offset {
                    return;
                }
            }
            let mp = {
                let l = f.borrow();
                if l.meta.is_none() { l.ctx.meta_path.clone() } else { None }
            };
            if let Some(mp) = mp {
                f.borrow_mut().meta = read_json(&mp).await;
            }
            loop {
                let offset = f.borrow().offset;
                if offset >= st.0 || !self.live_is(&file, &f) {
                    break;
                }
                let Ok(bytes) = read_range(&file, offset, st.0.min(offset + READ_CHUNK)).await else { return };
                if bytes.is_empty() {
                    return;
                }
                f.borrow_mut().offset += bytes.len() as u64;
                self.process_text(&f, &bytes, false);
                if f.borrow().offset < st.0 {
                    tick().await;
                }
            }
        }
        .await;
        f.borrow_mut().busy = false;
    }
    // ─────────────────────────────────────────────────────────

    // ───── Folder watcher ────────────────────────────────────────────────────
    /// One recursive watch on root reports each changed transcript by path: a live one is polled at
    /// once, a dormant or new one is stat-ed and discovered alone. Without it (root missing, watch
    /// failed) the per-project watchers in watch_dirs() and the scanMs sweep cover changes instead.
    pub fn watch_root(&self) -> bool {
        {
            let st = self.st.borrow();
            if st.root_watcher.is_some() || !st.started {
                return st.root_watcher.is_some();
            }
        }
        let id = {
            let mut st = self.st.borrow_mut();
            st.watch_seq += 1;
            st.watch_seq
        };
        let (tx, root) = (self.fs_tx.clone(), self.root.clone());
        let handler = move |res: notify::Result<notify::Event>| match res {
            Ok(ev) => {
                if ev.need_rescan() || ev.paths.is_empty() {
                    let _ = tx.send(FsMsg::Root(id, None));
                }
                for p in ev.paths {
                    let p = node::path_str(&p);
                    if let Some(rel) = rel_under(&root, &p).filter(|r| !r.is_empty()) {
                        let _ = tx.send(FsMsg::Root(id, Some(rel)));
                    }
                }
            }
            Err(_) => {
                let _ = tx.send(FsMsg::RootError(id));
            }
        };
        let made = notify::recommended_watcher(handler).and_then(|mut w| {
            use notify::Watcher as _;
            w.watch(Path::new(&self.root), notify::RecursiveMode::Recursive).map(|_| w)
        });
        let Ok(w) = made else { return false };
        self.st.borrow_mut().root_watcher = Some((w, id));
        self.watch_dirs(); // closes the per-project fallback watchers
        true
    }

    fn on_fs_msg(&self, m: FsMsg) {
        match m {
            FsMsg::Root(id, name) => {
                if self.st.borrow().root_watcher.as_ref().is_some_and(|w| w.1 == id) {
                    self.on_fs_event(name);
                }
            }
            FsMsg::RootError(id) => {
                let cur = self.st.borrow().root_watcher.as_ref().is_some_and(|w| w.1 == id);
                if cur {
                    self.st.borrow_mut().root_watcher = None;
                    self.watch_dirs();
                }
            }
            FsMsg::Dir(dir, id) => {
                if self.st.borrow().dir_watchers.get(&dir).is_some_and(|w| w.1 == id) {
                    self.kick();
                }
            }
            FsMsg::DirError(dir, id) => {
                let mut st = self.st.borrow_mut();
                if st.dir_watchers.get(&dir).is_some_and(|w| w.1 == id) {
                    st.dir_watchers.remove(&dir);
                }
            }
        }
    }

    fn on_fs_event(&self, name: Option<String>) {
        let Some(rel) = name else {
            drop(self.scan()); // the OS dropped the path: sweep
            return;
        };
        if !rel.ends_with(".jsonl") {
            return; // folders and .meta.json: their transcript's own event follows
        }
        let mut st = self.st.borrow_mut();
        if st.changed_set.insert(rel.clone()) {
            st.changed.push(rel);
        }
        if st.change_timer.is_none() {
            let weak = self.me.clone();
            let h = spawn_local(async move {
                tokio::time::sleep(Duration::from_millis(CHANGE_DEBOUNCE_MS)).await;
                if let Some(c) = weak.upgrade() {
                    c.st.borrow_mut().change_timer = None;
                    c.flush_changes().await;
                }
            });
            st.change_timer = Some(h.abort_handle());
        }
    }

    /// The transcripts reported since the last flush: live ones are polled, the rest discovered, main
    /// transcripts before subagents so a subagent finds the Agent call that started it.
    async fn flush_changes(&self) {
        let rels = {
            let mut st = self.st.borrow_mut();
            st.changed_set.clear();
            std::mem::take(&mut st.changed)
        };
        let (cutoff, history) = self.cutoff_history();
        let ignore = ignore_regex(&self.st.borrow().config);
        let mut live = false;
        let (mut mains, mut subs) = (Vec::new(), Vec::new());
        for rel in rels {
            let file = node::join(&[&self.root, &rel]);
            if self.has_live(&file) {
                live = true;
                continue;
            }
            if let Some(ctx) = self.ctx_of(&rel, ignore.as_ref()) {
                if ctx.agent_id == "main" { mains.push((file, ctx)) } else { subs.push((file, ctx)) }
            }
        }
        if live {
            self.kick();
        }
        if mains.is_empty() && subs.is_empty() {
            return;
        }
        let gen = self.st.borrow().gen;
        each_limit(mains, STAT_CONCURRENCY, |(file, ctx)| async move {
            self.discover(&file, ctx, cutoff, history).await;
        })
        .await;
        each_limit(subs, STAT_CONCURRENCY, |(file, ctx)| async move {
            self.discover(&file, ctx, cutoff, false).await;
        })
        .await;
        if gen == self.st.borrow().gen {
            self.queue_heads();
        }
    }

    /// A path under root -> the transcript it is: `<project>/<session>.jsonl` or
    /// `<project>/<session>/subagents/agent-<id>.jsonl`; None for anything else or an ignored project.
    fn ctx_of(&self, rel: &str, ignore: Option<&JsRegex>) -> Option<Ctx> {
        let parts: Vec<&str> = rel.split(['\\', '/']).collect();
        if ignore.is_some_and(|r| r.test(parts[0])) {
            return None;
        }
        if parts.len() == 2 {
            let id = &parts[1][..parts[1].len().saturating_sub(6)];
            return is_uuid(id).then(|| Ctx { project_key: parts[0].into(), session_id: id.into(), agent_id: "main".into(), meta_path: None });
        }
        if parts.len() == 4 && parts[2] == "subagents" && is_uuid(parts[1]) {
            return subagent_ctx(parts[0], parts[1], &node::join(&[&self.root, parts[0], parts[1], "subagents"]), parts[3]);
        }
        None
    }

    /// Fallback while root_watcher is down: a watch on each project folder with a live main
    /// transcript, so a write there polls at once instead of on the next pollMs tick.
    fn watch_dirs(&self) {
        let want: HashSet<String> = {
            let st = self.st.borrow();
            if st.started && st.root_watcher.is_none() {
                st.files.values().filter(|f| f.borrow().ctx.agent_id == "main").map(|f| node::join(&[&self.root, &f.borrow().ctx.project_key])).collect()
            } else {
                HashSet::new()
            }
        };
        let mut st = self.st.borrow_mut();
        st.dir_watchers.retain(|d, _| want.contains(d));
        for dir in want {
            if st.dir_watchers.contains_key(&dir) {
                continue;
            }
            st.watch_seq += 1;
            let id = st.watch_seq;
            let (tx, d2) = (self.fs_tx.clone(), dir.clone());
            let handler = move |res: notify::Result<notify::Event>| {
                let _ = tx.send(if res.is_ok() { FsMsg::Dir(d2.clone(), id) } else { FsMsg::DirError(d2.clone(), id) });
            };
            // Folder gone or not watchable: the interval poll covers it.
            if let Ok(w) = notify::recommended_watcher(handler).and_then(|mut w| {
                use notify::Watcher as _;
                w.watch(Path::new(&dir), notify::RecursiveMode::NonRecursive).map(|_| w)
            }) {
                st.dir_watchers.insert(dir, (w, id));
            }
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── History index ────────────────────────────────────────────────────
    // Dormant heads keyed by file path, valid while the file's size and mtime match, so a restart does
    // not re-read hundreds of transcripts. A missing or corrupt index just starts empty.
    fn save_index_soon(&self) {
        if self.index_file.is_none() {
            return;
        }
        let mut st = self.st.borrow_mut();
        st.index_dirty = true;
        if st.index_timer.is_some() {
            return;
        }
        let weak = self.me.clone();
        let h = spawn_local(async move {
            tokio::time::sleep(Duration::from_millis(2000)).await;
            if let Some(c) = weak.upgrade() {
                c.st.borrow_mut().index_timer = None;
                c.save_index_async().await;
            }
        });
        st.index_timer = Some(h.abort_handle());
    }

    fn index_text(&self) -> Option<(PathBuf, PathBuf, String)> {
        let file = self.index_file.clone()?;
        let mut st = self.st.borrow_mut();
        if !st.index_dirty {
            return None;
        }
        st.index_dirty = false;
        let tmp = PathBuf::from(format!("{}.{}.tmp", file.display(), std::process::id()));
        let text = serde_json::to_string(&json!({ "version": INDEX_VERSION, "files": st.index })).ok()?;
        Some((file, tmp, text))
    }

    /// Written to a temp file and renamed over the old one, so a crash never leaves half an index.
    fn save_index(&self) {
        let Some((file, tmp, text)) = self.index_text() else { return };
        if write_atomic(&file, &tmp, &text).is_err() {
            let _ = std::fs::remove_file(&tmp); // never written
        }
    }

    /// The debounced save, off the loop's thread; stop() flushes with the sync save_index() instead.
    async fn save_index_async(&self) {
        let Some((file, tmp, text)) = self.index_text() else { return };
        let _ = tokio::task::spawn_blocking(move || {
            if write_atomic(&file, &tmp, &text).is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
        })
        .await;
    }

    /// Entries for transcripts no longer on disk (or in an ignored folder) are dropped.
    fn forget_index(&self, seen: &HashSet<String>) {
        let changed = {
            let mut st = self.st.borrow_mut();
            let before = st.index.len();
            st.index.retain(|f, _| seen.contains(f));
            st.index.len() != before
        };
        if changed {
            self.save_index_soon();
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Interpretation ────────────────────────────────────────────────────
    /// bytes: the file's next bytes. The part after the last newline is kept undecoded in f.rest, so a
    /// read that ends inside a line or a multi-byte character is finished by the next one.
    fn process_text(&self, f: &LiveRef, bytes: &[u8], replay: bool) {
        let buf = {
            let mut l = f.borrow_mut();
            let mut buf = std::mem::take(&mut l.rest);
            buf.extend_from_slice(bytes);
            let end = buf.iter().rposition(|b| *b == b'\n').map(|i| i + 1).unwrap_or(0);
            l.rest = buf.split_off(end);
            buf
        };
        if buf.is_empty() {
            return;
        }
        let text = String::from_utf8_lossy(&buf);
        for line in text.split('\n') {
            if node::js_trim(line).is_empty() {
                continue;
            }
            let Some(o) = dt_logic::js::parse(line) else { continue };
            self.handle(f, &o, replay);
        }
    }

    fn handle(&self, f: &LiveRef, o: &Value, replay: bool) {
        let mut stb = self.st.borrow_mut();
        let st = &mut *stb;
        let classify = st.classify.clone();
        let mut l = f.borrow_mut();
        let (sid, pk, agent_id) = (l.ctx.session_id.clone(), l.ctx.project_key.clone(), l.ctx.agent_id.clone());
        let is_main = agent_id == "main";
        let s = session(&mut st.sessions, &sid, &pk);
        if let Some(cwd) = facts::cwd_of(o).filter(|c| !c.is_empty()) {
            s.cwd = Some(cwd);
        }
        // The first entrypoint wins: a VS Code session continued from this app (entrypoint sdk-ts)
        // stays a VS Code session instead of turning into a second, SDK copy of itself.
        if let Some(ep) = facts::entrypoint_of(o).filter(|e| !e.is_empty()) {
            if is_main && !some_str(&s.entrypoint) {
                s.entrypoint = Some(ep);
            }
        }
        if let Some((key, text)) = facts::title_of(o) {
            if key == "customTitle" {
                s.custom_title = Some(text);
            } else if !some_str(&s.ai_title) {
                s.ai_title = Some(text);
            }
            emit_session(&self.emitter, &st.config, s);
            return;
        }
        let ty = field(o, "type");
        // A queued task-notification only updates the count of background tasks still running.
        if ty == "attachment" {
            if is_main {
                interpret::interpret(&mut s.state, &agent_id, o, &classify);
            }
            return;
        }
        // A local command's output (/advisor, /model, …) carries no prompt, so nothing below
        // announces its session. A new chat that opens with one must still show up at once.
        if is_main && ty == "system" && field(o, "subtype") == "local_command" {
            emit_session(&self.emitter, &st.config, s);
            return;
        }
        if ty != "assistant" && ty != "user" {
            return;
        }
        // A live session's name until Claude writes its ai-title: the first prompt typed in it (or
        // the request sent with a skill command), else the slash command it opened with until one is.
        if is_main && ty == "user" && (!some_str(&s.first_prompt) || s.first_prompt_is_command) {
            if let Some(p) = facts::first_prompt_of(o).or_else(|| facts::first_request_of(o)) {
                s.first_prompt = Some(p);
                s.first_prompt_is_command = false;
            } else if !some_str(&s.first_prompt) {
                if let Some(c) = facts::first_command_of(o) {
                    s.first_prompt = Some(c);
                    s.first_prompt_is_command = true;
                }
            }
        }
        if ty == "user" && !replay {
            answered(&self.emitter, s, o);
        }
        let ts = field(o, "timestamp").as_str().and_then(dt_logic::js::date_parse).filter(|t| *t != 0.0 && !t.is_nan()).unwrap_or_else(node::now_ms);
        let who = if is_main {
            json!({ "parentId": null, "agentType": "main", "label": "Main agent" })
        } else {
            // Read before the bytes (consider, poll_file); written just after the transcript.
            let meta = l.meta.clone().unwrap_or(Value::Null);
            let tid = field(&meta, "toolUseId");
            let tid_s = truthy(tid).then(|| dt_logic::js::map_key(Some(tid)));
            let spawn = tid_s.as_deref().and_then(|t| s.state.spawns.get(t)).cloned().unwrap_or(Value::Null);
            let parent = tid_s.as_deref().and_then(|t| s.state.owner.get(t)).filter(|p| !p.is_empty()).cloned().unwrap_or_else(|| "main".into());
            let pick = |a: &Value, b: &Value, d: &str| if truthy(a) { a.clone() } else if truthy(b) { b.clone() } else { json!(d) };
            json!({
                "parentId": parent,
                "agentType": pick(field(&meta, "agentType"), field(&spawn, "agentType"), "agent"),
                "label": pick(field(&meta, "description"), field(&spawn, "label"), ""),
            })
        };
        let merge = |ch: &Value| {
            let mut m = who.as_object().cloned().unwrap_or_default();
            if let Some(c) = ch.as_object() {
                m.extend(c.clone());
            }
            Value::Object(m)
        };
        for ch in interpret::interpret(&mut s.state, &agent_id, o, &classify) {
            // A subagent's task is its transcript's first prompt, which a long transcript's tail cuts
            // off: its first change brings it along, read from the file's head or from the Agent call
            // that started it.
            if !l.prompted && !is_main {
                let tid = l.meta.as_ref().map(|m| field(m, "toolUseId").clone()).filter(truthy);
                let spawn_prompt = tid.and_then(|t| s.state.spawns.get(&dt_logic::js::map_key(Some(&t))).map(|sp| field(sp, "prompt").clone())).filter(truthy);
                let task = if !l.head_prompt.is_empty() { l.head_prompt.clone() } else { spawn_prompt.map(|p| node::js_string(&p)).unwrap_or_default() };
                let ch_prompt = truthy(field(&ch, "prompt"));
                if ch_prompt || !task.is_empty() {
                    l.prompted = true;
                }
                if !ch_prompt && !task.is_empty() {
                    let mut m = merge(&ch);
                    m["prompt"] = Value::Bool(true);
                    m["text"] = Value::String(task);
                    emit_agent(&self.emitter, &st.config, s, &m, ts, replay);
                    continue;
                }
            }
            emit_agent(&self.emitter, &st.config, s, &merge(&ch), ts, replay);
        }
    }
    // ─────────────────────────────────────────────────────────

    // ───── Transcript for the activity pane ────────────────────────────────────────────────────
    /// The whole session as the pane shows it: prompts, replies, thinking, and every tool call with
    /// its input preview and result. Subagent transcripts are nested under the Agent call that started
    /// them. Each file is fed to transcript.rs as it grows, so a call reads only the bytes added since
    /// the last. Opening a dormant session promotes it, so its agents show and its new lines are
    /// tailed. One load per session at a time: a call made while one runs waits for it and then reads
    /// only the bytes added since; further calls in that wait share the same next load.
    pub fn transcript(&self, project_key: &str, session_id: &str, limit: i64) -> SharedValue {
        let key = format!("{project_key}|{session_id}");
        let q = self.st.borrow_mut().view_loads.entry(key.clone()).or_default().clone();
        let me = self.rc();
        let (pk, sid) = (project_key.to_string(), session_id.to_string());
        if q.borrow().running.is_none() {
            let q2 = q.clone();
            let fut = async move {
                let r = me.load_transcript(&pk, &sid, limit).await;
                q2.borrow_mut().running = None;
                let mut st = me.st.borrow_mut();
                if q2.borrow().next.is_none() && st.view_loads.get(&key).is_some_and(|x| Rc::ptr_eq(x, &q2)) {
                    st.view_loads.remove(&key);
                }
                r
            }
            .boxed_local()
            .shared();
            q.borrow_mut().running = Some(fut.clone());
            spawn_local(fut.clone());
            return fut;
        }
        if q.borrow().next.is_none() {
            let (running, q2) = (q.borrow().running.clone(), q.clone());
            let fut = async move {
                if let Some(r) = running {
                    r.await;
                }
                q2.borrow_mut().next = None;
                me.transcript(&pk, &sid, limit).await
            }
            .boxed_local()
            .shared();
            q.borrow_mut().next = Some(fut.clone());
            spawn_local(fut.clone());
        }
        let next = q.borrow().next.clone();
        next.unwrap_or_else(|| async { json!({ "error": "No transcript load.", "items": [] }) }.boxed_local().shared())
    }

    fn view_remove(&self, key: &str) {
        self.st.borrow_mut().views.retain(|(k, _)| k != key);
    }

    fn load_transcript<'a>(&'a self, project_key: &'a str, session_id: &'a str, limit: i64) -> LocalBoxFuture<'a, Value> {
        async move {
            let key = format!("{project_key}|{session_id}");
            let main_file = node::join(&[&self.root, project_key, &format!("{session_id}.jsonl")]);
            if self.has_dormant(&main_file) {
                self.promote(&main_file, None).await;
            }
            let v = {
                let mut st = self.st.borrow_mut();
                let v = match st.views.iter().position(|(k, _)| *k == key) {
                    Some(i) => st.views.remove(i).1,
                    None => Rc::new(RefCell::new(View::default())),
                };
                st.views.push((key.clone(), v.clone()));
                let n = st.views.len();
                if n > VIEW_CACHE {
                    st.views.drain(..n - VIEW_CACHE);
                }
                v
            };
            match self.grow(&v, &main_file).await {
                Grow::Error(e) => {
                    self.view_remove(&key);
                    return json!({ "error": e, "items": [] });
                }
                Grow::Reset => {
                    self.view_remove(&key);
                    return self.load_transcript(project_key, session_id, limit).await;
                }
                Grow::Ok => {}
            }
            let sdir = node::join(&[&self.root, project_key, session_id, "subagents"]);
            // read_dir gives the same (NTFS) order as Node's readdir.
            let names: Vec<String> = match std::fs::read_dir(&sdir) {
                Ok(rd) => rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.starts_with("agent-") && n.len() > 12 && n.ends_with(".jsonl")).collect(),
                Err(_) => Vec::new(), // no subagents
            };
            let mut subs: Vec<String> = Vec::new();
            for n in &names {
                let file = node::join(&[&sdir, n]);
                match self.grow(&v, &file).await {
                    Grow::Reset => {
                        self.view_remove(&key);
                        return self.load_transcript(project_key, session_id, limit).await;
                    }
                    Grow::Error(_) => continue,
                    Grow::Ok => {}
                }
                let has_meta = v.borrow().files.get(&file).is_some_and(|f| f.meta.is_some());
                if !has_meta {
                    let meta = read_json(&node::join(&[&sdir, &format!("{}.meta.json", &n[..n.len() - 6])])).await; // None: not written yet
                    if let Some(f) = v.borrow_mut().files.get_mut(&file) {
                        f.meta = meta;
                    }
                }
                subs.push(file);
            }
            // Plan files are read here, async, so view() stays pure and synchronous.
            let plan_paths = v.borrow().files.get(&main_file).map(|f| f.transcript.plan_paths()).unwrap_or_default();
            let mut plans: HashMap<String, Option<String>> = HashMap::new();
            for p in plan_paths {
                let t = read_plan(p.clone()).await;
                plans.insert(p, t);
            }
            let vb = v.borrow();
            let Some(main) = vb.files.get(&main_file) else { return json!({ "error": "Transcript not found.", "items": [] }) };
            let sub_list: Vec<(Option<String>, &Transcript)> = subs
                .iter()
                .filter_map(|f| vb.files.get(f))
                .map(|f| {
                    let tid = f.meta.as_ref().map(|m| field(m, "toolUseId")).filter(|t| truthy(t)).map(node::js_string);
                    (tid, &f.transcript)
                })
                .collect();
            let read = |p: &str| plans.get(p).cloned().flatten();
            let mut out = transcript::view(&main.transcript, &sub_list, &vb.tools, &read, limit);
            let of_meta = |f: &ViewFile, k: &str| f.meta.as_ref().map(|m| field(m, k)).filter(|t| truthy(t)).map(node::js_string).unwrap_or_default();
            let running: Vec<transcript::Sub> = subs
                .iter()
                .filter_map(|file| {
                    let f = vb.files.get(file)?;
                    let id = file.rsplit(['\\', '/']).next()?.strip_prefix("agent-")?.strip_suffix(".jsonl")?;
                    let call = Some(of_meta(f, "toolUseId")).filter(|c| !c.is_empty());
                    Some(transcript::Sub { id, call, agent_type: of_meta(f, "agentType"), desc: of_meta(f, "description"), transcript: &f.transcript })
                })
                .collect();
            out["running"] = Value::Array(transcript::running_of(&main.transcript, &running, &vb.tools));
            out["lastPrompt"] = transcript::last_prompt_of(&main.transcript);
            out
        }
        .boxed_local()
    }

    /// Feeds one file's new bytes into its transcript, READ_CHUNK at a time with a turn of the loop
    /// between chunks, so opening a 77 MB session never blocks the loop for its whole parse. A file
    /// smaller than what was already read has been rewritten, so the caller starts the session over.
    async fn grow(&self, v: &ViewRef, file: &str) -> Grow {
        v.borrow_mut().files.entry(file.to_string()).or_insert_with(|| ViewFile { offset: 0, meta: None, transcript: transcript::new_transcript() });
        let size = match stat(file).await {
            Ok(s) => s.0,
            Err(e) => return Grow::Error(node::err_msg(&e, "stat", file)),
        };
        let offset = |v: &ViewRef| v.borrow().files.get(file).map(|f| f.offset).unwrap_or(0);
        if size < offset(v) {
            return Grow::Reset;
        }
        while offset(v) < size {
            let at = offset(v);
            let bytes = match read_range(file, at, size.min(at + READ_CHUNK)).await {
                Ok(b) => b,
                Err(e) => return Grow::Error(node::err_msg(&e, "open", file)),
            };
            if bytes.is_empty() {
                break;
            }
            let classify = self.st.borrow().classify.clone();
            {
                let mut vb = v.borrow_mut();
                let View { tools, files } = &mut *vb;
                if let Some(f) = files.get_mut(file) {
                    f.offset += bytes.len() as u64;
                    transcript::feed(&mut f.transcript, &bytes, tools, &classify);
                }
            }
            if offset(v) < size {
                tick().await;
            }
        }
        Grow::Ok
    }
    // ─────────────────────────────────────────────────────────
}

impl Drop for Core {
    fn drop(&mut self) {
        if let Some(h) = self.fs_loop.take() {
            h.abort();
        }
    }
}

enum Grow {
    Ok,
    Reset,
    Error(String),
}

fn cached_meta(index: &Map<String, Value>, d: &Dormant) -> Option<Value> {
    let c = index.get(&d.file)?;
    (c.get("size").and_then(Value::as_f64) == Some(d.size as f64) && c.get("mtimeMs").and_then(Value::as_f64) == Some(d.mtime_ms)).then(|| c.clone())
}

fn write_atomic(file: &Path, tmp: &Path, text: &str) -> std::io::Result<()> {
    if let Some(d) = file.parent() {
        std::fs::create_dir_all(d)?;
    }
    std::fs::write(tmp, text)?;
    std::fs::rename(tmp, file)
}

/// p relative to root (native separators), None when it is not under it.
fn rel_under(root: &str, p: &str) -> Option<String> {
    let r = root.trim_end_matches('\\');
    if p.len() < r.len() || !p.is_char_boundary(r.len()) || p[..r.len()].to_lowercase() != r.to_lowercase() {
        return None;
    }
    let rest = &p[r.len()..];
    if rest.is_empty() {
        return Some(String::new());
    }
    rest.strip_prefix('\\').map(str::to_string)
}

fn session<'a>(sessions: &'a mut HashMap<String, Session>, session_id: &str, project_key: &str) -> &'a mut Session {
    sessions.entry(session_id.to_string()).or_insert_with(|| Session {
        session_id: session_id.into(),
        project_key: project_key.into(),
        cwd: None,
        entrypoint: None,
        ai_title: None,
        custom_title: None,
        first_prompt: None,
        first_prompt_is_command: false,
        state: interpret::new_session_state(),
    })
}

fn source_of(s: &Session) -> &'static str {
    facts::source_of(s.entrypoint.as_deref())
}

fn title_of(s: &Session) -> Value {
    s.custom_title.clone().filter(|t| !t.is_empty()).or_else(|| s.ai_title.clone().filter(|t| !t.is_empty())).map(Value::String).unwrap_or(Value::Null)
}

fn allowed(config: &Value, s: &Session) -> bool {
    let src = source_of(s);
    match field(field(config, "watcher"), "sources") {
        Value::Array(a) => a.iter().any(|x| x == src),
        Value::String(t) => t.contains(src),
        v => !truthy(v),
    }
}

fn opt(s: &Option<String>) -> Value {
    s.clone().map(Value::String).unwrap_or(Value::Null)
}

/// A prompt answered in its host shows up as that tool's result, an abandoned one as an interrupted
/// turn; the approvals bridge drops the matching card. Signatures come from the session's tool_use lines.
fn answered(emitter: &Emitter, s: &Session, o: &Value) {
    let sigs: Vec<Value> = facts::tool_results_of(o)
        .iter()
        .filter_map(|b| s.state.tools.get(&dt_logic::js::map_key(b.get("tool_use_id"))).filter(|x| !x.is_empty()).cloned().map(Value::String))
        .collect();
    if !sigs.is_empty() {
        emitter.emit("tool-result", json!({ "sessionId": s.session_id, "sigs": sigs }));
    } else if interpret::is_interrupted(dt_logic::js::trim(&facts::text_of(o.get("message").and_then(|m| m.get("content"))))) {
        emitter.emit("interrupted", json!({ "sessionId": s.session_id }));
    }
}

fn emit_session(emitter: &Emitter, config: &Value, s: &Session) {
    // A new transcript opens with its ai-title line, before any line carries cwd or entrypoint.
    // Emitting then would report a folderless 'cli' session that turns into a second 'sdk' copy a
    // moment later; the title rides on the first agent event instead.
    if !some_str(&s.entrypoint) && !some_str(&s.cwd) {
        return;
    }
    if !allowed(config, s) {
        return;
    }
    let mut ev = json!({
        "kind": "session", "source": source_of(s), "sessionId": s.session_id, "projectKey": s.project_key,
        "project": opt(&s.cwd), "title": title_of(s),
    });
    // A chat that opens with a local command (/advisor) has no agent event to carry its name.
    if some_str(&s.first_prompt) {
        ev["firstPrompt"] = opt(&s.first_prompt);
    }
    emitter.emit("event", ev);
}

/// A finished session from history: no agents, last activity = the transcript's mtime. replay keeps
/// it out of toasts and usage nudges; dormant tells the page nothing is tailing it.
fn emit_dormant(emitter: &Emitter, config: &Value, s: &Session, ts: f64) {
    if !some_str(&s.entrypoint) && !some_str(&s.cwd) {
        return;
    }
    if !allowed(config, s) {
        return;
    }
    let mut ev = json!({
        "kind": "session", "source": source_of(s), "sessionId": s.session_id, "projectKey": s.project_key,
        "project": opt(&s.cwd), "title": title_of(s), "ts": node::ms_value(ts), "state": "idle", "dormant": true, "replay": true,
    });
    if some_str(&s.first_prompt) {
        ev["firstPrompt"] = opt(&s.first_prompt);
    }
    emitter.emit("event", ev);
}

fn emit_agent(emitter: &Emitter, config: &Value, s: &Session, ch: &Value, ts: f64, replay: bool) {
    if !allowed(config, s) {
        return;
    }
    let or = |k: &str, d: Value| if truthy(field(ch, k)) { field(ch, k).clone() } else { d };
    let mut ev = json!({
        "kind": "agent", "source": source_of(s), "sessionId": s.session_id, "projectKey": s.project_key,
        "project": opt(&s.cwd), "title": title_of(s), "ts": node::ms_value(ts), "replay": replay,
        "agentId": field(ch, "agentId"), "parentId": field(ch, "parentId"), "agentType": field(ch, "agentType"), "label": field(ch, "label"),
        "state": field(ch, "state"), "detail": or("detail", json!("")), "tool": or("tool", Value::Null),
        "entrypoint": opt(&s.entrypoint),
    });
    if some_str(&s.first_prompt) {
        ev["firstPrompt"] = opt(&s.first_prompt);
    }
    if truthy(field(ch, "prompt")) {
        ev["prompt"] = field(ch, "text").clone();
    }
    if truthy(field(ch, "msg")) {
        ev["msg"] = field(ch, "msg").clone();
    }
    // Main agent turn end: background tasks still running (notify.rs).
    if let Some(p) = ch.get("pending") {
        ev["pending"] = p.clone();
    }
    emitter.emit("event", ev);
}

// ───── Handle for the app ────────────────────────────────────────────────────
enum Cmd {
    Start,
    Stop(std::sync::mpsc::Sender<()>),
    Scan(oneshot::Sender<()>),
    Kick,
    Idle(oneshot::Sender<()>),
    PromoteSession(String, oneshot::Sender<bool>),
    Transcript(String, String, i64, oneshot::Sender<Value>),
    SetConfig(Value, Classifier),
}

/// The watcher as the app holds it: Send + Sync, every call forwarded to the watcher's own thread.
/// Dropping it ends that thread.
pub struct Watcher {
    tx: mpsc::UnboundedSender<Cmd>,
}

impl Watcher {
    /// root: projects_root() outside tests. index_file: <userData>/history-index.json.
    pub fn new(config: Value, classify: Classifier, root: PathBuf, index_file: Option<PathBuf>, emitter: Emitter) -> Watcher {
        let (tx, mut rx) = mpsc::unbounded_channel::<Cmd>();
        let spawned = std::thread::Builder::new().name("dt-watcher".into()).spawn(move || {
            let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
                eprintln!("watcher: could not start its runtime");
                return;
            };
            let local = tokio::task::LocalSet::new();
            local.block_on(&rt, async move {
                let core = Core::new(config, classify, &node::path_str(&root), index_file, emitter);
                while let Some(cmd) = rx.recv().await {
                    match cmd {
                        Cmd::Start => core.start(),
                        Cmd::Stop(done) => {
                            core.stop();
                            let _ = done.send(());
                        }
                        Cmd::Scan(done) => {
                            let f = core.scan();
                            spawn_local(async move {
                                f.await;
                                let _ = done.send(());
                            });
                        }
                        Cmd::Kick => core.kick(),
                        Cmd::Idle(done) => {
                            let f = core.idle();
                            spawn_local(async move {
                                f.await;
                                let _ = done.send(());
                            });
                        }
                        Cmd::PromoteSession(id, done) => {
                            let f = core.promote_session(&id);
                            spawn_local(async move {
                                let _ = done.send(f.await);
                            });
                        }
                        Cmd::Transcript(pk, sid, limit, done) => {
                            let f = core.transcript(&pk, &sid, limit);
                            spawn_local(async move {
                                let _ = done.send(f.await);
                            });
                        }
                        Cmd::SetConfig(c, k) => core.set_config(c, k),
                    }
                }
                core.stop();
            });
        });
        if let Err(e) = spawned {
            eprintln!("watcher: could not start its thread: {e}");
        }
        Watcher { tx }
    }

    pub fn start(&self) {
        let _ = self.tx.send(Cmd::Start);
    }

    /// Stops every timer and watch and saves the history index; returns once that is done (at most 5 s).
    pub fn stop(&self) {
        let (tx, rx) = std::sync::mpsc::channel();
        if self.tx.send(Cmd::Stop(tx)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_secs(5));
        }
    }

    pub async fn scan(&self) {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(Cmd::Scan(tx)).is_ok() {
            let _ = rx.await;
        }
    }

    pub fn kick(&self) {
        let _ = self.tx.send(Cmd::Kick);
    }

    pub async fn idle(&self) {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(Cmd::Idle(tx)).is_ok() {
            let _ = rx.await;
        }
    }

    /// Dormant -> live for a session named by id (the app does this for a session with queued messages).
    pub async fn promote_session(&self, session_id: &str) -> bool {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(Cmd::PromoteSession(session_id.into(), tx)).is_err() {
            return false;
        }
        rx.await.unwrap_or(false)
    }

    pub async fn transcript(&self, project_key: &str, session_id: &str, limit: i64) -> Value {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(Cmd::Transcript(project_key.into(), session_id.into(), limit, tx)).is_err() {
            return json!({ "error": "The watcher has stopped.", "items": [] });
        }
        rx.await.unwrap_or_else(|_| json!({ "error": "The watcher has stopped.", "items": [] }))
    }

    /// config:reload
    pub fn set_config(&self, config: Value, classify: Classifier) {
        let _ = self.tx.send(Cmd::SetConfig(config, classify));
    }

    /// 'transcript': ({ projectKey, sessionId }) -> watcher.transcript(projectKey, sessionId).
    pub async fn call(&self, name: &str, args: &[Value], _window: &str) -> dt_core::CallResult {
        match name {
            "transcript" => {
                let req = node::arg(args, 0);
                if !req.is_object() {
                    return Err(format!("Cannot destructure property 'projectKey' of '{}' as it is {}.", node::js_string(&req), if req.is_null() { "null" } else { "not an object" }));
                }
                let (pk, sid) = (field(&req, "projectKey"), field(&req, "sessionId"));
                let (Some(pk), Some(sid)) = (pk.as_str(), sid.as_str()) else {
                    return Err("The \"path\" argument must be of type string.".into());
                };
                Ok(self.transcript(pk, sid, 400).await)
            }
            _ => Err(crate::unknown(name)),
        }
    }
}
// ─────────────────────────────────────────────────────────

#[cfg(test)]
mod tests;
