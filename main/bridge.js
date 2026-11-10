// Approvals bridge: prompts raised by VS Code and terminal sessions, answered from this app.
//
// Claude Code's PermissionRequest hook of type "http" POSTs every permission prompt (plan approval,
// AskUserQuestion, tool permissions) of the session that raised it to this server, and the HTTP response
// is the answer. Each request is held in Approvals (main/approvals.js), so the page shows the same cards and
// buttons it shows for chats this app runs; reply() ends the response with the decision, "release" ends
// it with {} so the host carries on with its own prompt. The host runs the hook and its own prompt side
// by side and takes the first answer; a prompt answered in the host is dropped here once the transcript
// shows its tool result (onToolResult). With the app closed the POST fails and the host prompts as usual.
//
// The hook lives in ~/.claude/settings.json; install()/uninstall() add and remove exactly that entry.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { EventEmitter } = require('events');
const { sigOf } = require('./interpret');
const { planAutoAllow, approvalsConfig } = require('./approvals');

const ASK_PATH = '/claude-dev-tool/ask';
const HEALTH_PATH = '/claude-dev-tool/health';
// Hook URL written by the app under its old name (Claude Agent Stage); still recognised as ours, so the
// stale-entry reinstall after the server starts rewrites it to ASK_PATH.
const LEGACY_ASK_PATH = '/claude-agent-stage/ask';
const BODY_MAX = 4 * 1024 * 1024;
const DEFAULTS = { port: 47811, hosts: ['vscode', 'cli'], holdSeconds: 0, hookTimeoutSeconds: 3600, keepAliveMs: 20000 };
const STATUS_MESSAGE = 'Waiting for your answer in Claude Dev Tool';
// Prompts held at once. Past this a prompt goes back to its host, so a flood of posts cannot pile up cards.
const MAX_HOLDS = 200;

// CLAUDE_CODE_ENTRYPOINT as the hook forwards it: claude-vscode, cli, sdk-ts, sdk-cli, …
function hostOf(entrypoint) {
  const e = String(entrypoint || '');
  if (e === 'claude-vscode') return 'vscode';
  if (e === 'cli') return 'cli';
  if (e.startsWith('sdk')) return 'sdk';
  return 'other';
}

// bridge.json holds the bearer token. A new file takes its folder's ACL, which can list other local accounts,
// so it is limited to this user. settings.json holds the same token but keeps its ACL: Claude Code must read it.
// Dropping inheritance keeps explicit entries, and a file created in a folder that passes nothing down gets the
// creating token's default DACL as explicit entries (SYSTEM, Administrators, sandbox groups), so every entry
// other than this user's is removed by name afterwards.
function ownerOnly(file) {
  try {
    if (process.platform !== 'win32') { fs.chmodSync(file, 0o600); return; }
    const me = os.userInfo().username.toLowerCase();
    const icacls = (...args) => execFileSync('icacls', [file, ...args],
      { windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
    icacls('/inheritance:r', '/grant:r', me + ':F');
    // icacls <file> prints "<file> <principal>:(<rights>)" and then one indented "<principal>:(<rights>)" per entry.
    const principals = icacls().split(/\r?\n/)
      .map((line, i) => (i === 0 && line.startsWith(file) ? line.slice(file.length) : line).trim())
      .filter((line) => line.includes(':('))
      .map((line) => line.slice(0, line.indexOf(':(')));
    for (const p of principals) {
      const name = p.toLowerCase();
      if (name === me || name.endsWith('\\' + me)) continue;
      try { icacls('/remove', /^S-1-[\d-]+$/i.test(p) ? '*' + p : p); } catch { /* keep going with the rest */ }
    }
  } catch { /* non-fatal: the file keeps the access it had */ }
}

function end(res, code, body) {
  try {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
    res.end(body);
  } catch { /* socket gone */ }
}

// ───── Bridge ────────────────────────────────────────────────────
class Bridge extends EventEmitter {
  // userDir: where bridge.json (port + token) lives; chats: the Chats instance (chats this app runs are
  // left to canUseTool); approvals: the Approvals that holds the prompts, chats.approvals unless given;
  // getConfig: () => config (its "bridge" block); version: app version for /health.
  constructor({ userDir, chats, approvals, getConfig, version }) {
    super();
    this.chats = chats;
    this.approvals = approvals || chats.approvals;
    this.getConfig = getConfig;
    this.version = version;
    this.settingsPath = path.join(os.homedir(), '.claude', 'settings.json');
    this.statePath = path.join(userDir, 'bridge.json');
    this.server = null;
    this.port = null;
    this.token = null;
    this.error = null;
    this.holds = new Map(); // reqId -> { res, done, timers }
  }

  cfg() { return { ...DEFAULTS, ...((this.getConfig() || {}).bridge || {}) }; }
  hookUrl(port) { return `http://127.0.0.1:${port}${ASK_PATH}`; }

  // ───── Lifecycle ────────────────────────────────────────────────────
  loadState() {
    try { return JSON.parse(fs.readFileSync(this.statePath, 'utf8')); } catch { return {}; }
  }

  saveState() {
    try { fs.writeFileSync(this.statePath, JSON.stringify({ token: this.token, port: this.port, pid: process.pid, version: this.version }, null, 2)); } catch { /* non-fatal */ }
  }

  // Listens on the configured port (or the next free one of ten) and reuses the stored token, so the
  // hook written into settings.json stays valid across restarts.
  async start() {
    const st = this.loadState();
    this.token = typeof st.token === 'string' && st.token.length >= 32 ? st.token : crypto.randomBytes(24).toString('hex');
    const want = Number(this.cfg().port) || DEFAULTS.port;
    this.error = null;
    for (let p = want; p < want + 10; p++) {
      try {
        await this.listen(p);
        this.port = p;
        break;
      } catch (e) {
        if (e.code !== 'EADDRINUSE') { this.error = e.message; break; }
      }
    }
    if (!this.port && !this.error) this.error = `Ports ${want}–${want + 9} are all in use.`;
    this.saveState();
    ownerOnly(this.statePath);
    // An installed hook that names another port or an older token is rewritten.
    if (this.port) {
      const s = this.status();
      if (s.enabled && s.stale) { try { this.install(); } catch (e) { this.error = e.message; } }
    }
    this.emit('status', this.status());
  }

  listen(port) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => this.handle(req, res));
      // A held response must never be cut by the server itself (timeout 0). The other two only bound how long
      // a client takes to send its request, which ends before the hold begins.
      srv.requestTimeout = 60 * 1000;
      srv.headersTimeout = 15 * 1000;
      srv.timeout = 0;
      srv.on('error', reject);
      srv.listen(port, '127.0.0.1', () => {
        srv.off('error', reject);
        // After it listens, an error or a close nobody asked for (stop() drops this.server first) is
        // pushed to the page too: hooks keep posting here, so cards would stop with no word otherwise.
        srv.on('error', (e) => { this.error = e.message; this.emit('status', this.status()); });
        srv.on('close', () => {
          if (this.server !== srv) return;
          this.server = null;
          this.port = null;
          this.error = this.error || 'The approvals bridge stopped listening.';
          this.emit('status', this.status());
        });
        this.server = srv;
        resolve();
      });
    });
  }

  // Every held prompt goes back to its host, then the server closes. A bridge that never started (the
  // screenshot harness skips start) leaves bridge.json alone: that file is the running app's.
  stop() {
    for (const reqId of [...this.holds.keys()]) {
      this.finish(reqId, null);
      this.approvals.cancel(reqId);
    }
    if (this.server) {
      try { this.server.close(); } catch { /* already closed */ }
      this.server = null;
    }
    this.port = null;
    if (this.token) this.saveState();
  }
  // ─────────────────────────────────────────────────────────

  // ───── Requests ────────────────────────────────────────────────────
  handle(req, res) {
    const u = String(req.url || '').split('?')[0];
    const remote = req.socket.remoteAddress;
    if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return end(res, 403, '{}');
    if (!this.authorized(req)) return end(res, 401, '{}');
    if (req.method === 'GET' && u === HEALTH_PATH) return end(res, 200, JSON.stringify({ ok: true, version: this.version, port: this.port }));
    if (req.method !== 'POST' || u !== ASK_PATH) return end(res, 404, '{}');
    // The body is kept as bytes and decoded once: a chunk can end inside a multi-byte character (→, ─, —),
    // and decoding each chunk alone turns it into U+FFFD, so the card's signature never matches the
    // transcript's and the card is never dismissed.
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > BODY_MAX) { over = true; end(res, 413, '{}'); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) return;
      let p;
      try { p = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return end(res, 400, '{}'); }
      this.ask(req, res, p && typeof p === 'object' ? p : {});
    });
  }

  authorized(req) {
    const h = String(req.headers.authorization || '');
    const given = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
    const want = Buffer.from(this.token || '');
    return given.length > 0 && given.length === want.length && crypto.timingSafeEqual(given, want);
  }

  // Holds one prompt. {} straight away means "no answer from here": chats this app runs (the SDK's
  // canUseTool shows those), hosts the config leaves alone, and anything that is not a permission prompt.
  ask(req, res, p) {
    const none = () => end(res, 200, '{}');
    if (p.hook_event_name !== 'PermissionRequest' || typeof p.tool_name !== 'string') return none();
    if (String(req.headers['x-claude-dev-tool'] || req.headers['x-claude-agent-stage'] || '') === '1') return none();
    const sessionId = String(p.session_id || '');
    if (sessionId && this.chats.bySession(sessionId)) return none();
    const host = hostOf(req.headers['x-claude-entrypoint']);
    const cfg = this.cfg();
    if (!(cfg.hosts || []).includes(host)) return none();
    const tool = p.tool_name;
    const input = p.tool_input && typeof p.tool_input === 'object' ? p.tool_input : {};
    // A session in plan mode runs every read (files, web, MCP lookups, read-only shell) without a card;
    // with approvals.planAutoAllow on, every tool except the plan approval and questions. Anything else
    // comes here as a card as usual.
    if (planAutoAllow(p.permission_mode, tool, approvalsConfig(this.getConfig()).planAutoAllow, input)) {
      this.approvals.autoAllowed({ sessionId, tool, input, meta: { bridge: true, host, cwd: p.cwd || '', agentId: p.agent_id || null, agentType: p.agent_type || null } });
      return end(res, 200, JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }));
    }
    // The same prompt posted again (the host retried) replaces the one still held.
    for (const [old] of this.approvals.bridgeAsks(sessionId, [sigOf(tool, input)])) this.release(old);
    if (this.holds.size >= MAX_HOLDS) return none();
    const hold = { res, done: false, timers: [] };
    const suggestions = Array.isArray(p.permission_suggestions) ? p.permission_suggestions.filter((s) => s && typeof s.type === 'string') : [];
    const reqId = this.approvals.hold({
      sessionId, tool, input, suggestions,
      resolve: (result) => this.finish(reqId, result),
      release: () => this.finish(reqId, null),
      meta: { bridge: true, host, cwd: p.cwd || '', agentId: p.agent_id || null, agentType: p.agent_type || null, permissionMode: p.permission_mode || null },
    });
    this.holds.set(reqId, hold);
    try {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
      res.flushHeaders();
    } catch { /* socket gone; the close handler below cleans up */ }
    // A space every so often keeps the host's HTTP client from giving up on a long wait; whitespace
    // before the JSON is still valid JSON.
    if (cfg.keepAliveMs > 0) hold.timers.push(setInterval(() => { if (!hold.done) { try { res.write(' '); } catch { /* closing */ } } }, cfg.keepAliveMs));
    const limit = Math.min(cfg.holdSeconds > 0 ? cfg.holdSeconds : Infinity, Math.max(30, (cfg.hookTimeoutSeconds || DEFAULTS.hookTimeoutSeconds) - 15));
    if (Number.isFinite(limit)) hold.timers.push(setTimeout(() => this.release(reqId), limit * 1000));
    // The host dropped the request (interrupted, exited, or its hook timeout hit): nothing to answer.
    res.on('close', () => {
      if (hold.done) return;
      hold.done = true;
      this.clear(hold);
      this.holds.delete(reqId);
      this.approvals.cancel(reqId);
    });
  }

  // Ends the held response: with the decision, or with {} so the host shows its own prompt.
  finish(reqId, result) {
    const h = this.holds.get(reqId);
    if (!h || h.done) return;
    h.done = true;
    this.clear(h);
    this.holds.delete(reqId);
    const body = result ? JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: result } }) : '{}';
    try { h.res.end(body); } catch { /* socket gone */ }
  }

  release(reqId) {
    this.approvals.release(reqId);
  }

  clear(h) {
    for (const t of h.timers) { clearTimeout(t); clearInterval(t); }
    h.timers = [];
  }

  // The transcript showed the prompt's tool running (answered in the host) or the turn interrupted.
  onToolResult({ sessionId, sigs }) {
    for (const [reqId] of this.approvals.bridgeAsks(sessionId, sigs)) { this.finish(reqId, null); this.approvals.cancel(reqId); }
  }

  onInterrupted({ sessionId }) {
    for (const [reqId] of this.approvals.bridgeAsks(sessionId)) { this.finish(reqId, null); this.approvals.cancel(reqId); }
  }
  // ─────────────────────────────────────────────────────────

  // ───── ~/.claude/settings.json ────────────────────────────────────────────────────
  readSettings() {
    let raw;
    try { raw = fs.readFileSync(this.settingsPath, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') return { obj: {}, missing: true };
      throw e;
    }
    const obj = JSON.parse(raw.replace(/^﻿/, ''));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('settings.json is not a JSON object');
    return { obj, missing: false };
  }

  // Whole-file rewrite, 2-space JSON like Claude Code's own writes; a one-time backup sits beside it.
  writeSettings(obj) {
    fs.mkdirSync(path.dirname(this.settingsPath), { recursive: true });
    const backup = `${this.settingsPath}.cdt-backup`;
    if (fs.existsSync(this.settingsPath) && !fs.existsSync(backup)) fs.copyFileSync(this.settingsPath, backup);
    const tmp = `${this.settingsPath}.cdt-tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
    fs.renameSync(tmp, this.settingsPath);
  }

  isOurs(h) {
    const url = String(h && h.url || '').toLowerCase();
    return !!h && h.type === 'http' && (url.endsWith(ASK_PATH) || url.endsWith(LEGACY_ASK_PATH));
  }

  entry() {
    return {
      type: 'http',
      url: this.hookUrl(this.port),
      timeout: this.cfg().hookTimeoutSeconds || DEFAULTS.hookTimeoutSeconds,
      headers: {
        Authorization: `Bearer ${this.token}`,
        'X-Claude-Entrypoint': '$CLAUDE_CODE_ENTRYPOINT',
        'X-Claude-Dev-Tool': '$CLAUDE_DEV_TOOL',
      },
      allowedEnvVars: ['CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_DEV_TOOL'],
      statusMessage: STATUS_MESSAGE,
    };
  }

  groups(obj) {
    return obj.hooks && typeof obj.hooks === 'object' && Array.isArray(obj.hooks.PermissionRequest) ? obj.hooks.PermissionRequest : [];
  }

  mine(obj) {
    const out = [];
    for (const g of this.groups(obj)) for (const h of (g && Array.isArray(g.hooks) ? g.hooks : [])) if (this.isOurs(h)) out.push(h);
    return out;
  }

  // Adds the hook (no matcher: every tool), replacing an older copy of it; everything else in the file
  // stays as it is. Nothing is written when the file already has exactly this entry.
  install() {
    if (!this.port) throw new Error(this.error || 'The bridge is not running.');
    const { obj } = this.readSettings();
    const before = JSON.stringify(obj);
    const ours = this.entry();
    if (!obj.hooks || typeof obj.hooks !== 'object' || Array.isArray(obj.hooks)) obj.hooks = {};
    if (!Array.isArray(obj.hooks.PermissionRequest)) obj.hooks.PermissionRequest = [];
    let placed = false;
    for (const g of obj.hooks.PermissionRequest) {
      if (!g || !Array.isArray(g.hooks)) continue;
      g.hooks = g.hooks.flatMap((h) => {
        if (!this.isOurs(h)) return [h];
        if (placed) return [];
        placed = true;
        return [ours];
      });
    }
    if (!placed) obj.hooks.PermissionRequest.push({ hooks: [ours] });
    if (JSON.stringify(obj) !== before) this.writeSettings(obj);
  }

  uninstall() {
    const { obj, missing } = this.readSettings();
    if (missing) return;
    const before = JSON.stringify(obj);
    if (this.groups(obj).length) {
      obj.hooks.PermissionRequest = obj.hooks.PermissionRequest
        .map((g) => (g && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !this.isOurs(h)) } : g))
        .filter((g) => !(g && Array.isArray(g.hooks) && !g.hooks.length));
      if (!obj.hooks.PermissionRequest.length) delete obj.hooks.PermissionRequest;
      if (!Object.keys(obj.hooks).length) delete obj.hooks;
    }
    if (JSON.stringify(obj) !== before) this.writeSettings(obj);
  }

  // enabled: the hook is in settings.json; stale: it names another port or token than this run's.
  status() {
    const url = this.port ? this.hookUrl(this.port) : null;
    const s = { running: !!this.server, port: this.port, url, enabled: false, stale: false, hosts: this.cfg().hosts, settingsPath: this.settingsPath, error: this.error };
    try {
      const mine = this.mine(this.readSettings().obj);
      s.enabled = mine.length > 0;
      s.stale = mine.some((h) => h.url !== url || !h.headers || h.headers.Authorization !== `Bearer ${this.token}`);
    } catch (e) {
      s.error = s.error || `settings.json could not be read: ${e.message}`;
    }
    return s;
  }

  setEnabled(on) {
    let out;
    try {
      if (on) this.install(); else this.uninstall();
      out = { ok: true, ...this.status() };
    } catch (e) {
      out = { ok: false, ...this.status(), error: e.message };
    }
    this.emit('status', this.status());
    return out;
  }
  // ─────────────────────────────────────────────────────────
}
// ─────────────────────────────────────────────────────────

module.exports = { Bridge, hostOf, ownerOnly, ASK_PATH, MAX_HOLDS };
