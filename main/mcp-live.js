// Live MCP servers on this computer, for the title-bar meter: every claude.exe (VS Code tabs, terminals,
// chats run by this app) starts its stdio MCP servers as direct child processes. A child counts as an MCP
// server only when its command line matches a configured stdio server (user / project / plugin config), so
// a long-running Bash command is never listed or stopped. Remote connectors (claude.ai, http, sse) have no
// local process; remote() reads them from the chats this app runs. Windows only.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { execFile } = require('child_process');

const POLL_MS = 20 * 1000;
const FOCUS_RECHECK_MS = 5 * 1000;
const CREATED_SLACK_MS = 1000;

// ───── Configured servers ────────────────────────────────────────────────────
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// ${VAR} and ${VAR:-default}, from the given vars then the environment.
function expand(s, vars) {
  return String(s).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, k, d) => {
    if (vars[k] != null) return vars[k];
    if (process.env[k] != null) return process.env[k];
    return d != null ? d : '';
  });
}

// A config file's servers: { mcpServers: {...} } or the servers at the top level.
function serversIn(json, scope, prefix, vars) {
  const block = json && typeof json === 'object' ? (json.mcpServers && typeof json.mcpServers === 'object' ? json.mcpServers : json) : null;
  if (!block) return [];
  const out = [];
  for (const [name, c] of Object.entries(block)) {
    if (!c || typeof c !== 'object' || !c.command) continue;
    if (c.type && c.type !== 'stdio') continue;
    out.push({
      name: prefix ? `${prefix}:${name}` : name,
      scope,
      command: expand(c.command, vars),
      args: (Array.isArray(c.args) ? c.args : []).map((a) => expand(a, vars)),
    });
  }
  return out;
}

const dirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; } };

// Every stdio server configured anywhere Claude Code reads: ~/.claude.json (user, and each project's local
// servers), each known project's .mcp.json, and every installed plugin version's .mcp.json.
function readConfigs(home = os.homedir()) {
  const out = [];
  const main = readJson(path.join(home, '.claude.json')) || {};
  out.push(...serversIn({ mcpServers: main.mcpServers || {} }, 'user', '', {}));
  for (const [proj, v] of Object.entries(main.projects || {})) {
    out.push(...serversIn({ mcpServers: (v && v.mcpServers) || {} }, 'local', '', {}));
    out.push(...serversIn(readJson(path.join(proj, '.mcp.json')), 'project', '', {}));
  }
  const cache = path.join(home, '.claude', 'plugins', 'cache');
  for (const owner of dirs(cache)) {
    for (const plugin of dirs(path.join(cache, owner))) {
      for (const ver of dirs(path.join(cache, owner, plugin))) {
        const root = path.join(cache, owner, plugin, ver);
        out.push(...serversIn(readJson(path.join(root, '.mcp.json')), 'plugin', `plugin:${plugin}`, { CLAUDE_PLUGIN_ROOT: root }));
      }
    }
  }
  return out;
}
// ─────────────────────────────────────────────────────────

// ───── Matching ────────────────────────────────────────────────────
// Quotes and their escapes differ between a config and the command line Windows reports.
const norm = (s) => String(s || '').replace(/\\"/g, '"').replace(/"/g, '').toLowerCase();
const exeBase = (s) => path.basename(String(s || '').replace(/\\/g, '/')).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();

// The configured server a command line runs, or null. With several matches the most specific wins.
function matchConfig(cmd, configs) {
  const c = norm(cmd);
  let best = null;
  let bestLen = -1;
  for (const cfg of configs) {
    const base = exeBase(cfg.command);
    if (!base || !c.includes(base)) continue;
    const args = cfg.args.filter((a) => String(a).trim());
    if (!args.length && exeBase(c.split(/\s+/)[0]) !== base) continue;
    if (!args.every((a) => c.includes(norm(a)))) continue;
    const len = args.join(' ').length;
    if (len > bestLen) { best = cfg; bestLen = len; }
  }
  return best;
}

// Who started a claude.exe, from its parent process.
function sessionLabel(parent, ppid, selfPid) {
  if (ppid === selfPid) return 'This app';
  if (!parent) return 'No parent (left behind)';
  const cmd = String(parent.cmd || '');
  if (/\\\.vscode(-insiders)?\\extensions\\/i.test(cmd) || /^code(\s-\sinsiders)?\.exe$/i.test(parent.name || '')) return 'VS Code';
  if (/^claude dev tool\.exe$/i.test(parent.name || '')) return 'Claude Dev Tool';
  if (/worker-service/i.test(cmd)) return 'claude-mem worker';
  if (/^claude\.exe$/i.test(parent.name || '')) return 'Claude subprocess';
  return 'Terminal';
}

// Sessions (claude.exe) with the MCP servers they run. procs: [{ pid, ppid, name, created, cmd, mem }].
// Pure, so the tests can call it.
function classify(procs, configs, selfPid) {
  const list = Array.isArray(procs) ? procs.filter((p) => p && Number.isInteger(p.pid)) : [];
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const sessions = [];
  for (const s of list.filter((p) => /^claude\.exe$/i.test(p.name || ''))) {
    const servers = [];
    for (const ch of list) {
      if (ch.ppid !== s.pid || /^conhost\.exe$/i.test(ch.name || '')) continue;
      const cfg = matchConfig(ch.cmd, configs);
      if (!cfg) continue;
      servers.push({ pid: ch.pid, name: cfg.name, scope: cfg.scope, exe: ch.name, created: ch.created || 0, mem: ch.mem || 0, cmd: ch.cmd || '', sessionPid: s.pid });
    }
    if (!servers.length) continue;
    servers.sort((a, b) => a.name.localeCompare(b.name));
    sessions.push({ pid: s.pid, label: sessionLabel(byPid.get(s.ppid), s.ppid, selfPid), created: s.created || 0, servers });
  }
  sessions.sort((a, b) => (b.created || 0) - (a.created || 0));
  return { sessions, total: sessions.reduce((n, s) => n + s.servers.length, 0) };
}
// ─────────────────────────────────────────────────────────

// ───── Processes ────────────────────────────────────────────────────
const PS_OPTS = { windowsHide: true, timeout: 20000, maxBuffer: 16 * 1024 * 1024 };
const PS_ROW = '[pscustomobject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; name = $_.Name; created = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(); cmd = $_.CommandLine; mem = [double]$_.WorkingSetSize }';

function runPs(script) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], PS_OPTS, (err, out) => {
      if (err) { reject(err); return; }
      try {
        const t = String(out).trim();
        resolve(t ? [].concat(JSON.parse(t)) : []);
      } catch (e) { reject(e); }
    });
  });
}

// Every claude.exe, its parent and its children, in one query.
function listProcesses() {
  return runPs([
    '$all = @(Get-CimInstance Win32_Process);',
    "$c = @{}; foreach ($x in $all) { if ($x.Name -eq 'claude.exe') { $c[[int]$x.ProcessId] = [int]$x.ParentProcessId } }",
    '$sel = @($all | Where-Object { $c.ContainsKey([int]$_.ProcessId) -or $c.ContainsKey([int]$_.ParentProcessId) -or $c.ContainsValue([int]$_.ProcessId) });',
    `ConvertTo-Json -Compress -Depth 3 -InputObject @($sel | ForEach-Object { ${PS_ROW} })`,
  ].join('\n'));
}

// One process now (pid is an integer, checked by the caller), or null.
async function readProcess(pid) {
  const rows = await runPs(`ConvertTo-Json -Compress -Depth 3 -InputObject @(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | ForEach-Object { ${PS_ROW} })`);
  return rows[0] || null;
}

const taskkill = (pid) => new Promise((resolve) => {
  execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err, _out, stderr) => resolve(err ? (String(stderr).trim() || err.message) : null));
});
// ─────────────────────────────────────────────────────────

// ───── Meter state ────────────────────────────────────────────────────
class McpLive extends EventEmitter {
  // chats: main/claude.js Chats (remote()); deps are swapped by the tests.
  constructor(chats, deps = {}) {
    super();
    this.chats = chats;
    this.list = deps.listProcesses || listProcesses;
    this.read = deps.readProcess || readProcess;
    this.kill = deps.taskkill || taskkill;
    this.configs = deps.readConfigs || (() => readConfigs());
    this.selfPid = deps.selfPid || process.pid;
    this.available = deps.available != null ? deps.available : process.platform === 'win32';
    this.state = { available: this.available, loading: this.available, at: 0, error: null, total: 0, sessions: [] };
    this.timer = null;
    this.busy = null;
  }

  get() { return this.state; }

  scan() {
    if (!this.available) return Promise.resolve(this.state);
    if (this.busy) return this.busy;
    this.busy = (async () => {
      try {
        const r = classify(await this.list(), this.configs(), this.selfPid);
        this.state = { available: true, loading: false, at: Date.now(), error: null, ...r };
      } catch (e) {
        this.state = { ...this.state, loading: false, error: e.message || 'Could not read processes.' };
      }
      this.emit('update', this.state);
      return this.state;
    })().finally(() => { this.busy = null; });
    return this.busy;
  }

  start() {
    if (!this.available) return;
    this.scan();
    this.timer = setInterval(() => this.scan(), POLL_MS);
  }

  onFocus() {
    if (this.available && Date.now() - (this.state.at || 0) > FOCUS_RECHECK_MS) this.scan();
  }

  stop() { clearInterval(this.timer); }

  // Stops one server listed by the last scan, after checking the pid still belongs to that same process.
  async stopServer(pid) {
    pid = Number(pid);
    if (!Number.isInteger(pid)) return { ok: false, error: 'Not a process id.' };
    const srv = this.state.sessions.flatMap((s) => s.servers).find((x) => x.pid === pid);
    if (!srv) return { ok: false, error: 'That MCP server is not in the current list. Refresh and try again.' };
    let now;
    try { now = await this.read(pid); } catch (e) { return { ok: false, error: `Could not check the process: ${e.message}` }; }
    if (!now) { await this.scan(); return { ok: true, gone: true }; }
    if (now.ppid !== srv.sessionPid || Math.abs((now.created || 0) - srv.created) > CREATED_SLACK_MS) {
      await this.scan();
      return { ok: false, error: 'That process id now belongs to another program, so nothing was stopped.' };
    }
    const err = await this.kill(pid);
    await this.scan();
    return err ? { ok: false, error: `Could not stop ${srv.name}: ${err}` } : { ok: true, name: srv.name };
  }

  // Remote MCP servers (claude.ai connectors, http, sse) connected in the chats this app runs.
  async remote() {
    const out = [];
    const live = (this.chats && typeof this.chats.state === 'function') ? this.chats.state() : [];
    for (const c of live) {
      const r = await this.chats.control({ chatId: c.chatId, kind: 'mcp' });
      if (!r.ok || !Array.isArray(r.data)) continue;
      const servers = r.data
        .filter((m) => m && m.status === 'connected' && !((m.config && (m.config.type === 'stdio' || (!m.config.type && m.config.command)))))
        .map((m) => ({ name: m.name, type: (m.config && m.config.type) || 'remote' }));
      if (servers.length) out.push({ chatId: c.chatId, sessionId: c.sessionId, cwd: c.cwd || '', servers });
    }
    return out;
  }
}
// ─────────────────────────────────────────────────────────

module.exports = { McpLive, classify, matchConfig, readConfigs, sessionLabel, listProcesses };
