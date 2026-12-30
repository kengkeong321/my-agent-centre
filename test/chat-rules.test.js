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

test('background tasks: a row each until they end or go quiet, and their own calls draw as running', () => {
  const agent = { id: 'a1', call: 'c1', tool: 'Agent', type: 'bantu-qa', desc: 'Analyze', agent: true, ts: 1000, last: 5000, items: [{ role: 'tool', id: 's1' }] };
  const cmd = { id: 'b1', call: 'c2', tool: 'Bash', type: 'Bash', desc: 'Start the server', agent: false, ts: 1000, last: 1000, items: [] };
  const limits = { agentMs: 100, taskMs: 10000 };
  const ids = (now) => R.runningTasks([agent, cmd], now, limits).map((t) => t.id);
  assert.deepEqual(ids(5100), ['a1', 'b1']);
  assert.deepEqual(ids(5101), ['b1'], 'an agent quiet since its newest step');
  assert.deepEqual(ids(11001), [], 'a command since its start');
  assert.deepEqual(R.runningTasks(undefined, 0, limits), [], 'a Codex transcript has no list');
  assert.deepEqual([5000, 5101, 11001].map((now) => R.runningChange([agent, cmd], now, limits)), [5101, 11001, Infinity], 'when the next one goes');
  assert.equal(R.runningChange(undefined, 0, limits), Infinity);

  assert.equal(R.markRunning, undefined, 'the task\'s own call up the chat is not marked running');

  const row = R.taskItem(agent);
  assert.deepEqual([row.id, row.tool, row.desc, row.bg, row.agent, row.ts, row.last, row.children.length], ['bg:a1', 'bantu-qa', 'Analyze', true, true, agent.ts, 5000, 1]);
  assert.deepEqual([R.taskItem(cmd).tool, R.taskItem(cmd).agent], ['Bash', false]);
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

test('streams: a tool block shows from its start until the transcript has its tool_use id', () => {
  const st = new Map();
  R.applyStream(st, { sessionId: 's', type: 'stream-start', messageId: 'm' }, 0);
  R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'thinking', messageId: 'm', index: 0, text: '' }, 100);
  R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'tool', messageId: 'm', index: 1, text: '', toolName: 'Write', toolId: 'toolu_1' }, 900);
  const m = st.get('s')[0];
  const tool = m.blocks.get(1);
  assert.deepEqual({ ...tool }, { kind: 'tool', text: '', at: 900, end: null, toolName: 'Write', toolId: 'toolu_1' });
  assert.equal(m.blocks.get(0).end, 900, 'the tool start stops the thinking block');
  assert.deepEqual(R.streamBlocks(st, 's').map((x) => x.k), ['m|1'], 'the stopped empty thinking block is not drawn');
  R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'thinking', messageId: 'q', index: 0, text: '' }, 950);
  assert.deepEqual(R.streamBlocks(st, 's').map((x) => x.k), ['m|1', 'q|0'], 'a running empty thinking block is drawn');
  st.get('s').pop();

  R.pruneStream(st, 's', [], 1000);
  assert.equal(m.blocks.has(0), false, 'an empty thinking block goes once the next block started');
  assert.ok(m.blocks.has(1), 'the tool block waits for the transcript');
  R.applyStream(st, { sessionId: 's', type: 'stream-end', messageId: 'm' }, 2000);
  assert.equal(tool.end, 2000);
  R.pruneStream(st, 's', [{ role: 'tool', id: 'toolu_other', done: false }], 2100);
  assert.ok(m.blocks.has(1), 'another tool id does not match');
  R.pruneStream(st, 's', [{ role: 'tool', id: 'toolu_1', done: false }], 2200);
  assert.equal(st.has('s'), false, 'the transcript row replaced it');

  // A subagent's call is matched in the Agent row's children; an empty thinking block in an open message stays.
  R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'thinking', messageId: 'n', index: 0, text: '' }, 0);
  R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'tool', messageId: 'n', index: 1, toolName: 'Bash', toolId: 'kid' }, 10);
  R.pruneStream(st, 's', [{ role: 'tool', id: 'a', children: [{ role: 'tool', id: 'kid' }] }], 20);
  assert.equal(st.get('s')[0].blocks.has(1), false);
  R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'thinking', messageId: 'o', index: 0, text: '' }, 30);
  R.pruneStream(st, 's', [], 40);
  assert.ok(st.get('s').find((x) => x.id === 'o').blocks.has(0), 'still thinking: no next block, no end');
  R.endStreams(st, 's', 50);
  assert.equal(st.get('s').find((x) => x.id === 'o').blocks.get(0).end, 50, 'endStreams stops its blocks');
  R.pruneStream(st, 's', [], 60);
  assert.equal(st.has('s'), false);
});

test('streams: a tool row gets its finished input, and one never finished goes when the turn ends', () => {
  const st = new Map();
  const tool = (index, toolId) => R.applyStream(st, { sessionId: 's', type: 'delta', kind: 'tool', messageId: 'm', index, text: '', toolName: 'Bash', toolId }, 0);
  tool(0, 'a');
  tool(1, 'b');
  assert.equal(R.applyStream(st, { sessionId: 's', type: 'tool-input', toolId: 'a', text: 'npm test' }, 5), 'delta');
  assert.equal(R.applyStream(st, { sessionId: 's', type: 'tool-input', toolId: 'gone', text: 'x' }, 5), null);
  const m = st.get('s')[0];
  assert.deepEqual([m.final, m.blocks.get(0).text, m.blocks.get(1).text], [false, 'npm test', '']);
  // The message is already marked finished by its first finished block when the user presses Stop.
  R.applyStream(st, { sessionId: 's', type: 'assistant', messageId: 'm' }, 6);
  assert.equal(R.endStreams(st, 's', 10), 1);
  assert.deepEqual(R.streamBlocks(st, 's').map((x) => x.k), ['m|0'], 'the half-written call never ran');
  assert.equal(R.endStreams(st, 's', 11), 0);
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

test('engine switch: an engine switched off is never ready, so new chats and the meter leave it out', () => {
  const on = { enabled: true, installed: true, signedIn: true, supported: true };
  const off = { enabled: false, installed: false, signedIn: false, available: false, busy: false };
  assert.equal(R.engineReady(on, 'codex'), true);
  assert.equal(R.engineReady({ ...on, enabled: undefined }, 'claude'), true, 'a status without the field counts as on');
  assert.equal(R.engineReady(off, 'codex'), false);
  assert.equal(R.engineReady({ ...on, enabled: false }, 'claude'), false);
  assert.equal(R.engineReady({ ...on, supported: false }, 'codex'), false);
  const ready = { claude: R.engineReady(on, 'claude'), codex: R.engineReady(off, 'codex') };
  // Codex off: a new chat goes to Claude even with Codex as Main or picked; an old Codex session stays Codex.
  assert.equal(R.engineFor({ sessionId: null }, 'codex', 'codex', ready), 'claude');
  assert.equal(R.engineFor({ s: { source: 'codex' } }, null, 'claude', ready), 'codex');
  const codexRows = [{ key: 'codex:primary', label: 'Month', pct: 100 }];
  const claude = { ok: true, loading: false, rows: [{ key: 'seven_day', label: 'Week', pct: 42 }] };
  assert.deepEqual(R.meterRows(claude, codexRows, ready).rows.map((r) => r.label), ['Week']);
  // Claude off: its rows go, Codex's stay.
  const flipped = { claude: R.engineReady({ ...on, enabled: false }, 'claude'), codex: true };
  assert.deepEqual(R.meterRows(claude, codexRows, flipped).rows.map((r) => r.label), ['Codex Month']);
  assert.equal(R.engineFor({ s: { source: 'vscode' } }, null, 'codex', flipped), 'claude');
});

test('usage meter: each engine shows only while signed in; neither signed in hides the meter', () => {
  const claude = { ok: true, loading: false, rows: [{ key: 'seven_day', label: 'Week', pct: 42 }, { key: 'model:Fable', label: 'Fable', pct: 0 }] };
  const codex = [{ key: 'codex:codex:primary', label: 'Month', pct: 100 }];
  const labels = (m) => m.rows.map((r) => r.label);
  assert.deepEqual(labels(R.meterRows(claude, codex, { claude: true, codex: true })), ['Week', 'Fable', 'Codex Month']);
  const codexOnly = R.meterRows({ ok: false, loading: false, rows: [], error: 'Not logged in' }, codex, { claude: false, codex: true });
  assert.deepEqual([labels(codexOnly), codexOnly.placeholder, codexOnly.stale], [['Codex Month'], null, false]);
  assert.deepEqual(labels(R.meterRows(claude, codex, { claude: true, codex: false })), ['Week', 'Fable']);
  assert.equal(R.meterRows(claude, codex, { claude: false, codex: false }).hidden, true);
  assert.equal(R.meterRows(claude, codex, null).hidden, true);
  assert.equal(R.meterRows({ loading: false, rows: [], error: 'x' }, [], { claude: false, codex: true }).hidden, true);
  // The input rows keep their own labels.
  assert.equal(codex[0].label, 'Month');
});

test('usage meter: signed-in Claude with no rows yet shows a placeholder; Plus Codex windows keep their order', () => {
  const loading = R.meterRows({ loading: true, rows: [] }, [], { claude: true, codex: false });
  assert.deepEqual([loading.hidden, loading.placeholder], [false, 'Usage …']);
  const failed = R.meterRows({ loading: false, rows: [], error: 'boom' }, [], { claude: true, codex: true });
  assert.deepEqual([failed.hidden, failed.placeholder, failed.stale], [false, 'Usage unavailable', true]);
  assert.equal(R.meterRows({ available: false, rows: [] }, [], { claude: true, codex: false }).hidden, true);
  const plus = [{ label: '5H', pct: 12.5 }, { label: 'Week', pct: 30 }, { label: 'Month', pct: 5 }];
  assert.deepEqual(R.meterRows(null, plus, { claude: false, codex: true }).rows.map((r) => r.label), ['Codex 5H', 'Codex Week', 'Codex Month']);
});

test('liveChat: a starting chat\'s tab finds its chat by chatId, never the shared new-chat slot', () => {
  const chats = new Map([['c1', { chatId: 'c1', sessionId: null }], ['c2', { chatId: 'c2', sessionId: null }]]);
  assert.equal(R.liveChat(chats, 'c2', { sessionId: null, chatId: 'c1' }).chatId, 'c1');
  assert.equal(R.liveChat(chats, null, { sessionId: null, chatId: 'gone' }), null);
});

test('pending prompts: shown until the transcript has them, one new item each, older same words never count', () => {
  const st = new Map();
  const old = [{ role: 'user', text: 'yes', ts: 100 }, { role: 'assistant', text: 'ok', ts: 110 }];
  R.addPending(st, 's', 'yes', old, 1000);
  R.addPending(st, 's', 'yes', old, 1001);
  assert.deepEqual(R.pendingFor(st, 's').map((p) => [p.text, p.waiting]), [['yes', true], ['yes', true]]);
  // The earlier "yes" is still there: nothing goes.
  assert.equal(R.prunePending(st, 's', old, 1100), 0);
  // One new "yes" takes the first entry only.
  const one = [...old, { role: 'user', text: 'yes', ts: 1000 }];
  assert.equal(R.prunePending(st, 's', one, 1200), 1);
  assert.equal(R.pendingFor(st, 's').length, 1);
  // Codex steers into the running turn, so both new items carry the turn's start: still two items, two entries.
  const two = [...one, { role: 'user', text: 'yes', ts: 1000 }];
  assert.equal(R.prunePending(st, 's', two, 1300), 1);
  assert.equal(st.has('s'), false);
  assert.deepEqual(R.pendingFor(st, 's'), []);
  assert.equal(R.prunePending(st, 'none', [], 0), 0);
});

test('pending prompts: the attached-files list and spacing do not matter; a slash command is not a prompt', () => {
  const st = new Map();
  R.addPending(st, 's', 'look at this\n\nAttached files:\n- C:\a.png', [], 0);
  R.addPending(st, 's', 'run it', [], 0);
  assert.equal(R.prunePending(st, 's', [{ role: 'user', text: 'run  it', ts: 5, command: true }], 10), 0);
  assert.equal(R.prunePending(st, 's', [{ role: 'user', text: 'look at this\n\nAttached files:\n- C:\a.png (image/png, 2 KB)', ts: 5 }], 10), 1);
  assert.deepEqual(R.pendingFor(st, 's').map((p) => p.text), ['run it']);
  assert.equal(R.prunePending(st, 's', [{ role: 'user', text: ' run\nit ', ts: 6 }], 20), 1);
});

test('pending prompts: several that the CLI joins into one user item after a Stop go together', () => {
  const st = new Map();
  const add = (text, items = []) => R.addPending(st, 's', text, items, 0);
  add('stop');
  add('continue tmr');
  assert.equal(R.prunePending(st, 's', [{ role: 'user', text: 'stop now\ncontinue tmr', ts: 1 }], 10), 0, 'other words');
  assert.equal(R.prunePending(st, 's', [{ role: 'user', text: 'stop\ncontinue tmr', ts: 2 }], 10), 2);
  assert.equal(st.has('s'), false);

  // Each part can have its own files; a later prompt stays.
  add('look\n\nAttached files:\n- C:\\a.png');
  add('and this');
  add('later');
  assert.equal(R.prunePending(st, 's', [{ role: 'user', text: 'look\n\nAttached files:\n- C:\\a.png (image/png, 2 KB)\nand this', ts: 3 }], 10), 2);
  assert.deepEqual(R.pendingFor(st, 's').map((p) => p.text), ['later']);
  st.delete('s');

  // An older joined item never stands in for the same prompts sent again.
  const old = [{ role: 'user', text: 'a\nb', ts: 4 }];
  add('a', old);
  add('b', old);
  assert.equal(R.prunePending(st, 's', old, 10), 0);
  assert.equal(R.prunePending(st, 's', [...old, { role: 'user', text: 'a\nb', ts: 5 }], 10), 2);
});

test('pending prompts: a turn that ends without taking one drops the waiting mark, then it goes 15 s later', () => {
  const st = new Map();
  R.addPending(st, 's', 'second', [], 0);
  R.idlePending(st, 's', 1000);
  assert.deepEqual(R.pendingFor(st, 's').map((p) => p.waiting), [false]);
  assert.equal(R.prunePending(st, 's', [], 15000), 0);
  assert.equal(R.prunePending(st, 's', [], 16001), 1);
  // The next turn takes it in before then: it goes as soon as the transcript has it.
  R.addPending(st, 's', 'third', [], 20000);
  R.idlePending(st, 's', 21000);
  assert.equal(R.prunePending(st, 's', [{ role: 'user', text: 'third', ts: 21500 }], 22000), 1);
});

test('held prompts: kept per chat in order, sent one per turn end', () => {
  const q = R.holdState();
  const a = R.holdAdd(q, { chatId: 'c1', sessionId: 's1', req: { prompt: 'one' }, text: 'one' }, 1);
  const b = R.holdAdd(q, { chatId: 'c1', sessionId: 's1', req: { prompt: 'two' }, text: 'two' }, 2);
  R.holdAdd(q, { chatId: 'c2', sessionId: 's2', text: 'other' }, 3);
  assert.deepEqual(R.holdFor(q, 'c1', null).map((it) => it.text), ['one', 'two']);
  assert.deepEqual(R.holdFor(q, null, 's2').map((it) => it.text), ['other']);
  assert.equal(R.holdOnEnd(q, 'c1', {}), 'send');
  assert.equal(R.holdNext(q, 'c1'), a);
  q.sending.add('c1');
  assert.equal(R.holdNext(q, 'c1'), null, 'one send at a time');
  assert.equal(R.holdOnEnd(q, 'c1', {}), null);
  q.sending.delete('c1');
  assert.equal(R.holdTake(q, a.id), a);
  assert.equal(R.holdNext(q, 'c1'), b);
  assert.equal(R.holdTake(q, 'nope'), null);
  assert.equal(R.holdOnEnd(q, 'c9', {}), null, 'nothing held');
});

test('held prompts: stop, error, close and a failed send pause the queue and keep every prompt', () => {
  for (const end of [{ aborted: true }, { error: 'boom' }, { closed: true }]) {
    const q = R.holdState();
    R.holdAdd(q, { chatId: 'c1', text: 'x' }, 1);
    assert.equal(R.holdOnEnd(q, 'c1', end), 'pause');
    assert.equal(R.holdNext(q, 'c1'), null);
    assert.equal(R.holdOnEnd(q, 'c1', {}), null, 'a later normal end keeps it paused');
    assert.equal(R.holdFor(q, 'c1').length, 1);
  }
  const q = R.holdState();
  const a = R.holdAdd(q, { chatId: 'c1', text: 'a' }, 1);
  R.holdAdd(q, { chatId: 'c1', text: 'b' }, 2);
  const took = R.holdTake(q, a.id);
  R.holdRestore(q, took, 'Could not send.');
  assert.deepEqual(R.holdFor(q, 'c1').map((it) => [it.text, it.error]), [['a', 'Could not send.'], ['b', null]]);
  assert.ok(q.paused.has('c1'));
});

test('held prompts: the pause goes with the last prompt; session ids and a new process carry over', () => {
  const q = R.holdState();
  const a = R.holdAdd(q, { chatId: 'c1', text: 'a' }, 1);
  q.paused.add('c1');
  R.holdTake(q, a.id);
  assert.ok(!q.paused.has('c1'));
  R.holdAdd(q, { chatId: 'c1', text: 'b' }, 2);
  R.holdAdd(q, { chatId: 'c1', text: 'c' }, 3);
  R.holdRekey(q, 'c1', 's1');
  assert.deepEqual(R.holdFor(q, null, 's1').map((it) => it.text), ['b', 'c']);
  q.paused.add('c1');
  R.holdMove(q, 'c1', 's1', 'c2');
  assert.deepEqual(R.holdFor(q, 'c2').map((it) => it.text), ['b', 'c']);
  assert.ok(q.paused.has('c2') && !q.paused.has('c1'));
});

test('sent prompts: a quiet entry is drawn without the waiting mark', () => {
  const st = new Map();
  R.addPending(st, 's', 'loud', [], 0);
  R.addPending(st, 's', 'quiet', [], 0, true);
  assert.deepEqual(R.pendingFor(st, 's').map((p) => p.waiting), [true, false]);
});

test('pending prompts: editable only while unread and with a message id; taking one back leaves the rest', () => {
  const st = new Map();
  const own = (messageId) => ({ chatId: 'c1', messageId, text: 'x', files: [] });
  const a = R.addPending(st, 's', 'a', [], 0, false, own('m1'));
  R.addPending(st, 's', 'codex', [], 0);
  R.addPending(st, 's', 'no id', [], 0, false, own(null));
  R.addPending(st, 's', 'being read', [], 0, true, own('m2'));
  assert.deepEqual(R.pendingFor(st, 's').map((p) => p.editable), [true, false, false, false]);
  assert.equal(R.takePending(st, 's', a.id), a);
  assert.equal(R.takePending(st, 's', a.id), null);
  assert.equal(R.takePending(st, 'none', 'p0'), null);
  assert.deepEqual(R.pendingFor(st, 's').map((p) => p.text), ['codex', 'no id', 'being read']);
  const b = R.addPending(st, 't', 'b', [], 0, false, own('m3'));
  R.idlePending(st, 't', 10);
  assert.equal(R.pendingFor(st, 't')[0].editable, false, 'the turn ended');
  R.takePending(st, 't', b.id);
  assert.equal(st.has('t'), false);
});

test('sentParts: a sent prompt gives back its words and files', () => {
  assert.deepEqual(R.sentParts('just words'), { body: 'just words', files: [] });
  assert.deepEqual(R.sentParts('look\n\nAttached files:\n- C:\\a b\\x (1).png (image/png, 12 KB)\n- C:\\n.zip'), {
    body: 'look',
    files: [{ path: 'C:\\a b\\x (1).png', name: 'x (1).png', type: 'image/png', size: '12 KB' }, { path: 'C:\\n.zip', name: 'n.zip', type: '', size: '' }],
  });
  assert.equal(R.sentParts('See the attached files.\n\nAttached files:\n- C:\\a.pdf (application/pdf, 1 KB)').body, '');
  assert.equal(R.sentParts('Attached files:\nnot a list').body, 'Attached files:\nnot a list');
});

test('pending prompts: a chat without a session id keeps its own, and they follow it to the session in order', () => {
  const st = new Map();
  R.addPending(st, 's', 'already there', [], 0);
  R.addPending(st, 'chat:c1', 'a', [], 1);
  R.addPending(st, 'chat:c1', 'b', [], 2);
  R.movePending(st, 'chat:c1', 's');
  assert.equal(st.has('chat:c1'), false);
  assert.deepEqual(R.pendingFor(st, 's').map((p) => [p.text, p.waiting]), [['already there', true], ['a', true], ['b', true]]);
  R.movePending(st, 's', 's');
  R.movePending(st, 'none', 's');
  assert.equal(R.pendingFor(st, 's').length, 3);
});
