// Watch-only view of Claude Code sessions (VS Code extension, CLI, SDK) by tailing the transcripts
// under ~/.claude/projects. Never writes anything there.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const { newSessionState, interpret, textOf, viewOf, PROSE_RESULTS, cleanReply, cut } = require('./interpret');
const { clip } = require('./classify');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECTS_ROOT = path.join(os.homedir(), '.claude', 'projects');
const PLAN_FILE = /[\\/]\.claude[\\/]plans[\\/][^\\/]+\.md$/i;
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
  constructor({ config, classify }) {
    super();
    this.config = config;
    this.classify = classify;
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
      this.emitAgent(s, { ...who, ...ch }, ts, replay);
    }
  }

  // A prompt answered in its host shows up as that tool's result, an abandoned one as an interrupted
  // turn; the approvals bridge drops the matching card. Signatures come from the session's tool_use lines.
  answered(s, o) {
    const c = o.message && o.message.content;
    const sigs = Array.isArray(c) ? c.filter((b) => b && b.type === 'tool_result').map((b) => s.state.tools.get(b.tool_use_id)).filter(Boolean) : [];
    if (sigs.length) this.emit('tool-result', { sessionId: s.sessionId, sigs });
    else if (/^\[Request interrupted/.test(textOf(c).trim())) this.emit('interrupted', { sessionId: s.sessionId });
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

  // ───── Transcript for the activity pane ────────────────────────────────────────────────────
  // The whole session as the pane shows it: prompts, replies, thinking, and every tool call with its
  // input preview and result. Subagent transcripts are nested under the Agent call that started them.
  transcript(projectKey, sessionId, limit = 400) {
    const file = path.join(PROJECTS_ROOT, projectKey, `${sessionId}.jsonl`);
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { error: e.message, items: [] }; }
    const tools = new Map();
    const items = this.parseLines(raw, tools);

    const sdir = path.join(PROJECTS_ROOT, projectKey, sessionId, 'subagents');
    let subs = [];
    try { subs = fs.readdirSync(sdir).filter((n) => /^agent-.+\.jsonl$/.test(n)); } catch { /* no subagents */ }
    const nested = [];
    for (const n of subs) {
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(sdir, n.replace(/\.jsonl$/, '.meta.json')), 'utf8')); } catch { /* not written yet */ }
      let body;
      try { body = fs.readFileSync(path.join(sdir, n), 'utf8'); } catch { continue; }
      nested.push({ toolUseId: meta.toolUseId, items: this.parseLines(body, tools) });
    }
    // Attach after every file is parsed, so a subagent spawned by another subagent still finds its parent.
    for (const sub of nested) {
      const parent = sub.toolUseId && tools.get(sub.toolUseId);
      if (parent) parent.children = sub.items.slice(-limit);
    }
    const models = raw.match(/"model":"(claude-[^"]+)"/g);
    const model = models ? models[models.length - 1].slice(9, -1) : null;
    return { items: items.slice(-limit), truncated: items.length > limit, plans: this.plansOf(items), sql: this.sqlOf(items), model };
  }

  // The SQL shown in the chat, oldest first: every sql code block in a reply, subagent replies included.
  sqlOf(items) {
    const out = [];
    const seen = new Set();
    const add = (e) => {
      const key = e.sql.trim();
      if (!key || seen.has(key)) return;
      seen.add(key);
      out.push(e);
    };
    const walk = (list, agent) => {
      list.forEach((it, i) => {
        if (it.role === 'assistant') {
          const re = /```sql[^\n]*\n([\s\S]*?)```/gi;
          let m;
          let n = 0;
          while ((m = re.exec(it.text))) add({ id: `${agent}|${i}|${n++}`, kind: 'proposed', sql: m[1].trimEnd(), ts: it.ts, agent });
        } else if (it.role === 'tool' && it.children) {
          walk(it.children, (it.view && it.view.title) || 'subagent');
        }
      });
    };
    walk(items, 'Main agent');
    return out;
  }

  // The session's plans, oldest first: each plan put up for approval, then any plan file whose
  // current text was never put up (a draft still being written, or edited after approval).
  plansOf(items) {
    const plans = [];
    const seen = new Set();
    const files = new Map();
    for (const it of items) {
      if (it.role !== 'tool') continue;
      if (it.plan && !seen.has(it.plan.trim())) {
        seen.add(it.plan.trim());
        const status = !it.done ? 'Awaiting approval' : it.error ? 'Not approved' : 'Approved';
        plans.push({ id: it.id, text: it.plan, ts: it.ts, kind: 'plan', status });
      }
      if (it.planPath) files.set(it.planPath, it.ts);
    }
    for (const [file, ts] of files) {
      let text;
      try {
        if (fs.statSync(file).size > 500000) continue;
        text = fs.readFileSync(file, 'utf8');
      } catch { continue; }
      if (!text.trim() || seen.has(text.trim())) continue;
      plans.push({ id: `file:${file}`, text, ts, kind: 'draft', status: 'Draft', path: file });
    }
    for (const p of plans) p.title = ((/^#\s+(.+)$/m.exec(p.text) || [])[1] || 'Plan').trim();
    return plans;
  }

  parseLines(raw, tools) {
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
            if (b.type !== 'tool_result') continue;
            const t = tools.get(b.tool_use_id);
            const prose = !!t && !b.is_error && PROSE_RESULTS.includes(t.tool);
            const body = textOf(b.content).trim();
            const text = prose ? cut(cleanReply(body).trim(), 8000) : cut(body, 1500);
            if (t) { t.done = true; t.error = !!b.is_error; t.result = text; t.resultMd = prose; }
            else if (b.is_error) items.push({ role: 'error', text, ts });
          }
        } else {
          const t = textOf(c).trim();
          if (t && !t.startsWith('<')) items.push({ role: 'user', text: t, ts });
        }
      } else if (o.type === 'assistant' && Array.isArray(c)) {
        for (const b of c) {
          if (b.type === 'text' && b.text.trim()) items.push({ role: 'assistant', text: b.text, ts });
          else if (b.type === 'thinking' && (b.thinking || '').trim()) items.push({ role: 'thinking', text: cut(b.thinking.trim(), 2000), ts });
          else if (b.type === 'tool_use') {
            const r = this.classify(b.name, b.input);
            const input = b.input || {};
            const t = {
              role: 'tool', id: b.id, tool: b.name, state: r.state, text: r.detail,
              desc: typeof input.description === 'string' ? cut(input.description.trim(), 300) : '',
              view: viewOf(b.name, b.input), done: false, error: false, result: '', resultMd: false, ts,
            };
            if (b.name === 'ExitPlanMode' && input.plan) t.plan = String(input.plan);
            if (['Write', 'Edit', 'MultiEdit'].includes(b.name) && PLAN_FILE.test(input.file_path || '')) t.planPath = input.file_path;            tools.set(b.id, t);
            items.push(t);
          }
        }
      }
    }
    return items;
  }
  // ─────────────────────────────────────────────────────────
}

module.exports = { Watcher, PROJECTS_ROOT, ignoreRegex };
