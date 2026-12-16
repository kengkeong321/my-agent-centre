// Session model (renderer/lib/session-model.js): the rules the page draws sessions by — staleness,
// waiting / working / done, "needs you", ask priority, list order, how sending behaves, recent folders,
// the saved shell layout and how watcher events merge into a session. These pin the behaviour as it
// was when the rules moved out of renderer/app.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const SM = require('../renderer/lib/session-model');

// The shape config.json has: needs-you is active, waiting / done / error are not.
const cfg = {
  ui: { idleSeconds: 20, staleMinutes: 30 },
  states: {
    thinking: {}, reading: {}, running: {}, 'needs-you': {},
    waiting: { active: false }, done: { active: false }, error: { active: false },
  },
};
const T = 1_000_000_000_000;
const SEC = 1000, MIN = 60 * SEC;
const ctx = (o = {}) => ({ cfg, asks: new Map(), marks: {}, now: T, ...o });
const asksOf = (...list) => new Map(list.map((p, i) => [p.reqId || `r${i}`, p]));
const agent = (o = {}) => ({ id: 'main', state: 'running', detail: 'npm test', tool: null, ts: T, ...o });
function session(o = {}, ...agents) {
  const s = { key: `vscode|${o.sessionId || 's1'}`, source: 'vscode', sessionId: 's1', lastTs: T, agents: new Map(), ...o };
  for (const a of agents) s.agents.set(a.id, a);
  return s;
}

// ───── States ────────────────────────────────────────────────────
test('isActiveState: active unless config says active:false; waiting never; unknown states are active', () => {
  assert.ok(SM.isActiveState(cfg, 'running'));
  assert.ok(SM.isActiveState(cfg, 'needs-you'));
  assert.ok(SM.isActiveState(cfg, 'some-new-state'));
  assert.ok(!SM.isActiveState(cfg, 'done'));
  assert.ok(!SM.isActiveState(cfg, 'error'));
  assert.ok(!SM.isActiveState(cfg, 'waiting'));
  assert.ok(!SM.isActiveState({ ui: {}, states: {} }, 'waiting'));
});
// ─────────────────────────────────────────────────────────

// ───── display: staleness and waiting ────────────────────────────────────────────────────
test('display: an active agent within idleSeconds draws as itself', () => {
  const a = agent({ ts: T - 20 * SEC });
  assert.deepEqual(SM.display(ctx(), session({}, a), a), { state: 'running', detail: 'npm test' });
});

test('display: past idleSeconds an active agent is "waiting" — Quiet, naming its tool when it has one', () => {
  const a = agent({ ts: T - 20 * SEC - 1 });
  assert.deepEqual(SM.display(ctx(), session({}, a), a), { state: 'waiting', detail: 'Quiet — no new activity' });
  const b = agent({ ts: T - 21 * SEC, tool: 'Bash' });
  assert.deepEqual(SM.display(ctx(), session({}, b), b), { state: 'waiting', detail: 'Quiet — waiting for approval, or a slow Bash?' });
});

test('display: past staleMinutes an active agent is "Asleep"', () => {
  const a = agent({ ts: T - 30 * MIN - 1, tool: 'Bash' });
  assert.deepEqual(SM.display(ctx(), session({}, a), a), { state: 'waiting', detail: 'Asleep — no activity for a long time' });
  const edge = agent({ ts: T - 30 * MIN, tool: 'Bash' });
  assert.equal(SM.display(ctx(), session({}, edge), edge).detail, 'Quiet — waiting for approval, or a slow Bash?');
});

test('display: thinking is exempt from idleSeconds and only goes asleep after staleMinutes', () => {
  const a = agent({ state: 'thinking', detail: '', ts: T - 29 * MIN });
  assert.equal(SM.display(ctx(), session({}, a), a).state, 'thinking');
  const b = agent({ state: 'thinking', ts: T - 30 * MIN - 1 });
  assert.deepEqual(SM.display(ctx(), session({}, b), b), { state: 'waiting', detail: 'Asleep — no activity for a long time' });
});

test('display: inactive states (done, error, waiting) are never turned into waiting by quiet time', () => {
  for (const state of ['done', 'error', 'waiting']) {
    const a = agent({ state, detail: 'x', ts: T - 5 * 60 * MIN });
    assert.deepEqual(SM.display(ctx(), session({}, a), a), { state, detail: 'x' });
  }
});

test('display: idleSeconds / staleMinutes come from cfg.ui; missing or 0 falls back to 20 s / 30 min', () => {
  const short = { ...cfg, ui: { idleSeconds: 5, staleMinutes: 1 } };
  const a = agent({ ts: T - 6 * SEC });
  assert.equal(SM.display(ctx({ cfg: short }), session({}, a), a).detail, 'Quiet — no new activity');
  const b = agent({ ts: T - 61 * SEC });
  assert.equal(SM.display(ctx({ cfg: short }), session({}, b), b).detail, 'Asleep — no activity for a long time');
  const zero = { ...cfg, ui: { idleSeconds: 0, staleMinutes: 0 } };
  const c = agent({ ts: T - 19 * SEC });
  assert.equal(SM.display(ctx({ cfg: zero }), session({}, c), c).state, 'running');
});
// ─────────────────────────────────────────────────────────

// ───── display: needs you ────────────────────────────────────────────────────
test('display: a needs-you agent stays needs-you while quiet, until staleMinutes', () => {
  const a = agent({ state: 'needs-you', detail: 'AskUserQuestion', ts: T - 29 * MIN });
  assert.deepEqual(SM.display(ctx(), session({}, a), a), { state: 'needs-you', detail: 'AskUserQuestion' });
});

test('display: a question answered here is not needs-you while the command before it still runs', () => {
  const a = agent({ state: 'needs-you', detail: 'AskUserQuestion', ts: T - 40 * SEC });
  const answered = new Map([['s1', T - 30 * SEC]]);
  assert.equal(SM.display(ctx({ answered, isBusy: () => true }), session({}, a), a).state, 'thinking');
  assert.equal(SM.display(ctx({ answered, isBusy: () => false }), session({}, a), a).state, 'waiting');
  // A newer question, or a second one still held, needs the user again.
  const next = agent({ state: 'needs-you', ts: T - 5 * SEC });
  assert.equal(SM.display(ctx({ answered, isBusy: () => true }), session({}, next), next).state, 'needs-you');
  const asks = asksOf({ sessionId: 's1', tool: 'AskUserQuestion' });
  assert.equal(SM.display(ctx({ answered, asks, isBusy: () => true }), session({}, a), a).state, 'needs-you');
});

test('display: needs-you fallback — unanswered past staleMinutes with nothing held, it falls asleep', () => {
  const a = agent({ state: 'needs-you', ts: T - 30 * MIN - 1 });
  assert.deepEqual(SM.display(ctx(), session({}, a), a), { state: 'waiting', detail: 'Asleep — the question was not answered here' });
});

test('display: a stale needs-you agent stays needs-you while any prompt is held for its session', () => {
  const a = agent({ state: 'needs-you', detail: 'q', ts: T - 60 * MIN });
  // The held prompt belongs to a subagent, not to this agent: it still keeps the lead "needs you".
  const asks = asksOf({ reqId: 'r1', sessionId: 's1', agentId: 'sub1', tool: 'Bash' });
  assert.deepEqual(SM.display(ctx({ asks }), session({}, a), a), { state: 'needs-you', detail: 'q' });
});

test('display: a prompt held for this agent makes it needs-you however quiet or finished it is', () => {
  const a = agent({ state: 'done', ts: T - 10 * 60 * MIN });
  const asks = asksOf({ reqId: 'r1', sessionId: 's1', tool: 'Edit' });
  assert.deepEqual(SM.display(ctx({ asks }), session({}, a), a), { state: 'needs-you', detail: 'Edit — answer in the chat panel' });
  // A prompt for another session or another agent does not.
  const other = asksOf({ sessionId: 's2', tool: 'Edit' }, { sessionId: 's1', agentId: 'sub1', tool: 'Edit' });
  assert.equal(SM.display(ctx({ asks: other }), session({}, a), a).state, 'done');
});

test('display: held prompts are matched by p.agentId, "main" when unset', () => {
  const sub = agent({ id: 'sub1', state: 'running', ts: T });
  const asks = asksOf({ sessionId: 's1', agentId: 'sub1', tool: 'Write' });
  const s = session({}, agent(), sub);
  assert.equal(SM.display(ctx({ asks }), s, sub).state, 'needs-you');
  assert.equal(SM.display(ctx({ asks }), s, s.agents.get('main')).state, 'running');
});
// ─────────────────────────────────────────────────────────

// ───── Asks: pendingFor / heldFor ────────────────────────────────────────────────────
test('pendingFor counts held prompts for a session, chat and bridged alike; 0 without a session id', () => {
  const asks = asksOf(
    { reqId: 'a', sessionId: 's1', chatId: 'c1', tool: 'Bash' },
    { reqId: 'b', sessionId: 's1', bridge: true, host: 'vscode', tool: 'Edit' },
    { reqId: 'c', sessionId: 's2', bridge: true, host: 'cli', tool: 'Edit' },
  );
  assert.equal(SM.pendingFor(asks, 's1'), 2);
  assert.equal(SM.pendingFor(asks, 's2'), 1);
  assert.equal(SM.pendingFor(asks, 's3'), 0);
  assert.equal(SM.pendingFor(asks, null), 0);
  assert.equal(SM.pendingFor(new Map([['x', { sessionId: undefined }]]), undefined), 0);
  // An array of asks works the same as the Map.
  assert.equal(SM.pendingFor([...asks.values()], 's1'), 2);
});

test('heldFor: the oldest (first inserted) prompt for the agent wins, whether it came from the chat or the bridge', () => {
  const chat = { reqId: 'a', sessionId: 's1', chatId: 'c1', tool: 'Bash' };
  const bridge = { reqId: 'b', sessionId: 's1', bridge: true, host: 'vscode', tool: 'Edit' };
  assert.equal(SM.heldFor(asksOf(chat, bridge), 's1', 'main'), chat);
  assert.equal(SM.heldFor(asksOf(bridge, chat), 's1', 'main'), bridge);
  // Answering the first one hands priority to the next.
  const m = asksOf(bridge, chat);
  m.delete('b');
  assert.equal(SM.heldFor(m, 's1', 'main'), chat);
});

test('heldFor: per agent, "main" for prompts without agentId; null without a session id or a match', () => {
  const sub = { reqId: 'a', sessionId: 's1', agentId: 'sub1', tool: 'Bash' };
  const lead = { reqId: 'b', sessionId: 's1', bridge: true, tool: 'Edit' };
  const asks = asksOf(sub, lead);
  assert.equal(SM.heldFor(asks, 's1', 'sub1'), sub);
  assert.equal(SM.heldFor(asks, 's1', 'main'), lead);
  assert.equal(SM.heldFor(asks, 's1', 'sub2'), null);
  assert.equal(SM.heldFor(asks, 's2', 'main'), null);
  assert.equal(SM.heldFor(asks, null, 'main'), null);
  assert.equal(SM.heldFor(null, 's1', 'main'), null);
});
// ─────────────────────────────────────────────────────────

// ───── Session status ────────────────────────────────────────────────────
test('rawStatus: working agents are live, quiet / done ones idle', () => {
  assert.equal(SM.rawStatus(ctx(), session({}, agent())), 'live');
  assert.equal(SM.rawStatus(ctx(), session({}, agent({ ts: T - 21 * SEC }))), 'idle'); // drawn as waiting
  assert.equal(SM.rawStatus(ctx(), session({}, agent({ state: 'done' }))), 'idle');
  assert.equal(SM.rawStatus(ctx(), session({})), 'idle');
  // One working agent is enough.
  assert.equal(SM.rawStatus(ctx(), session({}, agent({ state: 'done' }), agent({ id: 'sub1' }))), 'live');
});

test('rawStatus: ask when a prompt is held for the session or an agent draws as needs-you', () => {
  const asks = asksOf({ sessionId: 's1', agentId: 'gone', tool: 'Bash' });
  assert.equal(SM.rawStatus(ctx({ asks }), session({}, agent({ state: 'done' }))), 'ask');
  assert.equal(SM.rawStatus(ctx({ asks }), session({})), 'ask');
  assert.equal(SM.rawStatus(ctx(), session({}, agent({ state: 'needs-you', ts: T - 10 * MIN }))), 'ask');
  // ...until the needs-you fallback puts it to sleep.
  assert.equal(SM.rawStatus(ctx(), session({}, agent({ state: 'needs-you', ts: T - 31 * MIN }))), 'idle');
});

test('isMarkedInactive / sessionStatus: a mark at or after lastTs draws a live session idle; newer activity clears it', () => {
  const s = session({ lastTs: T - 5 * SEC }, agent({ ts: T - 5 * SEC }));
  assert.ok(SM.isMarkedInactive({ [s.key]: T - 5 * SEC }, s));
  assert.equal(SM.sessionStatus(ctx({ marks: { [s.key]: T - 5 * SEC } }), s), 'idle');
  assert.equal(SM.sessionStatus(ctx({ marks: { [s.key]: T - 6 * SEC } }), s), 'live');
  assert.equal(SM.sessionStatus(ctx({ marks: {} }), s), 'live');
  assert.equal(SM.rawStatus(ctx({ marks: { [s.key]: T } }), s), 'live'); // rawStatus ignores marks
  // A mark never hides an ask.
  const ask = session({ lastTs: T }, agent({ state: 'needs-you' }));
  assert.equal(SM.sessionStatus(ctx({ marks: { [ask.key]: T } }), ask), 'ask');
});

test('sessionStatus: a chat this app runs stays live through a long quiet command, until its turn ends', () => {
  const isBusy = (id) => id === 's1';
  const quiet = session({ lastTs: T - 83 * SEC }, agent({ ts: T - 83 * SEC }));
  assert.equal(SM.sessionStatus(ctx(), quiet), 'idle'); // not run here: the quiet rule decides
  assert.equal(SM.sessionStatus(ctx({ isBusy }), quiet), 'live');
  assert.equal(SM.sessionStatus(ctx({ isBusy: () => false }), quiet), 'idle');
  assert.equal(SM.rawStatus(ctx({ isBusy }), quiet), 'idle'); // sending (composeMode) is not affected
  // A held prompt still wins, and so does an inactive mark.
  assert.equal(SM.sessionStatus(ctx({ isBusy, asks: asksOf({ sessionId: 's1', tool: 'Bash' }) }), quiet), 'ask');
  assert.equal(SM.sessionStatus(ctx({ isBusy, marks: { [quiet.key]: T } }), quiet), 'idle');
});

test('sessionStatus reads the marks only when the session would draw as live', () => {
  let reads = 0;
  const c = { cfg, asks: new Map(), now: T, get marks() { reads++; return {}; } };
  SM.sessionStatus(c, session({}, agent({ state: 'done' })));
  SM.sessionStatus(c, session({}, agent({ state: 'needs-you' })));
  assert.equal(reads, 0);
  SM.sessionStatus(c, session({}, agent()));
  assert.equal(reads, 1);
});

test('isMarkedInactive: a mark of 0 never counts', () => {
  // NOTE: looks wrong — `marks[key] || -1` turns a mark taken at lastTs 0 into -1, so marking a
  // session that has no timestamp yet has no effect.
  const s = session({ lastTs: 0 });
  assert.ok(!SM.isMarkedInactive({ [s.key]: 0 }, s));
  assert.ok(!SM.isMarkedInactive(undefined, s));
});
// ─────────────────────────────────────────────────────────

// ───── visibleSessions ────────────────────────────────────────────────────
test('visibleSessions: filters by source, folder and search; asking, then live, then idle, newest first', () => {
  const sessions = new Map();
  const add = (o, ...agents) => { const s = session(o, ...agents); sessions.set(s.key, s); return s; };
  const idleOld = add({ key: 'vscode|a', sessionId: 'a', lastTs: T - 50, project: 'C:\\Repo', title: 'Old idle' }, agent({ state: 'done' }));
  const idleNew = add({ key: 'vscode|b', sessionId: 'b', lastTs: T - 10, project: 'c:/repo/', title: 'New idle' }, agent({ state: 'done' }));
  const live = add({ key: 'cli|c', source: 'cli', sessionId: 'c', lastTs: T - 100, project: 'C:\\Repo', title: 'Working' }, agent());
  const ask = add({ key: 'vscode|d', sessionId: 'd', lastTs: T - 200, project: 'C:\\Repo', title: 'Asking' }, agent({ state: 'needs-you' }));
  add({ key: 'sdk|e', source: 'sdk', sessionId: 'e', lastTs: T, project: 'C:\\Repo', title: 'From sdk' }, agent());
  add({ key: 'vscode|f', sessionId: 'f', lastTs: T, project: 'C:\\Other', title: 'Other folder' }, agent());

  const filter = { sources: new Set(['vscode', 'cli']), project: 'C:\\REPO', search: '' };
  const list = SM.visibleSessions(ctx(), sessions, filter);
  assert.deepEqual(list.map((x) => x.s), [ask, live, idleNew, idleOld]);
  assert.deepEqual(list.map((x) => x.status), ['ask', 'live', 'idle', 'idle']);

  // No folder filter: every folder.
  assert.equal(SM.visibleSessions(ctx(), sessions, { ...filter, project: null }).length, 5);
  // Search: title or folder, case-insensitive, trimmed.
  assert.deepEqual(SM.visibleSessions(ctx(), sessions, { ...filter, search: '  IDLE ' }).map((x) => x.s), [idleNew, idleOld]);
  assert.equal(SM.visibleSessions(ctx(), sessions, { ...filter, project: null, search: 'other' }).length, 1);
});

test('visibleSessions: a session marked inactive sorts with the idle ones', () => {
  const sessions = new Map();
  const a = session({ key: 'vscode|a', sessionId: 'a', lastTs: T }, agent());
  const b = session({ key: 'vscode|b', sessionId: 'b', lastTs: T - 1 }, agent());
  sessions.set(a.key, a); sessions.set(b.key, b);
  const list = SM.visibleSessions(ctx({ marks: { 'vscode|a': T } }), sessions, { sources: new Set(['vscode']), project: null, search: '' });
  assert.deepEqual(list.map((x) => [x.s.key, x.status]), [['vscode|b', 'live'], ['vscode|a', 'idle']]);
});

test('visibleSessions: search does not look at firstPrompt', () => {
  // NOTE: looks wrong — an untitled session is listed under its firstPrompt (sTitle in app.js), but
  // searching for that text does not find it.
  const sessions = new Map();
  const s = session({ firstPrompt: 'fix the login bug' }, agent());
  sessions.set(s.key, s);
  assert.equal(SM.visibleSessions(ctx(), sessions, { sources: new Set(['vscode']), project: null, search: 'login' }).length, 0);
});

test('inProject: no folder means every session; otherwise the same folder however it is spelled', () => {
  assert.ok(SM.inProject(null, { project: 'C:\\a' }));
  assert.ok(SM.inProject('', {}));
  assert.ok(SM.inProject('C:\\Repo', { project: 'c:/repo/' }));
  assert.ok(!SM.inProject('C:\\Repo', { project: 'C:\\Repo2' }));
  assert.ok(!SM.inProject('C:\\Repo', {}));
  // A session started in a subfolder of a git repo also belongs to the repo root's window, not to a sibling.
  assert.ok(SM.inProject('C:\\Repo', { project: 'C:\\Repo\\src-tauri', root: 'c:/repo' }));
  assert.ok(SM.inProject('C:\\Repo\\src-tauri', { project: 'C:\\Repo\\src-tauri', root: 'C:\\Repo' }));
  assert.ok(!SM.inProject('C:\\Repo\\web', { project: 'C:\\Repo\\src-tauri', root: 'C:\\Repo' }));
});

test('explorerFolder: the window folder holds a subfolder session; no window folder means the repo root', () => {
  const sub = { project: 'C:\\Repo\\src-tauri', root: 'C:\\Repo' };
  assert.equal(SM.explorerFolder('C:\\Repo', sub), 'C:\\Repo');
  assert.equal(SM.explorerFolder('C:\\Repo', { project: 'c:/repo/', root: 'C:\\Repo' }), 'C:\\Repo');
  assert.equal(SM.explorerFolder('C:\\Repo\\src-tauri', sub), 'C:\\Repo\\src-tauri');
  assert.equal(SM.explorerFolder(null, sub), 'C:\\Repo');
  assert.equal(SM.explorerFolder(null, { project: 'C:\\Notes\\a' }), 'C:\\Notes\\a');
  assert.equal(SM.explorerFolder('C:\\Repo\\web', sub), 'C:\\Repo');
  assert.equal(SM.explorerFolder('C:\\Other', { project: 'C:\\Notes' }), 'C:\\Notes');
  assert.equal(SM.explorerFolder('C:\\Repo', {}), null);
  assert.equal(SM.explorerFolder('C:\\Repo', null), null);
});
// ─────────────────────────────────────────────────────────

// ───── composeMode ────────────────────────────────────────────────────
test('composeMode: no target, no session, or a chat this app runs -> app', () => {
  assert.equal(SM.composeMode(ctx(), null, false), 'app');
  assert.equal(SM.composeMode(ctx(), { key: 'new|C:\\a', sessionId: null, cwd: 'C:\\a' }, false), 'app');
  const busy = session({ project: 'C:\\a' }, agent());
  assert.equal(SM.composeMode(ctx(), { key: busy.key, sessionId: 's1', s: busy }, true), 'app');
});

test('composeMode matrix: idle -> app; busy or asking -> vscode for a VS Code session with a folder, app (send at once) for others, locked with no folder', () => {
  const cases = [
    // [source, project, agent state, held ask?, marked inactive?, expected]
    ['vscode', 'C:\\a', 'done', false, false, 'app'],
    ['cli', 'C:\\a', 'done', false, false, 'app'],
    ['sdk', null, 'done', false, false, 'app'],
    ['vscode', 'C:\\a', 'running', false, false, 'vscode'],
    ['vscode', null, 'running', false, false, 'locked'],
    ['cli', 'C:\\a', 'running', false, false, 'app'],
    ['cli', null, 'running', false, false, 'locked'],
    ['sdk', 'C:\\a', 'running', false, false, 'app'],
    ['vscode', 'C:\\a', 'needs-you', false, false, 'vscode'],
    ['cli', 'C:\\a', 'needs-you', false, false, 'app'],
    ['vscode', 'C:\\a', 'done', true, false, 'vscode'],
    ['cli', 'C:\\a', 'done', true, false, 'app'],
    // A mark only changes the drawing: a busy VS Code session marked inactive is still handed off.
    ['vscode', 'C:\\a', 'running', false, true, 'vscode'],
    ['cli', 'C:\\a', 'running', false, true, 'app'],
  ];
  for (const [source, project, state, held, marked, want] of cases) {
    const s = session({ source, key: `${source}|s1`, project }, agent({ state }));
    const asks = held ? asksOf({ sessionId: 's1', tool: 'Bash' }) : new Map();
    const marks = marked ? { [s.key]: T } : {};
    assert.equal(SM.composeMode(ctx({ asks, marks }), { key: s.key, sessionId: 's1', s }, false), want, JSON.stringify({ source, project, state, held, marked }));
  }
});

test('composeMode: a terminal or another app mid-turn never queues — the message sends at once', () => {
  const mode = (source, o) => {
    const s = session({ source, key: `${source}|s1`, project: 'C:\\a' }, agent(o));
    return SM.composeMode(ctx(), { key: s.key, sessionId: 's1', s }, false);
  };
  for (const source of ['cli', 'sdk']) {
    assert.equal(mode(source, {}), 'app', 'running');
    assert.equal(mode(source, { ts: T - 25 * SEC }), 'app', 'slow tool');
    assert.equal(mode(source, { state: 'error', ts: T - 25 * SEC }), 'app', 'a failed tool is mid-turn');
    assert.equal(mode(source, { ts: T - 31 * MIN }), 'app', 'past staleMinutes');
    assert.equal(mode(source, { state: 'needs-you', ts: T - 31 * MIN }), 'app', 'a question left asleep');
    assert.equal(mode(source, { state: 'done', ts: T - 25 * SEC }), 'app', 'turn ended');
    assert.equal(mode(source, { state: 'done', pending: 0 }), 'app', 'turn ended, nothing in the background');
    assert.equal(mode(source, { state: 'done', pending: 2 }), 'app', 'background tasks still running');
    assert.equal(mode(source, { state: 'done', pending: 2, ts: T - 31 * MIN }), 'app', 'background tasks past staleMinutes');
  }
  assert.equal(mode('vscode', { ts: T - 25 * SEC }), 'app', 'VS Code keeps the old rule');
});

test('composeMode: a dormant session with no agents goes straight through', () => {
  const s = session({ source: 'cli', key: 'cli|s1', project: 'C:\\a' });
  assert.equal(SM.composeMode(ctx(), { key: s.key, sessionId: 's1', s }, false), 'app');
});

test('composeMode: a quiet session counts as idle again', () => {
  const s = session({ project: 'C:\\a' }, agent({ ts: T - 21 * SEC }));
  assert.equal(SM.composeMode(ctx(), { key: s.key, sessionId: 's1', s }, false), 'app');
});
// ─────────────────────────────────────────────────────────

// ───── recentFolders ────────────────────────────────────────────────────
test('recentFolders: one row per folder (any spelling), newest first, without the skipped one', () => {
  const sessions = new Map();
  const add = (key, project, lastTs) => sessions.set(key, { key, project, lastTs });
  add('a', 'C:\\Repo', 100);
  add('b', 'c:/repo/', 300); // same folder, newer: its spelling and time win
  add('c', 'C:\\Other', 200);
  add('d', null, 999); // no folder
  add('e', 'D:\\Skip', 500);
  add('f', 'C:\\Zero', 0);
  assert.deepEqual(SM.recentFolders(sessions, 'd:\\skip\\'), [
    { path: 'c:/repo/', ts: 300, name: 'repo' },
    { path: 'C:\\Other', ts: 200, name: 'Other' },
    { path: 'C:\\Zero', ts: 0, name: 'Zero' },
  ]);
  assert.equal(SM.recentFolders(sessions, null).length, 4);
  assert.deepEqual(SM.recentFolders(new Map(), null), []);
});

test('recentFolders: on a tie the first session seen keeps the folder spelling', () => {
  const sessions = new Map([['a', { project: 'C:\\Repo', lastTs: 5 }], ['b', { project: 'c:\\repo', lastTs: 5 }]]);
  assert.deepEqual(SM.recentFolders(sessions, null), [{ path: 'C:\\Repo', ts: 5, name: 'Repo' }]);
});

test('recentFolders: a session in a git subfolder counts toward its repo root row', () => {
  const sessions = new Map();
  const add = (key, project, root, lastTs) => sessions.set(key, { key, project, root, lastTs });
  add('a', 'C:\\Centre\\src-tauri', 'C:\\Centre', 300);
  add('b', 'C:\\Centre\\renderer', 'C:\\Centre', 100);
  add('c', 'C:\\Centre', 'C:\\Centre', 50);
  add('d', 'C:\\App', 'C:\\App', 200);
  add('e', 'C:\\Loose\\notes', undefined, 150); // not in a repo: its own row
  assert.deepEqual(SM.recentFolders(sessions, null), [
    { path: 'C:\\Centre', ts: 300, name: 'Centre' },
    { path: 'C:\\App', ts: 200, name: 'App' },
    { path: 'C:\\Loose\\notes', ts: 150, name: 'notes' },
  ]);
  assert.deepEqual(SM.recentFolders(sessions, 'c:\\centre\\').map((f) => f.path), ['C:\\App', 'C:\\Loose\\notes']);
});
// ─────────────────────────────────────────────────────────

// ───── shellFromSaved (loadShell) ────────────────────────────────────────────────────
const PANELS = {
  chat: { where: 'tab' }, agents: { where: 'tab' }, editor: { where: 'tab' }, github: { where: 'tab' },
  plan: { where: 'popup' }, sql: { where: 'popup' },
  explorer: { where: 'side' },
  activity: { where: 'dock' }, flutter: { where: 'dock' }, terminal: { where: 'dock' },
};
const DEFAULT_UI = { side: 'explorer', sideOpen: false, dock: 'activity', docks: [], dockOpen: false, tab: 'chat', tabs: [], file: null, preview: null };
const shellOpts = (project) => ({ project, panels: PANELS, defaults: DEFAULT_UI, file: 'file:', gh: 'github' });

test('shell: a saved layout comes back as saved when every choice is still valid', () => {
  const saved = {
    side: 'explorer', sideOpen: false, dock: 'terminal', docks: ['activity', 'terminal'], dockOpen: true, tab: 'editor',
    tabs: ['vscode|s1', 'file:C:\\a\\x.js', 'file:C:\\a\\y.js'], file: 'C:\\a\\x.js', preview: 'C:\\a\\y.js',
  };
  assert.deepEqual(SM.shellFromSaved(saved, null, shellOpts('C:\\a')), saved);
});

test('shell: the old GitHub tab is dropped from tabs and from the active tab', () => {
  const saved = { tab: 'github', tabs: ['github', 'vscode|s1', 'github'] };
  const ui = SM.shellFromSaved(saved, null, shellOpts(null));
  assert.deepEqual(ui.tabs, ['vscode|s1']);
  assert.equal(ui.tab, 'chat');
});

test('shell: unknown or misplaced panels fall back to the defaults; docks lose duplicates and non-docks', () => {
  const saved = { side: 'activity', dock: 'chat', docks: ['terminal', 'nope', 'terminal', 'explorer', 'flutter', 7], dockOpen: true, tab: 'plan', tabs: ['a', 7, null, 'b'] };
  assert.deepEqual(SM.shellFromSaved(saved, null, shellOpts(null)), {
    side: 'explorer', sideOpen: true, dock: 'activity', docks: ['terminal', 'flutter'], dockOpen: true, tab: 'chat',
    tabs: ['a', 'b'], file: null, preview: null,
  });
});

test('shell: dockOpen needs at least one dock tab; file / preview must be open file tabs', () => {
  const ui = SM.shellFromSaved({ dockOpen: true, docks: [], tabs: ['file:C:\\a\\x.js'], file: 'C:\\a\\gone.js', preview: 'C:\\a\\x.js' }, null, shellOpts(null));
  assert.equal(ui.dockOpen, false);
  assert.equal(ui.file, null);
  assert.equal(ui.preview, 'C:\\a\\x.js');
});

test('shell: a folder with nothing saved starts from the All-projects layout, keeping only its own file tabs', () => {
  const all = {
    side: 'explorer', sideOpen: false, dock: 'terminal', docks: ['terminal'], dockOpen: true, tab: 'editor',
    tabs: ['vscode|s1', 'file:C:\\Repo\\a.js', 'file:c:/repo/sub/b.js', 'file:C:\\Repo2\\c.js', 'file:C:\\Repo', 'file:D:\\x.js', 42],
    file: 'C:\\Repo2\\c.js', preview: 'C:\\Repo\\a.js',
  };
  const ui = SM.shellFromSaved(null, all, shellOpts('C:\\REPO\\'));
  assert.deepEqual(ui.tabs, ['vscode|s1', 'file:C:\\Repo\\a.js', 'file:c:/repo/sub/b.js']);
  assert.equal(ui.file, null); // its file was in another folder
  assert.equal(ui.preview, 'C:\\Repo\\a.js');
  assert.equal(ui.dock, 'terminal');
  assert.equal(ui.tab, 'editor');
  // The All-projects layout itself is not changed.
  assert.equal(all.tabs.length, 7);
});

test('shell: a saved layout for the folder wins over the All-projects one; file tabs are not re-filtered', () => {
  const saved = { tabs: ['file:D:\\elsewhere.js'] };
  const all = { tabs: ['file:C:\\Repo\\a.js'] };
  assert.deepEqual(SM.shellFromSaved(saved, all, shellOpts('C:\\Repo')).tabs, ['file:D:\\elsewhere.js']);
});

test('shell: nothing saved anywhere gives the default layout, but with the side panel open', () => {
  // NOTE: looks wrong — DEFAULT_UI.sideOpen is false, yet `s.sideOpen !== false` makes a first run
  // (and any saved layout without the key) open the side panel.
  const ui = SM.shellFromSaved(null, null, shellOpts('C:\\Repo'));
  assert.deepEqual(ui, { ...DEFAULT_UI, sideOpen: true });
  assert.equal(SM.shellFromSaved(null, null, shellOpts(null)).sideOpen, true);
});
// ─────────────────────────────────────────────────────────

// ───── upsertSession ────────────────────────────────────────────────────
test('upsertSession creates the session keyed source|sessionId and copies the non-empty fields', () => {
  const sessions = new Map();
  const s = SM.upsertSession(sessions, { kind: 'session', source: 'cli', sessionId: 'x', project: 'C:\\a', title: 'T', projectKey: 'k', firstPrompt: 'hi', ts: 5 });
  assert.equal(sessions.get('cli|x'), s);
  assert.equal(s.key, 'cli|x');
  assert.equal(s.agents.size, 0);
  assert.deepEqual([s.project, s.title, s.projectKey, s.firstPrompt, s.lastTs], ['C:\\a', 'T', 'k', 'hi', 5]);
  // Same key: same object; empty fields never clear what is there.
  const again = SM.upsertSession(sessions, { kind: 'agent', source: 'cli', sessionId: 'x', title: '', project: null });
  assert.equal(again, s);
  assert.equal(s.title, 'T');
  assert.equal(s.project, 'C:\\a');
  assert.equal(sessions.size, 1);
  // Another source with the same id is another session.
  SM.upsertSession(sessions, { kind: 'agent', source: 'vscode', sessionId: 'x' });
  assert.equal(sessions.size, 2);
});

test('upsertSession: lastTs only moves forward, replayed events included', () => {
  const sessions = new Map();
  const ev = (o) => SM.upsertSession(sessions, { kind: 'agent', source: 'cli', sessionId: 'x', ...o });
  assert.equal(ev({}).lastTs, 0);
  assert.equal(ev({ ts: 100 }).lastTs, 100);
  assert.equal(ev({ ts: 50 }).lastTs, 100);
  assert.equal(ev({ ts: 200, replay: true }).lastTs, 200);
  assert.equal(ev({ ts: 0 }).lastTs, 200);
});

test('upsertSession: dormant comes from session events; a live (non-replay) agent event wakes it', () => {
  const sessions = new Map();
  const ev = (o) => SM.upsertSession(sessions, { source: 'cli', sessionId: 'x', ...o });
  assert.equal(ev({ kind: 'session', dormant: true }).dormant, true);
  assert.equal(ev({ kind: 'session' }).dormant, true); // dormant unset: unchanged
  assert.equal(ev({ kind: 'agent', replay: true }).dormant, true); // history replay keeps it dormant
  assert.equal(ev({ kind: 'agent' }).dormant, false);
  assert.equal(ev({ kind: 'session', dormant: 1 }).dormant, true);
  assert.equal(ev({ kind: 'session', dormant: false }).dormant, false);
  assert.equal(ev({ kind: 'other' }).dormant, false);
  // A session first seen through a replayed agent event has no dormant flag at all.
  assert.equal(SM.upsertSession(sessions, { kind: 'agent', replay: true, source: 'cli', sessionId: 'y' }).dormant, undefined);
});
// ─────────────────────────────────────────────────────────

// ───── Shared merge: the app's hub and the page ────────────────────────────────────────────────────
// The hub merge as the former JavaScript main process wrote it inline before it moved to SessionModel.hubSession, kept verbatim as
// the reference the shared version must match.
function oldHub(prev, ev) {
  prev = prev || {};
  return {
    ...prev, kind: 'session', source: ev.source, sessionId: ev.sessionId, projectKey: ev.projectKey || prev.projectKey,
    project: ev.project || prev.project, root: ev.root || prev.root, title: ev.title || prev.title,
    ts: Math.max(prev.ts || 0, ev.ts || 0) || undefined,
    firstPrompt: ev.firstPrompt || prev.firstPrompt,
    dormant: ev.kind === 'agent' ? false : (ev.dormant === true || !!prev.dormant),
  };
}
// What survives the IPC snapshot: undefined-valued keys read the same as missing ones.
const plain = (o) => JSON.parse(JSON.stringify(o));

// A deterministic stream of watcher-shaped events over a few sessions.
function eventStream(n, seed = 7) {
  let x = seed;
  const rnd = (k) => { x = (x * 1103515245 + 12345) % 2147483648; return (x >>> 16) % k; };
  const pick = (arr) => arr[rnd(arr.length)];
  const out = [];
  for (let i = 0; i < n; i++) {
    const ev = { kind: pick(['agent', 'agent', 'session']), source: pick(['cli', 'vscode']), sessionId: pick(['a', 'b']) };
    for (const f of SM.SESSION_FIELDS) { const v = pick([undefined, '', null, `${f}-${rnd(4)}`]); if (v !== undefined) ev[f] = v; }
    const ts = pick([undefined, 0, 1000 + rnd(500)]);
    if (ts !== undefined) ev.ts = ts;
    if (ev.kind === 'session') { const d = pick([undefined, true, false]); if (d !== undefined) ev.dormant = d; }
    if (ev.kind === 'agent' && rnd(2)) ev.replay = true;
    out.push(ev);
  }
  return out;
}

test('hubSession matches the hub merge main.js had inline, event for event', () => {
  const hub = new Map(), ref = new Map();
  for (const ev of eventStream(400)) {
    const k = SM.sessionKey(ev);
    hub.set(k, SM.hubSession(hub.get(k), ev));
    ref.set(k, oldHub(ref.get(k), ev));
    assert.deepEqual(plain(hub.get(k)), plain(ref.get(k)));
  }
  assert.equal(hub.size, 4);
});

test('the hub and the page merge the same events to the same shared fields', () => {
  const hub = new Map(), page = new Map();
  for (const ev of eventStream(400, 11)) {
    const k = SM.sessionKey(ev);
    hub.set(k, SM.hubSession(hub.get(k), ev));
    const s = SM.upsertSession(page, ev);
    const h = hub.get(k);
    for (const f of SM.SESSION_FIELDS) assert.equal(s[f] || null, h[f] || null, f);
    assert.equal(s.lastTs, h.ts || 0);
    assert.equal(s.key, k);
  }
  // A window reloaded from the hub's snapshot (sessions, then replayed agents) has the same fields too.
  const reloaded = new Map();
  for (const rec of hub.values()) SM.upsertSession(reloaded, plain(rec));
  for (const [k, s] of page) {
    const r = reloaded.get(k);
    for (const f of SM.SESSION_FIELDS) assert.equal(r[f] || null, s[f] || null, f);
    assert.equal(r.lastTs, s.lastTs);
  }
});

test('hubSession keeps its own dormant rule: any agent event clears it, only dormant:true sets it', () => {
  let h;
  const ev = (o) => (h = SM.hubSession(h, { source: 'cli', sessionId: 'x', ...o }));
  assert.equal(ev({ kind: 'session' }).dormant, false);
  assert.equal(ev({ kind: 'session', dormant: true }).dormant, true);
  assert.equal(ev({ kind: 'session', dormant: false }).dormant, true); // unlike upsertSession
  assert.equal(ev({ kind: 'agent', replay: true }).dormant, false); // unlike upsertSession
  assert.equal(ev({ kind: 'session', dormant: 1 }).dormant, false); // only true itself sets it
  assert.equal(ev({}).ts, undefined);
  assert.equal(ev({ ts: 9 }).ts, 9);
  assert.equal(ev({ ts: 3 }).ts, 9);
  assert.equal(h.kind, 'session');
});

test('mergeSessionFacts: non-empty fields win, empty ones never clear, the later timestamp is returned', () => {
  const s = { title: 'T' };
  assert.equal(SM.mergeSessionFacts(s, { title: '', project: 'C:\\p', ts: 5 }, 9), 9);
  assert.deepEqual(s, { title: 'T', project: 'C:\\p' });
  assert.equal(SM.mergeSessionFacts(s, { title: 'U', ts: 12 }, 9), 12);
  assert.equal(s.title, 'U');
  assert.equal(SM.mergeSessionFacts({}, {}, undefined), 0);
});
// ─────────────────────────────────────────────────────────

// ───── nextChange: when the page must re-render with no new event ────────────────────────────────────
test('nextChange: the first moment display() flips for a quiet agent, Infinity when nothing will', () => {
  const run = agent({ ts: T - 5 * SEC });
  assert.equal(SM.nextChange(ctx(), new Map([['a', session({}, run)]])), T - 5 * SEC + 20 * SEC + 1);
  // Already "Quiet": next it goes Asleep.
  const quiet = agent({ ts: T - 60 * SEC });
  assert.equal(SM.nextChange(ctx(), new Map([['a', session({}, quiet)]])), T - 60 * SEC + 30 * MIN + 1);
  const think = agent({ state: 'thinking', ts: T - 5 * SEC });
  assert.equal(SM.nextChange(ctx(), new Map([['a', session({}, think)]])), T - 5 * SEC + 30 * MIN + 1);
  const asleep = agent({ ts: T - 31 * MIN });
  const done = agent({ id: 'x', state: 'done', ts: T });
  assert.equal(SM.nextChange(ctx(), new Map([['a', session({}, asleep, done)]])), Infinity);
  // A prompt held for the agent keeps it "needs you" however long it waits.
  const held = agent({ state: 'needs-you', ts: T - 5 * SEC });
  const asks = asksOf({ sessionId: 's1', agentId: 'main', tool: 'Bash' });
  assert.equal(SM.nextChange(ctx({ asks }), new Map([['a', session({}, held)]])), Infinity);
  assert.equal(SM.nextChange(ctx(), new Map([['a', session({}, held)]])), T - 5 * SEC + 30 * MIN + 1);
});

test('nextChange agrees with display(): nothing flips before it, something flips at it', () => {
  const agents = [
    agent({ id: 'a', ts: T - 3 * SEC }), agent({ id: 'b', ts: T - 25 * SEC, tool: 'Bash' }),
    agent({ id: 'c', state: 'thinking', ts: T - 10 * MIN }), agent({ id: 'd', state: 'needs-you', ts: T - 29 * MIN }),
    agent({ id: 'e', state: 'done', ts: T - 1 * SEC }),
  ];
  const s = session({}, ...agents);
  const all = new Map([['s', s]]);
  const view = (now) => agents.map((a) => SM.display(ctx({ now }), s, a));
  let now = T;
  for (let step = 0; step < 6; step++) {
    const next = SM.nextChange(ctx({ now }), all);
    if (next === Infinity) break;
    assert.deepEqual(view(next - 1), view(now), `no flip before ${next - T}`);
    assert.notDeepEqual(view(next), view(now), `a flip at ${next - T}`);
    now = next;
  }
});
// ─────────────────────────────────────────────────────────

test('savedChat: a selected session wins over the New session screen', () => {
  assert.deepEqual(SM.savedChat('sdk|a', 'C:\\r', 'C:\\x'), { session: 'sdk|a', sessionFolder: 'C:\\r', newIn: null });
  assert.deepEqual(SM.savedChat(null, null, 'C:\\x'), { session: null, sessionFolder: null, newIn: 'C:\\x' });
  assert.deepEqual(SM.savedChat(null, null, null), { session: null, sessionFolder: null, newIn: null });
});

test('restorePick: the saved session takes over only the untouched New session screen it opened on', () => {
  const base = { key: 'sdk|a', listed: true, selected: null, newFor: 'C:\\r', openedOn: 'C:\\r', draft: '' };
  assert.equal(SM.restorePick(base), true);
  assert.equal(SM.restorePick({ ...base, listed: false }), false); // not listed by the watcher yet
  assert.equal(SM.restorePick({ ...base, selected: 'sdk|b' }), false); // the user picked another session
  assert.equal(SM.restorePick({ ...base, newFor: 'C:\\other' }), false); // moved to another folder
  assert.equal(SM.restorePick({ ...base, newFor: null }), false); // left the New session screen
  assert.equal(SM.restorePick({ ...base, draft: 'hi' }), false); // started typing
  assert.equal(SM.restorePick({ ...base, key: null }), false);
});

test('adoptStarts: each started chat swaps its own tab for its session once listed, others untouched', () => {
  const starting = new Map([['a', { sessionId: 'sa' }], ['b', { sessionId: null }], ['c', { sessionId: 'sc' }]]);
  const sessions = new Map([['sdk|sa', { key: 'sdk|sa', sessionId: 'sa' }], ['sdk|x', { key: 'sdk|x', sessionId: 'sx' }]]);
  const r = SM.adoptStarts(starting, sessions, ['sdk|x', 'start:a', 'file:C:\f.txt', 'start:b', 'start:c']);
  assert.deepEqual(r.tabs, ['sdk|x', 'sdk|sa', 'file:C:\f.txt', 'start:b', 'start:c']); // same slot; b has no id yet, c not listed yet
  assert.deepEqual(r.adopted, [{ id: 'a', from: 'start:a', key: 'sdk|sa' }]);
});

test('adoptStarts: B listed first leaves A waiting, and a session already open as a tab is not doubled', () => {
  const starting = new Map([['a', { sessionId: 'sa' }], ['b', { sessionId: 'sb' }]]);
  const onlyB = new Map([['sdk|sb', { key: 'sdk|sb', sessionId: 'sb' }]]);
  const r = SM.adoptStarts(starting, onlyB, ['start:a', 'start:b']);
  assert.deepEqual(r.tabs, ['start:a', 'sdk|sb']);
  assert.deepEqual(r.adopted.map((x) => x.id), ['b']);
  const both = new Map([['sdk|sa', { key: 'sdk|sa', sessionId: 'sa' }]]);
  const r2 = SM.adoptStarts(new Map([['a', { sessionId: 'sa' }]]), both, ['sdk|sa', 'start:a']);
  assert.deepEqual(r2.tabs, ['sdk|sa']);
  assert.equal(SM.startKey('a'), 'start:a');
  assert.equal(SM.isStartKey('start:a'), true);
  assert.equal(SM.isStartKey('sdk|a'), false);
});
