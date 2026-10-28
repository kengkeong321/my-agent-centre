const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { McpLive, classify, matchConfig, readConfigs, sessionLabel } = require('../main/mcp-live');

const SCRIPT = "const f=require('fs');require('claude-mem/mcp-server.cjs')";
const CONFIGS = [
  { name: 'plugin:claude-mem:mcp-search', scope: 'plugin', command: 'node', args: ['-e', SCRIPT] },
  { name: 'github', scope: 'user', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
];
const SELF = 9000;

function procs() {
  return [
    { pid: 100, ppid: 1, name: 'Code.exe', cmd: '"C:\\Program Files\\Microsoft VS Code\\Code.exe"' },
    { pid: 200, ppid: 100, name: 'claude.exe', created: 1000, cmd: 'C:\\Users\\u\\.vscode\\extensions\\anthropic.claude-code-2.1.312-win32-x64\\resources\\native-binary\\claude.exe' },
    { pid: 201, ppid: 200, name: 'conhost.exe', cmd: 'conhost.exe 0x4' },
    { pid: 202, ppid: 200, name: 'node.exe', created: 2000, mem: 1024, cmd: `node -e "${SCRIPT}"` },
    { pid: 203, ppid: 200, name: 'bash.exe', created: 3000, cmd: 'bash -c "npm run dev"' }, // a tool command: never listed
    { pid: 300, ppid: SELF, name: 'claude.exe', created: 5000, cmd: 'claude.exe --input-format stream-json' },
    { pid: 301, ppid: 300, name: 'cmd.exe', created: 5100, cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c "npx -y @modelcontextprotocol/server-github"' },
    { pid: 400, ppid: 77, name: 'claude.exe', created: 6000, cmd: 'claude.exe' }, // no MCP child: left out
  ];
}

test('classify: lists configured servers per session, skips conhost and tool commands', () => {
  const r = classify(procs(), CONFIGS, SELF);
  assert.equal(r.total, 2);
  assert.deepEqual(r.sessions.map((s) => [s.pid, s.label, s.servers.map((x) => [x.pid, x.name])]), [
    [300, 'This app', [[301, 'github']]],
    [200, 'VS Code', [[202, 'plugin:claude-mem:mcp-search']]],
  ]);
});

test('matchConfig: quotes and case do not matter, a different script does not match', () => {
  assert.equal(matchConfig(`NODE.EXE -e "${SCRIPT}"`, CONFIGS).name, 'plugin:claude-mem:mcp-search');
  assert.equal(matchConfig('node -e "console.log(1)"', CONFIGS), null);
});

test('sessionLabel: who started a claude.exe', () => {
  assert.equal(sessionLabel(null, SELF, SELF), 'This app');
  assert.equal(sessionLabel(null, 5, SELF), 'No parent (left behind)');
  assert.equal(sessionLabel({ name: 'Claude Dev Tool.exe', cmd: '' }, 5, SELF), 'Claude Dev Tool');
  assert.equal(sessionLabel({ name: 'bun.exe', cmd: 'bun worker-service.cjs --daemon' }, 5, SELF), 'claude-mem worker');
  assert.equal(sessionLabel({ name: 'powershell.exe', cmd: 'powershell' }, 5, SELF), 'Terminal');
});

test('readConfigs: user, project-local, project .mcp.json and plugin servers; http skipped', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcplive-'));
  const proj = path.join(home, 'proj');
  fs.mkdirSync(proj);
  fs.writeFileSync(path.join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { db: { command: 'python', args: ['-m', 'db_mcp'] } } }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: { gh: { command: 'npx', args: ['gh'] }, web: { type: 'http', url: 'https://x' } },
    projects: { [proj]: { mcpServers: { loc: { command: 'uvx', args: ['loc'] } } } },
  }));
  const root = path.join(home, '.claude', 'plugins', 'cache', 'owner', 'mem', '1.0.0');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ search: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server.js'] } }));
  const got = readConfigs(home);
  assert.deepEqual(got.map((c) => [c.name, c.scope]).sort(), [['db', 'project'], ['gh', 'user'], ['loc', 'local'], ['plugin:mem:search', 'plugin']]);
  assert.equal(got.find((c) => c.name === 'plugin:mem:search').args[0], `${root}/server.js`);
  fs.rmSync(home, { recursive: true, force: true });
});

function live(over = {}) {
  const killed = [];
  const m = new McpLive(null, {
    available: true, selfPid: SELF, readConfigs: () => CONFIGS, listProcesses: async () => procs(),
    readProcess: async (pid) => procs().find((p) => p.pid === pid) || null,
    taskkill: async (pid) => { killed.push(pid); return null; },
    ...over,
  });
  return { m, killed };
}

test('stopServer: stops a listed server after re-checking it', async () => {
  const { m, killed } = live();
  await m.scan();
  const r = await m.stopServer(202);
  assert.equal(r.ok, true);
  assert.deepEqual(killed, [202]);
});

test('stopServer: refuses a pid not in the list, and a pid reused by another process', async () => {
  const { m, killed } = live();
  await m.scan();
  assert.equal((await m.stopServer(203)).ok, false); // the tool command
  assert.equal((await m.stopServer(4)).ok, false);
  m.read = async () => ({ pid: 202, ppid: 200, created: 99999 });
  assert.equal((await m.stopServer(202)).ok, false);
  assert.deepEqual(killed, []);
});

test('scan: not available off Windows', async () => {
  const { m } = live({ available: false });
  assert.equal((await m.scan()).available, false);
});
