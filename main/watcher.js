// Watch-only view of Claude Code sessions (VS Code extension, CLI, SDK) by tailing the transcripts
// under ~/.claude/projects. Never writes anything there.
//
// Transcripts written within lookbackHours are live: their tail is read and fed every pollMs. Older
// main transcripts (watcher.historyAll) are dormant: only their head is read, once, for the session
// list's title / folder / last activity, and cached in indexFile across restarts. A dormant file is
// promoted to live when it changes or when its transcript is opened; a live file that has gone quiet
// past the lookback window is parked as dormant again so poll() stops stat-ing it.
//
// Nothing here blocks the main process: every read and stat is async, a large transcript is fed a chunk
// per event-loop turn, and one recursive fs.watch on the projects folder reports changed files, so the
// full stat sweep runs only at start and as a slow fallback (watcher.fullScanMs).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { newSessionState, interpret, textOf, toolResultsOf, INTERRUPTED } = require('./interpret');
const { newTranscript, feed, view } = require('./transcript');
// Title, folder, entrypoint and prompt facts: string probes for heads and tails, record readers for lines.
const Facts = require('./record-facts');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects');
const VIEW_CACHE = 8; // sessions whose transcripts stay fed between activity-pane reloads
const TITLE_HEAD = 2e6; // a live file's head read for titles that sit before its tail window
const TITLE_TAIL = 256e3; // ...plus this much just before the tail window
const DORMANT_HEAD = 256e3; // a dormant file's head read for folder, host, titles and first prompt
const DORMANT_TAIL = 64e3; // ...plus its end, where a late ai-title / custom-title sits
const HEADS_PER_TICK = 25; // dormant heads read per setImmediate tick on a cold start
const CACHED_PER_TICK = 400; // dormant sessions emitted per tick from the index cache
const INDEX_VERSION = 1;
const READ_CHUNK = 2 * 1024 * 1024; // transcript bytes read and fed per event-loop turn
const STAT_CONCURRENCY = 32; // stats in flight at once during a sweep
const FULL_SCAN_MS = 60e3; // full sweep while the folder watcher reports changes
const CHANGE_DEBOUNCE_MS = 30;
const NL = 0x0a;

const tick = () => new Promise((resolve) => setImmediate(resolve));

// The whole characters of a byte window cut out of a file. midStart: the window starts inside the file,
// so leading continuation bytes belong to a character before it and are dropped. A character cut off at
// the end is dropped too. Neither edge then decodes to U+FFFD. (The live tail needs none of this: it
// keeps the bytes after the last newline undecoded, see processText.)
function wholeUtf8(buf, midStart) {
  let a = 0;
  if (midStart) while (a < buf.length && a < 3 && (buf[a] & 0xc0) === 0x80) a++;
  let b = buf.length;
  for (let i = b - 1; i >= Math.max(a, b - 4); i--) {
    const c = buf[i];
    if ((c & 0xc0) === 0x80) continue;
    const need = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
    if (b - i < need) b = i;
    break;
  }
  return buf.subarray(a, b).toString('utf8');
}

// The bytes in [start, end), fewer when the file is shorter.
async function readRange(file, start, end) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(Math.max(0, end - start));
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, start + got);
      if (!bytesRead) break;
      got += bytesRead;
    }
    return got < buf.length ? buf.subarray(0, got) : buf;
  } finally {
    await fh.close();
  }
}

async function readJson(file) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return null; }
}

// Runs fn over items with at most `limit` calls in flight.
async function eachLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => { while (next < items.length) await fn(items[next++]); };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

function ignoreRegex(config) {
  const src = (config.watcher || {}).ignoreProjectRegex;
  if (!src) return null;
  try { return new RegExp(src, 'i'); } catch { return null; }
}

// A subagent transcript's context from its file name, or null when the name is not agent-<id>.jsonl.
function subagentCtx(projectKey, sessionId, sdir, name) {
  const m = /^agent-(.+)\.jsonl$/.exec(name);
  if (!m) return null;
  return { projectKey, sessionId, agentId: m[1], metaPath: path.join(sdir, `agent-${m[1]}.meta.json`) };
}

// A plan file's text for the plans list, or null when it is missing or too large to show.
async function readPlan(file) {
  try {
    if ((await fsp.stat(file)).size > 500000) return null;
    return await fsp.readFile(file, 'utf8');
  } catch { return null; }
}

class Watcher extends EventEmitter {
  constructor({ config, classify, root = PROJECTS_ROOT, indexFile = null }) {
    super();
    this.config = config;
    this.classify = classify;
    this.root = root;
    this.files = new Map(); // live files, fed by poll()
    this.dormant = new Map(); // file -> { file, ctx, size, mtimeMs, live, ready }; not polled
    this.sessions = new Map();
    this.views = new Map(); // `${projectKey}|${sessionId}` -> { tools, files }, least recently used first
    this.timers = [];
    this.headQueue = []; // dormant entries whose head metadata is still to be read or looked up
    this.pumping = false;
    this.idleWaiters = [];
    this.kickTimer = null;
    this.dirWatchers = new Map(); // project dir -> fs.FSWatcher, only while rootWatcher is down
    this.rootWatcher = null; // recursive fs.watch on root: changed transcripts, no stat sweep
    this.changed = new Set(); // paths under root reported by rootWatcher, not handled yet
    this.changeTimer = null;
    this.started = false;
    this.gen = 0; // bumped by stop(), so async work begun before it drops its results
    this.scanning = null; // the sweep in flight; scan() during it asks for one more
    this.rescan = false;
    this.lastSweep = 0;
    this.polling = null;
    this.repoll = false;
    this.viewLoads = new Map(); // `${projectKey}|${sessionId}` -> { running, next }
    this.stats = { headReads: 0, cacheHits: 0, chunks: 0 }; // dormant heads read from disk vs. taken from the index; pump chunks
    this.indexFile = indexFile;
    this.index = this.loadIndex(); // file -> { size, mtimeMs, cwd, entrypoint, aiTitle, customTitle, firstPrompt }
    this.indexTimer = null;
    this.indexDirty = false;
  }

  setConfig(config, classify) {
    this.config = config;
    this.classify = classify;
    this.views.clear(); // tool rows carry classify's state and detail
  }

  // The full sweep runs every scanMs while the folder watcher is down, every fullScanMs while it is up.
  start() {
    const w = this.config.watcher || {};
    if (w.enabled === false) return;
    this.started = true;
    this.watchRoot();
    this.scan();
    this.timers.push(setInterval(() => {
      if (!this.rootWatcher) this.watchRoot();
      const every = this.rootWatcher ? (w.fullScanMs || FULL_SCAN_MS) : 0;
      if (Date.now() - this.lastSweep >= every) this.scan();
    }, w.scanMs || 5000));
    this.timers.push(setInterval(() => this.poll(), w.pollMs || 1000));
  }

  stop() {
    this.started = false;
    this.gen++;
    this.timers.forEach(clearInterval);
    this.timers = [];
    if (this.kickTimer) { clearTimeout(this.kickTimer); this.kickTimer = null; }
    if (this.changeTimer) { clearTimeout(this.changeTimer); this.changeTimer = null; }
    this.changed.clear();
    if (this.rootWatcher) { try { this.rootWatcher.close(); } catch { /* already closed */ } this.rootWatcher = null; }
    for (const h of this.dirWatchers.values()) { try { h.close(); } catch { /* already closed */ } }
    this.dirWatchers.clear();
    // Heads not read yet are forgotten, so a later scan queues them again.
    for (const d of this.headQueue) if (this.dormant.get(d.file) === d) this.dormant.delete(d.file);
    this.headQueue = [];
    this.pumping = false;
    this.resolveIdle();
    if (this.indexTimer) { clearTimeout(this.indexTimer); this.indexTimer = null; }
    this.saveIndex();
  }

  // Runs poll() now (debounced), for a project folder that just changed.
  kick() {
    if (this.kickTimer) return;
    this.kickTimer = setTimeout(() => { this.kickTimer = null; this.poll(); }, 30);
  }

  // Resolves once every dormant session found so far has been emitted.
  idle() {
    if (!this.pumping && !this.headQueue.length) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  resolveIdle() {
    const w = this.idleWaiters;
    this.idleWaiters = [];
    w.forEach((r) => r());
  }

  // ───── Discovery ────────────────────────────────────────────────────
  // A full sweep: every project folder listed, every transcript stat-ed. A scan() asked for while one
  // runs is folded into one more sweep after it, so callers awaiting scan() see their change.
  scan() {
    if (this.scanning) { this.rescan = true; return this.scanning; }
    this.scanning = (async () => {
      try {
        do { this.rescan = false; await this.sweep(); } while (this.rescan);
      } catch { /* the next sweep tries again */ } finally { this.scanning = null; }
    })();
    return this.scanning;
  }

  async sweep() {
    const gen = this.gen;
    this.lastSweep = Date.now();
    const w = this.config.watcher || {};
    const cutoff = Date.now() - (w.lookbackHours || 12) * 3600e3;
    const history = w.historyAll !== false;
    const ignore = ignoreRegex(this.config);
    let projects;
    try { projects = await fsp.readdir(this.root, { withFileTypes: true }); } catch { return; }
    await this.prune(cutoff);
    const seen = new Set();
    for (const p of projects) {
      if (gen !== this.gen) return;
      if (!p.isDirectory() || (ignore && ignore.test(p.name))) continue;
      await this.sweepProject(p.name, cutoff, history, seen);
    }
    if (gen !== this.gen) return;
    this.forgetIndex(seen);
    this.watchDirs();
    this.queueHeads();
  }

  async sweepProject(projectKey, cutoff, history, seen) {
    const pdir = path.join(this.root, projectKey);
    let entries;
    try { entries = await fsp.readdir(pdir, { withFileTypes: true }); } catch { return; }
    // Main transcripts first, so the parent's Agent calls are known before its subagents are read.
    const mains = entries.filter((e) => e.isFile() && e.name.endsWith('.jsonl') && UUID.test(e.name.slice(0, -6)));
    const mainMtime = new Map(); // sessionId -> main transcript mtime
    await eachLimit(mains, STAT_CONCURRENCY, async (e) => {
      const id = e.name.slice(0, -6);
      const file = path.join(pdir, e.name);
      seen.add(file);
      const mt = await this.discover(file, { projectKey, sessionId: id, agentId: 'main' }, cutoff, history);
      if (mt != null) mainMtime.set(id, mt);
    });
    const subs = [];
    for (const e of entries) {
      if (!e.isDirectory() || !UUID.test(e.name)) continue;
      // A subagent writes nothing its lead does not hear about: a lead quiet past the lookback window
      // has no running subagents, so its folder is not listed every scan (a live lead reads as now).
      const mt = mainMtime.get(e.name);
      if (mt != null && mt < cutoff) continue;
      const sdir = path.join(pdir, e.name, 'subagents');
      let names;
      try { names = await fsp.readdir(sdir); } catch { continue; }
      for (const n of names) {
        const ctx = subagentCtx(projectKey, e.name, sdir, n);
        if (ctx) subs.push({ file: path.join(sdir, n), ctx });
      }
    }
    await eachLimit(subs, STAT_CONCURRENCY, (x) => this.discover(x.file, x.ctx, cutoff, false));
  }

  // One transcript seen by a sweep or the folder watcher: live when written within the lookback window,
  // dormant (main transcripts, historyAll) when older, promoted when a dormant one changed. Returns its mtime.
  async discover(file, ctx, cutoff, history) {
    if (this.files.has(file)) return Date.now();
    let st;
    try { st = await fsp.stat(file); } catch { return null; }
    if (this.files.has(file)) return Date.now(); // went live while it was stat-ed
    const d = this.dormant.get(file);
    if (d) {
      if (st.size !== d.size || st.mtimeMs !== d.mtimeMs) await this.promote(file, st);
      return st.mtimeMs;
    }
    if (st.mtimeMs >= cutoff) await this.consider(file, ctx, cutoff, st);
    else if (history && ctx.agentId === 'main') this.addDormant(file, ctx, st);
    return st.mtimeMs;
  }

  // Starts tailing a file: its last tailBytes are replayed. The entry is claimed before the first await,
  // and stays busy until read, so a poll or a second discover never reads the same bytes twice.
  async consider(file, ctx, cutoff, st) {
    if (this.files.has(file)) return;
    const f = { file, ctx, offset: 0, rest: Buffer.alloc(0), meta: null, busy: true };
    this.files.set(file, f);
    const drop = () => { if (this.files.get(file) === f) this.files.delete(file); };
    try {
      if (!st) st = await fsp.stat(file);
      if (st.mtimeMs < cutoff) { drop(); return; }
      const tail = (this.config.watcher || {}).tailBytes || 400000;
      const start = Math.max(0, st.size - tail);
      if (ctx.metaPath) f.meta = await readJson(ctx.metaPath);
      if (ctx.agentId === 'main' && start > 0) await this.readTitles(f, start);
      if (ctx.agentId !== 'main' && start > 0) f.headPrompt = await this.readHeadPrompt(file, st.size);
      let bytes = await readRange(file, start, st.size);
      f.offset = start + bytes.length;
      if (start > 0) {
        const nl = bytes.indexOf(NL);
        bytes = nl >= 0 ? bytes.subarray(nl + 1) : Buffer.alloc(0);
      }
      if (this.files.get(file) === f) this.processText(f, bytes, true);
    } catch { drop(); } finally { f.busy = false; }
    this.watchDirs();
  }

  // A live file quiet past the lookback window (and not shown in the activity pane) is parked as
  // dormant with its read state, so poll() stops stat-ing it and a later change resumes where it was.
  async prune(cutoff) {
    const live = [...this.files.values()].filter((f) => !f.busy && !this.views.has(`${f.ctx.projectKey}|${f.ctx.sessionId}`));
    await eachLimit(live, STAT_CONCURRENCY, async (f) => {
      let st;
      try { st = await fsp.stat(f.file); } catch { if (this.files.get(f.file) === f && !f.busy) this.files.delete(f.file); return; }
      if (st.mtimeMs >= cutoff || st.size !== f.offset || f.busy || this.files.get(f.file) !== f) return;
      this.files.delete(f.file);
      this.dormant.set(f.file, { file: f.file, ctx: f.ctx, size: st.size, mtimeMs: st.mtimeMs, live: f, ready: true });
    });
  }

  // Dormant -> live. A parked file resumes from its offset, so lines added since are new (not replay);
  // a never-read one is read like any new transcript.
  async promote(file, st) {
    const d = this.dormant.get(file);
    if (!d) return false;
    if (!st) { try { st = await fsp.stat(file); } catch { return false; } }
    if (this.dormant.get(file) !== d) return this.files.has(file); // promoted meanwhile
    this.dormant.delete(file);
    if (d.live && st.size >= d.live.offset) {
      this.files.set(file, d.live);
      if (st.size > d.live.offset) this.kick();
    } else {
      await this.consider(file, d.ctx, -Infinity, st);
    }
    this.watchDirs();
    return true;
  }

  // Dormant -> live for a session named by id. Its tail is replayed like any new transcript.
  promoteSession(sessionId) {
    for (const [file, d] of this.dormant) {
      if (d.ctx.sessionId === sessionId && d.ctx.agentId === 'main') return this.promote(file);
    }
    return Promise.resolve(false);
  }

  addDormant(file, ctx, st) {
    const d = { file, ctx, size: st.size, mtimeMs: st.mtimeMs, live: null, ready: false };
    this.dormant.set(file, d);
    this.headQueue.push(d);
  }

  queueHeads() {
    this.headQueue.sort((a, b) => b.mtimeMs - a.mtimeMs); // newest history first
    this.pumpHeads();
  }

  // Emits queued dormant sessions a chunk per tick, so hundreds of cold heads never block the process.
  // A chunk holds at most HEADS_PER_TICK disk reads (run together) or CACHED_PER_TICK index hits.
  pumpHeads() {
    if (this.pumping || !this.headQueue.length) return;
    this.pumping = true;
    const gen = this.gen;
    (async () => {
      while (this.headQueue.length) {
        await tick();
        if (gen !== this.gen) return;
        const batch = [];
        let reads = 0;
        while (this.headQueue.length && reads < HEADS_PER_TICK && batch.length < CACHED_PER_TICK) {
          const d = this.headQueue.shift();
          if (this.dormant.get(d.file) !== d) continue; // promoted or dropped meanwhile
          if (!this.cachedMeta(d)) reads++;
          batch.push(d);
        }
        this.stats.chunks++;
        const metas = await Promise.all(batch.map((d) => this.dormantMeta(d)));
        if (gen !== this.gen) return;
        batch.forEach((d, i) => {
          if (this.dormant.get(d.file) !== d) return;
          d.ready = true;
          if (metas[i]) this.applyDormant(d, metas[i]);
        });
      }
    })().catch(() => { /* a failed chunk ends this pump; the next sweep queues the rest */ }).finally(() => {
      if (gen !== this.gen) return; // stop() already reset the pump
      this.pumping = false;
      if (this.headQueue.length) this.pumpHeads(); else this.resolveIdle();
    });
  }

  cachedMeta(d) {
    const c = this.index.get(d.file);
    return c && c.size === d.size && c.mtimeMs === d.mtimeMs ? c : null;
  }

  async dormantMeta(d) {
    const c = this.cachedMeta(d);
    if (c) { this.stats.cacheHits++; return c; }
    const m = await this.readDormantHead(d.file, d.size);
    if (!m) return null;
    const entry = { size: d.size, mtimeMs: d.mtimeMs, ...m };
    this.index.set(d.file, entry);
    this.saveIndexSoon();
    return entry;
  }

  // Folder, host, titles and first prompt of a transcript nobody is tailing: its head, plus its end
  // for titles written late (an ai-title is rewritten as the session goes on; /rename appends one).
  async readDormantHead(file, size) {
    this.stats.headReads++;
    let head, end = '';
    try {
      head = wholeUtf8(await readRange(file, 0, Math.min(size, DORMANT_HEAD)), false);
      if (size > DORMANT_HEAD) end = wholeUtf8(await readRange(file, Math.max(DORMANT_HEAD, size - DORMANT_TAIL), size), true);
    } catch { return null; }
    const t = Facts.titlesIn(end, Facts.titlesIn(head));
    return {
      cwd: Facts.cwdIn(end, { last: true }) || Facts.cwdIn(head, { last: true }),
      entrypoint: Facts.entrypointIn(head) || Facts.entrypointIn(end),
      aiTitle: t.aiTitle,
      customTitle: t.customTitle,
      firstPrompt: Facts.firstPromptIn(head),
    };
  }

  // A session this run already tailed knows better; the head only fills what is missing.
  applyDormant(d, m) {
    const s = this.session(d.ctx.sessionId, d.ctx.projectKey);
    if (!s.cwd && m.cwd) s.cwd = m.cwd;
    if (!s.entrypoint && m.entrypoint) s.entrypoint = m.entrypoint;
    if (!s.aiTitle && m.aiTitle) s.aiTitle = m.aiTitle;
    if (!s.customTitle && m.customTitle) s.customTitle = m.customTitle;
    if (!s.firstPrompt && m.firstPrompt) s.firstPrompt = m.firstPrompt;
    this.emitDormant(s, d.mtimeMs);
  }

  // A subagent's task is its transcript's first line; a long transcript's tail window skips it.
  async readHeadPrompt(file, size) {
    try {
      return Facts.headPromptOf(wholeUtf8(await readRange(file, 0, Math.min(size, 256e3)), false));
    } catch { return ''; }
  }

  // Titles can sit before the tail window, so pull them out of the head (at most TITLE_HEAD) and the
  // stretch just before the window with a cheap regex.
  async readTitles(f, end) {
    let head, near = '';
    try {
      head = wholeUtf8(await readRange(f.file, 0, Math.min(end, TITLE_HEAD)), false);
      if (end > TITLE_HEAD) near = wholeUtf8(await readRange(f.file, Math.max(TITLE_HEAD, end - TITLE_TAIL), end), true);
    } catch { return; }
    const s = this.session(f.ctx.sessionId, f.ctx.projectKey);
    const t = Facts.titlesIn(near, Facts.titlesIn(head));
    if (t.customTitle) s.customTitle = t.customTitle;
    if (t.aiTitle) s.aiTitle = t.aiTitle;
    const cwd = Facts.cwdIn(head); // the first one in the head
    if (cwd != null) s.cwd = cwd;
    const ep = Facts.entrypointIn(head);
    if (ep && !s.entrypoint) s.entrypoint = ep;
  }

  // Reads every live file's new bytes. One poll runs at a time; a poll asked for meanwhile runs once
  // more after it, so a kick never waits for the next pollMs tick.
  poll() {
    if (this.polling) { this.repoll = true; return this.polling; }
    this.polling = (async () => {
      try {
        do { this.repoll = false; await eachLimit([...this.files.values()], STAT_CONCURRENCY, (f) => this.pollFile(f)); } while (this.repoll);
      } catch { /* the next poll tries again */ } finally { this.polling = null; }
    })();
    return this.polling;
  }

  // New bytes of one live file, READ_CHUNK at a time with a turn of the event loop between chunks, so a
  // rewritten 77 MB transcript read from offset 0 never holds the process for long.
  async pollFile(f) {
    if (f.busy) return;
    f.busy = true;
    try {
      let st;
      try { st = await fsp.stat(f.file); } catch { return; }
      if (st.size < f.offset) { f.offset = 0; f.rest = Buffer.alloc(0); }
      if (st.size === f.offset) return;
      if (f.ctx.metaPath && !f.meta) f.meta = await readJson(f.ctx.metaPath);
      while (f.offset < st.size && this.files.get(f.file) === f) {
        let bytes;
        try { bytes = await readRange(f.file, f.offset, Math.min(st.size, f.offset + READ_CHUNK)); } catch { return; }
        if (!bytes.length) return;
        f.offset += bytes.length;
        this.processText(f, bytes, false);
        if (f.offset < st.size) await tick();
      }
    } finally { f.busy = false; }
  }

  // ─────────────────────────────────────────────────────────

  // ───── Folder watcher ────────────────────────────────────────────────────
  // One recursive fs.watch on root reports each changed transcript by path: a live one is polled at
  // once, a dormant or new one is stat-ed and discovered alone. Without it (root missing, watch failed)
  // the per-project watchers in watchDirs() and the scanMs sweep cover changes instead.
  watchRoot() {
    if (this.rootWatcher || !this.started) return !!this.rootWatcher;
    let h;
    try {
      h = fs.watch(this.root, { persistent: false, recursive: true }, (_type, name) => this.onFsEvent(name));
    } catch { return false; }
    h.on('error', () => {
      try { h.close(); } catch { /* already closed */ }
      if (this.rootWatcher === h) { this.rootWatcher = null; this.watchDirs(); }
    });
    this.rootWatcher = h;
    this.watchDirs(); // closes the per-project fallback watchers
    return true;
  }

  onFsEvent(name) {
    if (!name) { this.scan(); return; } // the OS dropped the path: sweep
    const rel = String(name);
    if (!rel.endsWith('.jsonl')) return; // folders and .meta.json: their transcript's own event follows
    this.changed.add(rel);
    if (!this.changeTimer) this.changeTimer = setTimeout(() => { this.changeTimer = null; this.flushChanges(); }, CHANGE_DEBOUNCE_MS);
  }

  // The transcripts reported since the last flush: live ones are polled, the rest discovered, main
  // transcripts before subagents so a subagent finds the Agent call that started it.
  async flushChanges() {
    const rels = [...this.changed];
    this.changed.clear();
    const w = this.config.watcher || {};
    const cutoff = Date.now() - (w.lookbackHours || 12) * 3600e3;
    const history = w.historyAll !== false;
    const ignore = ignoreRegex(this.config);
    let live = false;
    const mains = [], subs = [];
    for (const rel of rels) {
      const file = path.join(this.root, rel);
      if (this.files.has(file)) { live = true; continue; }
      const ctx = this.ctxOf(rel, ignore);
      if (ctx) (ctx.agentId === 'main' ? mains : subs).push({ file, ctx });
    }
    if (live) this.kick();
    if (!mains.length && !subs.length) return;
    const gen = this.gen;
    try {
      await eachLimit(mains, STAT_CONCURRENCY, (x) => this.discover(x.file, x.ctx, cutoff, history));
      await eachLimit(subs, STAT_CONCURRENCY, (x) => this.discover(x.file, x.ctx, cutoff, false));
    } catch { /* the next sweep picks it up */ }
    if (gen === this.gen) this.queueHeads();
  }

  // A path under root -> the transcript it is: `<project>/<session>.jsonl` or
  // `<project>/<session>/subagents/agent-<id>.jsonl`; null for anything else or an ignored project.
  ctxOf(rel, ignore) {
    const parts = rel.split(/[\\/]/);
    if (ignore && ignore.test(parts[0])) return null;
    if (parts.length === 2) {
      const id = parts[1].slice(0, -6);
      return UUID.test(id) ? { projectKey: parts[0], sessionId: id, agentId: 'main' } : null;
    }
    if (parts.length === 4 && parts[2] === 'subagents' && UUID.test(parts[1])) {
      return subagentCtx(parts[0], parts[1], path.join(this.root, parts[0], parts[1], 'subagents'), parts[3]);
    }
    return null;
  }

  // Fallback while rootWatcher is down: fs.watch on each project folder with a live main transcript, so
  // a write there polls at once instead of on the next pollMs tick.
  watchDirs() {
    const want = new Set();
    if (this.started && !this.rootWatcher) {
      for (const f of this.files.values()) if (f.ctx.agentId === 'main') want.add(path.join(this.root, f.ctx.projectKey));
    }
    for (const [dir, h] of this.dirWatchers) {
      if (want.has(dir)) continue;
      try { h.close(); } catch { /* already closed */ }
      this.dirWatchers.delete(dir);
    }
    for (const dir of want) {
      if (this.dirWatchers.has(dir)) continue;
      try {
        const h = fs.watch(dir, { persistent: false, recursive: false }, () => this.kick());
        h.on('error', () => {
          try { h.close(); } catch { /* already closed */ }
          if (this.dirWatchers.get(dir) === h) this.dirWatchers.delete(dir);
        });
        this.dirWatchers.set(dir, h);
      } catch { /* folder gone or not watchable; the interval poll covers it */ }
    }
  }
  // ─────────────────────────────────────────────────────────

  // ───── History index ────────────────────────────────────────────────────
  // Dormant heads keyed by file path, valid while the file's size and mtime match, so a restart does
  // not re-read hundreds of transcripts. A missing or corrupt index just starts empty.
  loadIndex() {
    const out = new Map();
    if (!this.indexFile) return out;
    try {
      const raw = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      if (!raw || raw.version !== INDEX_VERSION || !raw.files || typeof raw.files !== 'object') return out;
      for (const [file, e] of Object.entries(raw.files)) {
        if (e && typeof e === 'object' && typeof e.size === 'number' && typeof e.mtimeMs === 'number') out.set(file, e);
      }
    } catch { /* missing or corrupt */ }
    return out;
  }

  saveIndexSoon() {
    if (!this.indexFile) return;
    this.indexDirty = true;
    if (this.indexTimer) return;
    this.indexTimer = setTimeout(() => { this.indexTimer = null; this.saveIndexAsync(); }, 2000);
    if (this.indexTimer.unref) this.indexTimer.unref();
  }

  // Written to a temp file and renamed over the old one, so a crash never leaves half an index.
  saveIndex() {
    if (!this.indexFile || !this.indexDirty) return;
    this.indexDirty = false;
    const tmp = `${this.indexFile}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.indexFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ version: INDEX_VERSION, files: Object.fromEntries(this.index) }));
      fs.renameSync(tmp, this.indexFile);
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* never written */ }
    }
  }

  // The debounced save, off the main thread; stop() flushes with the sync saveIndex() instead.
  async saveIndexAsync() {
    if (!this.indexFile || !this.indexDirty) return;
    this.indexDirty = false;
    const tmp = `${this.indexFile}.${process.pid}.tmp`;
    try {
      await fsp.mkdir(path.dirname(this.indexFile), { recursive: true });
      await fsp.writeFile(tmp, JSON.stringify({ version: INDEX_VERSION, files: Object.fromEntries(this.index) }));
      await fsp.rename(tmp, this.indexFile);
    } catch {
      try { await fsp.unlink(tmp); } catch { /* never written */ }
    }
  }

  // Entries for transcripts no longer on disk (or in an ignored folder) are dropped.
  forgetIndex(seen) {
    let changed = false;
    for (const file of this.index.keys()) if (!seen.has(file)) { this.index.delete(file); changed = true; }
    if (changed) this.saveIndexSoon();
  }
  // ─────────────────────────────────────────────────────────

  // ───── Interpretation ────────────────────────────────────────────────────
  // bytes: the file's next bytes. The part after the last newline is kept undecoded in f.rest, so a read
  // that ends inside a line or a multi-byte character is finished by the next one.
  processText(f, bytes, replay) {
    const buf = f.rest.length ? Buffer.concat([f.rest, bytes]) : bytes;
    const end = buf.lastIndexOf(NL) + 1;
    f.rest = Buffer.from(buf.subarray(end));
    if (!end) return;
    const lines = buf.subarray(0, end).toString('utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      this.handle(f, o, replay);
    }
  }

  session(sessionId, projectKey) {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = { sessionId, projectKey, cwd: null, entrypoint: null, aiTitle: null, customTitle: null, firstPrompt: null, state: newSessionState() };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  sourceOf(s) {
    return Facts.sourceOf(s.entrypoint);
  }

  titleOf(s) {
    return s.customTitle || s.aiTitle || null;
  }

  handle(f, o, replay) {
    const { sessionId, projectKey, agentId } = f.ctx;
    const s = this.session(sessionId, projectKey);
    const cwd = Facts.cwdOf(o);
    if (cwd) s.cwd = cwd;
    // The first entrypoint wins: a VS Code session continued from this app (entrypoint sdk-ts) stays
    // a VS Code session instead of turning into a second, SDK copy of itself.
    const ep = Facts.entrypointOf(o);
    if (ep && agentId === 'main' && !s.entrypoint) s.entrypoint = ep;
    const title = Facts.titleOf(o); // { key: 'aiTitle' | 'customTitle', text }
    if (title) { s[title.key] = title.text; this.emitSession(s); return; }
    // A queued task-notification only updates the count of background tasks still running.
    if (o.type === 'attachment') { if (agentId === 'main') interpret(s.state, agentId, o, this.classify); return; }
    if (o.type !== 'assistant' && o.type !== 'user') return;
    if (o.type === 'user' && !replay) this.answered(s, o);

    const ts = Date.parse(o.timestamp) || Date.now();
    let who;
    if (agentId === 'main') {
      who = { parentId: null, agentType: 'main', label: 'Main agent' };
    } else {
      const meta = f.meta || {}; // read before the bytes (consider, pollFile); written just after the transcript
      const spawn = meta.toolUseId ? s.state.spawns.get(meta.toolUseId) : null;
      who = {
        parentId: (meta.toolUseId && s.state.owner.get(meta.toolUseId)) || 'main',
        agentType: meta.agentType || (spawn && spawn.agentType) || 'agent',
        label: meta.description || (spawn && spawn.label) || '',
      };
    }
    for (const ch of interpret(s.state, agentId, o, this.classify)) {
      // A subagent's task is its transcript's first prompt, which a long transcript's tail cuts off:
      // its first change brings it along, read from the file's head or from the Agent call that started it.
      if (!f.prompted && agentId !== 'main') {
        const spawn = f.meta && f.meta.toolUseId ? s.state.spawns.get(f.meta.toolUseId) : null;
        const task = f.headPrompt || (spawn && spawn.prompt) || '';
        if (ch.prompt || task) f.prompted = true;
        if (!ch.prompt && task) { this.emitAgent(s, { ...who, ...ch, prompt: true, text: task }, ts, replay); continue; }
      }
      this.emitAgent(s, { ...who, ...ch }, ts, replay);
    }
  }

  // A prompt answered in its host shows up as that tool's result, an abandoned one as an interrupted
  // turn; the approvals bridge drops the matching card. Signatures come from the session's tool_use lines.
  answered(s, o) {
    const sigs = toolResultsOf(o).map((b) => s.state.tools.get(b.tool_use_id)).filter(Boolean);
    if (sigs.length) this.emit('tool-result', { sessionId: s.sessionId, sigs });
    else if (INTERRUPTED.test(textOf(o.message && o.message.content).trim())) this.emit('interrupted', { sessionId: s.sessionId });
  }

  allowed(s) {
    const sources = (this.config.watcher || {}).sources;
    return !sources || sources.includes(this.sourceOf(s));
  }

  emitSession(s) {
    // A new transcript opens with its ai-title line, before any line carries cwd or entrypoint. Emitting
    // then would report a folderless 'cli' session that turns into a second 'sdk' copy a moment later;
    // the title rides on the first agent event instead.
    if (!s.entrypoint && !s.cwd) return;
    if (!this.allowed(s)) return;
    this.emit('event', {
      kind: 'session', source: this.sourceOf(s), sessionId: s.sessionId, projectKey: s.projectKey,
      project: s.cwd, title: this.titleOf(s),
    });
  }

  // A finished session from history: no agents, last activity = the transcript's mtime. replay keeps
  // it out of toasts and usage nudges; dormant tells the page nothing is tailing it.
  emitDormant(s, ts) {
    if (!s.entrypoint && !s.cwd) return;
    if (!this.allowed(s)) return;
    this.emit('event', {
      kind: 'session', source: this.sourceOf(s), sessionId: s.sessionId, projectKey: s.projectKey,
      project: s.cwd, title: this.titleOf(s), ts, state: 'idle', dormant: true, replay: true,
      firstPrompt: s.firstPrompt || undefined,
    });
  }

  emitAgent(s, ch, ts, replay) {
    if (!this.allowed(s)) return;
    this.emit('event', {
      kind: 'agent', source: this.sourceOf(s), sessionId: s.sessionId, projectKey: s.projectKey,
      project: s.cwd, title: this.titleOf(s), ts, replay,
      agentId: ch.agentId, parentId: ch.parentId, agentType: ch.agentType, label: ch.label,
      state: ch.state, detail: ch.detail || '', tool: ch.tool || null,
      prompt: ch.prompt ? ch.text : undefined, msg: ch.msg || undefined,
      pending: ch.pending, // main agent turn end: background tasks still running (notify.js)
    });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Transcript for the activity pane ────────────────────────────────────────────────────
  // The whole session as the pane shows it: prompts, replies, thinking, and every tool call with its
  // input preview and result. Subagent transcripts are nested under the Agent call that started them.
  // Each file is fed to transcript.js as it grows, so a call reads only the bytes added since the last.
  // Opening a dormant session promotes it, so its agents show and its new lines are tailed.
  // One load per session at a time: a call made while one runs waits for it and then reads only the
  // bytes added since; further calls in that wait share the same next load.
  transcript(projectKey, sessionId, limit = 400) {
    const key = `${projectKey}|${sessionId}`;
    let q = this.viewLoads.get(key);
    if (!q) { q = { running: null, next: null }; this.viewLoads.set(key, q); }
    if (!q.running) {
      q.running = this.loadTranscript(projectKey, sessionId, limit).finally(() => {
        q.running = null;
        if (!q.next && this.viewLoads.get(key) === q) this.viewLoads.delete(key);
      });
      return q.running;
    }
    if (!q.next) q.next = q.running.then(() => { q.next = null; return this.transcript(projectKey, sessionId, limit); });
    return q.next;
  }

  async loadTranscript(projectKey, sessionId, limit) {
    const key = `${projectKey}|${sessionId}`;
    const mainFile = path.join(this.root, projectKey, `${sessionId}.jsonl`);
    try {
      if (this.dormant.has(mainFile)) await this.promote(mainFile);
      let v = this.views.get(key);
      if (v) this.views.delete(key);
      else v = { tools: new Map(), files: new Map() };
      this.views.set(key, v);
      for (const k of [...this.views.keys()].slice(0, -VIEW_CACHE)) this.views.delete(k);
      const restart = () => { this.views.delete(key); return this.loadTranscript(projectKey, sessionId, limit); };

      const main = await this.grow(v, mainFile);
      if (main.error) { this.views.delete(key); return { error: main.error, items: [] }; }
      if (main.reset) return restart();

      const sdir = path.join(this.root, projectKey, sessionId, 'subagents');
      let names = [];
      try { names = (await fsp.readdir(sdir)).filter((n) => /^agent-.+\.jsonl$/.test(n)); } catch { /* no subagents */ }
      const subs = [];
      for (const n of names) {
        const f = await this.grow(v, path.join(sdir, n));
        if (f.reset) return restart();
        if (f.error) continue;
        if (!f.meta) f.meta = await readJson(path.join(sdir, n.replace(/\.jsonl$/, '.meta.json'))); // null: not written yet
        subs.push({ toolUseId: f.meta && f.meta.toolUseId, transcript: f.transcript });
      }
      // Plan files are read here, async, so view() stays pure and synchronous.
      const planPaths = [...new Set(main.transcript.items.filter((it) => it.planPath).map((it) => it.planPath))];
      const plans = new Map(await Promise.all(planPaths.map(async (p) => [p, await readPlan(p)])));
      return view(main.transcript, subs, v.tools, (p) => (plans.has(p) ? plans.get(p) : null), limit);
    } catch (e) {
      this.views.delete(key);
      return { error: e.message, items: [] };
    }
  }

  // Feeds one file's new bytes into its transcript, READ_CHUNK at a time with a turn of the event loop
  // between chunks, so opening a 77 MB session never blocks the process for its whole parse. A file
  // smaller than what was already read has been rewritten, so the caller starts the session over.
  async grow(v, file) {
    let f = v.files.get(file);
    if (!f) { f = { offset: 0, meta: null, transcript: newTranscript() }; v.files.set(file, f); }
    let size;
    try { size = (await fsp.stat(file)).size; } catch (e) { return { error: e.message }; }
    if (size < f.offset) return { reset: true };
    while (f.offset < size) {
      let bytes;
      try { bytes = await readRange(file, f.offset, Math.min(size, f.offset + READ_CHUNK)); } catch (e) { return { error: e.message }; }
      if (!bytes.length) break;
      f.offset += bytes.length;
      feed(f.transcript, bytes, v.tools, this.classify);
      if (f.offset < size) await tick();
    }
    return f;
  }
  // ─────────────────────────────────────────────────────────
}

module.exports = { Watcher, PROJECTS_ROOT, ignoreRegex, wholeUtf8 };
