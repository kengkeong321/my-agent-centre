// Record facts (main/record-facts.js): title, cwd, entrypoint / source, the typed prompt and a subagent
// spawn, read from raw JSONL text (string probes) and from parsed records. Samples are built with
// JSON.stringify, so Windows paths carry escaped backslashes exactly as Claude writes them.
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../main/record-facts');
const { interpret, newSessionState, viewOf } = require('../main/interpret');

const line = (o) => JSON.stringify(o) + '\n';
const WIN = 'C:\\Users\\bantu\\Downloads\\My Agent Centre';
const UNC = '\\\\BantuNAS\\IT\\share';
const userRec = (content, o = {}) => ({ type: 'user', cwd: WIN, entrypoint: 'claude-vscode', message: { role: 'user', content }, ...o });
const toolUse = (name, input, id = 'tu1') => ({ type: 'tool_use', id, name, input });
const classify = (tool) => ({ state: 'running', detail: tool });

// ───── Constants ────────────────────────────────────────────────────
test('prompt cut lengths keep their values: 4000 for agent events, 6000 for the pane, 200 for the list', () => {
  assert.equal(F.AGENT_PROMPT_MAX, 4000);
  assert.equal(F.PANE_PROMPT_MAX, 6000);
  assert.equal(F.FIRST_PROMPT_MAX, 200);
  assert.deepEqual(F.SPAWN_TOOLS, ['Agent', 'Task']);
});

test('cut keeps short text and marks a cut one', () => {
  assert.equal(F.cut('abc', 3), 'abc');
  assert.equal(F.cut('abcd', 3), 'abc\n…');
  assert.equal(F.cut(undefined, 3), '');
  assert.equal(F.cut(null, 3), '');
});
// ─────────────────────────────────────────────────────────

// ───── Titles ────────────────────────────────────────────────────
test('titlesIn: ai-title and custom-title lines in file order, a later line wins', () => {
  const text = line({ type: 'ai-title', aiTitle: 'First', sessionId: 's' })
    + line(userRec('hi'))
    + line({ type: 'custom-title', customTitle: 'Mine', sessionId: 's' })
    + line({ type: 'ai-title', aiTitle: 'Second', sessionId: 's' });
  assert.deepEqual(F.titlesIn(text), { aiTitle: 'Second', customTitle: 'Mine' });
});

test('titlesIn: escaped quotes, backslashes and unicode decode; into is merged, not replaced', () => {
  const text = line({ type: 'ai-title', aiTitle: 'Fix "quoted" C:\\path — ✓' });
  assert.deepEqual(F.titlesIn(text), { aiTitle: 'Fix "quoted" C:\\path — ✓', customTitle: null });
  const into = F.titlesIn(line({ type: 'custom-title', customTitle: 'Head' }));
  assert.deepEqual(F.titlesIn(line({ type: 'ai-title', aiTitle: 'Tail' }), into), { aiTitle: 'Tail', customTitle: 'Head' });
  assert.deepEqual(F.titlesIn('', { aiTitle: 'kept', customTitle: null }), { aiTitle: 'kept', customTitle: null });
});

test('titlesIn: garbage, partial lines and titles nested in other text find nothing', () => {
  assert.deepEqual(F.titlesIn('not json {{{ "type":"ai-title"'), { aiTitle: null, customTitle: null });
  assert.deepEqual(F.titlesIn('{"type":"ai-title","aiTitle":"cut off'), { aiTitle: null, customTitle: null });
  // A title quoted inside a prompt is escaped JSON, not a record.
  assert.deepEqual(F.titlesIn(line(userRec('{"type":"ai-title","aiTitle":"fake"}'))), { aiTitle: null, customTitle: null });
});

test('titleOf: ai-title / custom-title records, nothing for empty titles or other records', () => {
  assert.deepEqual(F.titleOf({ type: 'ai-title', aiTitle: 'A' }), { key: 'aiTitle', text: 'A' });
  assert.deepEqual(F.titleOf({ type: 'custom-title', customTitle: 'C' }), { key: 'customTitle', text: 'C' });
  assert.equal(F.titleOf({ type: 'ai-title', aiTitle: '' }), null);
  assert.equal(F.titleOf({ type: 'custom-title' }), null);
  assert.equal(F.titleOf({ type: 'ai-title', customTitle: 'wrong key' }), null);
  assert.equal(F.titleOf(userRec('hi')), null);
  assert.equal(F.titleOf(null), null);
});
// ─────────────────────────────────────────────────────────

// ───── cwd ────────────────────────────────────────────────────
test('cwdIn: Windows paths with escaped backslashes decode; first by default, last on request', () => {
  const text = line(userRec('a')) + line({ ...userRec('b'), cwd: UNC }) + line({ type: 'assistant', cwd: 'D:\\other', message: { content: [] } });
  assert.ok(text.includes('C:\\\\Users\\\\bantu'), 'the raw text carries escaped backslashes');
  assert.equal(F.cwdIn(text), WIN);
  assert.equal(F.cwdIn(text, { last: true }), 'D:\\other');
  assert.equal(F.cwdIn(line({ cwd: UNC })), UNC);
  // Repeated calls do not depend on a previous call's regex position.
  assert.equal(F.cwdIn(text), WIN);
  assert.equal(F.cwdIn(text, { last: true }), 'D:\\other');
});

test('cwdIn: a POSIX path, an escaped quote, an empty cwd', () => {
  assert.equal(F.cwdIn(line({ cwd: '/home/me/repo' })), '/home/me/repo');
  assert.equal(F.cwdIn(line({ cwd: 'C:\\a "b"' })), 'C:\\a "b"');
  assert.equal(F.cwdIn(line({ cwd: '' })), '');
});

test('cwdIn: none, partial or undecodable; lenient keeps the raw text, strict gives null', () => {
  assert.equal(F.cwdIn(''), null);
  assert.equal(F.cwdIn('garbage'), null);
  assert.equal(F.cwdIn('{"type":"user","cwd":"C:\\\\Users\\\\ba'), null); // cut off before its closing quote
  const bad = '{"cwd":"C:\\q"}'; // \q is no JSON escape
  assert.equal(F.cwdIn(bad), 'C:\\q');
  assert.equal(F.cwdIn(bad, { strict: true }), null);
  assert.equal(F.cwdIn(line({ cwd: WIN }), { strict: true }), WIN);
});

test('cwdOf: a record\'s cwd as written, null when missing or empty', () => {
  assert.equal(F.cwdOf(userRec('x')), WIN);
  assert.equal(F.cwdOf({ type: 'ai-title' }), null);
  assert.equal(F.cwdOf({ cwd: '' }), null);
  assert.equal(F.cwdOf(null), null);
});
// ─────────────────────────────────────────────────────────

// ───── Entrypoint / source ────────────────────────────────────────────────────
test('entrypointIn / entrypointOf: the first entrypoint in text, a record\'s own', () => {
  const text = line({ type: 'ai-title', aiTitle: 't' }) + line(userRec('a')) + line(userRec('b', { entrypoint: 'sdk-ts' }));
  assert.equal(F.entrypointIn(text), 'claude-vscode');
  assert.equal(F.entrypointIn(line({ type: 'ai-title', aiTitle: 't' })), null);
  assert.equal(F.entrypointIn('{"entrypoint":"'), null);
  assert.equal(F.entrypointOf(userRec('a', { entrypoint: 'cli' })), 'cli');
  assert.equal(F.entrypointOf({}), null);
});

test('sourceOf: claude-vscode is vscode, cli and none are cli, anything else is sdk', () => {
  assert.equal(F.sourceOf('claude-vscode'), 'vscode');
  assert.equal(F.sourceOf('cli'), 'cli');
  assert.equal(F.sourceOf(null), 'cli');
  assert.equal(F.sourceOf(''), 'cli');
  assert.equal(F.sourceOf('sdk-ts'), 'sdk');
  assert.equal(F.sourceOf('sdk-py'), 'sdk');
});
// ─────────────────────────────────────────────────────────

// ───── Prompts ────────────────────────────────────────────────────
test('promptOf: typed text only — not meta, tool results, <command> wrappers or other records', () => {
  assert.equal(F.promptOf(userRec('  hello  ')), 'hello');
  assert.equal(F.promptOf(userRec([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }])), 'a  b');
  assert.equal(F.promptOf(userRec('meta', { isMeta: true })), null);
  assert.equal(F.promptOf(userRec([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }])), null);
  assert.equal(F.promptOf(userRec('<command-name>/clear</command-name>')), null);
  assert.equal(F.promptOf(userRec('   ')), null);
  assert.equal(F.promptOf({ type: 'assistant', message: { content: 'x' } }), null);
  assert.deepEqual(F.toolResultsOf(userRec([{ type: 'tool_result', tool_use_id: 'x' }, { type: 'text', text: 'y' }])).length, 1);
});

test('firstPromptIn: the first typed prompt, on one line, cut to 200; the last (partial) line is skipped', () => {
  const head = line({ type: 'ai-title', aiTitle: 't' })
    + 'garbage line {{{\n'
    + line(userRec('meta', { isMeta: true }))
    + line(userRec([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }]))
    + line(userRec('  Fix the\n\n   login   bug  '))
    + line(userRec('second'));
  assert.equal(F.firstPromptIn(head), 'Fix the login bug');
  assert.equal(F.firstPromptIn(line(userRec('x'.repeat(500)))), 'x'.repeat(200));
  assert.equal(F.firstPromptIn(JSON.stringify(userRec('no newline yet'))), null);
  assert.equal(F.firstPromptIn(''), null);
  assert.equal(F.firstPromptIn('{"type":"user","message":{"content":"cut\n'), null);
});

test('headPromptOf: a subagent\'s task from its first line, cut to 4000; anything else is empty', () => {
  assert.equal(F.headPromptOf(line(userRec('Do the task')) + line(userRec('later'))), 'Do the task');
  const long = F.headPromptOf(line(userRec('y'.repeat(5000))));
  assert.equal(long, 'y'.repeat(4000) + '\n…');
  assert.equal(F.headPromptOf(JSON.stringify(userRec('no newline'))), '');
  assert.equal(F.headPromptOf('\n' + line(userRec('second line only'))), '');
  assert.equal(F.headPromptOf('garbage\n'), '');
  assert.equal(F.headPromptOf('null\n'), '');
  assert.equal(F.headPromptOf(line({ type: 'assistant', message: { content: [] } })), '');
  assert.equal(F.headPromptOf(''), '');
});
// ─────────────────────────────────────────────────────────

// ───── Subagent spawn ────────────────────────────────────────────────────
test('spawnOf: Agent and Task calls with their type, label and prompt; other blocks are not spawns', () => {
  const input = { subagent_type: 'Explore', description: 'Find it', prompt: 'Look for X' };
  const want = { agentType: 'Explore', label: 'Find it', prompt: 'Look for X' };
  assert.deepEqual(F.spawnOf(toolUse('Agent', input)), want);
  assert.deepEqual(F.spawnOf(toolUse('Task', input)), want);
  assert.deepEqual(F.spawnOf(toolUse('Task', { name: 'helper' })), { agentType: 'general-purpose', label: 'helper', prompt: '' });
  assert.deepEqual(F.spawnOf({ type: 'tool_use', id: 'x', name: 'Agent' }), { agentType: 'general-purpose', label: '', prompt: '' });
  assert.equal(F.spawnOf(toolUse('Agent', { prompt: 42 })).prompt, '');
  assert.equal(F.spawnOf(toolUse('Bash', { command: 'ls' })), null);
  assert.equal(F.spawnOf({ type: 'text', name: 'Agent', text: 'x' }), null);
  assert.equal(F.spawnOf(null), null);
  assert.ok(F.isSpawnTool('Agent') && F.isSpawnTool('Task') && !F.isSpawnTool('SendMessage'));
});

test('spawn prompt cuts: 4000 on the spawn (agent events), 6000 in the activity pane', () => {
  const prompt = 'p'.repeat(7000);
  assert.equal(F.spawnOf(toolUse('Agent', { prompt })).prompt, 'p'.repeat(4000) + '\n…');
  assert.equal(F.panePromptOf({ prompt }), 'p'.repeat(6000) + '\n…');
  assert.equal(F.panePromptOf({}), '');
  assert.equal(F.panePromptOf(undefined), '');
  // The consumers use them: interpret's spawn record and viewOf's pane text.
  for (const name of ['Agent', 'Task']) {
    const sess = newSessionState();
    interpret(sess, 'main', { type: 'assistant', message: { content: [toolUse(name, { subagent_type: 'qa', prompt }, `id-${name}`)] } }, classify);
    assert.equal(sess.spawns.get(`id-${name}`).prompt.length, 4000 + 2);
    const v = viewOf(name, { subagent_type: 'qa', description: 'd', prompt });
    assert.equal(v.title, 'qa · d');
    assert.equal(v.text.length, 6000 + 2);
  }
});

test('interpret: a typed prompt rides on its event cut to 4000', () => {
  const [ch] = interpret(newSessionState(), 'a1', userRec('q'.repeat(4500)), classify);
  assert.equal(ch.prompt, true);
  assert.equal(ch.text, 'q'.repeat(4000) + '\n…');
});
// ─────────────────────────────────────────────────────────

// ───── Background tasks ────────────────────────────────────────────────────
const AGENT_LAUNCH = 'Async agent launched successfully. (This tool result is internal metadata.)\nagentId: a1b8022b1d792c2aa (internal ID - do not mention to user.)';
const BASH_LAUNCH = 'Command running in background with ID: bb5z7xg0p. Output is being written to: C:\\Temp\\x.output';
const FLOW_LAUNCH = 'Workflow launched in background. Task ID: wegjzox2n\nSummary: audit';
const note = (id, status = 'completed') => `<task-notification>\n<task-id>${id}</task-id>\n<output-file>C:/Temp/${id}.output</output-file>\n<status>${status}</status>\n<summary>done</summary>\n</task-notification>`;

test('backgroundIdOf: the task id of each background launch, null otherwise', () => {
  assert.equal(F.backgroundIdOf(AGENT_LAUNCH), 'a1b8022b1d792c2aa');
  assert.equal(F.backgroundIdOf(BASH_LAUNCH), 'bb5z7xg0p');
  assert.equal(F.backgroundIdOf(FLOW_LAUNCH), 'wegjzox2n');
  assert.equal(F.backgroundIdOf('Agent finished. agentId: abc'), null);
  assert.equal(F.backgroundIdOf(''), null);
});

test('taskNotificationIdOf: the reported task id, null for other text', () => {
  assert.equal(F.taskNotificationIdOf(note('a1b8022b1d792c2aa')), 'a1b8022b1d792c2aa');
  assert.equal(F.taskNotificationIdOf(note('bb5z7xg0p', 'killed')), 'bb5z7xg0p');
  assert.equal(F.taskNotificationIdOf('please read <task-id>x</task-id>'), null);
  assert.equal(F.taskNotificationIdOf(null), null);
});

test('interpret: a main turn end carries the background tasks still running', () => {
  const sess = newSessionState();
  const result = (id, content) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  const end = (text) => interpret(sess, 'main', { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } }, classify)[0];
  interpret(sess, 'main', { type: 'assistant', message: { content: [toolUse('Agent', { prompt: 'a', run_in_background: true }, 't1'), toolUse('Bash', { command: 'x' }, 't2')] } }, classify);
  interpret(sess, 'main', result('t1', [{ type: 'text', text: AGENT_LAUNCH }]), classify);
  interpret(sess, 'main', result('t2', BASH_LAUNCH), classify);
  assert.equal(end('Waiting on two.').pending, 2);
  interpret(sess, 'main', userRec(note('a1b8022b1d792c2aa')), classify);
  assert.equal(end('One left.').pending, 1);
  interpret(sess, 'main', userRec(note('bb5z7xg0p', 'failed')), classify);
  const last = end('All done.');
  assert.equal(last.state, 'done');
  assert.equal(last.pending, 0);
});

test('interpret: a subagent neither counts background tasks nor carries pending', () => {
  const sess = newSessionState();
  interpret(sess, 'a1', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: BASH_LAUNCH }] } }, classify);
  assert.equal(sess.bg.size, 0);
  const ch = interpret(sess, 'a1', { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } }, classify)[0];
  assert.equal(ch.pending, undefined);
});
test('interpret: a task-notification queued mid-turn as an attachment also ends its task', () => {
  const sess = newSessionState();
  interpret(sess, 'main', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: FLOW_LAUNCH }] } }, classify);
  assert.equal(sess.bg.size, 1);
  assert.deepEqual(interpret(sess, 'main', { type: 'attachment', attachment: { type: 'queued_command', prompt: note('wegjzox2n') } }, classify), []);
  assert.equal(sess.bg.size, 0);
});
// ─────────────────────────────────────────────────────────
