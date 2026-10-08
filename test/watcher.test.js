// The watcher's history: transcripts older than the lookback window are listed as dormant sessions,
// promoted to live when they change or are opened, cached in the history index, and parked again
// when a live one goes quiet.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Watcher } = require('../main/watcher');

const classify = (tool) => ({ state: tool === 'Bash' ? 'running' : 'reading', detail: tool });
const PROJECT = 'C--work-demo';
const CWD = 'C:\\work\\demo';
const HOUR = 3600e3;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let n = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`;
const iso = (ms) => new Date(ms).toISOString();
const line = (o) => JSON.stringify(o) + '\n';
const userLine = (text, ms) => line({ type: 'user', cwd: CWD, entrypoint: 'cli', timestamp: iso(ms), message: { role: 'user', content: text } });
const bashLine = (id, ms) => line({
  type: 'assistant', cwd: CWD, timestamp: iso(ms),
  message: { model: 'claude-opus-5-5', content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] },
});
const titleLine = (t) => line({ type: 'ai-title', aiTitle: t });
const customLine = (t) => line({ type: 'custom-title', customTitle: t });

const roots = [];
test.after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

function tempRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cdt-watcher-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, PROJECT));
  return root;
}

// A main transcript whose mtime is `ageMs` in the past.
function writeSession(root, body, ageMs) {
  const id = uuid();
  const file = path.join(root, PROJECT, `${id}.jsonl`);
  fs.writeFileSync(file, body);
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(file, t, t);
  return { id, file };
}

function makeWatcher(root, watcher = {}, extra = {}) {
  const config = { watcher: { lookbackHours: 12, sources: ['vscode', 'cli', 'sdk'], ...watcher } };
  const w = new Watcher({ config, classify, root, ...extra });
  const events = [];
  w.on('event', (ev) => events.push(ev));
  return { w, events };
}

test('an old transcript is listed as a dormant, finished session with its title, folder and mtime', async () => {
  const root = tempRoot();
  const old = Date.now() - 48 * HOUR;
  // Padding pushes the late custom title past the 256 KB head, so only the tail read finds it.
  const pad = line({ type: 'system', content: 'x'.repeat(300e3) });
  const { id, file } = writeSession(root, titleLine('Early title') + userLine('fix the\nlogin page', old) + bashLine('t1', old) + pad + customLine('Renamed late'), 48 * HOUR);
  const { w, events } = makeWatcher(root);
  w.scan();
  await w.idle();
  const sess = events.filter((e) => e.kind === 'session' && e.sessionId === id);
  assert.equal(sess.length, 1);
  const ev = sess[0];
  assert.equal(ev.dormant, true);
  assert.equal(ev.replay, true);
  assert.equal(ev.state, 'idle');
  assert.equal(ev.source, 'cli');
  assert.equal(ev.projectKey, PROJECT);
  assert.equal(ev.project, CWD);
  assert.equal(ev.title, 'Renamed late');
  assert.equal(ev.firstPrompt, 'fix the login page');
  assert.equal(Math.round(ev.ts), Math.round(fs.statSync(file).mtimeMs));
  assert.equal(events.some((e) => e.kind === 'agent'), false, 'no agent events: nothing was tailed');
  assert.equal(w.files.size, 0, 'dormant files are not polled');
  assert.ok(w.dormant.has(file));
  w.stop();
});

test('historyAll false keeps the old behaviour: old transcripts are skipped', async () => {
  const root = tempRoot();
  writeSession(root, userLine('hello', Date.now() - 48 * HOUR), 48 * HOUR);
  const { w, events } = makeWatcher(root, { historyAll: false });
  w.scan();
  await w.idle();
  assert.equal(events.length, 0);
  assert.equal(w.dormant.size, 0);
  w.stop();
});

test('a dormant transcript that changes is promoted to live', async () => {
  const root = tempRoot();
  const old = Date.now() - 48 * HOUR;
  const { id, file } = writeSession(root, userLine('hello', old), 48 * HOUR);
  const { w, events } = makeWatcher(root);
  w.scan();
  await w.idle();
  fs.appendFileSync(file, bashLine('t2', Date.now()));
  w.scan();
  assert.ok(w.files.has(file), 'promoted file is tailed');
  assert.equal(w.dormant.has(file), false);
  assert.ok(events.some((e) => e.kind === 'agent' && e.sessionId === id && e.tool === 'Bash'));
  w.stop();
});

test('opening a dormant session promotes it and its whole transcript is readable', async () => {
  const root = tempRoot();
  const old = Date.now() - 48 * HOUR;
  const { id, file } = writeSession(root, userLine('first prompt', old) + bashLine('t3', old), 48 * HOUR);
  const { w, events } = makeWatcher(root);
  w.scan();
  await w.idle();
  const v = w.transcript(PROJECT, id);
  assert.ok(!v.error);
  assert.ok(v.items.length > 0, 'transcript items read from offset 0');
  assert.ok(w.files.has(file));
  assert.ok(events.some((e) => e.kind === 'agent' && e.sessionId === id));
  // Shown in the activity pane, so it is not parked again while it stays in the view cache.
  w.scan();
  assert.ok(w.files.has(file));
  w.stop();
});

test('the history index is reused: a second watcher reads no heads, a corrupt index is tolerated', async () => {
  const root = tempRoot();
  const indexFile = path.join(root, 'userdata', 'history-index.json');
  const old = Date.now() - 48 * HOUR;
  writeSession(root, titleLine('Cached title') + userLine('a', old), 48 * HOUR);
  writeSession(root, titleLine('Another') + userLine('b', old), 72 * HOUR);

  const a = makeWatcher(root, {}, { indexFile });
  a.w.scan();
  await a.w.idle();
  assert.equal(a.w.stats.headReads, 2);
  a.w.stop(); // flushes the debounced write
  assert.ok(fs.existsSync(indexFile));
  assert.equal(fs.readdirSync(path.dirname(indexFile)).filter((f) => f.endsWith('.tmp')).length, 0);

  const b = makeWatcher(root, {}, { indexFile });
  b.w.scan();
  await b.w.idle();
  assert.equal(b.w.stats.headReads, 0);
  assert.equal(b.w.stats.cacheHits, 2);
  assert.deepEqual(b.events.map((e) => e.title).sort(), ['Another', 'Cached title']);
  b.w.stop();

  fs.writeFileSync(indexFile, '{ not json');
  const c = makeWatcher(root, {}, { indexFile });
  c.w.scan();
  await c.w.idle();
  assert.equal(c.w.stats.headReads, 2);
  assert.equal(c.events.length, 2);
  c.w.stop();
});

test('a changed file invalidates its index entry', async () => {
  const root = tempRoot();
  const indexFile = path.join(root, 'history-index.json');
  const { file } = writeSession(root, titleLine('Before') + userLine('a', Date.now() - 48 * HOUR), 48 * HOUR);
  const a = makeWatcher(root, {}, { indexFile });
  a.w.scan();
  await a.w.idle();
  a.w.stop();
  fs.appendFileSync(file, customLine('After'));
  const t = (Date.now() - 40 * HOUR) / 1000;
  fs.utimesSync(file, t, t);
  const b = makeWatcher(root, {}, { indexFile });
  b.w.scan();
  await b.w.idle();
  assert.equal(b.w.stats.headReads, 1);
  assert.equal(b.events[0].title, 'After');
  b.w.stop();
});

test('a live file gone quiet is parked as dormant and resumes from its offset when it grows', async () => {
  const root = tempRoot();
  const now = Date.now();
  const { id, file } = writeSession(root, userLine('hello', now) + bashLine('t4', now), 60e3);
  const { w, events } = makeWatcher(root);
  w.scan();
  assert.ok(w.files.has(file), 'recent file is live');
  const t = (now - 48 * HOUR) / 1000;
  fs.utimesSync(file, t, t);
  w.scan();
  assert.equal(w.files.has(file), false, 'pruned from poll()');
  assert.ok(w.dormant.get(file).live, 'parked with its read state');
  events.length = 0;
  fs.appendFileSync(file, bashLine('t5', Date.now()));
  w.scan(); // mtime moved: promoted back, the new line is read by the kicked poll
  assert.ok(w.files.has(file));
  await wait(80);
  const live = events.filter((e) => e.kind === 'agent' && e.sessionId === id);
  assert.ok(live.length > 0);
  assert.ok(live.every((e) => e.replay === false), 'lines added after parking are live, not replay');
  w.stop();
});

test('a cold start with many dormant transcripts is emitted in chunks without blocking', async () => {
  const root = tempRoot();
  const old = Date.now() - 48 * HOUR;
  for (let i = 0; i < 60; i++) writeSession(root, titleLine(`S${i}`) + userLine('p', old), 48 * HOUR + i * 1000);
  const { w, events } = makeWatcher(root);
  w.scan();
  assert.equal(events.length, 0, 'scan() itself only queues');
  await new Promise((r) => setImmediate(r));
  assert.ok(events.length > 0 && events.length < 60, `first tick emits a chunk (${events.length})`);
  await w.idle();
  assert.equal(events.length, 60);
  assert.equal(events[0].title, 'S0', 'newest first');
  w.stop();
});
