// Logic that used to sit inline in main.js's IPC handlers: definedAgents (main/defined-agents.js),
// openSession (main/vscode.js) and Flutter.trackWindow (main/flutter.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { definedAgents } = require('../main/defined-agents');
const { openSession } = require('../main/vscode');
const { Flutter } = require('../main/flutter');

// ───── definedAgents ────────────────────────────────────────────────────
test('definedAgents: home and project agents, frontmatter name else file name, sorted, deduped', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-agents-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  const put = (dir, name, text) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
  put(path.join(home, '.claude', 'agents'), 'web.md', '---\nname: "bantu-web"\ndescription: x\n---\n');
  put(path.join(home, '.claude', 'agents'), 'plain.md', 'no frontmatter here\n');
  put(path.join(home, '.claude', 'agents'), 'notes.txt', 'name: ignored\n');
  put(path.join(proj, '.claude', 'agents'), 'dup.md', "---\nname: 'bantu-web'\n---\n");
  put(path.join(proj, '.claude', 'agents'), 'qa.md', '---\r\nname: bantu-qa\r\n---\r\n');
  assert.deepEqual(definedAgents(proj, home), ['bantu-qa', 'bantu-web', 'plain']);
  assert.deepEqual(definedAgents(null, home), ['bantu-web', 'plain']);
  assert.deepEqual(definedAgents(path.join(root, 'missing'), path.join(root, 'nohome')), []);
});
// ─────────────────────────────────────────────────────────

// ───── openSession ────────────────────────────────────────────────────
const ID = '0123abcd-0123-4567-89ab-0123456789ab';
const deps = (opened, o = {}) => ({
  validate: (p) => (p === 'C:\\work\\app' ? { ok: true, path: p } : { ok: false, error: 'That folder does not exist.' }),
  openExternal: async (u) => { if (o.fail) throw new Error('no handler'); opened.push(u); },
  waitMs: 0,
});

test('openSession opens the folder, then the session with the prompt', async () => {
  const opened = [];
  assert.deepEqual(await openSession({ project: 'C:\\work\\app', sessionId: ID, prompt: 'go on & finish' }, deps(opened)), { ok: true });
  assert.deepEqual(opened, [
    'vscode://file/C:/work/app',
    `vscode://anthropic.claude-code/open?session=${ID}&prompt=go%20on%20%26%20finish`,
  ]);
});

test('openSession refuses a bad id or folder, and reports a failed open', async () => {
  const opened = [];
  assert.deepEqual(await openSession({ project: 'C:\\work\\app', sessionId: 'nope' }, deps(opened)), { ok: false, error: 'Unknown session id.' });
  assert.deepEqual(await openSession({ project: 'C:\\gone', sessionId: ID }, deps(opened)), { ok: false, error: 'That folder does not exist.' });
  assert.deepEqual(opened, []);
  assert.deepEqual(await openSession({ project: 'C:\\work\\app', sessionId: ID }, deps(opened, { fail: true })), { ok: false, error: 'Could not open VS Code: no handler' });
  await assert.rejects(openSession(undefined, deps(opened)), TypeError); // as the inline handler did
});
// ─────────────────────────────────────────────────────────

// ───── Flutter.trackWindow ────────────────────────────────────────────────────
test('trackWindow tracks by webContents id and stops when the window is destroyed', () => {
  const f = new Flutter();
  const calls = [];
  f.track = (id, on) => { calls.push([id, on]); return { ok: true }; };
  const wc = Object.assign(new EventEmitter(), { id: 5 });
  assert.deepEqual(f.trackWindow(wc, 1), { ok: true });
  f.trackWindow(wc, false);
  f.trackWindow(wc, true);
  assert.equal(wc.listenerCount('destroyed'), 1, 'one destroyed hook per window');
  wc.emit('destroyed');
  assert.deepEqual(calls, [[5, true], [5, false], [5, true], [5, false]]);
  f.trackWindow(wc, true);
  assert.equal(wc.listenerCount('destroyed'), 1, 'hooked again after the old hook fired');
});
// ─────────────────────────────────────────────────────────
