// Chats driven from the app through the Claude Agent SDK. The Claude binary is looked up on every
// session start, newest VS Code extension first, so an extension upgrade is picked up without a rebuild.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { Approvals, planAutoAllow, approvalsConfig } = require('./approvals');
const ChatRules = require('../renderer/lib/chat-rules'); // the composer's modes and efforts, shared with the page
const FileTypes = require('../renderer/lib/file-types'); // the size format, shared with the page

const MODES = ChatRules.CYCLE; // permission-mode ids, in menu order
const EFFORTS = ChatRules.EFFORTS;
const PROBE_MS = 2 * 60 * 1000;
const SPARE_MS = 5 * 60 * 1000; // a prewarmed process nobody claimed is closed after this
const DELTA_MS = 30; // streamed text is batched this long per chat before it crosses IPC
const LIST_TIMEOUT_MS = 30000;
const TOOL_BLOCKS = new Set(['tool_use', 'server_tool_use', 'mcp_tool_use']);

// Same folder, however the page spelled it. Deliberately not Paths.same (renderer/lib/paths.js): this
// resolves relative paths and '..', folds case only on Windows, and an empty side never matches.
const sameDir = (a, b) => {
  if (!a || !b) return false;
  const n = (p) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
  return n(a) === n(b);
};

// The catalog key: a CLI upgraded in place (PATH binaries carry no version) changes path or mtime.
function catalogKey(rt, cwd) {
  let mtime = 0;
  try { mtime = fs.statSync(rt.path).mtimeMs; } catch { /* missing: key still differs by path */ }
  return `${rt.path}|${mtime}|${rt.version || ''}|${cwd || ''}`;
}

// ───── Process limits ────────────────────────────────────────────────────
// Every live chat is one claude.exe with its own MCP servers (and so its own database connections).
// config.json "chats": idleCloseMinutes = an idle chat's process is closed after this (the chat resumes
// on its next message), maxLive = most chat processes at once; opening one more closes the oldest idle.
const CHATS_DEFAULTS = { idleCloseMinutes: 10, maxLive: 6 };

function chatsConfig(cfg) {
  const c = (cfg && cfg.chats) || {};
  const num = (v, d, lo, hi) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
  const idle = num(c.idleCloseMinutes, CHATS_DEFAULTS.idleCloseMinutes, 1, 240);
  return { idleCloseMs: idle * 60 * 1000, maxLive: num(c.maxLive, CHATS_DEFAULTS.maxLive, 1, 50) };
}

// Ids of the chats to close so one more fits under maxLive: idle ones, least recently used first.
// null = not enough idle chats (every other one is busy). Pure, so the tests can call it.
function pickEvictions(live, maxLive) {
  const over = live.length - maxLive + 1;
  if (over <= 0) return [];
  const idle = live.filter((c) => !c.busy).sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0));
  return idle.length < over ? null : idle.slice(0, over).map((c) => c.id);
}
// ─────────────────────────────────────────────────────────

// The timer is cleared once p settles, so a quick answer leaves no pending timer behind.
const withTimeout = (p, ms, what) => {
  let t;
  const late = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`Claude did not answer${what ? ` ${what}` : ''} within ${ms / 1000} seconds.`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(t));
};

// ───── Claude binary ────────────────────────────────────────────────────
function cmpVersion(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

function fromExtensions() {
  const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
  let best = null;
  for (const root of ['.vscode', '.vscode-insiders'].map((d) => path.join(os.homedir(), d, 'extensions'))) {
    let dirs = [];
    try { dirs = fs.readdirSync(root); } catch { continue; }
    for (const d of dirs) {
      const m = /^anthropic\.claude-code-(\d+\.\d+\.\d+)/.exec(d);
      if (!m) continue;
      const bin = path.join(root, d, 'resources', 'native-binary', exe);
      if (!fs.existsSync(bin)) continue;
      if (!best || cmpVersion(m[1], best.version) > 0) best = { path: bin, version: m[1], from: 'VS Code extension' };
    }
  }
  return best;
}

function fromPath() {
  try {
    const out = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8', windowsHide: true });
    const found = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const p = found.find((x) => /\.exe$/i.test(x)) || found[0];
    return p ? { path: p, version: '', from: 'PATH' } : null;
  } catch { return null; }
}

function resolveClaude() {
  return fromExtensions() || fromPath();
}

// What "Default" means for a folder: model and effort from user, then project, then local settings.
function defaults(cwd) {
  const files = [path.join(os.homedir(), '.claude', 'settings.json')];
  if (cwd) files.push(path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json'));
  const out = { model: null, effortLevel: null, modelSettings: {} };
  for (const f of files) {
    let s;
    try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (typeof s.model === 'string') out.model = s.model;
    if (typeof s.effortLevel === 'string') out.effortLevel = s.effortLevel;
    if (s.modelSettings && typeof s.modelSettings === 'object') Object.assign(out.modelSettings, s.modelSettings);
  }
  return out;
}
// ─────────────────────────────────────────────────────────

// ───── Message queue ────────────────────────────────────────────────────
// The SDK's streaming input: user messages are pushed as they are typed, one process per chat.
class Queue {
  constructor() { this.items = []; this.waiters = []; this.done = false; }
  push(v) {
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false }); else this.items.push(v);
  }
  end() {
    this.done = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
    };
  }
}

// Launched from a VS Code terminal the app inherits VS Code's entrypoint, which would file its
// sessions under VS Code; pin it so they always show as SDK sessions. CLAUDE_DEV_TOOL marks chats
// this app runs, so the approvals bridge hook (main/bridge.js) leaves their prompts to canUseTool.
function childEnv() {
  const env = { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'sdk-ts', CLAUDE_DEV_TOOL: '1' };
  delete env.CLAUDECODE;
  return env;
}

const userMessage = (content) => ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });

// A message with attachments: images and PDFs go inline (Claude sees / reads them), and every file is
// listed by path at the end so Claude can also open it with its tools (a video, an archive, …).
const INLINE_IMAGE = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const IMAGE_MAX = 5 * 1024 * 1024;
const PDF_MAX = 32 * 1024 * 1024;

function messageContent(text, attachments) {
  const files = (attachments || []).filter((a) => a && a.path && fs.existsSync(a.path)).slice(0, 20);
  if (!files.length) return text;
  const blocks = [];
  for (const a of files) {
    const size = fs.statSync(a.path).size;
    if (INLINE_IMAGE.includes(a.type) && size <= IMAGE_MAX) {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: a.type, data: fs.readFileSync(a.path).toString('base64') } });
    } else if (a.type === 'application/pdf' && size <= PDF_MAX) {
      blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: fs.readFileSync(a.path).toString('base64') } });
    }
  }
  const list = files.map((a) => `- ${a.path} (${a.type || 'file'}, ${FileTypes.fmtBytes(fs.statSync(a.path).size)})`).join('\n');
  blocks.push({ type: 'text', text: `${text}\n\nAttached files:\n${list}` });
  return blocks;
}
// ─────────────────────────────────────────────────────────

// ───── Chats ────────────────────────────────────────────────────
class Chats extends EventEmitter {
  // getConfig: () => the app config (its "approvals" block decides plan-mode auto-allow).
  constructor({ getConfig } = {}) {
    super();
    this.getConfig = getConfig || (() => ({}));
    this.chats = new Map(); // chatId -> chat
    this.catalog = new Map(); // catalogKey(rt, cwd) -> { models, commands, cwd }
    this.probes = new Map(); // `${cwd}|${resume}` -> { q, input, timer }
    this.spare = null; // { chat, key, cwd, timer }: one prewarmed chat process, see prewarm()
    this.warming = null; // { key, cwd, p }: a prewarm() in progress
    this.seq = 0;
    this.sdk = null;
    // Permission prompts of these chats and of the hook bridge (main/bridge.js). reqIds share this.seq
    // with chat ids, and a plan approval switches the chat's mode here.
    this.approvals = new Approvals({
      nextId: () => ++this.seq,
      setMode: (chatId, mode) => { const chat = this.chats.get(chatId); if (chat) chat.mode = mode; },
    });
    for (const ev of ['permission', 'permission-done', 'auto-allowed']) this.approvals.on(ev, (p) => this.emit(ev, p));
  }

  loadSdk() {
    this.sdk = this.sdk || import('@anthropic-ai/claude-agent-sdk');
    return this.sdk;
  }

  runtime() {
    const r = resolveClaude();
    return r ? { ok: true, ...r } : { ok: false, error: 'Claude was not found. Install the Claude Code VS Code extension, or put claude on PATH.' };
  }

  bySession(sessionId) {
    for (const c of this.chats.values()) if (c.sessionId === sessionId && !c.closed) return c;
    return null;
  }

  liveIn(cwd) {
    for (const c of this.chats.values()) if (!c.closed && sameDir(c.cwd, cwd)) return c;
    return null;
  }

  // Models and commands without sending anything. Read from a live chat in the folder when there is
  // one; otherwise from the folder's prewarmed chat process (a streaming query that is never given a
  // message still completes its handshake), which then waits for the folder's first send().
  async lists(cwd) {
    const rt = resolveClaude();
    if (!rt) return { models: [], commands: [], defaults: defaults(cwd) };
    const k = catalogKey(rt, cwd);
    const v = cwd && fs.existsSync(cwd) ? cwd : null;
    const live = v && this.liveIn(v);
    if (this.catalog.has(k)) {
      if (v && !live) this.prewarm(v, rt).catch(() => { /* the first send just starts cold */ });
      const { models, commands } = this.catalog.get(k);
      return { models, commands, defaults: defaults(cwd) };
    }
    let q;
    if (live) q = live.q;
    else if (v) q = (await this.prewarm(v, rt)).q;
    if (!q) return this.listsFrom(cwd, rt, k);
    const [models, commands] = await withTimeout(Promise.all([q.supportedModels(), q.supportedCommands()]), LIST_TIMEOUT_MS, 'the model and command lists');
    this.storeCatalog(rt, cwd, { models, commands });
    return { models, commands, defaults: defaults(cwd) };
  }

  // No usable folder: a throwaway process in the home folder answers, as before.
  async listsFrom(cwd, rt, k) {
    const { query } = await this.loadSdk();
    const input = new Queue();
    const q = query({ prompt: input, options: { cwd: os.homedir(), env: childEnv(), pathToClaudeCodeExecutable: rt.path, settingSources: ['user', 'project', 'local'] } });
    (async () => { try { for await (const _ of q) { /* drain */ } } catch { /* closed */ } })();
    try {
      const [models, commands] = await withTimeout(Promise.all([q.supportedModels(), q.supportedCommands()]), LIST_TIMEOUT_MS, 'the model and command lists');
      this.catalog.set(k, { models, commands, cwd: cwd || '' });
      return { models, commands, defaults: defaults(cwd) };
    } finally {
      input.end();
      try { q.close(); } catch { /* already closed */ }
    }
  }

  // Caches a folder's lists. models omitted = keep the cached ones (a commands-only update). Emits
  // {type:'commands', cwd, commands} when a cached list changed; returns whether it did.
  storeCatalog(rt, cwd, { models, commands }, quiet) {
    rt = rt || resolveClaude();
    if (!rt || !Array.isArray(commands)) return false;
    const k = catalogKey(rt, cwd);
    const had = this.catalog.get(k);
    if (!models && !had) return false;
    this.catalog.set(k, { models: models || had.models, commands, cwd: cwd || '' });
    const changed = !!had && JSON.stringify(had.commands) !== JSON.stringify(commands);
    if (changed && !quiet) this.emit('chat', { type: 'commands', cwd, commands });
    return changed;
  }

  // Forgets a folder's cached lists, re-reads skills and plugins in its live chats, and answers with
  // fresh lists. A prewarmed process for the folder is replaced, so it starts with what is on disk now.
  async reloadCommands(cwd) {
    for (const [k, e] of this.catalog) if (sameDir(e.cwd, cwd) || (!cwd && !e.cwd)) this.catalog.delete(k);
    if (this.spare && sameDir(this.spare.chat.cwd, cwd)) this.dropSpare();
    for (const c of [...this.chats.values()].filter((x) => !x.closed && sameDir(x.cwd, cwd))) {
      let fresh = null;
      let skills = [];
      try { const r = await c.q.reloadSkills(); skills = (r && r.skills) || []; } catch { /* older CLI */ }
      // Held when applying would change the tool list under a cached prompt; the chat keeps its tools.
      try { const r = await c.q.reloadPlugins({ holdOnCacheImpact: true }); if (r && !r.held && Array.isArray(r.commands)) fresh = r.commands; } catch { /* older CLI */ }
      try {
        const cmds = fresh || await c.q.supportedCommands();
        const have = new Set(cmds.map((x) => x.name));
        const all = cmds.concat(skills.filter((s) => s && !have.has(s.name)));
        this.emit('chat', { type: 'commands', chatId: c.id, sessionId: c.sessionId, cwd: c.cwd, commands: all });
      } catch { /* the chat ended meanwhile */ }
    }
    const out = await this.lists(cwd);
    this.emit('chat', { type: 'commands', cwd, commands: out.commands });
    return out;
  }

  // ───── Prewarm ────────────────────────────────────────────────────
  // One chat process started ahead of the folder's first message (when the page loads that folder's
  // lists), so the first prompt skips the process start and handshake. It is an ordinary chat with
  // default settings that is not registered yet: open() claims it when the folder and the Claude
  // binary match and no session is resumed, then applies model, effort, mode and ultracode through
  // the same control calls a live chat uses. At most one; closed after 5 minutes unclaimed.
  // The SDK's startup()/prewarm() were not used: startup() fixes model/mode/resume as options and saves
  // only the spawn; prewarm() is @alpha and refuses folders whose project settings set model or env.
  async prewarm(cwd, rt) {
    const key = catalogKey(rt, ''); // the binary; the folder is matched with sameDir
    const fits = (x) => x && x.key === key && sameDir(x.cwd, cwd);
    const s = this.spare;
    if (fits(s) && !s.chat.closed) {
      clearTimeout(s.timer);
      s.timer = setTimeout(() => this.dropSpare(), SPARE_MS);
      return s.chat;
    }
    if (fits(this.warming)) return this.warming.p;
    if (s) this.dropSpare();
    const w = { key, cwd, p: null };
    this.warming = w;
    w.p = this.open({ cwd, rt, spare: true }).finally(() => { if (this.warming === w) this.warming = null; });
    const chat = await w.p;
    if (this.spare) this.dropSpare(); // another folder's spare started meanwhile: keep the newest only
    this.spare = { chat, key, cwd, timer: setTimeout(() => this.dropSpare(), SPARE_MS) };
    return chat;
  }

  dropSpare() {
    const s = this.spare;
    if (!s) return;
    this.spare = null;
    clearTimeout(s.timer);
    const chat = s.chat;
    if (chat.closed) return;
    chat.closed = true;
    clearTimeout(chat.flushTimer);
    chat.input.end();
    try { chat.q.close(); } catch { /* already closed */ }
  }

  // The prewarmed chat for this folder and binary, now registered as a real chat; null if none fits.
  claimSpare(cwd, rt, sessionId) {
    const s = this.spare;
    if (!s || sessionId || s.chat.closed || s.key !== catalogKey(rt, '') || !sameDir(s.cwd, cwd)) return null;
    this.spare = null;
    clearTimeout(s.timer);
    const chat = s.chat;
    chat.spare = false;
    this.chats.set(chat.id, chat);
    for (const ev of chat.held.splice(0)) this.emit('chat', { ...ev, sessionId: ev.sessionId || chat.sessionId });
    return chat;
  }
  // ─────────────────────────────────────────────────────────

  // Starts a new session (no sessionId) or continues one (sessionId, resumed if no live chat has it).
  async send({ chatId, sessionId, cwd, prompt, model, effort, mode, ultracode, attachments }) {
    let text = String(prompt || '').trim();
    if (!text && attachments && attachments.length) text = 'See the attached files.';
    if (!text) return { ok: false, error: 'Nothing to send.' };
    let content;
    try { content = messageContent(text, attachments); } catch (e) { return { ok: false, error: `Could not read an attachment: ${e.message}` }; }
    let chat = (chatId && this.chats.get(chatId)) || (sessionId && this.bySession(sessionId));
    if (chat && !chat.closed) {
      await this.configure(chat, { model, effort, mode, ultracode });
      this.pushText(chat, text, content);
      this.touch(chat, true);
      return { ok: true, chatId: chat.id };
    }
    const rt = resolveClaude();
    if (!rt) return { ok: false, error: this.runtime().error };
    const v = cwd && fs.existsSync(cwd) ? cwd : null;
    if (!v) return { ok: false, error: `Folder not found: ${cwd || '(none)'}` };
    const room = this.makeRoom();
    if (!room.ok) return room;
    chat = this.claimSpare(v, rt, sessionId);
    if (chat) await this.configure(chat, { model, effort, mode, ultracode });
    else chat = await this.open({ sessionId, cwd: v, model, effort, mode, ultracode, rt });
    this.pushText(chat, text, content);
    this.touch(chat, true);
    return { ok: true, chatId: chat.id, runtime: rt, prewarmed: !!chat.claimed };
  }

  // Room for one more chat process under chats.maxLive: closes the least recently used idle chats.
  makeRoom() {
    const { maxLive } = chatsConfig(this.getConfig());
    const live = [...this.chats.values()].filter((c) => !c.closed);
    const ids = pickEvictions(live, maxLive);
    if (!ids) {
      return { ok: false, error: `${live.length} chats are working right now, the most this app runs at once (chats.maxLive in config.json). Stop one or wait for one to finish.` };
    }
    for (const id of ids) this.close(id, false, 'limit');
    return { ok: true };
  }

  // A prompt starting with '/' runs a command; its turn's result text is passed on (see pump()).
  pushText(chat, text, content) {
    chat.slash = text.startsWith('/');
    chat.input.push(userMessage(content));
  }

  // spare: started by prewarm(), not registered until claimSpare(); its events wait in chat.held.
  async open({ sessionId, cwd, model, effort, mode, ultracode, rt, spare }) {
    const { query } = await this.loadSdk();
    const id = `c${++this.seq}`;
    const chat = {
      id, sessionId: sessionId || null, cwd, input: new Queue(), q: null, closed: false, busy: false, timer: null,
      model: model || null, effort: EFFORTS.includes(effort) ? effort : null, mode: MODES.includes(mode) ? mode : 'default',
      ultracode: !!ultracode, spare: !!spare, claimed: !!spare, held: [],
      slash: false, streamId: null, buf: new Map(), flushTimer: null,
    };
    const options = {
      cwd,
      env: childEnv(),
      pathToClaudeCodeExecutable: rt.path,
      settingSources: ['user', 'project', 'local'],
      permissionMode: chat.mode,
      allowDangerouslySkipPermissions: true,
      canUseTool: (tool, input, o) => this.ask(chat, tool, input, o),
      includePartialMessages: true,
    };
    if (chat.model) options.model = chat.model;
    if (chat.effort) options.effort = chat.effort;
    if (chat.ultracode) options.settings = { ultracode: true };
    if (sessionId) options.resume = sessionId;
    chat.q = query({ prompt: chat.input, options });
    if (!spare) this.chats.set(id, chat);
    this.pump(chat);
    return chat;
  }

  // A chat's event to the page; a prewarmed chat keeps its events until it is claimed.
  out(chat, ev) {
    if (chat.spare) chat.held.push(ev);
    else this.emit('chat', ev);
  }

  // ───── Live streaming ────────────────────────────────────────────────────
  // Partial assistant output of the main thread (subagents are left to the transcript), batched per
  // chat for DELTA_MS: one 'delta' event per content block and kind with the text that arrived.
  onStream(chat, e) {
    if (!e || !e.type) return;
    if (e.type === 'message_start') {
      this.endStream(chat); // a message that never got its message_stop
      chat.streamId = (e.message && e.message.id) || null;
      this.out(chat, { type: 'stream-start', chatId: chat.id, sessionId: chat.sessionId, messageId: chat.streamId });
    } else if (e.type === 'content_block_start') {
      const b = e.content_block || {};
      if (TOOL_BLOCKS.has(b.type)) this.buffer(chat, e.index, 'tool', '', b.name || '');
      else if (b.type === 'text' && b.text) this.buffer(chat, e.index, 'text', b.text);
      else if (b.type === 'thinking' && b.thinking) this.buffer(chat, e.index, 'thinking', b.thinking);
    } else if (e.type === 'content_block_delta') {
      const d = e.delta || {};
      if (d.type === 'text_delta' && d.text) this.buffer(chat, e.index, 'text', d.text);
      else if (d.type === 'thinking_delta' && d.thinking) this.buffer(chat, e.index, 'thinking', d.thinking);
    } else if (e.type === 'message_stop') {
      this.endStream(chat);
    }
  }

  // Ends the message being streamed, if any. message_stop does this normally; an interrupt, an error or
  // the process ending can leave a message without one, and the page would then keep its half-written
  // bubble live forever. The turn's result, the pump's catch and close() call this too.
  endStream(chat) {
    this.flush(chat);
    if (!chat.streamId) return;
    this.out(chat, { type: 'stream-end', chatId: chat.id, sessionId: chat.sessionId, messageId: chat.streamId });
    chat.streamId = null;
  }

  buffer(chat, index, kind, text, toolName) {
    const k = `${index}|${kind}`;
    let b = chat.buf.get(k);
    if (!b) { b = { index, kind, text: '' }; if (kind === 'tool') b.toolName = toolName; chat.buf.set(k, b); }
    b.text += text;
    if (!chat.flushTimer) chat.flushTimer = setTimeout(() => this.flush(chat), DELTA_MS);
  }

  flush(chat) {
    clearTimeout(chat.flushTimer);
    chat.flushTimer = null;
    if (!chat.buf.size) return;
    for (const b of chat.buf.values()) this.out(chat, { type: 'delta', chatId: chat.id, sessionId: chat.sessionId, messageId: chat.streamId, ...b });
    chat.buf.clear();
  }
  // ─────────────────────────────────────────────────────────

  // The chat's full command list (SlashCommand objects) to the page and the folder's catalog.
  async chatCommands(chat, commands) {
    try {
      if (!Array.isArray(commands)) commands = await chat.q.supportedCommands();
    } catch { return; }
    // The CLI repeats init every turn: pass the list on only when it changed.
    const sig = JSON.stringify(commands);
    if (sig === chat.commandsSig) return;
    chat.commandsSig = sig;
    this.out(chat, { type: 'commands', chatId: chat.id, sessionId: chat.sessionId, cwd: chat.cwd, commands });
    this.storeCatalog(null, chat.cwd, { commands }, true);
  }

  async pump(chat) {
    try {
      for await (const m of chat.q) {
        if (m.type === 'stream_event') {
          if (!m.parent_tool_use_id) this.onStream(chat, m.event);
          continue;
        }
        this.flush(chat);
        if (m.type === 'system' && m.subtype === 'init') {
          chat.sessionId = m.session_id;
          chat.mode = m.permissionMode || chat.mode;
          this.out(chat, { type: 'init', chatId: chat.id, sessionId: chat.sessionId, cwd: chat.cwd, model: m.model, mode: chat.mode, version: m.claude_code_version });
          // init lists only names (slash_commands, skills); the page wants the full rows.
          if (Array.isArray(m.slash_commands) || Array.isArray(m.skills)) this.chatCommands(chat);
        } else if (m.type === 'system' && m.subtype === 'commands_changed') {
          this.chatCommands(chat, m.commands);
        } else if (m.type === 'rate_limit_event') {
          // Plan usage moved (main/usage.js re-reads /usage for the title-bar meter).
          this.emit('rate-limit', m.rate_limit_info || null);
          this.out(chat, { type: 'activity', chatId: chat.id, sessionId: chat.sessionId });
        } else if (m.type === 'result') {
          this.endStream(chat);
          this.touch(chat, false);
          const ev = {
            type: 'result', chatId: chat.id, sessionId: chat.sessionId,
            error: m.is_error ? (m.errors && m.errors.join('\n')) || m.result || m.subtype : null,
          };
          // A command run by the CLI itself (/context, /cost, …) answers only here.
          if (chat.slash && typeof m.result === 'string' && m.result.trim()) ev.text = m.result;
          chat.slash = false;
          this.out(chat, ev);
        } else if (m.type === 'assistant' && !m.parent_tool_use_id) {
          this.out(chat, { type: 'assistant', chatId: chat.id, sessionId: chat.sessionId, messageId: (m.message && m.message.id) || null });
          this.out(chat, { type: 'activity', chatId: chat.id, sessionId: chat.sessionId });
        } else {
          this.out(chat, { type: 'activity', chatId: chat.id, sessionId: chat.sessionId });
        }
      }
    } catch (e) {
      this.endStream(chat);
      this.out(chat, { type: 'error', chatId: chat.id, sessionId: chat.sessionId, error: e.message });
    }
    this.endStream(chat);
    if (chat.spare) {
      // A prewarmed process that ended before anyone claimed it: forget it quietly.
      if (this.spare && this.spare.chat === chat) this.dropSpare();
      chat.closed = true;
      return;
    }
    this.close(chat.id, true);
  }

  async configure(chat, { model, effort, mode, ultracode }) {
    try {
      if (model !== undefined && (model || null) !== chat.model) { await chat.q.setModel(model || undefined); chat.model = model || null; }
      // Effort and ultracode go in one call: an effortLevel sent on its own switches ultracode off.
      const flags = {};
      if (EFFORTS.includes(effort) && effort !== chat.effort) flags.effortLevel = effort;
      if (ultracode !== undefined && !!ultracode !== chat.ultracode) flags.ultracode = !!ultracode;
      if (flags.effortLevel && flags.ultracode === undefined && chat.ultracode) flags.ultracode = true;
      if (Object.keys(flags).length) {
        await chat.q.applyFlagSettings(flags);
        if (flags.effortLevel) chat.effort = flags.effortLevel;
        if (flags.ultracode !== undefined) chat.ultracode = flags.ultracode;
      }
      if (MODES.includes(mode) && mode !== chat.mode) { await chat.q.setPermissionMode(mode); chat.mode = mode; }
    } catch (e) {
      this.emit('chat', { type: 'error', chatId: chat.id, sessionId: chat.sessionId, error: `Could not change settings: ${e.message}` });
    }
  }

  async setOptions({ chatId, sessionId, model, effort, mode, ultracode }) {
    const chat = (chatId && this.chats.get(chatId)) || (sessionId && this.bySession(sessionId));
    if (!chat || chat.closed) return { ok: false };
    await this.configure(chat, { model, effort, mode, ultracode });
    return { ok: true, mode: chat.mode };
  }

  touch(chat, busy) {
    chat.busy = busy;
    chat.lastUsed = Date.now();
    this.emit('chat', { type: busy ? 'busy' : 'idle', chatId: chat.id, sessionId: chat.sessionId });
    clearTimeout(chat.timer);
    if (!busy) chat.timer = setTimeout(() => this.close(chat.id, false, 'idle'), chatsConfig(this.getConfig()).idleCloseMs);
  }

  async interrupt({ chatId, sessionId }) {
    const chat = (chatId && this.chats.get(chatId)) || (sessionId && this.bySession(sessionId));
    if (!chat || chat.closed) return { ok: false };
    this.approvals.denyChat(chat.id);
    try { await chat.q.interrupt(); } catch { /* already idle */ }
    return { ok: true };
  }

  // reason (on the 'closed' event): 'idle' = idle timeout, 'limit' = closed to stay under chats.maxLive.
  close(chatId, ended, reason) {
    const chat = this.chats.get(chatId);
    if (!chat || chat.closed) return;
    chat.closed = true;
    clearTimeout(chat.timer);
    this.endStream(chat);
    this.approvals.denyChat(chat.id);
    chat.input.end();
    if (!ended) { try { chat.q.close(); } catch { /* already closed */ } }
    this.chats.delete(chatId);
    this.emit('chat', { type: 'closed', chatId, sessionId: chat.sessionId, ...(reason ? { reason } : {}) });
  }

  closeAll() {
    for (const id of [...this.chats.keys()]) this.close(id);
    for (const k of [...this.probes.keys()]) this.dropProbe(k);
    this.dropSpare();
  }

  // A CLI that is never sent a message: the pop-ups read from it when no chat is live for a session.
  // `resume` makes it load that session, so /context reports that session's numbers. Kept 2 minutes,
  // or for the life of the app with `keep` (the title-bar usage meter polls it every minute).
  // `lean` starts it with no MCP servers at all (--strict-mcp-config with none given): the usage meter
  // needs none, and a process kept for the life of the app must not hold MCP or database connections.
  async probe(cwd, resume, keep, lean) {
    const k = `${cwd || ''}|${resume || ''}|${lean ? 'lean' : ''}`;
    const have = this.probes.get(k);
    if (have) {
      clearTimeout(have.timer);
      if (keep) have.keep = true;
      have.timer = have.keep ? null : setTimeout(() => this.dropProbe(k), PROBE_MS);
      return have.q;
    }
    const rt = resolveClaude();
    if (!rt) throw new Error(this.runtime().error);
    const { query } = await this.loadSdk();
    const input = new Queue();
    const options = { cwd: cwd && fs.existsSync(cwd) ? cwd : os.homedir(), env: childEnv(), pathToClaudeCodeExecutable: rt.path, settingSources: ['user', 'project', 'local'] };
    if (resume) options.resume = resume;
    if (lean) options.strictMcpConfig = true;
    const q = query({ prompt: input, options });
    const entry ={ q, input, keep: !!keep, timer: keep ? null : setTimeout(() => this.dropProbe(k), PROBE_MS) };
    // A probe whose process ended is forgotten, so the next call starts a fresh one.
    (async () => { try { for await (const _ of q) { /* drain */ } } catch { /* closed */ } if (this.probes.get(k) === entry) this.dropProbe(k); })();
    this.probes.set(k, entry);
    return q;
  }

  dropProbe(k) {
    const p = this.probes.get(k);
    if (!p) return;
    this.probes.delete(k);
    clearTimeout(p.timer);
    p.input.end();
    try { p.q.close(); } catch { /* already closed */ }
  }

  // Data behind the commands that open a dialog in VS Code (/usage, /mcp, /context, …). Some of these
  // control calls are untyped in the SDK; a CLI without one answers with a clear "not supported".
  // lean: a probe without MCP servers (see probe()); only for kinds that never read MCP state.
  async control({ chatId, sessionId, cwd, kind, arg, keep, lean }) {
    const live = (chatId && this.chats.get(chatId)) || (sessionId && this.bySession(sessionId)) || null;
    const calls = {
      // The lean title-bar meter needs only the plan limits; the /usage popup also wants the
      // "what's contributing to your limits" breakdown, which costs a 7-day local transcript scan.
      usage: (q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: !!lean }),
      mcp: (q) => q.mcpServerStatus(),
      mcpReconnect: (q) => q.reconnectMcpServer(String(arg)),
      mcpToggle: (q) => q.toggleMcpServer(String(arg && arg.name), !!(arg && arg.enabled)),
      context: (q) => q.getContextUsage(),
      status: async (q) => ({ status: await q.getStatus(), account: await q.accountInfo().catch(() => null) }),
      skills: (q) => q.getSkillsDialog(),
      memory: (q) => q.getMemoryDialog(),
      hooks: (q) => q.getHooksListing(),
      permissions: (q) => q.listPermissionRules(),
      agents: (q) => q.supportedAgents(),
    };
    const call = calls[kind];
    if (!call) return { ok: false, error: `Unknown panel: ${kind}` };
    try {
      const q = live && !live.closed ? live.q : await this.probe(cwd, kind === 'context' ? sessionId : null, !!keep, !!lean && kind === 'usage');
      const data = await withTimeout(call(q), 30000, '');
      return { ok: true, data: JSON.parse(JSON.stringify(data === undefined ? null : data)), live: !!(live && !live.closed) };
    } catch (e) {
      const unsupported = e instanceof TypeError && /is not a function/.test(e.message);
      return { ok: false, error: unsupported ? `This Claude version doesn't support /${kind} here.` : e.message };
    }
  }

  // ───── Approvals (delegated to main/approvals.js) ────────────────────────────────────────────────────
  // Registers a permission prompt and shows it on the page as a card. Returns the reqId.
  hold(o) { return this.approvals.hold(o); }
  // ─────────────────────────────────────────────────────────

  // The SDK's canUseTool for chats this app runs.
  ask(chat, tool, input, o) {
    // Plan mode: reads (files, web, MCP lookups, read-only shell) run without a prompt; with
    // approvals.planAutoAllow on, every tool does except the plan approval and questions (approvals.js).
    const all = approvalsConfig(this.getConfig()).planAutoAllow;
    if (planAutoAllow(chat.mode, tool, all, input)) {
      if (all) this.approvals.autoAllowed({ chatId: chat.id, sessionId: chat.sessionId, tool, input });
      return Promise.resolve({ behavior: 'allow', updatedInput: input });
    }
    return new Promise((resolve) => {
      const reqId = this.hold({ chatId: chat.id, sessionId: chat.sessionId, tool, input, suggestions: o.suggestions, title: o.title, description: o.description || o.decisionReason, resolve });
      if (o.signal) o.signal.addEventListener('abort', () => this.reply({ reqId, decision: 'deny' }));
    });
  }

  // ───── Approvals (delegated to main/approvals.js) ────────────────────────────────────────────────────
  // Drops a prompt without answering it: the host answered or abandoned it elsewhere.
  cancel(reqId) { return this.approvals.cancel(reqId); }

  // Bridge prompts of a session as [reqId, ask] pairs (all, or those with one of the given sigs).
  bridgeAsks(sessionId, sigs) { return this.approvals.bridgeAsks(sessionId, sigs); }

  // The page's answer (IPC chat:reply): { reqId, decision, answers, message }.
  reply(req) { return this.approvals.reply(req); }
  // ─────────────────────────────────────────────────────────

  state() {
    return [...this.chats.values()].map((c) => ({ chatId: c.id, sessionId: c.sessionId, cwd: c.cwd, busy: c.busy, model: c.model, effort: c.effort, mode: c.mode, ultracode: c.ultracode }));
  }
}
// ─────────────────────────────────────────────────────────

module.exports = { Chats, resolveClaude, fromExtensions, cmpVersion, defaults, chatsConfig, pickEvictions, MODES, EFFORTS };
