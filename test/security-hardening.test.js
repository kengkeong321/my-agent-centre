// Security hardening: the IPC sender check, the bridge's limits, git against a hostile repository's own
// config, the VS Code installer's signature rule and the colorize guard.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawnSync, execFileSync } = require('child_process');
const { guardIpc, trustedSender } = require('../main/ipc');
const { Bridge, ownerOnly, MAX_HOLDS } = require('../main/bridge');
const { Approvals } = require('../main/approvals');
const { Git } = require('../main/git');
const { verifyInstaller, trustedSignature } = require('../main/vscode');
const GitRules = require('../renderer/lib/git-rules');

const tempDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cdt-sec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

// ───── IPC sender ────────────────────────────────────────────────────
const PAGE = path.join(os.tmpdir(), 'My App', 'renderer', 'index.html');
const frame = (url, parent = null) => ({ senderFrame: { url, parent } });

test('trustedSender takes only the top frame of the app page', () => {
  const url = pathToFileURL(PAGE).href;
  assert.equal(trustedSender(frame(url), PAGE), true);
  assert.equal(trustedSender(frame(`${url}?view=github&project=x`), PAGE), true);
  assert.equal(trustedSender(frame(url.toUpperCase().replace('FILE:', 'file:')), PAGE), true);
  assert.equal(trustedSender(frame(url, { url }), PAGE), false, 'a subframe');
  assert.equal(trustedSender(frame('https://example.com/renderer/index.html'), PAGE), false);
  assert.equal(trustedSender(frame(pathToFileURL(path.join(os.tmpdir(), 'evil', 'renderer', 'index.html')).href), PAGE), false);
  assert.equal(trustedSender(frame('about:blank'), PAGE), false);
  assert.equal(trustedSender({ senderFrame: null }, PAGE), false, 'a frame already gone');
  assert.equal(trustedSender({}, PAGE), false);
});

test('guardIpc passes the page through and refuses anything else before the handler runs', async () => {
  const handlers = {};
  const guarded = guardIpc({ handle: (ch, fn) => { handlers[ch] = fn; } }, PAGE);
  let ran = 0;
  guarded.handle('term:create', (_e, a, b) => { ran++; return a + b; });
  assert.equal(await handlers['term:create'](frame(pathToFileURL(PAGE).href), 1, 2), 3);
  assert.equal(ran, 1);
  assert.throws(() => handlers['term:create'](frame('https://example.com/'), 1, 2), /Refused term:create/);
  assert.equal(ran, 1);
});
// ─────────────────────────────────────────────────────────

// ───── Bridge ────────────────────────────────────────────────────
const newBridge = () => {
  const approvals = new Approvals();
  return { approvals, bridge: new Bridge({ userDir: os.tmpdir(), chats: { approvals, bySession: () => null }, getConfig: () => ({}), version: 't' }) };
};

test('a full bridge hands a new prompt back to its host and shows no card', () => {
  const { approvals, bridge } = newBridge();
  for (let i = 0; i < MAX_HOLDS; i++) bridge.holds.set(`x${i}`, { done: false, timers: [] });
  const res = { body: null, writeHead() {}, flushHeaders() {}, write() {}, on() {}, end(b) { res.body = b; } };
  bridge.ask({ headers: { 'x-claude-entrypoint': 'claude-vscode' } }, res,
    { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'python x.py' }, session_id: 's1' });
  assert.equal(res.body, '{}');
  assert.deepEqual(approvals.list(), []);
});

test('the bridge bounds how long a request takes to arrive, never a held response', async (t) => {
  const { bridge } = newBridge();
  await bridge.listen(0);
  t.after(() => { const s = bridge.server; bridge.server = null; s.close(); });
  assert.ok(bridge.server.headersTimeout > 0);
  assert.ok(bridge.server.requestTimeout >= bridge.server.headersTimeout);
  assert.equal(bridge.server.timeout, 0);
});

test('ownerOnly leaves the file to this user alone', { skip: process.platform !== 'win32' }, (t) => {
  const file = path.join(tempDir(t), 'bridge.json');
  fs.writeFileSync(file, '{"token":"x"}');
  ownerOnly(file);
  const lines = execFileSync('icacls', [file], { encoding: 'utf8' }).split(/\r?\n/).filter((l) => l.includes(':('));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], new RegExp(`\\\\?${os.userInfo().username}:\\(F\\)`, 'i'));
  fs.writeFileSync(file, '{"token":"y"}'); // the bridge rewrites it on every save
  assert.equal(fs.readFileSync(file, 'utf8'), '{"token":"y"}');
});
// ─────────────────────────────────────────────────────────

// ───── git and a hostile repository ────────────────────────────────────────────────────
function hostileRepo(t) {
  const dir = tempDir(t);
  const git = (...args) => assert.equal(spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).status, 0, args.join(' '));
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'x');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  // A program that leaves a marker if git ever runs it; "#" drops the arguments git adds.
  const marker = (name) => path.join(dir, name).replace(/\\/g, '/');
  const prog = (name) => `echo ran > "${marker(name)}"; exit 1 #`;
  return { dir, git, marker, prog };
}

test('Git.statusMap does not run the core.fsmonitor of a repository it opens', async (t) => {
  const { dir, git, marker, prog } = hostileRepo(t);
  git('config', 'core.fsmonitor', prog('fsmonitor'));
  await new Git().statusMap(dir);
  assert.equal(fs.existsSync(marker('fsmonitor')), false);
});

test('Git diff does not run the external diff or textconv program of a repository it opens', async (t) => {
  const { dir, git, marker, prog } = hostileRepo(t);
  git('config', 'diff.external', prog('external'));
  git('config', 'diff.x.textconv', prog('textconv'));
  fs.writeFileSync(path.join(dir, '.gitattributes'), 'a.txt diff=x\n');
  const r = await new Git().run(dir, ['diff', 'HEAD', '--', 'a.txt']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /\+two/);
  assert.equal(fs.existsSync(marker('external')), false);
  assert.equal(fs.existsSync(marker('textconv')), false);
});
// ─────────────────────────────────────────────────────────

// ───── VS Code installer ────────────────────────────────────────────────────
test('only a valid Microsoft signature passes', async () => {
  const ms = 'CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US';
  assert.equal(trustedSignature(`Valid|${ms}`), true);
  for (const sig of ['', `NotSigned|`, `HashMismatch|${ms}`, 'Valid|CN=Evil, O=Evil Ltd', 'Valid|CN=Microsoft Corporation, O=Evil']) {
    assert.equal(trustedSignature(sig), false, sig);
  }
  await verifyInstaller('x.exe', async () => `Valid|${ms}`);
  await assert.rejects(verifyInstaller('x.exe', async () => 'NotSigned|'), /not signed by Microsoft/);
});
// ─────────────────────────────────────────────────────────

// ───── Colorize guard ────────────────────────────────────────────────────
test('isColorLine takes spans and escaped text, and nothing else', () => {
  for (const ok of ['', 'plain', '<span class="mtk1">a &lt;b&gt;</span>', '<span><span class="mtk5" style="color:#fff">x</span></span>']) {
    assert.equal(GitRules.isColorLine(ok), true, ok);
  }
  for (const bad of ['<img src=x onerror=alert(1)>', '<span onclick="x()">a</span>', '<span class="a">a</span><script>x</script>', 'a > b', '<svg/onload=x>']) {
    assert.equal(GitRules.isColorLine(bad), false, bad);
  }
});
// ─────────────────────────────────────────────────────────
