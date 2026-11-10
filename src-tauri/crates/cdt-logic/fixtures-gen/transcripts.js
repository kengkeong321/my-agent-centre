// Golden fixtures for interpret / transcript: synthetic transcripts built from the record shapes Claude
// Code writes (no real chat content), run through the real main/interpret.js and main/transcript.js with
// the shipped config.json classifier. Writes tests/fixtures/transcripts/<case>/*.jsonl and
// tests/fixtures/transcripts/<case>.expected.json.
//
//   node src-tauri/crates/cdt-logic/fixtures-gen/transcripts.js
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..', '..');
const { makeClassifier } = require(path.join(ROOT, 'main', 'classify'));
const { interpret, newSessionState } = require(path.join(ROOT, 'main', 'interpret'));
const { newTranscript, feed, view } = require(path.join(ROOT, 'main', 'transcript'));
const OUT = path.join(__dirname, '..', 'tests', 'fixtures', 'transcripts');

const console_warn = console.warn;
console.warn = () => {};
const classify = makeClassifier(require(path.join(ROOT, 'config.json')));
console.warn = console_warn;

// ───── Record builders (shapes from real transcripts) ────────────────────────────────────────────────────
const CWD = 'C:\\Users\\dev\\Projects\\Sample App';
const SID = '11111111-2222-3333-4444-555555555555';
let clock = Date.parse('2026-10-02T09:00:00.000Z');
let uuidN = 0;
const ts = () => new Date((clock += 1500)).toISOString();
const uuid = () => `00000000-0000-0000-0000-${String(++uuidN).padStart(12, '0')}`;
const meta = (o) => ({ parentUuid: uuidN ? `00000000-0000-0000-0000-${String(uuidN).padStart(12, '0')}` : null, isSidechain: false, ...o, uuid: uuid(), timestamp: ts(), userType: 'external', entrypoint: 'claude-vscode', cwd: CWD, sessionId: SID, version: '2.1.247', gitBranch: 'main', slug: 'sample-slug' });
const user = (content, extra = {}) => ({ type: 'user', ...meta({ promptId: 'p1', message: { role: 'user', content }, permissionMode: 'default', promptSource: 'user', ...extra }) });
const result = (id, content, isError) => user([{ tool_use_id: id, type: 'tool_result', content, ...(isError === undefined ? {} : { is_error: isError }) }], { toolUseResult: { stdout: '', stderr: '', interrupted: false, isImage: false } });
let msgN = 0;
const assistant = (content, stop = null, model = 'claude-opus-5-5') => ({
  type: 'assistant',
  ...meta({
    message: { type: 'message', model, id: `msg_${++msgN}`, role: 'assistant', content, container: null, stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 1.0 } },
    requestId: `req_${msgN}`,
  }),
});
const tu = (id, name, input) => ({ type: 'tool_use', id, name, input, caller: { type: 'direct' } });
const text = (t) => ({ type: 'text', text: t });
const think = (t) => ({ type: 'thinking', thinking: t, signature: 'sig' });
const attachment = (a) => ({ type: 'attachment', ...meta({ attachment: a }) });
const system = (subtype, extra) => ({ type: 'system', ...meta({ subtype, level: 'info', ...extra }) });
const note = (id, status = 'completed') => `<task-notification>\n<task-id>${id}</task-id>\n<output-file>C:/Temp/${id}.output</output-file>\n<status>${status}</status>\n<summary>done</summary>\n</task-notification>`;
const handBack = (body) => `[Subagent hand-back] The agent finished.\nThe report follows: (verbatim)\n${body.split('\n').map((l) => (l ? `    ${l}` : l)).join('\n')}`;
// ─────────────────────────────────────────────────────────

// ───── Cases ────────────────────────────────────────────────────
const cases = {};

cases.basic = {
  main: [
    { type: 'queue-operation', operation: 'enqueue', timestamp: ts(), sessionId: SID, content: 'Fix the login bug' },
    { type: 'mode', mode: 'default', sessionId: SID },
    user('Fix the login bug in   src/auth.ts\n\nIt fails on empty passwords.'),
    attachment({ type: 'output_style', style: 'default', turnReminder: false }),
    attachment({ type: 'hook_success', hookName: 'PreToolUse', toolUseID: 'toolu_01', hookEvent: 'PreToolUse', content: '', stdout: '', stderr: '', exitCode: 0, command: 'x', durationMs: 3 }),
    assistant([think('Let me look at the auth module first.\n\nThen the tests.'), text('Looking at the auth module.'), tu('toolu_01', 'Read', { file_path: 'C:\\Users\\dev\\Projects\\Sample App\\src\\auth.ts' })], 'tool_use'),
    result('toolu_01', '1\texport function login() {}\n2\t'),
    assistant([tu('toolu_02', 'Grep', { pattern: 'password\\s*===', path: 'C:/Users/dev/Projects/Sample App/src', output_mode: 'content', '-n': true })], 'tool_use'),
    result('toolu_02', [{ type: 'text', text: 'src/auth.ts:12: if (password === "") {' }]),
    assistant([tu('toolu_03', 'Edit', { file_path: 'C:\\Users\\dev\\Projects\\Sample App\\src\\auth.ts', old_string: 'if (password === "") {\n  return true;', new_string: 'if (!password) {\n  return false;', replace_all: false })], 'tool_use'),
    result('toolu_03', 'The file has been updated.'),
    assistant([tu('toolu_04', 'Bash', { command: 'npm test -- --run auth', description: 'Run the auth tests', timeout: 120000 })], 'tool_use'),
    result('toolu_04', 'FAIL src/auth.test.ts\n  ✕ rejects empty (3 ms)', true),
    assistant([tu('toolu_05', 'PowerShell', { command: 'git status; git diff --stat', description: '  Check the diff  ' })], 'tool_use'),
    result('toolu_05', ' M src/auth.ts\n 1 file changed'),
    assistant([text('Fixed: empty passwords are now rejected.\n\n```sql\nSELECT id FROM users WHERE password = \'\';\n```\n\nRun that to find affected rows.')], 'end_turn'),
    { type: 'ai-title', aiTitle: 'Fix login bug for empty passwords', sessionId: SID },
    { type: 'last-prompt', lastPrompt: 'Fix the login bug', leafUuid: 'x', sessionId: SID },
    user('[Request interrupted by user]'),
    user('<command-message>review</command-message>\n<command-name>/review</command-name>\n<command-args>  src/auth.ts  </command-args>'),
    system('local_command', { content: '<local-command-stdout>\u001b[1mReview\u001b[22m done\n</local-command-stdout>' }),
    user('<local-command-stderr>Unknown command: /nope</local-command-stderr>'),
    system('stop_hook_summary', { hookCount: 1, hookInfos: [], hookErrors: [], preventedContinuation: false, stopReason: '', hasOutput: false }),
    user('caveat text', { isMeta: true }),
    { type: 'custom-title', customTitle: 'Login fix', sessionId: SID },
  ],
};

cases.agents = {
  main: [
    user('Audit the payments module with two agents'),
    assistant([text('Starting two agents.'), tu('toolu_a1', 'Agent', { subagent_type: 'Explore', description: 'Map payments', prompt: 'Map every file under src/payments.\nReport the entry points.' }), tu('toolu_a2', 'Task', { subagent_type: 'bantu-db', description: 'Check schema', prompt: 'p'.repeat(4500), run_in_background: true })], 'tool_use'),
    result('toolu_a2', [{ type: 'text', text: 'Async agent launched successfully. (This tool result is internal metadata.)\nagentId: a1b8022b1d792c2aa (internal ID - do not mention to user.)' }]),
    result('toolu_a1', [{ type: 'text', text: handBack('# Payments map\n\n- src/payments/index.ts\n  - charge()\n- src/payments/refund.ts') }]),
    assistant([tu('toolu_m1', 'SendMessage', { to: 'bantu-db', message: 'Also check   the refunds table', summary: 'refunds' }), tu('toolu_m2', 'SendMessage', { to: 'main', message: { type: 'shutdown_request' }, summary: '' })], 'tool_use'),
    result('toolu_m1', 'Message queued'),
    assistant([text('Waiting on the schema agent.')], 'end_turn'),
    attachment({ type: 'queued_command', prompt: note('a1b8022b1d792c2aa'), commandMode: 'task-notification' }),
    user(note('a1b8022b1d792c2aa')),
    assistant([text('All done.')], 'end_turn'),
  ],
  subs: {
    'agent-aexplore': {
      toolUseId: 'toolu_a1',
      records: [
        user('Map every file under src/payments.\nReport the entry points.'),
        assistant([tu('toolu_s1', 'Glob', { pattern: 'src/payments/**/*.ts' }), tu('toolu_s2', 'Task', { subagent_type: 'Plan', description: 'nested' })], 'tool_use', 'claude-sonnet-5-5'),
        result('toolu_s1', 'src/payments/index.ts\nsrc/payments/refund.ts'),
        assistant([text('```SQL\nSHOW TABLES;\n```\nand\n```sql   \n  \n```')], 'end_turn', 'claude-sonnet-5-5'),
      ],
    },
    'agent-anested': {
      toolUseId: 'toolu_s2',
      records: [user('nested task'), assistant([text('```sql\nSELECT 1;\n```')], 'end_turn')],
    },
    'agent-adb': {
      toolUseId: 'toolu_a2',
      records: [
        user('p'.repeat(4500)),
        assistant([tu('toolu_d1', 'mcp__mysql__query', { sql: 'SHOW COLUMNS FROM refunds' }), tu('toolu_d2', 'mcp__claude_ai_Figma__get_screenshot', { nodeId: '1:2' })], 'tool_use'),
        result('toolu_d1', 'id int\namount decimal'),
        result('toolu_d2', 'Permission denied', true),
        assistant([text('Schema is fine.\n```sql\nALTER TABLE refunds ADD COLUMN reason VARCHAR(200);\n```')], 'end_turn'),
      ],
    },
    'agent-orphan': { toolUseId: null, records: [user('no meta yet')] },
  },
};

cases.plans = {
  main: [
    user('Plan the migration'),
    assistant([tu('toolu_p0', 'Write', { file_path: 'C:\\Users\\dev\\.claude\\plans\\migration-plan.md', content: '# Draft\nold' })], 'tool_use'),
    result('toolu_p0', 'File created'),
    assistant([tu('toolu_p1', 'ExitPlanMode', { plan: '# Migration plan\n\n1. Back up\n2. Migrate' })], 'tool_use'),
    result('toolu_p1', 'User rejected the plan', true),
    assistant([tu('toolu_p2', 'ExitPlanMode', { plan: '#   \nno title here' })], 'tool_use'),
    result('toolu_p2', 'User approved'),
    assistant([tu('toolu_p3', 'ExitPlanMode', { plan: '# Migration plan\n\n1. Back up\n2. Migrate' })], 'tool_use'),
    assistant([tu('toolu_p4', 'Edit', { file_path: 'C:/Users/dev/.CLAUDE/Plans/second.MD', old_string: 'a', new_string: 'b' }), tu('toolu_p5', 'MultiEdit', { file_path: 'C:/x/.claude/plans/third.md', edits: [{ old_string: 'one\ntwo', new_string: 'uno' }, { old_string: 'x', new_string: 'y' }] })], 'tool_use'),
    assistant([tu('toolu_t1', 'TodoWrite', { todos: [{ content: 'Back up', status: 'completed', activeForm: 'Backing up' }, { activeForm: 'Migrating' }, { content: '' }] })], 'tool_use'),
    assistant([tu('toolu_q1', 'AskUserQuestion', { questions: [{ header: 'Target', question: 'Which DB?', options: [{ label: 'MySQL', description: '8.0' }, { label: 'Postgres' }], multiSelect: false }, { question: 'Now?' }] })], 'tool_use'),
    result('toolu_q1', 'User answered: MySQL'),
    assistant([tu('toolu_w1', 'WebFetch', { url: 'https://example.com/docs', prompt: 'Summarise' })], 'tool_use'),
    result('toolu_w1', [{ type: 'text', text: '  The page says:\n\n  hello  ' }]),
    assistant([tu('toolu_k1', 'Skill', { skill: 'agent-skills:plan', args: '' })], 'tool_use'),
    result('toolu_k1', 'Launching skill'),
  ],
  plans: {
    'C:\\Users\\dev\\.claude\\plans\\migration-plan.md': '# Migration plan\n\n1. Back up\n2. Migrate',
    'C:/Users/dev/.CLAUDE/Plans/second.MD': '## Not a title\n# Second draft  \nbody',
    'C:/x/.claude/plans/third.md': '   ',
  },
};

cases.odd = {
  main: [
    user([{ type: 'text', text: 'héllo — 世界 🚀 ' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }, { type: 'text', text: 'second part' }]),
    assistant([{ type: 'redacted_thinking', data: 'x' }, think('   '), text('   '), text('Reply with emoji 🚀 and a lone escape follows')], null),
    '{"type":"user","timestamp":"2026-10-02T09:59:00.000Z","message":{"role":"user","content":"cut emoji \\ud83d here"}}',
    'not json at all',
    '',
    assistant([tu('toolu_x1', 'NotebookEdit', { notebook_path: 'C:/n/b.ipynb', '2': 'two', '10': 'ten', b: 1.5, a: null, e: '', n: [1, { z: 2 }], big: 1e21, small: 1e-7 })], 'tool_use'),
    assistant([tu('toolu_x2', 'Bash', { command: 'dotnet build -c Release' })], 'tool_use'),
    result('toolu_x2', 'Command running in background with ID: bb5z7xg0p. Output is being written to: C:\\Temp\\x.output'),
    assistant([tu('toolu_x3', 'Workflow', { script: 'x' })], 'tool_use'),
    result('toolu_x3', 'Workflow launched in background. Task ID: wegjzox2n\nSummary: audit'),
    assistant([text('Background work started.')], 'end_turn'),
    user(note('bb5z7xg0p', 'failed')),
    assistant([text('One left.')], 'end_turn'),
    assistant([tu('toolu_x4', 'Write', { file_path: 'C:/a/b.txt', content: 'w'.repeat(3100) })], 'tool_use'),
    assistant([tu('toolu_x5', 'ExitPlanMode', { plan: 'x'.repeat(9000) })], 'tool_use'),
    result('toolu_x5', 'y'.repeat(2000)),
    assistant([tu('toolu_x6', 'Agent', { prompt: 42, description: 'numeric prompt' })], 'tool_use'),
    result('toolu_x6', [{ type: 'text', text: 'z'.repeat(9000) }]),
    result('toolu_none', [{ type: 'text', text: 'first' }, { type: 'image' }, { type: 'text', text: 'second' }], true),
    result('toolu_none2', '', true),
    user('   <not a prompt>'),
    { type: 'user', message: { role: 'user', content: 'no timestamp' } },
    { type: 'user', timestamp: 'not a date', message: { role: 'user', content: 'bad timestamp' } },
    { type: 'assistant', message: { model: 'claude-haiku-5', content: 'a string, not blocks' } },
    { type: 'assistant', timestamp: ts(), message: { content: [tu('toolu_x7', 'mcp__plugin_claude-mem_mcp-search__search', { query: 'q' }), tu('toolu_x8', 'Grep', { pattern: 'a"b' }), tu('toolu_x9', 'Agent', { subagent_type: 'Explore' }), { type: 'tool_use', id: 'toolu_x10', name: 'Read' }] } },
  ],
  tail: '{"type":"user","timestamp":"2026-10-02T10:30:00.000Z","message":{"role":"user","content":"tail without newline"}}',
};
// ─────────────────────────────────────────────────────────

// ───── Run ────────────────────────────────────────────────────
const lineOf = (r) => (typeof r === 'string' ? r : JSON.stringify(r));
const fileText = (recs, tail = '') => recs.map(lineOf).join('\n') + '\n' + tail;

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
for (const [name, c] of Object.entries(cases)) {
  const dir = path.join(OUT, name);
  fs.mkdirSync(dir, { recursive: true });
  const files = [{ file: 'main.jsonl', agentId: 'main', text: fileText(c.main, c.tail || '') }];
  for (const [sub, s] of Object.entries(c.subs || {})) files.push({ file: `${sub}.jsonl`, agentId: sub.replace(/^agent-/, ''), toolUseId: s.toolUseId, text: fileText(s.records) });
  for (const f of files) fs.writeFileSync(path.join(dir, f.file), f.text);

  // interpret: one session state for the whole session, each file's records in order, as the watcher does.
  const sess = newSessionState();
  const changes = [];
  for (const f of files) {
    for (const line of f.text.split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      changes.push({ file: f.file, out: interpret(sess, f.agentId, o, classify) });
    }
  }
  const state = { owner: [...sess.owner], spawns: [...sess.spawns], tools: [...sess.tools], bg: [...sess.bg.keys()] };

  // transcript: fed in uneven chunks, then viewed whole and with a small limit.
  const tools = new Map();
  const ts = files.map((f) => {
    const t = newTranscript();
    const bytes = Buffer.from(f.text, 'utf8');
    for (let i = 0, k = 1; i < bytes.length; i += k, k = (k * 7) % 61 + 1) feed(t, bytes.subarray(i, i + k), tools, classify);
    return t;
  });
  const subs = files.slice(1).map((f, i) => ({ toolUseId: f.toolUseId, transcript: ts[i + 1] }));
  const plans = c.plans || {};
  const readPlan = (p) => (Object.prototype.hasOwnProperty.call(plans, p) ? plans[p] : null);
  const full = JSON.parse(JSON.stringify(view(ts[0], subs, tools, readPlan)));
  const small = JSON.parse(JSON.stringify(view(ts[0], subs, tools, readPlan, 3)));
  const rest = Buffer.from(ts[0].rest).toString('base64');
  fs.writeFileSync(path.join(OUT, `${name}.expected.json`), JSON.stringify({
    files: files.map((f) => ({ file: f.file, agentId: f.agentId, toolUseId: f.toolUseId === undefined ? null : f.toolUseId })),
    plans, changes, state, view: full, viewSmall: small, rest,
  }, null, 1));
  console.log(name, 'items', full.items.length, 'changes', changes.length);
}
// ─────────────────────────────────────────────────────────
