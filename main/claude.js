// Chats driven from the app through the Claude Agent SDK. The Claude binary is looked up on every
// session start, newest VS Code extension first, so an extension upgrade is picked up without a rebuild.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { viewOf, sigOf } = require('./interpret');

const MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
const PLAN_READS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const IDLE_CLOSE_MS = 30 * 60 * 1000;
const PROBE_MS = 2 * 60 * 1000;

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
const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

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
  const list = files.map((a) => `- ${a.path} (${a.type || 'file'}, ${fmtSize(fs.statSync(a.path).size)})`).join('\n');
  blocks.push({ type: 'text', text: `${text}\n\nAttached files:\n${list}` });
  return blocks;
}
// ─────────────────────────────────────────────────────────

// ───── Chats ────────────────────────────────────────────────────
class Chats extends EventEmitter {
  constructor() {
    super();
    this.chats = new Map(); // chatId -> chat
    this.asks = new Map(); // reqId -> { resolve, release, chatId, sessionId, tool, sig, input, suggestions }
    this.catalog = new Map(); // `${version}|${cwd}` -> { models, commands }
    this.probes = new Map(); // `${cwd}|${resume}` -> { q, input, timer }
    this.seq = 0;
    this.sdk = null;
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

  // Models and commands without sending anything: a streaming query that is never given a message
  // still completes its handshake, which is all the lists need.
  async lists(cwd) {
    const rt = resolveClaude();
    if (!rt) return { models: [], commands: [], defaults: defaults(cwd) };
    const k = `${rt.version}|${cwd || ''}`;
    if (this.catalog.has(k)) return { ...this.catalog.get(k), defaults: defaults(cwd) };
    const { query } = await this.loadSdk();
    const input = new Queue();
    const q = query({ prompt: input, options: { cwd: cwd || os.homedir(), env: childEnv(), pathToClaudeCodeExecutable: rt.path, settingSources: ['user', 'project', 'local'] } });
    (async () => { try { for await (const _ of q) { /* drain */ } } catch { /* closed */ } })();
    try {
      const [models, commands] = await Promise.all([q.supportedModels(), q.supportedCommands()]);
      const out = { models, commands };
      this.catalog.set(k, out);
      return { ...out, defaults: defaults(cwd) };
    } finally {
      input.end();
      try { q.close(); } catch { /* already closed */ }
    }
  }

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
      chat.input.push(userMessage(content));
      this.touch(chat, true);
      return { ok: true, chatId: chat.id };
    }
    const rt = resolveClaude();
    if (!rt) return { ok: false, error: this.runtime().error };
    const v = cwd && fs.existsSync(cwd) ? cwd : null;
    if (!v) return { ok: false, error: `Folder not found: ${cwd || '(none)'}` };
    chat = await this.open({ sessionId, cwd: v, model, effort, mode, ultracode, rt });
    chat.input.push(userMessage(content));
    this.touch(chat, true);
    return { ok: true, chatId: chat.id, runtime: rt };
  }

  async open({ sessionId, cwd, model, effort, mode, ultracode, rt }) {
    const { query } = await this.loadSdk();
    const id = `c${++this.seq}`;
    const chat = {
      id, sessionId: sessionId || null, cwd, input: new Queue(), q: null, closed: false, busy: false, timer: null,
      model: model || null, effort: EFFORTS.includes(effort) ? effort : null, mode: MODES.includes(mode) ? mode : 'default',
      ultracode: !!ultracode,
    };
    const options = {
      cwd,
      env: childEnv(),
      pathToClaudeCodeExecutable: rt.path,
      settingSources: ['user', 'project', 'local'],
      permissionMode: chat.mode,
      allowDangerouslySkipPermissions: true,
      canUseTool: (tool, input, o) => this.ask(chat, tool, input, o),
    };
    if (chat.model) options.model = chat.model;
    if (chat.effort) options.effort = chat.effort;
    if (chat.ultracode) options.settings = { ultracode: true };
    if (sessionId) options.resume = sessionId;
    chat.q = query({ prompt: chat.input, options });
    this.chats.set(id, chat);
    this.pump(chat);
    return chat;
  }

  async pump(chat) {
    try {
      for await (const m of chat.q) {
        if (m.type === 'system' && m.subtype === 'init') {
          chat.sessionId = m.session_id;
          chat.mode = m.permissionMode || chat.mode;
          this.emit('chat', { type: 'init', chatId: chat.id, sessionId: chat.sessionId, cwd: chat.cwd, model: m.model, mode: chat.mode, version: m.claude_code_version });
        } else if (m.type === 'rate_limit_event') {
          // Plan usage moved (main/usage.js re-reads /usage for the title-bar meter).
          this.emit('rate-limit', m.rate_limit_info || null);
          this.emit('chat', { type: 'activity', chatId: chat.id, sessionId: chat.sessionId });
        } else if (m.type === 'result') {
          this.touch(chat, false);
          this.emit('chat', {
            type: 'result', chatId: chat.id, sessionId: chat.sessionId,
            error: m.is_error ? (m.errors && m.errors.join('\n')) || m.result || m.subtype : null,
          });
        } else {
          this.emit('chat', { type: 'activity', chatId: chat.id, sessionId: chat.sessionId });
        }
      }
    } catch (e) {
      this.emit('chat', { type: 'error', chatId: chat.id, sessionId: chat.sessionId, error: e.message });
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
    this.emit('chat', { type: busy ? 'busy' : 'idle', chatId: chat.id, sessionId: chat.sessionId });
    clearTimeout(chat.timer);
    if (!busy) chat.timer = setTimeout(() => this.close(chat.id), IDLE_CLOSE_MS);
  }

  async interrupt({ chatId, sessionId }) {
    const chat = (chatId && this.chats.get(chatId)) || (sessionId && this.bySession(sessionId));
    if (!chat || chat.closed) return { ok: false };
    for (const [reqId, a] of this.asks) if (a.chatId === chat.id) this.reply({ reqId, decision: 'deny' });
    try { await chat.q.interrupt(); } catch { /* already idle */ }
    return { ok: true };
  }

  close(chatId, ended) {
    const chat = this.chats.get(chatId);
    if (!chat || chat.closed) return;
    chat.closed = true;
    clearTimeout(chat.timer);
    for (const [reqId, a] of this.asks) if (a.chatId === chat.id) this.reply({ reqId, decision: 'deny' });
    chat.input.end();
    if (!ended) { try { chat.q.close(); } catch { /* already closed */ } }
    this.chats.delete(chatId);
    this.emit('chat', { type: 'closed', chatId, sessionId: chat.sessionId });
  }

  closeAll() {
    for (const id of [...this.chats.keys()]) this.close(id);
    for (const k of [...this.probes.keys()]) this.dropProbe(k);
  }

  // A CLI that is never sent a message: the pop-ups read from it when no chat is live for a session.
  // `resume` makes it load that session, so /context reports that session's numbers. Kept 2 minutes,
  // or for the life of the app with `keep` (the title-bar usage meter polls it every minute).
  async probe(cwd, resume, keep) {
    const k = `${cwd || ''}|${resume || ''}`;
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
    const q = query({ prompt: input, options });
    const entry = { q, input, keep: !!keep, timer: keep ? null : setTimeout(() => this.dropProbe(k), PROBE_MS) };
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
  async control({ chatId, sessionId, cwd, kind, arg, keep }) {
    const live = (chatId && this.chats.get(chatId)) || (sessionId && this.bySession(sessionId)) || null;
    const calls = {
      usage: (q) => q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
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
      const q = live && !live.closed ? live.q : await this.probe(cwd, kind === 'context' ? sessionId : null, !!keep);
      const data = await Promise.race([
        call(q),
        new Promise((_, rej) => setTimeout(() => rej(new Error('Claude did not answer within 30 seconds.')), 30000)),
      ]);
      return { ok: true, data: JSON.parse(JSON.stringify(data === undefined ? null : data)), live: !!(live && !live.closed) };
    } catch (e) {
      const unsupported = e instanceof TypeError && /is not a function/.test(e.message);
      return { ok: false, error: unsupported ? `This Claude version doesn't support /${kind} here.` : e.message };
    }
  }

  // Registers a permission prompt and shows it on the page as a card; the answer comes back through
  // reply(), which calls resolve(result). Bridge prompts (main/bridge.js) also pass release(), which
  // hands the prompt back to the host that raised it. meta rides along on the page event (bridge, host,
  // cwd, agentId, agentType). Returns the reqId.
  hold({ chatId = null, sessionId, tool, input, suggestions, title, description, resolve, release = null, meta = {} }) {
    const reqId = `r${++this.seq}`;
    input = input || {};
    this.asks.set(reqId, { resolve, release, chatId, sessionId: sessionId || null, tool, sig: sigOf(tool, input), input, suggestions: suggestions || [], ts: Date.now() });
    this.emit('permission', {
      reqId, chatId, sessionId: sessionId || null, tool,
      title: title || `Claude wants to use ${tool}`, description: description || '',
      view: viewOf(tool, input), questions: tool === 'AskUserQuestion' ? input.questions || [] : null,
      // The full plan, so the page can show it before the watcher has parsed the transcript line.
      plan: tool === 'ExitPlanMode' ? String(input.plan || '') : undefined, ts: Date.now(),
      canAlways: (suggestions || []).length > 0,
      ...meta,
    });
    return reqId;
  }

  // The SDK's canUseTool for chats this app runs.
  ask(chat, tool, input, o) {
    // Plan mode only explores: file reads (even outside the folder) need no prompt.
    if (chat.mode === 'plan' && PLAN_READS.has(tool)) return Promise.resolve({ behavior: 'allow', updatedInput: input });
    return new Promise((resolve) => {
      const reqId = this.hold({ chatId: chat.id, sessionId: chat.sessionId, tool, input, suggestions: o.suggestions, title: o.title, description: o.description || o.decisionReason, resolve });
      if (o.signal) o.signal.addEventListener('abort', () => this.reply({ reqId, decision: 'deny' }));
    });
  }

  // Drops a prompt without answering it: the host answered or abandoned it elsewhere.
  cancel(reqId) {
    if (!this.asks.delete(reqId)) return false;
    this.emit('permission-done', { reqId });
    return true;
  }

  // Bridge prompts of a session as [reqId, ask] pairs: all of them, or those with one of the given
  // tool-call signatures (sigOf).
  bridgeAsks(sessionId, sigs) {
    return [...this.asks].filter(([, a]) => a.release && a.sessionId === sessionId && (!sigs || sigs.includes(a.sig)));
  }

  // decision: allow | always | deny | plan-edits | plan-ask | plan-bypass | release (bridge prompts only).
  // answers: AskUserQuestion answers.
  reply({ reqId, decision, answers, message }) {
    const a = this.asks.get(reqId);
    if (!a) return { ok: false };
    if (decision === 'release' && !a.release) return { ok: false };
    this.asks.delete(reqId);
    this.emit('permission-done', { reqId });
    if (decision === 'release') {
      a.release();
    } else if (decision === 'deny') {
      a.resolve({ behavior: 'deny', message: message || 'The user declined this in Claude Dev Tool.' });
    } else if (answers) {
      a.resolve({ behavior: 'allow', updatedInput: { ...a.input, answers } });
    } else if (decision === 'plan-edits' || decision === 'plan-ask' || decision === 'plan-bypass') {
      const mode = { 'plan-edits': 'acceptEdits', 'plan-ask': 'default', 'plan-bypass': 'bypassPermissions' }[decision];
      const chat = this.chats.get(a.chatId);
      if (chat) chat.mode = mode;
      a.resolve({ behavior: 'allow', updatedInput: a.input, updatedPermissions: [{ type: 'setMode', mode, destination: 'session' }] });
    } else if (decision === 'always') {
      a.resolve({ behavior: 'allow', updatedInput: a.input, updatedPermissions: a.suggestions.map((s) => ({ ...s, destination: 'session' })) });
    } else {
      a.resolve({ behavior: 'allow', updatedInput: a.input });
    }
    return { ok: true };
  }

  state() {
    return [...this.chats.values()].map((c) => ({ chatId: c.id, sessionId: c.sessionId, busy: c.busy, model: c.model, effort: c.effort, mode: c.mode, ultracode: c.ultracode }));
  }
}
// ─────────────────────────────────────────────────────────

module.exports = { Chats, resolveClaude, fromExtensions, cmpVersion, defaults, MODES, EFFORTS };
