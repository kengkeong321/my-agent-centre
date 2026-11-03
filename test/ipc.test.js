// The IPC forwarding seam (main/ipc.js): registration against a fake ipcMain, how arguments and answers
// pass through, the allowlist, and that preload.js exposes exactly the channels main registers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { FORWARDED, channels, forward } = require('../main/ipc');

// An ipcMain that records handle() and lets a test invoke a channel the way the page would.
function fakeIpcMain() {
  const handlers = new Map();
  return {
    handlers,
    handle(ch, fn) {
      if (handlers.has(ch)) throw new Error(`second handler for ${ch}`);
      handlers.set(ch, fn);
    },
    invoke: async (ch, sender, ...args) => handlers.get(ch)({ sender }, ...args),
  };
}

// ───── forward() ────────────────────────────────────────────────────
test('forward registers each allowlisted name as <ns>:<name> and returns the list', () => {
  const ipc = fakeIpcMain();
  const t = { a() {}, b() {}, secret() {} };
  const done = forward(ipc, { t }, [{ ns: 'x', target: 't', methods: ['a', 'b'] }]);
  assert.deepEqual(done, ['x:a', 'x:b']);
  assert.deepEqual([...ipc.handlers.keys()], ['x:a', 'x:b']);
  assert.equal(ipc.handlers.has('x:secret'), false, 'a method not on the allowlist is not exposed');
});

test('arguments pass through as they are, and the answer comes back', async () => {
  const ipc = fakeIpcMain();
  const seen = [];
  const t = { name: 'T', echo(...a) { seen.push({ self: this.name, a }); return { ok: true, n: a.length }; } };
  forward(ipc, { t }, [{ ns: 'x', target: 't', methods: ['echo'] }]);
  assert.deepEqual(await ipc.invoke('x:echo', null, 'repo', null, { force: true }), { ok: true, n: 3 });
  assert.deepEqual(seen, [{ self: 'T', a: ['repo', null, { force: true }] }], 'called on the instance with every argument');
});

test('as.method, as.from and as.sender reshape the call', async () => {
  const ipc = fakeIpcMain();
  const calls = [];
  const t = {
    launch: (...a) => { calls.push(['launch', ...a]); return 'ran'; },
    make: (...a) => { calls.push(['make', ...a]); return 'made'; },
  };
  forward(ipc, { t }, [{
    ns: 'x', target: 't', methods: ['run', 'create'],
    as: { run: { method: 'launch', from: ['cwd', 'deviceId'] }, create: { method: 'make', sender: true } },
  }]);
  const wc = { id: 7 };
  assert.equal(await ipc.invoke('x:run', wc, { deviceId: 'emu', cwd: 'C:/app', extra: 1 }), 'ran');
  assert.equal(await ipc.invoke('x:create', wc, { cwd: 'C:/' }), 'made');
  assert.deepEqual(calls, [['launch', 'C:/app', 'emu'], ['make', wc, { cwd: 'C:/' }]]);
});

test('perSender picks the instance from the calling webContents', async () => {
  const ipc = fakeIpcMain();
  const per = new Map();
  const forWc = (wc) => {
    if (!per.has(wc.id)) per.set(wc.id, { id: wc.id, watch: function (root) { return { ok: true, by: this.id, root }; } });
    return per.get(wc.id);
  };
  forward(ipc, { forWc }, [{ ns: 'x', target: 'forWc', perSender: true, safe: true, methods: ['watch'] }]);
  assert.deepEqual(await ipc.invoke('x:watch', { id: 1 }, 'C:/a'), { ok: true, by: 1, root: 'C:/a' });
  assert.deepEqual(await ipc.invoke('x:watch', { id: 2 }, 'C:/b'), { ok: true, by: 2, root: 'C:/b' });
});

test('safe groups answer { ok: false, error } for a throw or a rejection; others reject', async () => {
  const ipc = fakeIpcMain();
  const t = { boom() { throw new Error('sync boom'); }, later: async () => { throw new Error('async boom'); } };
  forward(ipc, { t }, [
    { ns: 's', target: 't', safe: true, methods: ['boom', 'later'] },
    { ns: 'u', target: 't', methods: ['boom', 'later'] },
  ]);
  assert.deepEqual(await ipc.invoke('s:boom', null), { ok: false, error: 'sync boom' });
  assert.deepEqual(await ipc.invoke('s:later', null), { ok: false, error: 'async boom' });
  await assert.rejects(ipc.invoke('u:boom', null), /sync boom/);
  await assert.rejects(ipc.invoke('u:later', null), /async boom/);
});

test('a missing target or method fails at registration, not on the first call', () => {
  assert.throws(() => forward(fakeIpcMain(), {}, [{ ns: 'x', target: 't', methods: ['a'] }]), /nothing bound to "t"/);
  assert.throws(() => forward(fakeIpcMain(), { t: {} }, [{ ns: 'x', target: 't', methods: ['a'] }]), /t\.a is not a function/);
});
// ─────────────────────────────────────────────────────────

// ───── The real table ────────────────────────────────────────────────────
test('every FORWARDED method exists on the module main.js binds it to', () => {
  const { Git } = require('../main/git');
  const { Avatars } = require('../main/avatars');
  const { Explorer } = require('../main/explorer');
  const { GithubRepos } = require('../main/github-repos');
  const { Terminals } = require('../main/terminal');
  const { Flutter } = require('../main/flutter');
  const { Mirror } = require('../main/mirror');
  const { Search } = require('../main/search');
  const explorer = new Explorer(() => ({}), () => ({ ok: false }), { git: new Git() });
  const targets = {
    git: new Git(), avatars: new Avatars({ dir: '.', fetch: null }), explorer,
    explorerFor: () => explorer, searchFor: () => new Search({ explorer }), githubRepos: new GithubRepos({ fetch: null, git: new Git() }),
    terminals: new Terminals(), flutter: new Flutter(), mirror: new Mirror(),
  };
  const ipc = fakeIpcMain();
  const done = forward(ipc, targets);
  assert.deepEqual(done, channels());
  for (const g of FORWARDED.filter((x) => x.perSender)) {
    for (const name of g.methods) {
      const m = (g.as && g.as[name] && g.as[name].method) || name;
      assert.equal(typeof targets[g.target]({ id: 1 })[m], 'function', `${g.target}(wc).${m}`);
    }
  }
  assert.equal(new Set(done).size, done.length, 'no channel is registered twice');
});

test('git methods default the arguments the IPC entries used to default', async () => {
  const { Git } = require('../main/git');
  const g = new Git();
  const seen = [];
  g.with = async (repo, fn) => { seen.push(repo); return { ok: true }; };
  for (const [m, args] of [['diff', ['r', null]], ['log', ['r', null]], ['commit', ['r', null]], ['discard', ['r', 'x']],
    ['markResolved', ['r', null]], ['checkout', ['r', 'main', null]], ['createBranch', ['r', 'b', null]], ['deleteBranch', ['r', 'b', null]]]) {
    assert.deepEqual(await g[m](...args), { ok: true }, `${m} with null options`);
  }
  assert.equal(seen.length, 8);
  g.top = async () => ({ ok: false, error: 'not a repo' });
  assert.equal((await g.fetchMany(['x'], null)).ok, true);
  assert.equal((await g.pullMany(['x'], null)).ok, true);
});
// ─────────────────────────────────────────────────────────

// ───── preload.js parity ────────────────────────────────────────────────────
// window.stage as the sandboxed preload builds it: leaf path -> the channel it invokes or listens on.
function stageTree() {
  const file = path.join(__dirname, '..', 'main', 'preload.js');
  let exposed = null;
  let last = null;
  const electron = {
    contextBridge: { exposeInMainWorld: (k, v) => { exposed = v; } },
    ipcRenderer: { invoke: (ch) => { last = { kind: 'invoke', ch }; return Promise.resolve(); }, on: (ch) => { last = { kind: 'on', ch }; }, removeListener() {} },
    webUtils: { getPathForFile: () => '' },
  };
  // A sandboxed preload may require 'electron' only; anything else fails here as it would there.
  const req = (m) => { if (m === 'electron') return electron; throw new Error(`sandboxed preload cannot require ${m}`); };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), { require: req }, { filename: file });
  const out = {};
  const walk = (o, pre) => {
    for (const [k, v] of Object.entries(o)) {
      const p = pre ? `${pre}.${k}` : k;
      if (typeof v === 'function') {
        last = null;
        try { v(() => {}); } catch { /* local helpers */ }
        out[p] = last;
      } else if (v && typeof v === 'object') walk(v, p);
    }
  };
  walk(exposed, '');
  return out;
}

// The channels main.js registers by hand: ipcMain.handle('<literal>' plus the git:${op} loop.
function handWritten() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'main', 'main.js'), 'utf8');
  const set = new Set([...src.matchAll(/ipcMain\.handle\(\s*'([^']+)'/g)].map((m) => m[1]));
  const loop = /for \(const op of \[([^\]]+)\]\) \{\s*ipcMain\.handle\(`git:\$\{op\}`/.exec(src);
  assert.ok(loop, 'the git:${op} loop is where this test expects it');
  for (const op of loop[1].match(/'([^']+)'/g)) set.add(`git:${op.slice(1, -1)}`);
  return set;
}

test('preload exposes every forwarded channel, and only channels main registers', () => {
  const tree = stageTree();
  const invoked = Object.values(tree).filter((x) => x && x.kind === 'invoke').map((x) => x.ch);
  const fwd = channels();
  const hand = handWritten();
  for (const ch of fwd) assert.ok(invoked.includes(ch), `preload has no call for forwarded ${ch}`);
  for (const ch of fwd) assert.ok(!hand.has(ch), `${ch} is both forwarded and hand-written`);
  for (const ch of invoked) assert.ok(fwd.includes(ch) || hand.has(ch), `preload calls ${ch}, which main never registers`);
  // The list parity itself: within the forwarded prefixes, what preload calls minus main's hand-written
  // channels is exactly ipc.js's FORWARDED.
  const prefixes = new Set(FORWARDED.map((g) => g.ns));
  const fromPreload = invoked.filter((ch) => prefixes.has(ch.split(':')[0]) && !hand.has(ch)).sort();
  assert.deepEqual(fromPreload, [...fwd].sort());
});

test('window.stage keeps its shape: 151 calls, 30 subscriptions, attach.pathOf local', () => {
  const tree = stageTree();
  const leaves = Object.values(tree);
  assert.equal(leaves.filter((x) => x && x.kind === 'invoke').length, 151);
  assert.equal(leaves.filter((x) => x && x.kind === 'on').length, 30);
  assert.equal(tree['attach.pathOf'], null);
  assert.deepEqual(tree['git.undo'], { kind: 'invoke', ch: 'git:undo' });
  assert.deepEqual(tree['terminal.create'], { kind: 'invoke', ch: 'term:create' });
  assert.deepEqual(tree['github.isOpen'], { kind: 'invoke', ch: 'github:isOpen' });
  assert.deepEqual(tree['github.onState'], { kind: 'on', ch: 'github:state' });
  assert.deepEqual(tree['github.openFile'], { kind: 'invoke', ch: 'github:openFile' });
  assert.deepEqual(tree.onOpenFile, { kind: 'on', ch: 'stage:open-file' });
  assert.deepEqual(tree['github.localMap'], { kind: 'invoke', ch: 'github:localMap' });
});

// Every window.stage.<a>.<b> the page names (app.js, github.js, the other renderer scripts and lib/)
// exists in preload: a call that is missing there is undefined at run time, not at load. A path may
// also stop at a namespace (window.stage.git[op], const g = window.stage.git).
test('parity: every window.stage path the renderer uses is exposed by preload', () => {
  const tree = stageTree();
  const leaves = new Set(Object.keys(tree));
  const spaces = new Set();
  for (const k of leaves) { const p = k.split('.'); for (let i = 1; i < p.length; i++) spaces.add(p.slice(0, i).join('.')); }
  const dir = path.join(__dirname, '..', 'renderer');
  const files = [
    ...fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, f)),
    ...fs.readdirSync(path.join(dir, 'lib')).filter((f) => f.endsWith('.js')).map((f) => path.join(dir, 'lib', f)),
  ];
  const missing = [];
  let seen = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/window\.stage\.([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/g)) {
      seen++;
      if (!leaves.has(m[1]) && !spaces.has(m[1])) missing.push(`${path.basename(f)}: window.stage.${m[1]}`);
    }
  }
  assert.ok(seen > 100, `only ${seen} window.stage uses found; the scan is broken`);
  assert.deepEqual([...new Set(missing)], []);
});
// ─────────────────────────────────────────────────────────
