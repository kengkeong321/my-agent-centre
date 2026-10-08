// The transcript module through its interface: JSONL bytes in, the activity pane's payload out.
const test = require('node:test');
const assert = require('node:assert/strict');
const { newTranscript, feed, view } = require('../main/transcript');
const { interpret, newSessionState } = require('../main/interpret');

const classify = (tool) => ({ state: tool === 'Bash' ? 'running' : 'reading', detail: tool });
const noPlans = () => null;

const T0 = '2026-10-02T10:00:00.000Z';
const user = (content, extra = {}) => ({ type: 'user', timestamp: T0, message: { role: 'user', content }, ...extra });
const assistant = (content, model = 'claude-opus-5-5') => ({ type: 'assistant', timestamp: T0, message: { model, content } });
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const toolResult = (id, content, isError = false) => ({ type: 'tool_result', tool_use_id: id, content, is_error: isError });
const jsonl = (...recs) => Buffer.from(recs.map((r) => JSON.stringify(r)).join('\n') + '\n');

function read(...recs) {
  const tools = new Map();
  const t = feed(newTranscript(), jsonl(...recs), tools, classify);
  return view(t, [], tools, noPlans);
}

test('keeps typed prompts and slash commands, drops meta and tool-result records', () => {
  const v = read(
    user('fix the build'),
    user('<command-name>/clear</command-name>'),
    user('caveat', { isMeta: true }),
    user('   '),
    user([{ type: 'text', text: 'second prompt' }]),
  );
  assert.deepEqual(v.items.map((i) => [i.role, i.text]), [['user', 'fix the build'], ['user', '/clear'], ['user', 'second prompt']]);
});

test('a slash command shows as typed, with what it printed', () => {
  const v = read(
    user('<command-message>b2u-spec</command-message>\n<command-name>/b2u-spec</command-name>\n<command-args>login flow</command-args>'),
    { type: 'system', subtype: 'local_command', timestamp: T0, content: '<local-command-stdout>\x1b[1mContext\x1b[22m 12k / 200k</local-command-stdout>' },
    user('<local-command-stderr>/resume isn\'t available in this environment.</local-command-stderr>'),
    { type: 'system', subtype: 'local_command', timestamp: T0, content: '<local-command-stdout>   </local-command-stdout>' },
  );
  assert.deepEqual(v.items.map((i) => [i.role, i.text, !!i.error]), [
    ['user', '/b2u-spec login flow', false],
    ['command-output', 'Context 12k / 200k', false],
    ['command-output', "/resume isn't available in this environment.", true],
  ]);
});

test('pairs a tool result with its call and cleans a subagent report', () => {
  const report = '[Subagent hand-back] preamble\nThe report follows:\n  # Found it\n  line two';
  const v = read(
    assistant([{ type: 'text', text: 'Looking.' }, toolUse('t1', 'Bash', { command: 'ls' }), toolUse('t2', 'Agent', { subagent_type: 'Explore', prompt: 'go' })]),
    user([toolResult('t1', 'a.txt'), toolResult('t2', [{ type: 'text', text: report }])]),
    user([toolResult('missing', 'boom', true)]),
  );
  const [text, bash, agent, err] = v.items;
  assert.equal(text.role, 'assistant');
  assert.deepEqual([bash.state, bash.done, bash.error, bash.result, bash.resultMd], ['running', true, false, 'a.txt', false]);
  assert.deepEqual([agent.done, agent.resultMd, agent.result], [true, true, '# Found it\nline two']);
  assert.deepEqual([err.role, err.text], ['error', 'boom']);
  assert.equal(v.model, 'claude-opus-5-5');
});

test('reading in arbitrary chunks gives the same view as one read, even mid-character', () => {
  const bytes = jsonl(
    user('héllo — 世界 🚀'),
    assistant([{ type: 'text', text: 'ünïcødé reply ✓' }, toolUse('t1', 'Read', { file_path: 'C:/x/é.md' })]),
    user([toolResult('t1', 'contents 世界')]),
    assistant([{ type: 'text', text: 'done' }], 'claude-sonnet-5-5'),
  );
  const whole = read(...bytes.toString('utf8').trim().split('\n').map((l) => JSON.parse(l)));
  for (const size of [1, 2, 3, 5, 7, 64]) {
    const tools = new Map();
    const t = newTranscript();
    for (let i = 0; i < bytes.length; i += size) feed(t, bytes.subarray(i, i + size), tools, classify);
    assert.deepEqual(view(t, [], tools, noPlans), whole, `chunk size ${size}`);
  }
});

test('a last line without its newline is read once, not again when the newline arrives', () => {
  const tools = new Map();
  const t = newTranscript();
  feed(t, Buffer.from(JSON.stringify(user('one'))), tools, classify);
  assert.equal(t.items.length, 1);
  feed(t, Buffer.from('\n' + JSON.stringify(user('two')) + '\n'), tools, classify);
  assert.deepEqual(t.items.map((i) => i.text), ['one', 'two']);
});

test('nests a subagent under the call that started it, and a nested subagent under that one', () => {
  const tools = new Map();
  const main = feed(newTranscript(), jsonl(assistant([toolUse('spawn1', 'Agent', { subagent_type: 'Explore', description: 'scan' })])), tools, classify);
  const inner = feed(newTranscript(), jsonl(assistant([{ type: 'text', text: 'deep result' }])), tools, classify);
  const outer = feed(newTranscript(), jsonl(assistant([toolUse('spawn2', 'Task', { subagent_type: 'Plan' })])), tools, classify);
  const v = view(main, [{ toolUseId: 'spawn2', transcript: inner }, { toolUseId: 'spawn1', transcript: outer }], tools, noPlans);
  assert.equal(v.items[0].children[0].id, 'spawn2');
  assert.equal(v.items[0].children[0].children[0].text, 'deep result');
});

test('plans carry their approval status, and an unshown plan file is a draft', () => {
  const tools = new Map();
  const t = feed(newTranscript(), jsonl(
    assistant([toolUse('p1', 'ExitPlanMode', { plan: '# First plan\nbody' })]),
    user([toolResult('p1', 'User rejected', true)]),
    assistant([toolUse('p2', 'ExitPlanMode', { plan: '# Second plan' })]),
    assistant([toolUse('w1', 'Write', { file_path: 'C:/Users/me/.claude/plans/next.md', content: 'x' })]),
  ), tools, classify);
  const v = view(t, [], tools, (file) => (file.endsWith('next.md') ? '# Draft plan\n...' : null));
  assert.deepEqual(v.plans.map((p) => [p.kind, p.title, p.status]), [
    ['plan', 'First plan', 'Not approved'],
    ['plan', 'Second plan', 'Awaiting approval'],
    ['draft', 'Draft plan', 'Draft'],
  ]);
});

test('collects each distinct sql block once, labelled with the agent that wrote it', () => {
  const tools = new Map();
  const main = feed(newTranscript(), jsonl(
    assistant([{ type: 'text', text: 'Run:\n```sql\nSELECT 1;\n```' }]),
    assistant([{ type: 'text', text: 'Again:\n```sql\nSELECT 1;\n```' }, toolUse('a1', 'Agent', { subagent_type: 'bantu-db', description: 'schema' })]),
  ), tools, classify);
  const sub = feed(newTranscript(), jsonl(assistant([{ type: 'text', text: '```SQL\nSHOW TABLES;\n```' }])), tools, classify);
  const v = view(main, [{ toolUseId: 'a1', transcript: sub }], tools, noPlans);
  assert.deepEqual(v.sql.map((s) => [s.agent, s.sql]), [['Main agent', 'SELECT 1;'], ['bantu-db · schema', 'SHOW TABLES;']]);
});

test('limit keeps the newest items and reports the cut', () => {
  const tools = new Map();
  const t = feed(newTranscript(), jsonl(...[1, 2, 3, 4, 5].map((n) => user(`p${n}`))), tools, classify);
  const v = view(t, [], tools, noPlans, 2);
  assert.deepEqual([v.items.map((i) => i.text), v.truncated], [['p4', 'p5'], true]);
});

test('the live interpreter applies the same prompt rule', () => {
  const run = (rec) => interpret(newSessionState(), 'main', rec, classify);
  assert.deepEqual(run(user('caveat', { isMeta: true })), []);
  assert.deepEqual(run(user('<command-name>/clear</command-name>')), []);
  assert.equal(run(user('fix it'))[0].prompt, true);
  assert.equal(run(user('line one\nline two'))[0].text, 'line one\nline two'); // the whole prompt, for the office pop-up
  assert.equal(run(user('[Request interrupted by user]'))[0].detail, 'Interrupted');
  assert.equal(run(user([toolResult('x', 'bad', true)], { isMeta: true }))[0].state, 'error');
});

test('a message to a teammate carries whom it is for and what it says', () => {
  const run = (input) => interpret(newSessionState(), 'a1', assistant([toolUse('m1', 'SendMessage', input)]), classify)[0];
  assert.deepEqual(run({ to: 'bantu-db', message: 'need the   column list' }).msg, { to: 'bantu-db', text: 'need the column list' });
  assert.deepEqual(run({ to: 'main', message: { type: 'x' }, summary: 'status' }).msg, { to: 'main', text: 'status' });
  assert.equal(run({ message: 'no receiver' }).msg, undefined);
  assert.equal(interpret(newSessionState(), 'a1', assistant([toolUse('b1', 'Bash', { command: 'ls' })]), classify)[0].msg, undefined);
});
