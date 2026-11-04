// Queued messages wait for the other run's real turn end, go out once and in order, and survive a restart.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SendQueue } = require('../main/send-queue');

const SETTLE = 2000;
const main = (state, o = {}) => ({ kind: 'agent', agentId: 'main', sessionId: 's1', state, ...o });
const msg = (prompt, o = {}) => ({ sessionId: 's1', cwd: 'C:\\repo', prompt, attachments: [], ...o });
// Lets the awaits inside flush() finish while setTimeout stays mocked.
const settled = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, { send, file } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = [];
  const dir = file ? path.dirname(file) : fs.mkdtempSync(path.join(os.tmpdir(), 'send-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const q = new SendQueue({
    file: file || path.join(dir, 'send-queue.json'),
    send: async (req) => { sent.push(req); return send ? send(req, sent.length) : { ok: true, chatId: 'c1' }; },
  });
  return { q, sent, file: q.file, tick: async (ms = SETTLE) => { t.mock.timers.tick(ms); await settled(); } };
}

test('a message does not send while the turn is open', async (t) => {
  const { q, sent, tick } = setup(t);
  q.onWatcherEvent(main('thinking'));
  q.add(msg('hi'));
  await tick(60000);
  for (const state of ['thinking', 'running', 'error', 'needs-you']) {
    q.onWatcherEvent(main(state));
    await tick(60000);
  }
  assert.equal(sent.length, 0);
  assert.equal(q.list().length, 1);
});

test('a turn end with background tasks still running is not the end', async (t) => {
  const { q, sent, tick } = setup(t);
  q.onWatcherEvent(main('thinking'));
  q.add(msg('hi'));
  q.onWatcherEvent(main('done', { pending: 2 }));
  await tick(60000);
  assert.equal(sent.length, 0);
  q.onWatcherEvent(main('done', { pending: 0 }));
  await tick();
  assert.equal(sent.length, 1);
});

test('an interrupt keeps the background count of the turn end before it', async (t) => {
  const { q, sent, tick } = setup(t);
  q.onWatcherEvent(main('done', { pending: 1 }));
  q.add(msg('hi'));
  q.onWatcherEvent(main('done', { detail: 'Interrupted' }));
  await tick(60000);
  assert.equal(sent.length, 0);
});

test('it sends once, after the settle delay', async (t) => {
  const { q, sent, tick } = setup(t);
  q.onWatcherEvent(main('thinking'));
  q.add(msg('hi', { model: 'm', effort: 'high', mode: 'plan', ultracode: true }));
  q.onWatcherEvent(main('done', { pending: 0 }));
  await tick(SETTLE - 1);
  assert.equal(sent.length, 0);
  await tick(1);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { sessionId: 's1', cwd: 'C:\\repo', prompt: 'hi', attachments: [], model: 'm', effort: 'high', mode: 'plan', ultracode: true });
  assert.deepEqual(q.list(), []);
  q.onWatcherEvent(main('done', { pending: 0 }));
  await tick(60000);
  assert.equal(sent.length, 1, 'a later turn end has nothing left to send');
});

test('a newer event inside the settle delay cancels the send', async (t) => {
  const { q, sent, tick } = setup(t);
  q.onWatcherEvent(main('thinking'));
  q.add(msg('hi'));
  q.onWatcherEvent(main('done', { pending: 0 }));
  await tick(SETTLE - 1);
  q.onWatcherEvent(main('thinking'));
  await tick(60000);
  assert.equal(sent.length, 0);
});

test('a message queued after the turn ended sends after the settle delay', async (t) => {
  const { q, sent, tick } = setup(t);
  q.onWatcherEvent(main('done', { pending: 0 }));
  q.add(msg('hi'));
  await tick();
  assert.equal(sent.length, 1);
});

test('a session with no known turn waits', async (t) => {
  const { q, sent, tick } = setup(t);
  q.add(msg('hi'));
  await tick(60000);
  assert.equal(sent.length, 0);
});

test('other sessions and subagents do not release a message', async (t) => {
  const { q, sent, tick } = setup(t);
  q.onWatcherEvent(main('thinking'));
  q.add(msg('hi'));
  q.onWatcherEvent(main('done', { pending: 0, sessionId: 's2' }));
  q.onWatcherEvent(main('done', { pending: 0, agentId: 'a1' }));
  await tick(60000);
  assert.equal(sent.length, 0);
});

test('several messages go in order: the first opens the chat, the rest follow it', async (t) => {
  const { q, sent, tick } = setup(t);
  q.onWatcherEvent(main('thinking'));
  q.add(msg('one'));
  q.add(msg('two', { attachments: [{ path: 'C:\\a.png', name: 'a.png', type: 'image/png', size: 1 }] }));
  q.add(msg('other', { sessionId: 's2' }));
  q.onWatcherEvent(main('done', { pending: 0 }));
  await tick();
  assert.deepEqual(sent.map((r) => [r.prompt, r.chatId]), [['one', undefined], ['two', 'c1']]);
  assert.equal(sent[1].attachments[0].name, 'a.png');
  assert.deepEqual(q.list().map((x) => x.prompt), ['other']);
});

test('cancel removes a message, and a cancelled one never sends', async (t) => {
  const { q, sent, tick } = setup(t);
  q.onWatcherEvent(main('thinking'));
  const { id } = q.add(msg('hi'));
  assert.deepEqual(q.cancel(id), { ok: true });
  assert.equal(q.cancel(id).ok, false);
  q.onWatcherEvent(main('done', { pending: 0 }));
  await tick();
  assert.equal(sent.length, 0);
});

test('send now goes with the turn still open', async (t) => {
  const { q, sent } = setup(t);
  q.onWatcherEvent(main('thinking'));
  q.add(msg('hi'));
  assert.deepEqual(await q.sendNow('s1'), { ok: true });
  assert.equal(sent.length, 1);
  assert.deepEqual(q.list(), []);
  assert.equal((await q.sendNow('s1')).ok, false);
});

test('a failed send keeps the message and its error, holds the rest, and only send now retries', async (t) => {
  let fail = true;
  const { q, sent, tick } = setup(t, { send: () => (fail ? { ok: false, error: 'Folder not found' } : { ok: true, chatId: 'c1' }) });
  q.onWatcherEvent(main('thinking'));
  q.add(msg('one'));
  q.add(msg('two'));
  q.onWatcherEvent(main('done', { pending: 0 }));
  await tick();
  assert.equal(sent.length, 1, 'the second message does not overtake the first');
  assert.deepEqual(q.list().map((x) => [x.prompt, x.error]), [['one', 'Folder not found'], ['two', undefined]]);
  q.onWatcherEvent(main('thinking'));
  q.onWatcherEvent(main('done', { pending: 0 }));
  await tick(60000);
  assert.equal(sent.length, 1, 'no automatic retry');
  fail = false;
  assert.deepEqual(await q.sendNow('s1'), { ok: true });
  assert.deepEqual(sent.slice(1).map((r) => r.prompt), ['one', 'two']);
  assert.deepEqual(q.list(), []);
});

test('a send that throws counts as failed', async (t) => {
  const { q } = setup(t, { send: () => { throw new Error('boom'); } });
  q.add(msg('hi'));
  assert.deepEqual(await q.sendNow('s1'), { ok: false, error: 'boom' });
  assert.equal(q.list()[0].error, 'boom');
});

test('cancelling a failed message releases the ones behind it', async (t) => {
  const { q, sent, tick } = setup(t, { send: (r) => (r.prompt === 'one' ? { ok: false, error: 'x' } : { ok: true, chatId: 'c1' }) });
  q.onWatcherEvent(main('done', { pending: 0 }));
  const { id } = q.add(msg('one'));
  q.add(msg('two'));
  await tick();
  q.cancel(id);
  await tick();
  assert.deepEqual(sent.map((r) => r.prompt), ['one', 'two']);
});

test('a message being sent cannot be cancelled, and one queued meanwhile follows it', async (t) => {
  let release;
  const { q, sent } = setup(t, { send: () => new Promise((resolve) => { release = () => resolve({ ok: true, chatId: 'c1' }); }) });
  const { id } = q.add(msg('one'));
  const now = q.sendNow('s1');
  await settled();
  assert.equal(q.cancel(id).ok, false);
  q.add(msg('two'));
  release();
  await settled();
  release();
  await now;
  assert.deepEqual(sent.map((r) => [r.prompt, r.chatId]), [['one', undefined], ['two', 'c1']]);
});

test('a restart reloads the messages, and a replayed turn end sends them', async (t) => {
  const first = setup(t);
  first.q.onWatcherEvent(main('thinking'));
  first.q.add(msg('hi'));
  first.q.stop();
  t.mock.timers.reset();
  const again = setup(t, { file: first.file });
  assert.deepEqual(again.q.list().map((x) => x.prompt), ['hi']);
  // The replayed tail: an earlier turn end followed by more lines must not fire.
  again.q.onWatcherEvent(main('done', { pending: 0, replay: true }));
  again.q.onWatcherEvent(main('thinking', { replay: true }));
  await again.tick(60000);
  assert.equal(again.sent.length, 0);
  again.q.onWatcherEvent(main('done', { pending: 0, replay: true }));
  await again.tick();
  assert.equal(again.sent.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(first.file, 'utf8')).length, 0, 'the sent message left the disk');
});

test('a corrupt or foreign file loads as empty', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'send-queue.json');
  const load = () => new SendQueue({ file, send: async () => ({ ok: true }) }).list();
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(load(), []);
  fs.writeFileSync(file, '{"a":1}');
  assert.deepEqual(load(), []);
  fs.writeFileSync(file, JSON.stringify([{ id: 'x' }, null, { id: 'y', sessionId: 's', cwd: 'C:\\r', prompt: 'p', attachments: [], sending: true }]));
  assert.deepEqual(load(), [{ id: 'y', sessionId: 's', cwd: 'C:\\r', prompt: 'p', attachments: [] }]);
});

test('add refuses a message with nowhere to go or nothing in it', (t) => {
  const { q } = setup(t);
  assert.equal(q.add({ cwd: 'C:\\r', prompt: 'x' }).ok, false);
  assert.equal(q.add({ sessionId: 's1', prompt: 'x' }).ok, false);
  assert.equal(q.add({ sessionId: 's1', cwd: 'C:\\r', prompt: '  ' }).ok, false);
  assert.equal(q.add({ sessionId: 's1', cwd: 'C:\\r', prompt: '', attachments: [{ path: 'a' }] }).ok, true);
});

test('every change tells the page', (t) => {
  const { q } = setup(t);
  const seen = [];
  q.on('changed', (list) => seen.push(list.length));
  const { id } = q.add(msg('hi'));
  q.cancel(id);
  assert.deepEqual(seen, [1, 0]);
});
