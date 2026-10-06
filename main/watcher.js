// Watch-only view of Claude Code sessions (VS Code extension, CLI, SDK) by tailing the transcripts
// under ~/.claude/projects. Never writes anything there.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { newSessionState, interpret, textOf, toolResultsOf, promptOf, cut, INTERRUPTED } = require('./interpret');
const { newTranscript, feed, view } = require('./transcript');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects');
const VIEW_CACHE = 8; // sessions whose transcripts stay fed between activity-pane reloads
const TITLE_RE = /"type":"(ai-title|custom-title)".*?"(?:aiTitle|customTitle)":"((?:[^"\\]|\\.)*)"/g;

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

function unescapeJson(s) {
  try { return JSON.parse(`"${s}"`); } catch { return s; }
}

// A plan file's text for the plans list, or null when it is missing or too large to show.
function readPlan(file) {
  try {
    if (fs.statSync(file).size > 500000) return null;
    return fs.readFileSync(file, 'utf8');
  } catch { return null; }
}

class Watcher extends EventEmitter {
  constructor({ config, classify, root = PROJECTS_ROOT }) {
    super();
    this.config = config;
    this.classify = classify;
    this.root = root;
    this.files = new Map();
    this.sessions = new Map();
    this.views = new Map(); // `${projectKey}|${sessionId}` -> { tools, files }, least recently used first
    this.timers = [];
  }

  setConfig(config, classify) {
    this.config = config;
    this.classify = classify;
    this.views.clear(); // tool rows carry classify's state and detail
  }

  start() {
    const w = this.config.watcher || {};
    if (w.enabled === false) return;
    this.scan();
    this.timers.push(setInterval(() => this.scan(), w.scanMs || 5000));
    this.timers.push(setInterval(() => this.poll(), w.pollMs || 1000));
  }

  stop() {
    this.timers.forEach(clearInterval);
    this.timers = [];
  }

  // ───── Discovery ────────────────────────────────────────────────────
  scan() {
    const w = this.config.watcher || {};
    const cutoff = Date.now() - (w.lookbackHours || 12) * 3600e3;
    const ignore = ignoreRegex(this.config);
    let projects;
    try { projects = fs.readdirSync(this.root, { withFileTypes: true }); } catch { return; }
    for (const p of projects) {
      if (!p.isDirectory() || (ignore && ignore.test(p.name))) continue;
      const pdir = path.join(this.root, p.name);
      let entries;
      try { entries = fs.readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
      // Main transcripts first, so the parent's Agent calls are known before its subagents are read.
      for (const e of entries) {
        if (!e.isFile() || !e.name.endsWith('.jsonl')) continue;
        const id = e.name.slice(0, -6);
        if (UUID.test(id)) this.consider(path.join(pdir, e.name), { projectKey: p.name, sessionId: id, agentId: 'main' }, cutoff);
      }
      for (const e of entries) {
        if (!e.isDirectory() || !UUID.test(e.name)) continue;
        const sdir = path.join(pdir, e.name, 'subagents');
        let subs;
        try { subs = fs.readdirSync(sdir); } catch { continue; }
        for (const s of subs) {
          const m = /^agent-(.+)\.jsonl$/.exec(s);
          if (!m) continue;
          this.consider(path.join(sdir, s), {
            projectKey: p.name, sessionId: e.name, agentId: m[1],
            metaPath: path.join(sdir, `agent-${m[1]}.meta.json`),
          }, cutoff);
        }
      }
    }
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

  // A subagent's task is its transcript's first line; a long transcript's tail window skips it.
  readHeadPrompt(file) {
    try {
      const head = readRange(file, 0, Math.min(fs.statSync(file).size, 256e3)).toString('utf8');
      const nl = head.indexOf('\n');
      const t = nl > 0 ? promptOf(JSON.parse(head.slice(0, nl))) : null;
      return t ? cut(t, 4000) : '';
    } catch { return ''; }
  }

  // Titles can sit before the tail window, so pull them out of the head with a cheap regex.
  readTitles(f, end) {
    let head;
    try { head = readRange(f.file, 0, Math.min(end, 30e6)).toString('utf8'); } catch { return; }
    const s = this.session(f.ctx.sessionId, f.ctx.projectKey);
    let m;
    TITLE_RE.lastIndex = 0;
    while ((m = TITLE_RE.exec(head))) {
      if (m[1] === 'custom-title') s.customTitle = unescapeJson(m[2]);
      else s.aiTitle = unescapeJson(m[2]);
    }
    const cwd = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(head);
    if (cwd) s.cwd = unescapeJson(cwd[1]);
    const ep = /"entrypoint":"([^"]+)"/.exec(head);
    if (ep && !s.entrypoint) s.entrypoint = ep[1];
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
      s = { sessionId, projectKey, cwd: null, entrypoint: null, aiTitle: null, customTitle: null, state: newSessionState() };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  sourceOf(s) {
    if (s.entrypoint === 'claude-vscode') return 'vscode';
    if (s.entrypoint === 'cli') return 'cli';
    return s.entrypoint ? 'sdk' : 'cli';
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
    if (o.cwd) s.cwd = o.cwd;
    // The first entrypoint wins: a VS Code session continued from this app (entrypoint sdk-ts) stays
    // a VS Code session instead of turning into a second, SDK copy of itself.
    if (o.entrypoint && agentId === 'main' && !s.entrypoint) s.entrypoint = o.entrypoint;
    if (o.type === 'ai-title' && o.aiTitle) { s.aiTitle = o.aiTitle; this.emitSession(s); return; }
    if (o.type === 'custom-title' && o.customTitle) { s.customTitle = o.customTitle; this.emitSession(s); return; }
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
  transcript(projectKey, sessionId, limit = 400) {
    const key = `${projectKey}|${sessionId}`;
    let v = this.views.get(key);
    if (v) this.views.delete(key);
    else v = { tools: new Map(), files: new Map() };
    this.views.set(key, v);
    for (const k of [...this.views.keys()].slice(0, -VIEW_CACHE)) this.views.delete(k);
    const restart = () => { this.views.delete(key); return this.transcript(projectKey, sessionId, limit); };

    const main = this.grow(v, path.join(this.root, projectKey, `${sessionId}.jsonl`));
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
