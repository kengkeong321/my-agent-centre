// Watch-only view of Claude Code sessions (VS Code extension, CLI, SDK) by tailing the transcripts
// under ~/.claude/projects. Never writes anything there.
//
// Transcripts written within lookbackHours are live: their tail is read and fed every pollMs. Older
// main transcripts (watcher.historyAll) are dormant: only their head is read, once, for the session
// list's title / folder / last activity, and cached in indexFile across restarts. A dormant file is
// promoted to live when it changes or when its transcript is opened; a live file that has gone quiet
// past the lookback window is parked as dormant again so poll() stops stat-ing it.
const fs = require('fs');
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

function readRange(file, start, end) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(end - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

function ignoreRegex(config) {
  const src = (config.watcher || {}).ignoreProjectRegex;
  if (!src) return null;
  try { return new RegExp(src, 'i'); } catch { return null; }
}

// A plan file's text for the plans list, or null when it is missing or too large to show.
function readPlan(file) {
  try {
    if (fs.statSync(file).size > 500000) return null;
    return fs.readFileSync(file, 'utf8');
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
    this.dirWatchers = new Map(); // project dir -> fs.FSWatcher
    this.started = false;
    this.stats = { headReads: 0, cacheHits: 0 }; // dormant heads read from disk vs. taken from the index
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

  start() {
    const w = this.config.watcher || {};
    if (w.enabled === false) return;
    this.started = true;
    this.scan();
    this.timers.push(setInterval(() => this.scan(), w.scanMs || 5000));
    this.timers.push(setInterval(() => this.poll(), w.pollMs || 1000));
  }

  stop() {
    this.started = false;
    this.timers.forEach(clearInterval);
    this.timers = [];
    if (this.kickTimer) { clearTimeout(this.kickTimer); this.kickTimer = null; }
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
  scan() {
    const w = this.config.watcher || {};
    const cutoff = Date.now() - (w.lookbackHours || 12) * 3600e3;
    const history = w.historyAll !== false;
    const ignore = ignoreRegex(this.config);
    let projects;
    try { projects = fs.readdirSync(this.root, { withFileTypes: true }); } catch { return; }
    this.prune(cutoff);
    const seen = new Set();
    for (const p of projects) {
      if (!p.isDirectory() || (ignore && ignore.test(p.name))) continue;
      const pdir = path.join(this.root, p.name);
      let entries;
      try { entries = fs.readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
      // Main transcripts first, so the parent's Agent calls are known before its subagents are read.
      const mainMtime = new Map(); // sessionId -> main transcript mtime
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
        const id = e.name.slice(0, -6);
        if (!UUID.test(id)) continue;
        const file = path.join(pdir, e.name);
        seen.add(file);
        const mt = this.discover(file, { projectKey: p.name, sessionId: id, agentId: 'main' }, cutoff, history);
        if (mt != null) mainMtime.set(id, mt);
      }
      for (const e of entries) {
        if (!e.isDirectory() || !UUID.test(e.name)) continue;
        // A subagent writes nothing its lead does not hear about: a lead quiet past the lookback window
        // has no running subagents, so its folder is not listed every scan (a live lead reads as now).
        const mt = mainMtime.get(e.name);
        if (mt != null && mt < cutoff) continue;
        const sdir = path.join(pdir, e.name, 'subagents');
        let subs;
        try { subs = fs.readdirSync(sdir); } catch { continue; }
        for (const s of subs) {
          const m = /^agent-(.+)\.jsonl$/.exec(s);
          if (!m) continue;
          this.discover(path.join(sdir, s), {
            projectKey: p.name, sessionId: e.name, agentId: m[1],
            metaPath: path.join(sdir, `agent-${m[1]}.meta.json`),
          }, cutoff, false);
        }
      }
    }
    this.forgetIndex(seen);
    this.watchDirs();
    this.headQueue.sort((a, b) => b.mtimeMs - a.mtimeMs); // newest history first
    this.pumpHeads();
  }

  // One transcript seen by scan(): live when written within the lookback window, dormant (main
  // transcripts, historyAll) when older, promoted when a dormant one changed. Returns its mtime.
  discover(file, ctx, cutoff, history) {
    if (this.files.has(file)) return Date.now();
    let st;
    try { st = fs.statSync(file); } catch { return null; }
    const d = this.dormant.get(file);
    if (d) {
      if (st.size !== d.size || st.mtimeMs !== d.mtimeMs) this.promote(file, st);
      return st.mtimeMs;
    }
    if (st.mtimeMs >= cutoff) this.consider(file, ctx, cutoff);
    else if (history && ctx.agentId === 'main') this.addDormant(file, ctx, st);
    return st.mtimeMs;
  }

  consider(file, ctx, cutoff) {
    if (this.files.has(file)) return;
    let st;
    try { st = fs.statSync(file); } catch { return; }
    if (st.mtimeMs < cutoff) return;
    const f = { file, ctx, offset: 0, partial: '', meta: null };
    this.files.set(file, f);
    const tail = (this.config.watcher || {}).tailBytes || 400000;
    const start = Math.max(0, st.size - tail);
    if (ctx.agentId === 'main' && start > 0) this.readTitles(f, start);
    if (ctx.agentId !== 'main' && start > 0) f.headPrompt = this.readHeadPrompt(file);
    let text = '';
    try { text = readRange(file, start, st.size).toString('utf8'); } catch { return; }
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    f.offset = st.size;
    this.processText(f, text, true);
  }

  // A live file quiet past the lookback window (and not shown in the activity pane) is parked as
  // dormant with its read state, so poll() stops stat-ing it and a later change resumes where it was.
  prune(cutoff) {
    for (const [file, f] of this.files) {
      if (this.views.has(`${f.ctx.projectKey}|${f.ctx.sessionId}`)) continue;
      let st;
      try { st = fs.statSync(file); } catch { this.files.delete(file); continue; }
      if (st.mtimeMs >= cutoff || st.size !== f.offset) continue;
      this.files.delete(file);
      this.dormant.set(file, { file, ctx: f.ctx, size: st.size, mtimeMs: st.mtimeMs, live: f, ready: true });
    }
  }

  // Dormant -> live. A parked file resumes from its offset, so lines added since are new (not replay);
  // a never-read one is read like any new transcript.
  promote(file, st) {
    const d = this.dormant.get(file);
    if (!d) return false;
    if (!st) { try { st = fs.statSync(file); } catch { return false; } }
    this.dormant.delete(file);
    if (d.live && st.size >= d.live.offset) {
      this.files.set(file, d.live);
      if (st.size > d.live.offset) this.kick();
    } else {
      this.consider(file, d.ctx, -Infinity);
    }
    this.watchDirs();
    return true;
  }

  addDormant(file, ctx, st) {
    const d = { file, ctx, size: st.size, mtimeMs: st.mtimeMs, live: null, ready: false };
    this.dormant.set(file, d);
    this.headQueue.push(d);
  }

  // Emits queued dormant sessions a chunk per tick, so hundreds of cold heads never block the process.
  pumpHeads() {
    if (this.pumping || !this.headQueue.length) return;
    this.pumping = true;
    const step = () => {
      if (!this.pumping) return; // stopped
      let reads = 0, n = 0;
      while (this.headQueue.length && reads < HEADS_PER_TICK && n < CACHED_PER_TICK) {
        const d = this.headQueue.shift();
        n++;
        if (this.dormant.get(d.file) !== d) continue; // promoted or dropped meanwhile
        const before = this.stats.headReads;
        const meta = this.dormantMeta(d);
        reads += this.stats.headReads - before;
        d.ready = true;
        if (meta) this.applyDormant(d, meta);
      }
      if (this.headQueue.length) { setImmediate(step); return; }
      this.pumping = false;
      this.resolveIdle();
    };
    setImmediate(step);
  }

  dormantMeta(d) {
    const c = this.index.get(d.file);
    if (c && c.size === d.size && c.mtimeMs === d.mtimeMs) { this.stats.cacheHits++; return c; }
    const m = this.readDormantHead(d.file, d.size);
    if (!m) return null;
    const entry = { size: d.size, mtimeMs: d.mtimeMs, ...m };
    this.index.set(d.file, entry);
    this.saveIndexSoon();
    return entry;
  }

  // Folder, host, titles and first prompt of a transcript nobody is tailing: its head, plus its end
  // for titles written late (an ai-title is rewritten as the session goes on; /rename appends one).
  readDormantHead(file, size) {
    this.stats.headReads++;
    let head, end = '';
    try {
      head = readRange(file, 0, Math.min(size, DORMANT_HEAD)).toString('utf8');
      if (size > DORMANT_HEAD) end = readRange(file, Math.max(DORMANT_HEAD, size - DORMANT_TAIL), size).toString('utf8');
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
  readHeadPrompt(file) {
    try {
      return Facts.headPromptOf(readRange(file, 0, Math.min(fs.statSync(file).size, 256e3)).toString('utf8'));
    } catch { return ''; }
  }

  // Titles can sit before the tail window, so pull them out of the head (at most TITLE_HEAD) and the
  // stretch just before the window with a cheap regex.
  readTitles(f, end) {
    let head, near = '';
    try {
      head = readRange(f.file, 0, Math.min(end, TITLE_HEAD)).toString('utf8');
      if (end > TITLE_HEAD) near = readRange(f.file, Math.max(TITLE_HEAD, end - TITLE_TAIL), end).toString('utf8');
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

  poll() {
    for (const f of this.files.values()) {
      let st;
      try { st = fs.statSync(f.file); } catch { continue; }
      if (st.size < f.offset) { f.offset = 0; f.partial = ''; }
      if (st.size === f.offset) continue;
      let text;
      try { text = readRange(f.file, f.offset, st.size).toString('utf8'); } catch { continue; }
      f.offset = st.size;
      this.processText(f, text, false);
    }
  }

  // fs.watch on each project folder with a live main transcript: a write there polls at once instead
  // of on the next pollMs tick. The interval poll stays as the fallback (subagent folders, lost events).
  watchDirs() {
    if (!this.started) return;
    const want = new Set();
    for (const f of this.files.values()) if (f.ctx.agentId === 'main') want.add(path.join(this.root, f.ctx.projectKey));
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
    this.indexTimer = setTimeout(() => { this.indexTimer = null; this.saveIndex(); }, 2000);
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

  // Entries for transcripts no longer on disk (or in an ignored folder) are dropped.
  forgetIndex(seen) {
    let changed = false;
    for (const file of this.index.keys()) if (!seen.has(file)) { this.index.delete(file); changed = true; }
    if (changed) this.saveIndexSoon();
  }
  // ─────────────────────────────────────────────────────────

  // ───── Interpretation ────────────────────────────────────────────────────
  processText(f, text, replay) {
    const lines = (f.partial + text).split('\n');
    f.partial = lines.pop();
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

  loadMeta(f) {
    if (f.meta || !f.ctx.metaPath) return f.meta;
    try { f.meta = JSON.parse(fs.readFileSync(f.ctx.metaPath, 'utf8')); } catch { /* written a moment later */ }
    return f.meta;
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
    if (o.type !== 'assistant' && o.type !== 'user') return;
    if (o.type === 'user' && !replay) this.answered(s, o);

    const ts = Date.parse(o.timestamp) || Date.now();
    let who;
    if (agentId === 'main') {
      who = { parentId: null, agentType: 'main', label: 'Main agent' };
    } else {
      const meta = this.loadMeta(f) || {};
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
    });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Transcript for the activity pane ────────────────────────────────────────────────────
  // The whole session as the pane shows it: prompts, replies, thinking, and every tool call with its
  // input preview and result. Subagent transcripts are nested under the Agent call that started them.
  // Each file is fed to transcript.js as it grows, so a call reads only the bytes added since the last.
  // Opening a dormant session promotes it, so its agents show and its new lines are tailed.
  transcript(projectKey, sessionId, limit = 400) {
    const key = `${projectKey}|${sessionId}`;
    const mainFile = path.join(this.root, projectKey, `${sessionId}.jsonl`);
    if (this.dormant.has(mainFile)) this.promote(mainFile);
    let v = this.views.get(key);
    if (v) this.views.delete(key);
    else v = { tools: new Map(), files: new Map() };
    this.views.set(key, v);
    for (const k of [...this.views.keys()].slice(0, -VIEW_CACHE)) this.views.delete(k);
    const restart = () => { this.views.delete(key); return this.transcript(projectKey, sessionId, limit); };

    const main = this.grow(v, mainFile);
    if (main.error) { this.views.delete(key); return { error: main.error, items: [] }; }
    if (main.reset) return restart();

    const sdir = path.join(this.root, projectKey, sessionId, 'subagents');
    let names = [];
    try { names = fs.readdirSync(sdir).filter((n) => /^agent-.+\.jsonl$/.test(n)); } catch { /* no subagents */ }
    const subs = [];
    for (const n of names) {
      const f = this.grow(v, path.join(sdir, n));
      if (f.reset) return restart();
      if (f.error) continue;
      if (!f.meta) {
        try { f.meta = JSON.parse(fs.readFileSync(path.join(sdir, n.replace(/\.jsonl$/, '.meta.json')), 'utf8')); } catch { /* not written yet */ }
      }
      subs.push({ toolUseId: f.meta && f.meta.toolUseId, transcript: f.transcript });
    }
    return view(main.transcript, subs, v.tools, readPlan, limit);
  }

  // Feeds one file's new bytes into its transcript. A file smaller than what was already read has been
  // rewritten, so the caller starts the session over.
  grow(v, file) {
    let f = v.files.get(file);
    if (!f) { f = { offset: 0, meta: null, transcript: newTranscript() }; v.files.set(file, f); }
    let size;
    try { size = fs.statSync(file).size; } catch (e) { return { error: e.message }; }
    if (size < f.offset) return { reset: true };
    if (size > f.offset) {
      let bytes;
      try { bytes = readRange(file, f.offset, size); } catch (e) { return { error: e.message }; }
      f.offset = size;
      feed(f.transcript, bytes, v.tools, this.classify);
    }
    return f;
  }
  // ─────────────────────────────────────────────────────────
}

module.exports = { Watcher, PROJECTS_ROOT, ignoreRegex };
