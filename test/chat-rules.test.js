// Chat rules (renderer/lib/chat-rules.js): modes and effort, the live chat a target sends through, item
// signatures, streamed replies, attachment labels.
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../renderer/lib/chat-rules');
const GitRules = require('../renderer/lib/git-rules');

test('modes: Shift+Tab steps in menu order and wraps; a new chat starts in Auto', () => {
  assert.deepEqual(R.MODES.map((m) => m.id), R.CYCLE);
  assert.equal(R.nextMode('default'), 'acceptEdits');
  assert.equal(R.nextMode('bypassPermissions'), 'default');
  assert.equal(R.nextMode('something-else'), 'default');
  assert.equal(R.modeLabel('plan'), 'Plan');
  assert.equal(R.modeLabel('nope'), 'Manual');
  assert.equal(R.NEW_CHAT_MODE, 'default');
  assert.equal(R.effortName('xhigh'), 'Extra high');
  assert.equal(R.effortName('turbo'), 'Turbo');
  assert.equal(R.capital(''), '');
});

test('plan answers start the chat in a known mode', () => {
  assert.deepEqual(R.PLAN_MODES, { 'plan-edits': 'acceptEdits', 'plan-ask': 'default', 'plan-bypass': 'bypassPermissions' });
  for (const m of Object.values(R.PLAN_MODES)) assert.ok(R.CYCLE.includes(m), m);
});

test('liveChat: the selected session\'s chat, or the chat of a session being started', () => {
  const chats = new Map([['c1', { chatId: 'c1', sessionId: 's1' }], ['c2', { chatId: 'c2', sessionId: null }]]);
  assert.equal(R.liveChat(chats, null, null), null);
  assert.equal(R.liveChat(chats, null, { sessionId: 's1' }).chatId, 'c1');
  assert.equal(R.liveChat(chats, null, { sessionId: 's9' }), null);
  assert.equal(R.liveChat(chats, 'c2', { sessionId: null }).chatId, 'c2');
  assert.equal(R.liveChat(chats, null, { sessionId: null }), null);
});

test('itemSig: changes when an item would draw differently, and only then', () => {
  const tool = { role: 'tool', id: 't1', done: false, error: false, result: '' };
  const a = R.itemSig(tool);
  assert.equal(R.itemSig({ ...tool }), a);
  assert.notEqual(R.itemSig({ ...tool, done: true }), a);
  assert.notEqual(R.itemSig({ ...tool, children: [{ role: 'assistant', text: 'hi' }] }), a);
  const kidA = R.itemSig({ ...tool, children: [{ role: 'assistant', text: 'hi' }] });
  assert.notEqual(R.itemSig({ ...tool, children: [{ role: 'assistant', text: 'hi there' }] }), kidA, 'a growing subagent reply');
  const th = { role: 'thinking', ts: 5, text: 'x' };
  assert.notEqual(R.itemSig(th, { ts: 9 }), R.itemSig(th), 'thinking shows how long it took');
  assert.equal(R.itemSig({ role: 'assistant', ts: 1, text: 'abc' }), 'assistant|1|3|abc');
});

test('streams: deltas grow blocks, the end marks the message, the transcript\'s copy replaces it', () => {
  const st = new Map();
  assert.equal(R.applyStream(st, { type: 'delta', kind: 'text' }, 0), null, 'no session');
  assert.equal(R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'tool_use', messageId: 'm' }, 0), null);
  assert.equal(st.size, 0);
  assert.equal(R.applyStream(st, { sessionId: 's', type: 'stream-start', messageId: 'm' }, 0), 'start');
  R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'text', messageId: 'm', index: 0, text: 'Hel' }, 0);
  R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'text', messageId: 'm', index: 0, text: 'lo' }, 0);
  R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'thinking', messageId: 'm', index: 1, text: 'hmm' }, 0);
  const m = st.get('s')[0];
  assert.equal(m.blocks.get(0).text, 'Hello');
  assert.equal(R.applyStream(st, { sessionId: 's', type: 'stop', messageId: 'm' }, 1000), 'end');
  assert.equal(m.final, true);
  assert.equal(m.at, 1000);
  R.applyStream(st, { sessionId: 's', type: 'stop', messageId: 'm' }, 2000);
  assert.equal(m.at, 1000, 'the first end counts');

  R.pruneStream(st, 's', [{ role: 'assistant', text: ' Hello ' }], 1500);
  assert.equal(m.blocks.has(0), false, 'the transcript has the text block');
  assert.ok(st.has('s'), 'the thinking block is not in the transcript yet');
  R.pruneStream(st, 's', [{ role: 'thinking', text: 'hmm, then more' }], 1500);
  assert.equal(st.has('s'), false, 'a finished message with nothing left goes');

  R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'text', messageId: 'n', index: 0, text: 'never in transcript' }, 0);
  R.applyStream(st, { sessionId: 's', type: 'stop', messageId: 'n' }, 1000);
  R.pruneStream(st, 's', [], 10000);
  assert.ok(st.has('s'), 'kept for 15 s after it finished');
  R.pruneStream(st, 's', [], 16001);
  assert.equal(st.has('s'), false);
  R.pruneStream(st, 'unknown', [], 0);
});

test('streams: an interrupted message with no end is finished by endStreams and then goes', () => {
  const st = new Map();
  R.applyStream(st, { type: 'stream-start', sessionId: 's', messageId: 'm1' }, 0);
  R.applyStream(st, { type: 'delta', sessionId: 's', messageId: 'm1', index: 0, kind: 'text', text: 'half a rep' }, 0);
  // No stream-end: without endStreams the bubble would stay forever, whatever the time.
  R.pruneStream(st, 's', [], 1e9);
  assert.equal(st.get('s').length, 1);
  assert.equal(R.endStreams(st, 's', 1000), 1);
  assert.equal(R.endStreams(st, 's', 2000), 0, 'already finished');
  R.pruneStream(st, 's', [], 1000 + 15001);
  assert.equal(st.has('s'), false);
  assert.equal(R.endStreams(st, 'unknown', 0), 0);
});

test('attachments: sizes, icons, a type from the file name', () => {
  assert.equal(R.MAX_FILES, 20);
  assert.equal(R.fmtBytes(0), '0 B');
  assert.equal(R.fmtBytes(1536), '1.5 KB');
  assert.equal(R.fmtBytes, GitRules.bytes, 'chat and the GitHub tab show sizes with one rule');
  assert.equal(R.fmtBytes(3 * 1048576), '3.0 MB');
  assert.equal(R.attIcon('image/png'), '🖼');
  assert.equal(R.attIcon('application/pdf'), '📄');
  assert.equal(R.attIcon('text/plain'), '📎');
  assert.equal(R.typeFromName('C:\\shots\\a.JPEG'), 'image/x');
  assert.equal(R.typeFromName('clip.mkv'), 'video/x');
  assert.equal(R.typeFromName('doc.pdf'), 'application/pdf');
  assert.equal(R.typeFromName('notes.txt'), '');
  assert.equal(R.typeFromName('C:\\shots\\a.avif'), 'image/x');
  assert.equal(R.typeFromName('voice.m4a'), 'audio/x');
  assert.equal(R.typeFromName('C:\\a.b\\README'), '');
});

test('slashToken: the / menu opens on a /word at the caret, at the start or mid-message', () => {
  assert.deepEqual(R.slashToken('/', 1), { start: 0, end: 1, query: '', atStart: true });
  assert.deepEqual(R.slashToken('/cav', 4), { start: 0, end: 4, query: 'cav', atStart: true });
  assert.deepEqual(R.slashToken('  /x', 4), { start: 2, end: 4, query: 'x', atStart: true });
  assert.deepEqual(R.slashToken('fix this /cav', 13), { start: 9, end: 13, query: 'cav', atStart: false });
  assert.deepEqual(R.slashToken('line one\n/sk', 12), { start: 9, end: 12, query: 'sk', atStart: false });
  assert.deepEqual(R.slashToken('fix /cav more', 8), { start: 4, end: 8, query: 'cav', atStart: false });
  assert.equal(R.slashToken('fix /cav more', 13), null);
  assert.equal(R.slashToken('/cav done', 9), null);
  assert.equal(R.slashToken('see src/foo', 11), null);
  assert.equal(R.slashToken('a/b', 3), null);
  assert.equal(R.slashToken('', 0), null);
  assert.deepEqual(R.slashToken('hi /'), { start: 3, end: 4, query: '', atStart: false });
});

test('engine: a session keeps its own engine; a new chat uses the picker, else Main engine', () => {
  assert.equal(R.engineFor({ s: { source: 'codex' } }, 'claude', 'claude'), 'codex');
  assert.equal(R.engineFor({ s: { source: 'vscode' } }, 'codex', 'codex'), 'claude');
  assert.equal(R.engineFor({ s: { source: 'cli' } }, null, 'codex'), 'claude');
  assert.equal(R.engineFor({ sessionId: null }, null, 'codex'), 'codex');
  assert.equal(R.engineFor({ sessionId: null }, 'claude', 'codex'), 'claude');
  assert.equal(R.engineFor({ sessionId: null }, undefined, 'nonsense'), 'claude');
  assert.equal(R.engineFor(null, null, undefined), 'claude');
});

test('engine: a choice that is not ready gives way to the ready one', () => {
  const onlyCodex = { claude: false, codex: true };
  assert.equal(R.engineFor({ sessionId: null }, null, 'claude', onlyCodex), 'codex');
  assert.equal(R.engineFor({ sessionId: null }, 'claude', 'claude', onlyCodex), 'codex');
  assert.equal(R.engineFor({ sessionId: null }, null, 'codex', { claude: true, codex: false }), 'claude');
  assert.equal(R.engineFor({ sessionId: null }, null, 'codex', { claude: false, codex: false }), 'codex');
  assert.equal(R.engineFor({ sessionId: null }, null, 'codex', { claude: true, codex: true }), 'codex');
  assert.equal(R.engineFor({ s: { source: 'cli' } }, null, 'codex', onlyCodex), 'claude');
});
