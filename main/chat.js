// Chat sessions started from this app, run through the Claude Agent SDK. Each tab is one
// multi-turn Claude Code session pinned to one folder.
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { newSessionState, interpret, textOf } = require('./interpret');
const { clip } = require('./classify');

const HISTORY_MAX = 100;
const MAIN = { parentId: null, agentType: 'main', label: 'Main agent' };

// Async iterable the SDK reads user turns from; push() delivers the next prompt.
class InputQueue {
  constructor() { this.items = []; this.waiters = []; this.done = false; }
  push(v) {
    if (this.done) return;
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false }); else this.items.push(v);
  }
  end() {
    this.done = true;
    for (const w of this.waiters) w({ value: undefined, done: true });
    this.waiters = [];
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

function previewOf(name, input) {
  input = input || {};
  if (name === 'Edit' || name === 'MultiEdit') {
    const edits = input.edits || [{ old_string: input.old_string, new_string: input.new_string }];
    return `${input.file_path || ''}\n` + edits.map((e) => `- ${clip(e.old_string || '', 700)}\n+ ${clip(e.new_string || '', 700)}`).join('\n');
  }
  if (name === 'Write') return `${input.file_path || ''}\n${String(input.content || '').slice(0, 1500)}`;
  if (name === 'Bash' || name === 'PowerShell') return String(input.command || '');
  if (name === 'ExitPlanMode') return String(input.plan || '').slice(0, 8000);
  const json = JSON.stringify(input, null, 2);
  return json.length > 2000 ? json.slice(0, 2000) + '\n…' : json;
}

class ChatManager extends EventEmitter {
  constructor({ getConfig, getClassify, getClaudePath, userDir }) {
    super();
    this.getConfig = getConfig;
    this.getClassify = getClassify;
    this.getClaudePath = getClaudePath;
    this.historyPath = path.join(userDir, 'app-sessions.json');
    this.tabs = new Map();
    this.seq = 0;
  }

  // ───── Session history ────────────────────────────────────────────────────
  history() {
    try { return JSON.parse(fs.readFileSync(this.historyPath, 'utf8')); } catch { return []; }
  }

  saveHistory(tab) {
    if (!tab.sessionId) return;
    const now = Date.now();
    const list = this.history().filter((h) => h.sessionId !== tab.sessionId);
    const old = this.history().find((h) => h.sessionId === tab.sessionId);
    list.unshift({ sessionId: tab.sessionId, cwd: tab.cwd, title: tab.title, startedAt: old ? old.startedAt : now, lastAt: now });
    try { fs.writeFileSync(this.historyPath, JSON.stringify(list.slice(0, HISTORY_MAX), null, 2)); } catch { /* non-fatal */ }
  }

  appSessionIds() {
    return new Set(this.history().map((h) => h.sessionId));
  }

  ownsSession(id) {
    for (const t of this.tabs.values()) if (t.sessionId === id) return true;
    return false;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Tabs ────────────────────────────────────────────────────
  start({ cwd, resume, title }) {
    const tabId = `t${++this.seq}`;
    const tab = {
      tabId, cwd, sessionId: resume || null, title: title || path.basename(cwd),
      queue: new InputQueue(), q: null, sess: newSessionState(), children: new Map(), perms: new Map(),
    };
    this.tabs.set(tabId, tab);
    this.stage(tab, 'main', { state: 'waiting', detail: resume ? 'Resumed, ready' : 'Ready for your message' });
    this.run(tab).catch((e) => this.fail(tab, e));
    return { tabId, cwd, title: tab.title, sessionId: tab.sessionId };
  }

  async run(tab) {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const chat = this.getConfig().chat || {};
    const options = {
      cwd: tab.cwd,
      settingSources: ['user', 'project', 'local'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      canUseTool: (name, input, opts) => this.permission(tab, name, input, opts),
      forwardSubagentText: chat.forwardSubagentText !== false,
    };
    const claudePath = this.getClaudePath();
    if (claudePath) options.pathToClaudeCodeExecutable = claudePath;
    if (chat.permissionMode) options.permissionMode = chat.permissionMode;
    if (chat.model) options.model = chat.model;
    if (tab.sessionId) options.resume = tab.sessionId;

    tab.q = query({ prompt: tab.queue, options });
    for await (const m of tab.q) this.onMessage(tab, m);
    if (this.tabs.has(tab.tabId)) this.chat(tab, { kind: 'closed' });
  }

  send(tabId, text) {
    const tab = this.tabs.get(tabId);
    if (!tab || !text.trim()) return false;
    tab.queue.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, session_id: tab.sessionId || '' });
    this.stage(tab, 'main', { state: 'thinking', detail: clip(text, 140) });
    return true;
  }

  async interrupt(tabId) {
    const tab = this.tabs.get(tabId);
    if (tab && tab.q) await tab.q.interrupt().catch(() => {});
  }

  close(tabId) {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    for (const p of tab.perms.values()) p.resolve({ behavior: 'deny', message: 'The chat was closed.' });
    tab.perms.clear();
    tab.queue.end();
    try { tab.q && tab.q.close(); } catch { /* already finished */ }
    this.tabs.delete(tabId);
    this.emit('event', { kind: 'tab-closed', tabId });
  }

  closeAll() {
    for (const id of [...this.tabs.keys()]) this.close(id);
  }
  // ─────────────────────────────────────────────────────────

  // ───── SDK messages ────────────────────────────────────────────────────
  onMessage(tab, m) {
    const classify = this.getClassify();
    if (m.type === 'system') {
      if (m.subtype === 'init') {
        tab.sessionId = m.session_id;
        this.saveHistory(tab);
        this.chat(tab, { kind: 'init', sessionId: m.session_id, model: m.model, cwd: m.cwd, permissionMode: m.permissionMode });
        this.stage(tab, 'main', null);
      } else if (m.subtype === 'task_notification' && m.tool_use_id && tab.children.has(m.tool_use_id)) {
        this.stage(tab, m.tool_use_id, { state: m.status === 'completed' ? 'done' : 'error', detail: clip(m.summary || m.status, 140) });
      }
      return;
    }

    if (m.type === 'assistant' || m.type === 'user') {
      if (m.type === 'user' && m.isReplay) return;
      const parent = m.parent_tool_use_id;
      const agentId = parent ? this.child(tab, parent) : 'main';
      for (const ch of interpret(tab.sess, agentId, m, classify)) this.stage(tab, agentId, ch);
      if (parent) this.chatSub(tab, parent, m);
      else this.chatTop(tab, m, classify);
      return;
    }

    if (m.type === 'result') {
      const errText = Array.isArray(m.errors) ? m.errors.join(' ') : '';
      this.stage(tab, 'main', m.is_error
        ? { state: 'error', detail: clip(errText || m.subtype || 'Failed', 140) }
        : { state: 'done', detail: clip(m.result || 'Finished', 140) });
      this.chat(tab, {
        kind: 'result', isError: !!m.is_error, subtype: m.subtype, error: errText,
        costUsd: m.total_cost_usd, durationMs: m.duration_ms, turns: m.num_turns,
      });
      this.saveHistory(tab);
    }
  }

  child(tab, toolUseId) {
    if (!tab.children.has(toolUseId)) {
      const spawn = tab.sess.spawns.get(toolUseId) || {};
      tab.children.set(toolUseId, {
        parentId: tab.sess.owner.get(toolUseId) || 'main',
        agentType: spawn.agentType || 'agent',
        label: spawn.label || '',
      });
    }
    return toolUseId;
  }

  chatTop(tab, m, classify) {
    const content = m.message && m.message.content;
    if (!Array.isArray(content)) return;
    if (m.type === 'assistant') {
      for (const b of content) {
        if (b.type === 'text' && b.text.trim()) this.chat(tab, { kind: 'assistant', text: b.text });
        else if (b.type === 'tool_use') {
          const r = classify(b.name, b.input);
          if (b.name === 'Agent' || b.name === 'Task') this.child(tab, b.id);
          this.chat(tab, { kind: 'tool', id: b.id, name: b.name, state: r.state, detail: r.detail, preview: previewOf(b.name, b.input) });
        }
      }
      return;
    }
    for (const b of content) {
      if (b.type !== 'tool_result') continue;
      const text = textOf(b.content);
      this.chat(tab, { kind: 'tool-result', id: b.tool_use_id, isError: !!b.is_error, text: clip(text, 3000) });
      // A foreground subagent is finished once its Agent call returns; a background one only launched.
      if (tab.children.has(b.tool_use_id) && !/background|will be notified|is running|launched/i.test(text)) {
        this.stage(tab, b.tool_use_id, { state: b.is_error ? 'error' : 'done', detail: clip(text, 140) });
      }
    }
  }

  chatSub(tab, parent, m) {
    const content = m.message && m.message.content;
    if (m.type !== 'assistant' || !Array.isArray(content)) return;
    const classify = this.getClassify();
    for (const b of content) {
      if (b.type === 'tool_use') {
        const r = classify(b.name, b.input);
        this.chat(tab, { kind: 'sub', parent, state: r.state, text: `${b.name} ${r.detail}`.trim() });
      } else if (b.type === 'text' && b.text.trim()) {
        this.chat(tab, { kind: 'sub', parent, state: 'thinking', text: clip(b.text, 200) });
      }
    }
  }
  // ─────────────────────────────────────────────────────────

  // ───── Permissions and questions ────────────────────────────────────────────────────
  permission(tab, name, input, opts) {
    return new Promise((resolve) => {
      const reqId = `p${++this.seq}`;
      const agentId = (opts.toolUseID && tab.sess.owner.get(opts.toolUseID)) || 'main';
      tab.perms.set(reqId, { resolve, input, suggestions: opts.suggestions, name, agentId });
      if (opts.signal) {
        opts.signal.addEventListener('abort', () => {
          if (!tab.perms.delete(reqId)) return;
          this.chat(tab, { kind: 'permission-cancel', reqId });
          resolve({ behavior: 'deny', message: 'Cancelled.' });
        });
      }
      const who = agentId === 'main' ? 'Main agent' : (tab.children.get(agentId) || {}).agentType || 'Subagent';
      if (name === 'AskUserQuestion') {
        this.stage(tab, agentId, { state: 'needs-you', detail: 'Has a question for you' });
        this.chat(tab, { kind: 'question', reqId, who, questions: Array.isArray(input.questions) ? input.questions : [] });
        return;
      }
      const detail = this.getClassify()(name, input).detail;
      this.stage(tab, agentId, { state: 'needs-you', detail: opts.title || `Wants to use ${name}` });
      this.chat(tab, {
        kind: 'permission', reqId, who, tool: name, detail,
        title: opts.title || `Allow ${name}?`, description: opts.description || '',
        reason: opts.decisionReason || '', blockedPath: opts.blockedPath || '',
        preview: previewOf(name, input), canAlways: !!(opts.suggestions && opts.suggestions.length),
      });
    });
  }

  answer(tabId, reqId, decision, answers) {
    const tab = this.tabs.get(tabId);
    const p = tab && tab.perms.get(reqId);
    if (!p) return false;
    tab.perms.delete(reqId);
    let result;
    if (answers) result = { behavior: 'allow', updatedInput: { ...p.input, answers } };
    else if (decision === 'allow') result = { behavior: 'allow', updatedInput: p.input };
    else if (decision === 'always') result = { behavior: 'allow', updatedInput: p.input, updatedPermissions: p.suggestions };
    else result = { behavior: 'deny', message: 'The user denied this from Claude Agent Stage.' };
    p.resolve(result);
    this.stage(tab, p.agentId, { state: result.behavior === 'allow' ? 'thinking' : 'done', detail: result.behavior === 'allow' ? '' : 'Permission denied' });
    this.chat(tab, { kind: 'permission-done', reqId, decision: answers ? 'answered' : decision });
    return true;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Emit ────────────────────────────────────────────────────
  // ch = null re-announces the session (title / real session id) without a state change.
  stage(tab, agentId, ch) {
    const who = agentId === 'main' ? MAIN : (tab.children.get(agentId) || { parentId: 'main', agentType: 'agent', label: '' });
    this.emit('event', {
      kind: ch ? 'agent' : 'session', source: 'app', sessionId: tab.tabId, tabId: tab.tabId,
      realSessionId: tab.sessionId, project: tab.cwd, title: tab.title, ts: Date.now(),
      agentId, ...who, ...(ch || {}),
    });
  }

  chat(tab, payload) {
    this.emit('event', { ...payload, type: payload.kind, kind: 'chat', tabId: tab.tabId, ts: Date.now() });
  }

  fail(tab, e) {
    const text = e && e.message ? e.message : String(e);
    this.chat(tab, { kind: 'error', text });
    this.stage(tab, 'main', { state: 'error', detail: clip(text, 140) });
  }
  // ─────────────────────────────────────────────────────────
}

module.exports = { ChatManager };
