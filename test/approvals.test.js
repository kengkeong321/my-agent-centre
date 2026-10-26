// Approvals: the pending-prompt registry shared by SDK chats (main/claude.js) and the hook bridge
// (main/bridge.js). Pins how a page decision becomes the result the prompt's owner receives.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Approvals } = require('../main/approvals');
const { sigOf } = require('../main/interpret');

function setup(opts) {
  const ap = new Approvals(opts);
  const events = [];
  ap.on('permission', (p) => events.push(['permission', p]));
  ap.on('permission-done', (p) => events.push(['permission-done', p]));
  return { ap, events };
}

// A held prompt whose resolve/release calls are recorded.
function holdOne(ap, o = {}) {
  const got = { resolved: [], released: 0 };
  const reqId = ap.hold({
    tool: 'Bash', input: { command: 'ls' }, sessionId: 's1',
    ...o,
    resolve: (r) => got.resolved.push(r),
    ...(o.bridge ? { release: () => { got.released++; } } : {}),
  });
  return { reqId, got };
}

// ───── hold ────────────────────────────────────────────────────
test('hold registers the ask and emits the page card', () => {
  const { ap, events } = setup();
  const { reqId } = holdOne(ap, { chatId: 'c9', suggestions: [{ type: 'addRules' }], title: 'T', description: 'D', meta: { bridge: true, host: 'vscode' } });
  assert.equal(reqId, 'r1');
  const a = ap.get(reqId);
  assert.equal(a.chatId, 'c9');
  assert.equal(a.sessionId, 's1');
  assert.equal(a.tool, 'Bash');
  assert.equal(a.sig, sigOf('Bash', { command: 'ls' }));
  assert.equal(a.release, null);
  assert.deepEqual(a.suggestions, [{ type: 'addRules' }]);
  assert.equal(events.length, 1);
  const [name, p] = events[0];
  assert.equal(name, 'permission');
  assert.equal(p.reqId, 'r1');
  assert.equal(p.chatId, 'c9');
  assert.equal(p.title, 'T');
  assert.equal(p.description, 'D');
  assert.equal(p.canAlways, true);
  assert.equal(p.questions, null);
  assert.equal(p.plan, undefined);
  assert.equal(p.bridge, true);
  assert.equal(p.host, 'vscode');
  assert.ok(p.view);
});

test('hold defaults: chatId null, empty session null, default title, no suggestions', () => {
  const { ap, events } = setup();
  const reqId = ap.hold({ tool: 'Edit', sessionId: '', resolve: () => {} });
  const a = ap.get(reqId);
  assert.equal(a.chatId, null);
  assert.equal(a.sessionId, null);
  assert.deepEqual(a.input, {});
  assert.deepEqual(a.suggestions, []);
  const p = events[0][1];
  assert.equal(p.title, 'Claude wants to use Edit');
  assert.equal(p.description, '');
  assert.equal(p.canAlways, false);
});

test('hold carries AskUserQuestion questions and the ExitPlanMode plan', () => {
  const { ap, events } = setup();
  ap.hold({ tool: 'AskUserQuestion', input: { questions: [{ q: 1 }] }, resolve: () => {} });
  ap.hold({ tool: 'AskUserQuestion', input: {}, resolve: () => {} });
  ap.hold({ tool: 'ExitPlanMode', input: { plan: 'do it' }, resolve: () => {} });
  ap.hold({ tool: 'ExitPlanMode', input: {}, resolve: () => {} });
  assert.deepEqual(events[0][1].questions, [{ q: 1 }]);
  assert.deepEqual(events[1][1].questions, []);
  assert.equal(events[2][1].plan, 'do it');
  assert.equal(events[3][1].plan, '');
});

test('reqIds come from the injected counter', () => {
  let n = 40;
  const { ap } = setup({ nextId: () => ++n });
  assert.equal(ap.hold({ tool: 'Bash', resolve: () => {} }), 'r41');
  assert.equal(ap.hold({ tool: 'Bash', resolve: () => {} }), 'r42');
});
// ─────────────────────────────────────────────────────────

// ───── reply mapping ────────────────────────────────────────────────────
test('allow resolves with the original input and drops the card', () => {
  const { ap, events } = setup();
  const { reqId, got } = holdOne(ap);
  assert.deepEqual(ap.reply({ reqId, decision: 'allow' }), { ok: true });
  assert.deepEqual(got.resolved, [{ behavior: 'allow', updatedInput: { command: 'ls' } }]);
  assert.equal(ap.get(reqId), undefined);
  assert.deepEqual(events.at(-1), ['permission-done', { reqId }]);
});

test('deny resolves with the default message, or the given one', () => {
  const { ap } = setup();
  const one = holdOne(ap);
  ap.reply({ reqId: one.reqId, decision: 'deny' });
  assert.deepEqual(one.got.resolved, [{ behavior: 'deny', message: 'The user declined this in Claude Dev Tool.' }]);
  const two = holdOne(ap);
  ap.reply({ reqId: two.reqId, decision: 'deny', message: 'no' });
  assert.deepEqual(two.got.resolved, [{ behavior: 'deny', message: 'no' }]);
});

test('deny wins over answers', () => {
  const { ap } = setup();
  const { reqId, got } = holdOne(ap);
  ap.reply({ reqId, decision: 'deny', answers: { a: 1 } });
  assert.equal(got.resolved[0].behavior, 'deny');
});

test('answers allow with the answers merged into the input, ahead of a plan decision', () => {
  const setModes = [];
  const { ap } = setup({ setMode: (c, m) => setModes.push([c, m]) });
  const { reqId, got } = holdOne(ap, { tool: 'AskUserQuestion', input: { questions: [] }, chatId: 'c1' });
  ap.reply({ reqId, decision: 'plan-edits', answers: { 'Which?': 'A' } });
  assert.deepEqual(got.resolved, [{ behavior: 'allow', updatedInput: { questions: [], answers: { 'Which?': 'A' } } }]);
  assert.deepEqual(setModes, []);
});

test('plan decisions map to setMode and switch the chat mode', () => {
  const cases = { 'plan-edits': 'acceptEdits', 'plan-ask': 'default', 'plan-bypass': 'bypassPermissions' };
  for (const [decision, mode] of Object.entries(cases)) {
    const setModes = [];
    const { ap } = setup({ setMode: (c, m) => setModes.push([c, m]) });
    const { reqId, got } = holdOne(ap, { tool: 'ExitPlanMode', input: { plan: 'p' }, chatId: 'c7' });
    ap.reply({ reqId, decision });
    assert.deepEqual(setModes, [['c7', mode]], decision);
    assert.deepEqual(got.resolved, [{ behavior: 'allow', updatedInput: { plan: 'p' }, updatedPermissions: [{ type: 'setMode', mode, destination: 'session' }] }], decision);
  }
});

test('a plan decision on a bridge prompt still calls setMode, with chatId null', () => {
  const setModes = [];
  const { ap } = setup({ setMode: (c, m) => setModes.push([c, m]) });
  const { reqId, got } = holdOne(ap, { tool: 'ExitPlanMode', bridge: true });
  ap.reply({ reqId, decision: 'plan-ask' });
  assert.deepEqual(setModes, [[null, 'default']]);
  assert.equal(got.resolved[0].updatedPermissions[0].mode, 'default');
  assert.equal(got.released, 0);
});

test('always turns every suggestion into a session-scoped permission', () => {
  const { ap } = setup();
  const sugg = [{ type: 'addRules', rules: [{ toolName: 'Bash' }], destination: 'localSettings' }, { type: 'setMode', mode: 'acceptEdits' }];
  const { reqId, got } = holdOne(ap, { suggestions: sugg });
  ap.reply({ reqId, decision: 'always' });
  assert.deepEqual(got.resolved, [{
    behavior: 'allow', updatedInput: { command: 'ls' },
    updatedPermissions: [
      { type: 'addRules', rules: [{ toolName: 'Bash' }], destination: 'session' },
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
    ],
  }]);
  assert.equal(sugg[0].destination, 'localSettings'); // the suggestions are copied, not mutated
});

test('always with no suggestions allows with an empty permission list', () => {
  // NOTE: the page only offers "always" when canAlways is true, so this is a fallback, not a flow.
  const { ap } = setup();
  const { reqId, got } = holdOne(ap);
  ap.reply({ reqId, decision: 'always' });
  assert.deepEqual(got.resolved, [{ behavior: 'allow', updatedInput: { command: 'ls' }, updatedPermissions: [] }]);
});

test('an unknown or missing decision denies', () => {
  // Fails closed: anything that is not allow/always/deny/plan-*/release (a typo included) denies.
  const { ap } = setup();
  for (const decision of ['whatever', undefined, 'constructor', 'Allow']) {
    const { reqId, got } = holdOne(ap);
    ap.reply({ reqId, decision });
    assert.equal(got.resolved.length, 1, String(decision));
    assert.equal(got.resolved[0].behavior, 'deny', String(decision));
  }
});

test('allow resolves with the held input', () => {
  const { ap } = setup();
  const { reqId, got } = holdOne(ap);
  ap.reply({ reqId, decision: 'allow' });
  assert.deepEqual(got.resolved, [{ behavior: 'allow', updatedInput: { command: 'ls' } }]);
});

test('reply to an unknown reqId does nothing', () => {
  const { ap, events } = setup();
  assert.deepEqual(ap.reply({ reqId: 'r99', decision: 'allow' }), { ok: false });
  assert.deepEqual(events, []);
});

test('a second reply to the same prompt is refused', () => {
  const { ap } = setup();
  const { reqId, got } = holdOne(ap);
  ap.reply({ reqId, decision: 'allow' });
  assert.deepEqual(ap.reply({ reqId, decision: 'deny' }), { ok: false });
  assert.equal(got.resolved.length, 1);
});
// ─────────────────────────────────────────────────────────

// ───── release (bridge prompts only) ────────────────────────────────────────────────────
test('release hands a bridge prompt back without resolving it', () => {
  const { ap, events } = setup();
  const { reqId, got } = holdOne(ap, { bridge: true });
  assert.deepEqual(ap.reply({ reqId, decision: 'release' }), { ok: true });
  assert.equal(got.released, 1);
  assert.deepEqual(got.resolved, []);
  assert.equal(ap.get(reqId), undefined);
  assert.deepEqual(events.at(-1), ['permission-done', { reqId }]);
});

test('release is refused for a chat prompt, which stays held', () => {
  const { ap, events } = setup();
  const { reqId, got } = holdOne(ap, { chatId: 'c1' });
  assert.deepEqual(ap.reply({ reqId, decision: 'release' }), { ok: false });
  assert.ok(ap.get(reqId));
  assert.deepEqual(got.resolved, []);
  assert.equal(events.length, 1); // only the card
});

test('release(reqId) releases bridge prompts and ignores chat or unknown ones', () => {
  const { ap } = setup();
  const b = holdOne(ap, { bridge: true });
  const c = holdOne(ap, { chatId: 'c1' });
  ap.release(b.reqId);
  ap.release(c.reqId);
  ap.release('r404');
  assert.equal(b.got.released, 1);
  assert.equal(ap.get(b.reqId), undefined);
  assert.ok(ap.get(c.reqId));
});
// ─────────────────────────────────────────────────────────

// ───── cancel, lookups, denyChat ────────────────────────────────────────────────────
test('cancel drops a prompt without answering it', () => {
  const { ap, events } = setup();
  const { reqId, got } = holdOne(ap, { bridge: true });
  assert.equal(ap.cancel(reqId), true);
  assert.deepEqual(got.resolved, []);
  assert.equal(got.released, 0);
  assert.deepEqual(events.at(-1), ['permission-done', { reqId }]);
  assert.equal(ap.cancel(reqId), false);
  assert.equal(events.length, 2);
});

test('list returns every held prompt as [reqId, ask] pairs', () => {
  const { ap } = setup();
  const a = holdOne(ap);
  const b = holdOne(ap, { bridge: true });
  assert.deepEqual(ap.list().map(([id]) => id), [a.reqId, b.reqId]);
});

test('bridgeAsks filters to bridge prompts of the session, optionally by signature', () => {
  const { ap } = setup();
  const chat = holdOne(ap, { chatId: 'c1' }); // same session, but not a bridge prompt
  const b1 = holdOne(ap, { bridge: true });
  const b2 = holdOne(ap, { bridge: true, tool: 'Edit', input: { file_path: 'x' } });
  holdOne(ap, { bridge: true, sessionId: 's2' });
  assert.deepEqual(ap.bridgeAsks('s1').map(([id]) => id), [b1.reqId, b2.reqId]);
  assert.deepEqual(ap.bridgeAsks('s1', [sigOf('Edit', { file_path: 'x' })]).map(([id]) => id), [b2.reqId]);
  assert.deepEqual(ap.bridgeAsks('s1', []), []);
  assert.ok(!ap.bridgeAsks('s1').some(([id]) => id === chat.reqId));
});

test('bridgeAsks never finds a bridge prompt held without a session id', () => {
  // NOTE: hold stores '' as null, and bridge.js looks prompts up with String(p.session_id || ''),
  // so such a prompt is never deduped on retry nor dropped by onToolResult/onInterrupted.
  const { ap } = setup();
  holdOne(ap, { bridge: true, sessionId: '' });
  assert.deepEqual(ap.bridgeAsks(''), []);
  assert.equal(ap.bridgeAsks(null).length, 1);
});

test('denyChat denies every prompt of that chat only', () => {
  const { ap } = setup();
  const a = holdOne(ap, { chatId: 'c1' });
  const b = holdOne(ap, { chatId: 'c1' });
  const other = holdOne(ap, { chatId: 'c2' });
  const bridge = holdOne(ap, { bridge: true });
  ap.denyChat('c1');
  assert.equal(a.got.resolved[0].behavior, 'deny');
  assert.equal(b.got.resolved[0].behavior, 'deny');
  assert.deepEqual(ap.list().map(([id]) => id), [other.reqId, bridge.reqId]);
});
// ─────────────────────────────────────────────────────────

// ───── Chats adapter ────────────────────────────────────────────────────
test('Chats keeps its approval methods and events, sharing its id counter', () => {
  const { Chats } = require('../main/claude');
  const chats = new Chats();
  const events = [];
  chats.on('permission', (p) => events.push(['permission', p.reqId]));
  chats.on('permission-done', (p) => events.push(['permission-done', p.reqId]));
  chats.seq = 4; // as if four chats had been started
  chats.chats.set('c1', { id: 'c1', mode: 'plan' });
  let result = null;
  const reqId = chats.hold({ chatId: 'c1', sessionId: 's', tool: 'ExitPlanMode', input: { plan: 'p' }, resolve: (r) => { result = r; } });
  assert.equal(reqId, 'r5');
  assert.equal(chats.seq, 5);
  assert.deepEqual(chats.reply({ reqId, decision: 'plan-edits' }), { ok: true });
  assert.equal(chats.chats.get('c1').mode, 'acceptEdits');
  assert.equal(result.updatedPermissions[0].mode, 'acceptEdits');
  const r2 = chats.hold({ sessionId: 's', tool: 'Bash', resolve: () => {}, release: () => {} });
  assert.deepEqual(chats.bridgeAsks('s').map(([id]) => id), [r2]);
  assert.equal(chats.cancel(r2), true);
  assert.deepEqual(events, [['permission', 'r5'], ['permission-done', 'r5'], ['permission', 'r6'], ['permission-done', 'r6']]);
});
// ─────────────────────────────────────────────────────────

// ───── Bridge adapter ────────────────────────────────────────────────────
test('Bridge release, onToolResult and onInterrupted work through Approvals', () => {
  const { Bridge } = require('../main/bridge');
  const ap = new Approvals();
  const bridge = new Bridge({ userDir: require('os').tmpdir(), chats: { approvals: ap }, getConfig: () => ({}), version: 't' });
  assert.equal(bridge.approvals, ap);
  const ended = {};
  const fakeHold = (reqId) => bridge.holds.set(reqId, { res: { end: (b) => { ended[reqId] = b; } }, done: false, timers: [] });
  const held = (sessionId, tool, input) => {
    const reqId = ap.hold({ sessionId, tool, input, resolve: (r) => bridge.finish(reqId, r), release: () => bridge.finish(reqId, null) });
    fakeHold(reqId);
    return reqId;
  };
  const a = held('s1', 'Bash', { command: 'ls' });
  const b = held('s1', 'Edit', { file_path: 'x' });
  const c = held('s2', 'Bash', { command: 'ls' });
  const d = held('s2', 'Bash', { command: 'pwd' });
  bridge.release(a);
  assert.equal(ended[a], '{}');
  assert.equal(ap.get(a), undefined);
  bridge.onToolResult({ sessionId: 's1', sigs: [sigOf('Edit', { file_path: 'x' })] });
  assert.equal(ended[b], '{}');
  assert.equal(ap.get(b), undefined);
  bridge.onInterrupted({ sessionId: 's2' });
  assert.equal(ended[c], '{}');
  assert.equal(ended[d], '{}');
  assert.deepEqual(ap.list(), []);
  // An answer from the page ends the held response with the hook decision.
  const e = held('s3', 'Bash', { command: 'ls' });
  ap.reply({ reqId: e, decision: 'allow' });
  assert.deepEqual(JSON.parse(ended[e]), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow', updatedInput: { command: 'ls' } } } });
});
// ─────────────────────────────────────────────────────────

// ───── Plan mode auto-allow ────────────────────────────────────────────────────
test('planAutoAllow: reads only, or with all every tool except the plan approval and questions', () => {
  const { planAutoAllow } = require('../main/approvals');
  for (const tool of ['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch', 'mcp__x__get_y', 'mcp__x__list-things']) assert.equal(planAutoAllow('plan', tool), true, tool);
  for (const tool of ['Bash', 'Edit', 'Write', 'mcp__x__y', 'mcp__x__create_y', 'ExitPlanMode', 'AskUserQuestion']) assert.equal(planAutoAllow('plan', tool), false, tool);
  assert.equal(planAutoAllow('plan', 'Bash', false, { command: 'git log --oneline -5' }), true, 'read-only Bash');
  assert.equal(planAutoAllow('plan', 'PowerShell', false, { command: 'Get-Content a.txt | Select-Object -First 5' }), true, 'read-only PowerShell');
  assert.equal(planAutoAllow('plan', 'Bash', false, { command: 'rm -rf build' }), false, 'writing Bash');
  assert.equal(planAutoAllow('default', 'Bash', false, { command: 'git status' }), false, 'reads outside plan mode');
  for (const tool of ['Bash', 'Edit', 'Write', 'Read', 'WebFetch', 'mcp__x__y']) assert.equal(planAutoAllow('plan', tool, true), true, tool);
  for (const tool of ['ExitPlanMode', 'AskUserQuestion']) assert.equal(planAutoAllow('plan', tool, true), false, tool);
  for (const mode of ['default', 'acceptEdits', 'bypassPermissions', null, undefined]) {
    assert.equal(planAutoAllow(mode, 'Bash', true), false, String(mode));
    assert.equal(planAutoAllow(mode, 'Read'), false, String(mode));
  }
});

test('approvalsConfig: planAutoAllow is off unless the config turns it on', () => {
  const { approvalsConfig } = require('../main/approvals');
  assert.equal(approvalsConfig(undefined).planAutoAllow, false);
  assert.equal(approvalsConfig({}).planAutoAllow, false);
  assert.equal(approvalsConfig(require('../config.json')).planAutoAllow, false, 'the bundled default');
  assert.equal(approvalsConfig({ approvals: { planAutoAllow: true } }).planAutoAllow, true);
});

test('Chats.ask in plan mode by default holds Bash as a card and allows reads with no card or log', async () => {
  const { Chats } = require('../main/claude');
  const chats = new Chats();
  const shown = [];
  const auto = [];
  chats.on('permission', (p) => shown.push(p.tool));
  chats.on('auto-allowed', (p) => auto.push(p.tool));
  const chat = { id: 'c1', sessionId: 's', mode: 'plan' };
  assert.deepEqual(await chats.ask(chat, 'Read', { file_path: 'a' }, {}), { behavior: 'allow', updatedInput: { file_path: 'a' } });
  chats.ask(chat, 'Bash', { command: 'python x.py' }, {});
  assert.deepEqual(shown, ['Bash']);
  assert.deepEqual(auto, []);
  for (const [id] of chats.approvals.list()) chats.reply({ reqId: id, decision: 'deny' });
});

test('Chats.ask with planAutoAllow on allows Bash with no card and logs it, but still holds ExitPlanMode', async () => {
  const { Chats } = require('../main/claude');
  const chats = new Chats({ getConfig: () => ({ approvals: { planAutoAllow: true } }) });
  const shown = [];
  const auto = [];
  chats.on('permission', (p) => shown.push(p.tool));
  chats.on('auto-allowed', (p) => auto.push([p.chatId, p.sessionId, p.tool]));
  const chat = { id: 'c1', sessionId: 's', mode: 'plan' };
  assert.deepEqual(await chats.ask(chat, 'Bash', { command: 'python x.py' }, {}), { behavior: 'allow', updatedInput: { command: 'python x.py' } });
  await chats.ask(chat, 'Read', { file_path: 'a' }, {});
  assert.deepEqual(shown, []);
  assert.deepEqual(auto, [['c1', 's', 'Bash']], 'reads are not logged');
  chats.ask(chat, 'ExitPlanMode', { plan: 'p' }, {});
  chats.ask(chat, 'AskUserQuestion', { questions: [] }, {});
  assert.deepEqual(shown, ['ExitPlanMode', 'AskUserQuestion']);
  chat.mode = 'default';
  chats.ask(chat, 'Bash', { command: 'ls' }, {});
  assert.deepEqual(shown, ['ExitPlanMode', 'AskUserQuestion', 'Bash']);
});

test('Bridge by default holds a plan-mode Bash prompt that writes as a card', () => {
  const { Bridge } = require('../main/bridge');
  const ap = new Approvals();
  const auto = [];
  ap.on('auto-allowed', (x) => auto.push(x.tool));
  const bridge = new Bridge({ userDir: require('os').tmpdir(), chats: { approvals: ap, bySession: () => null }, getConfig: () => ({}), version: 't' });
  const req = { headers: { 'x-claude-entrypoint': 'claude-vscode' } };
  const res = { body: null, writeHead() {}, flushHeaders() {}, write() {}, on() {}, end(b) { res.body = b; } };
  bridge.ask(req, res, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'python x.py' }, session_id: 's1', permission_mode: 'plan' });
  assert.equal(res.body, null);
  assert.deepEqual(ap.list().map(([, x]) => x.tool), ['Bash']);
  assert.deepEqual(auto, []);
  for (const [id] of ap.list()) bridge.release(id);
  for (const h of bridge.holds.values()) bridge.clear(h);
});

test('Bridge by default allows plan-mode reads straight away with no card or log', () => {
  const { Bridge } = require('../main/bridge');
  const ap = new Approvals();
  const auto = [];
  ap.on('auto-allowed', (x) => auto.push(x.tool));
  const bridge = new Bridge({ userDir: require('os').tmpdir(), chats: { approvals: ap, bySession: () => null }, getConfig: () => ({}), version: 't' });
  const req = { headers: { 'x-claude-entrypoint': 'claude-vscode' } };
  const fakeRes = () => { const r = { body: null, writeHead() {}, flushHeaders() {}, write() {}, on() {}, end(b) { r.body = b; } }; return r; };
  const allow = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
  for (const [tool, input] of [
    ['Read', { file_path: 'C:\\Users\\x\\.claude\\agents\\a.md' }],
    ['Bash', { command: 'cd "/c/x" && git diff --stat && grep -n foo a.js | head -5' }],
    ['PowerShell', { command: 'Get-ChildItem -Recurse *.js | Select-String plan' }],
    ['WebFetch', { url: 'https://example.com' }],
  ]) {
    const res = fakeRes();
    bridge.ask(req, res, { hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: input, session_id: 's1', permission_mode: 'plan' });
    assert.deepEqual(JSON.parse(res.body), allow, tool);
  }
  const res = fakeRes();
  bridge.ask(req, res, { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'git status' }, session_id: 's1', permission_mode: 'default' });
  assert.equal(res.body, null, 'outside plan mode a read still shows a card');
  assert.deepEqual(ap.list().map(([, x]) => x.tool), ['Bash']);
  assert.deepEqual(auto, []);
  for (const [id] of ap.list()) bridge.release(id);
  for (const h of bridge.holds.values()) bridge.clear(h);
});

test('Bridge with planAutoAllow on answers a plan-mode prompt with allow straight away, and holds ExitPlanMode', () => {
  const { Bridge } = require('../main/bridge');
  const ap = new Approvals();
  const auto = [];
  ap.on('auto-allowed', (x) => auto.push([x.sessionId, x.tool, x.bridge, x.host]));
  const bridge = new Bridge({ userDir: require('os').tmpdir(), chats: { approvals: ap, bySession: () => null }, getConfig: () => ({ approvals: { planAutoAllow: true } }), version: 't' });
  const req = { headers: { 'x-claude-entrypoint': 'claude-vscode' } };
  const fakeRes = () => { const r = { body: null, writeHead() {}, flushHeaders() {}, write() {}, on() {}, end(b) { r.body = b; } }; return r; };
  const p = (tool, mode) => ({ hook_event_name: 'PermissionRequest', tool_name: tool, tool_input: {}, session_id: 's1', permission_mode: mode });
  const a = fakeRes();
  bridge.ask(req, a, p('Bash', 'plan'));
  assert.deepEqual(JSON.parse(a.body), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  assert.deepEqual(ap.list(), []);
  assert.deepEqual(auto, [['s1', 'Bash', true, 'vscode']]);
  const b = fakeRes();
  bridge.ask(req, b, p('ExitPlanMode', 'plan'));
  const c = fakeRes();
  bridge.ask(req, c, p('Bash', 'default'));
  assert.equal(b.body, null);
  assert.equal(c.body, null);
  assert.deepEqual(ap.list().map(([, x]) => x.tool), ['ExitPlanMode', 'Bash']);
  for (const [id] of ap.list()) bridge.release(id);
  for (const h of bridge.holds.values()) bridge.clear(h);
});
// ─────────────────────────────────────────────────────────

// ───── Bridge request body ────────────────────────────────────────────────────
test('Bridge decodes a body whose chunks split multi-byte characters, so the transcript dismisses its card', () => {
  const { EventEmitter } = require('events');
  const { Bridge, ASK_PATH } = require('../main/bridge');
  const ap = new Approvals();
  const bridge = new Bridge({ userDir: require('os').tmpdir(), chats: { approvals: ap, bySession: () => null }, getConfig: () => ({}), version: 't' });
  bridge.token = 'x'.repeat(48);
  const input = { command: 'echo "a → b ─ c — d"' };
  const bytes = Buffer.from(JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: input, session_id: 's1' }), 'utf8');
  // Every multi-byte character is cut in the middle by a chunk edge.
  const cuts = [];
  for (const ch of ['→', '─', '—']) cuts.push(bytes.indexOf(Buffer.from(ch, 'utf8')) + 1);
  const req = Object.assign(new EventEmitter(), {
    url: ASK_PATH, method: 'POST', socket: { remoteAddress: '127.0.0.1' },
    headers: { authorization: `Bearer ${bridge.token}`, 'x-claude-entrypoint': 'claude-vscode' },
  });
  const res = Object.assign(new EventEmitter(), { body: null, writeHead() {}, flushHeaders() {}, write() {}, end(b) { res.body = b; } });
  bridge.handle(req, res);
  let from = 0;
  for (const at of [...cuts, bytes.length]) { req.emit('data', bytes.subarray(from, at)); from = at; }
  req.emit('end');
  assert.deepEqual(ap.list().map(([, x]) => x.input), [input]);
  // The transcript side builds its signature from correctly decoded text; it must match.
  bridge.onToolResult({ sessionId: 's1', sigs: [sigOf('Bash', input)] });
  assert.deepEqual(ap.list(), []);
  assert.equal(res.body, '{}');
});

test('Bridge caps the body by bytes', () => {
  const { EventEmitter } = require('events');
  const { Bridge, ASK_PATH } = require('../main/bridge');
  const bridge = new Bridge({ userDir: require('os').tmpdir(), chats: { approvals: new Approvals(), bySession: () => null }, getConfig: () => ({}), version: 't' });
  bridge.token = 'x'.repeat(48);
  const req = Object.assign(new EventEmitter(), {
    url: ASK_PATH, method: 'POST', socket: { remoteAddress: '127.0.0.1' }, destroy() {},
    headers: { authorization: `Bearer ${bridge.token}` },
  });
  const res = { code: null, writeHead(c) { res.code = c; }, end() {} };
  bridge.handle(req, res);
  // 1.5M three-byte characters: 4.5 MB of bytes, but only 1.5M string units.
  req.emit('data', Buffer.from('─'.repeat(1.5e6), 'utf8'));
  req.emit('end');
  assert.equal(res.code, 413);
});
// ─────────────────────────────────────────────────────────

// ───── Bridge listen failures reach the page ────────────────────────────────────────────────────
test('Bridge that cannot listen reports running:false with the error in its status event', async () => {
  const { Bridge } = require('../main/bridge');
  const fs = require('fs');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cas-bridge-'));
  try {
    const bridge = new Bridge({ userDir: dir, chats: { approvals: new Approvals() }, getConfig: () => ({ bridge: { port: 70000 } }), version: 't' });
    const seen = [];
    bridge.on('status', (s) => seen.push(s));
    await bridge.start();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].running, false);
    assert.ok(seen[0].error, 'the listen error is in the status');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Bridge server closing on its own is pushed as a status; stop() is not', async () => {
  const { Bridge } = require('../main/bridge');
  const fs = require('fs');
  const path = require('path');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cas-bridge-'));
  try {
    const bridge = new Bridge({ userDir: dir, chats: { approvals: new Approvals() }, getConfig: () => ({}), version: 't' });
    const seen = [];
    bridge.on('status', (s) => seen.push(s));
    await bridge.listen(0);
    await new Promise((resolve) => { bridge.server.once('close', resolve); bridge.server.close(); });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].running, false);
    assert.equal(seen[0].error, 'The approvals bridge stopped listening.');
    await bridge.listen(0);
    bridge.error = null;
    const srv = bridge.server;
    bridge.stop();
    await new Promise((resolve) => (srv.listening ? srv.once('close', resolve) : resolve()));
    assert.equal(seen.length, 1, 'stop() closes without an alert');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
// ─────────────────────────────────────────────────────────
