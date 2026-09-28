// Watch-only view of Claude Code sessions (VS Code extension, CLI, SDK) by tailing the transcripts
// under ~/.claude/projects. Never writes anything there.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { newSessionState, interpret, textOf } = require('./interpret');
const { clip } = require('./classify');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects');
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

class Watcher extends EventEmitter {
  constructor({ config, classify, isOwned, appSessionIds }) {
    super();
    this.config = config;
    this.classify = classify;
    this.isOwned = isOwned;
    this.appSessionIds = appSessionIds; // Set of session ids this app started in earlier runs
    this.files = new Map();
    this.sessions = new Map();
    this.timers = [];
  }

  setConfig(config, classify) {
    this.config = config;
    this.classify = classify;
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
    try { projects = fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true }); } catch { return; }
    for (const p of projects) {
      if (!p.isDirectory() || (ignore && ignore.test(p.name))) continue;
      const pdir = path.join(PROJECTS_ROOT, p.name);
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
    let text = '';
    try { text = readRange(file, start, st.size).toString('utf8'); } catch { return; }
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    f.offset = st.size;
    this.processText(f, text, true);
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
    if (this.appSessionIds.has(s.sessionId)) return 'app';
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
    if (this.isOwned(sessionId)) return;
    const s = this.session(sessionId, projectKey);
    if (o.cwd) s.cwd = o.cwd;
    if (o.entrypoint && agentId === 'main') s.entrypoint = o.entrypoint;
    if (o.type === 'ai-title' && o.aiTitle) { s.aiTitle = o.aiTitle; this.emitSession(s); return; }
    if (o.type === 'custom-title' && o.customTitle) { s.customTitle = o.customTitle; this.emitSession(s); return; }
    if (o.type !== 'assistant' && o.type !== 'user') return;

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
      this.emitAgent(s, { ...who, ...ch }, ts, replay);
    }
  }

  allowed(s) {
    const sources = (this.config.watcher || {}).sources;
    return !sources || sources.includes(this.sourceOf(s));
  }

  emitSession(s) {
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
    });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Transcript for the read-only panel ────────────────────────────────────────────────────
  transcript(projectKey, sessionId, limit = 400) {
    const file = path.join(PROJECTS_ROOT, projectKey, `${sessionId}.jsonl`);
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { error: e.message, items: [] }; }
    const items = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      const c = o.message && o.message.content;
      const ts = Date.parse(o.timestamp) || null;
      if (o.type === 'user' && !o.isMeta) {
        if (Array.isArray(c) && c.some((b) => b.type === 'tool_result')) {
          for (const b of c) {
            if (b.type === 'tool_result' && b.is_error) items.push({ role: 'error', text: clip(textOf(b.content), 400), ts });
          }
        } else {
          const t = textOf(c).trim();
          if (t && !t.startsWith('<')) items.push({ role: 'user', text: t, ts });
        }
      } else if (o.type === 'assistant' && Array.isArray(c)) {
        for (const b of c) {
          if (b.type === 'text' && b.text.trim()) items.push({ role: 'assistant', text: b.text, ts });
          else if (b.type === 'tool_use') {
            const r = this.classify(b.name, b.input);
            items.push({ role: 'tool', tool: b.name, state: r.state, text: r.detail, ts });
          }
        }
      }
    }
    return { items: items.slice(-limit), truncated: items.length > limit };
  }
  // ─────────────────────────────────────────────────────────
}

module.exports = { Watcher, PROJECTS_ROOT, ignoreRegex };
