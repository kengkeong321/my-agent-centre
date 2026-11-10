// Golden fixtures for the string logic: RegExp construction and matching (jsregex), the Search query
// (renderer/lib/search-query.js), record-facts string probes, classify, clip / cut, sigOf / viewOf /
// previewOf / cleanReply, readonly and the hub merge (renderer/lib/session-model.js), all computed by the
// real JS. Writes tests/fixtures/logic.expected.json.
//
//   node src-tauri/crates/cdt-logic/fixtures-gen/logic.js
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..', '..', '..');
const Q = require(path.join(ROOT, 'renderer', 'lib', 'search-query'));
const SM = require(path.join(ROOT, 'renderer', 'lib', 'session-model'));
const F = require(path.join(ROOT, 'main', 'record-facts'));
const I = require(path.join(ROOT, 'main', 'interpret'));
const R = require(path.join(ROOT, 'main', 'readonly'));
const C = require(path.join(ROOT, 'main', 'classify'));

const warn = console.warn;
console.warn = () => {};
const classify = C.makeClassifier(require(path.join(ROOT, 'config.json')));
console.warn = warn;

// ───── RegExp ────────────────────────────────────────────────────
const INPUTS = [
  'abc ABC aBc', 'foo bar\nbaz qux\r\nend', 'cat cats concat cat_x (cat) écat', 'a1 b22 c333 _x9',
  'tab\there\u00a0nbsp\u2028ls\ufeffbom', 'héllo — 世界 🚀 ok', 'xyx yxy xxyy', '', 'aaa', '{1} } ] {', 'k<a> k k<b>',
  'line1\nline2\rline3\u2029line4', 'me@home you@work', 'ab\nAB\r\nAb', 'p{L} pp \u0001 \u0011 \u0008 \\',
];
const PATTERNS = [
  ['abc', ''], ['abc', 'i'], ['a.c', 'i'], ['^\\w+', 'gm'], ['\\w+$', 'gm'], ['^', 'gm'], ['$', 'gm'], ['^line\\d', 'gm'],
  ['\\bcat\\b', 'g'], ['\\Bat\\B', 'g'], ['\\d{2,}', 'g'], ['\\s+', 'g'], ['\\S+', 'g'], ['[^\\s]+', 'g'], ['.', 'g'], ['.', 'gs'],
  ['[a-c]+', 'gi'], ['[^a-z ]+', 'g'], ['(\\w)(\\w)?', 'g'], ['(?<user>\\w+)@(?<host>\\w+)', 'g'], ['(?<x>a)|(?<x>b)', 'g'],
  ['(a)\\1', 'gi'], ['(x)(y)\\2\\1', 'g'], ['\\1(a)', 'g'], ['(a)|\\1b', 'g'], ['x(?=y)', 'g'], ['x(?!y)', 'g'], ['(?<=x)y', 'g'], ['(?<!x)y', 'g'],
  ['a+?', 'g'], ['a*?b?', 'g'], ['a{2}', 'g'], ['a{1,2}?', 'g'], ['{1}?', ''], ['{', 'g'], ['}', 'g'], [']', 'g'], ['x{1,', 'g'],
  ['\\k<a>', 'g'], ['\\k', 'g'], ['\\c', 'g'], ['\\cA', 'g'], ['[\\c1]', 'g'], ['\\x41', 'gi'], ['\\x4', 'g'], ['\\u0041', 'g'], ['\\u{41}', 'gu'],
  ['\\u{2}', 'g'], ['\\uD83D\\uDE80', 'g'], ['\\u{1F680}', 'gu'], ['\\p{L}+', 'gu'], ['\\P{L}+', 'gu'], ['\\p{Lu}', 'gu'], ['\\p{Script=Han}', 'gu'],
  ['\\p{L}', 'g'], ['[\\p{L}\\p{N}_]+', 'gu'], ['\\01', 'g'], ['\\8', 'g'], ['\\0', 'g'], ['[\\b]', 'g'], ['[\\d-z]', 'g'], ['[-a]', 'g'], ['[a-]', 'g'],
  ['[]', 'g'], ['[^]', 'g'], ['(?:ab|cd)+', 'g'], ['(?i:ab)c', 'g'], ['(?-i:ab)c', 'gi'], ['(?s:.)', 'g'], ['(?m:^l)', 'g'], ['(?=a)*b', 'g'],
  ['(?=a)+a', 'g'], ['\\/', 'g'], ['a|', 'g'], ['|a', 'g'], ['()', 'g'], ['(?:)', 'g'], ['\\w', 'gi'], ['\\W+', 'gi'], ['[\\w]+', 'gi'],
  ['(dotnet\\s+(build|test)|flutter\\s+(analyze|test)|npm\\s+(run\\s+)?test|pytest|jest|vitest)', 'i'], ['(^|&&|;|\\|)\\s*git\\s', 'i'],
  ['^\\s*(grep|rg|find|ls|Select-String|Get-ChildItem|where)\\b', 'i'], ['a', 'y'], ['a', 'gy'],
  // Errors
  ['(', ''], ['(', 'u'], [')', ''], ['*', ''], ['a**', 'u'], ['{1}', ''], ['a{', 'u'], ['{', 'u'], ['}', 'u'], [']', 'u'], ['[', ''], ['[z-a]', ''],
  ['a{2,1}', ''], ['(?', ''], ['(?x)', 'u'], ['(?<1a>x)', ''], ['(?<a>x)(?<a>y)', ''], ['\\k<b>(?<a>x)', ''], ['\\k', 'u'], ['\\k<a', 'u'],
  ['\\c', 'u'], ['[\\c1]', 'u'], ['\\x1', 'u'], ['\\u12', 'u'], ['\\p{Foo}', 'u'], ['\\p{letter}', 'u'], ['[\\d-a]', 'u'], ['\\2(a)', 'u'],
  ['\\01', 'u'], ['\\', ''], ['a\\', 'i'], ['(?<=a)*', ''], ['(?=a)*', 'u'], ['^*', ''], ['\\b+', 'u'], ['(?ii:a)', ''], ['(?-:a)', ''],
  ['(?i-i:a)', ''], ['(?z:a)', ''], ['\\q', 'u'], ['[\\q]', 'u'], ['a\nb(', ''], ['x{1,2', 'u'], ['\\u{110000}', 'u'], ['a|*', ''], ['[\\s-\\d]', 'u'],
  ['(?<a>x)\\k<b>', 'u'], ['(?<>x)', ''], ['[\\p{L}-z]', ''], ['[\\p{L}-z]', 'u'], ['\\p{L', 'u'], ['[\\1]', 'u'], ['[\\8]', 'u'], ['a', 'gg'], ['a', 'x'],
];
function execAll(re, s) {
  const out = [];
  const g = new RegExp(re.source, re.flags.includes('g') || re.flags.includes('y') ? re.flags : re.flags + 'g');
  let m;
  while (out.length < 60 && (m = g.exec(s))) {
    out.push({ index: m.index, text: m[0], groups: m.slice(1).map((x) => (x === undefined ? null : x)), named: m.groups ? Object.fromEntries(Object.entries(m.groups).map(([k, v]) => [k, v === undefined ? null : v])) : null });
    if (m[0] === '') g.lastIndex++;
    if (g.lastIndex > s.length) break;
  }
  return out;
}
const regex = PATTERNS.map(([source, flags]) => {
  let re;
  try { re = new RegExp(source, flags); } catch (e) { return { source, flags, error: e.message }; }
  return { source, flags, runs: INPUTS.map((s) => ({ input: s, test: new RegExp(source, flags).test(s), matches: execAll(re, s) })) };
});
// ─────────────────────────────────────────────────────────

// ───── Search query ────────────────────────────────────────────────────
const TEXTS = [
  'one\r\n    a needle here\r\nneedle',
  '\t\tindented foo = bar;\n' + 'x'.repeat(100) + ' foo ' + 'y'.repeat(300) + '\nfoo',
  'cat cats concat cat_x (cat) écat Cat',
  'héllo 世界 🚀 foo 🚀foo\n😀😀foo',
  'k=v a=b\nkey = value',
  'aaa\n\naaa',
];
const QUERIES = [
  { query: 'foo' }, { query: 'FOO', matchCase: true }, { query: 'foo', wholeWord: true }, { query: 'cat', wholeWord: true }, { query: 'cat', wholeWord: true, matchCase: true },
  { query: '-x', wholeWord: true }, { query: '(\\w+)\\s*=\\s*(\\w+)', regex: true }, { query: '(?<k>\\w+)=(?<v>\\w+)?', regex: true }, { query: '^\\s*\\w', regex: true },
  { query: '$', regex: true }, { query: 'a*', regex: true }, { query: '(', regex: true }, { query: '[', regex: true }, { query: 'x{2,1}', regex: true },
  { query: '\\p{Foo}', regex: true }, { query: '\\q', regex: true }, { query: '\\c', regex: true }, { query: '(?<=\\s)foo', regex: true }, { query: 'foo(?!bar)', regex: true, wholeWord: true },
  { query: '🚀', regex: false }, { query: '.foo', regex: true }, { query: '' }, { query: null }, { query: 42 }, { query: 'a\\b', regex: true }, { query: 'aaa', regex: true },
  { query: '\\bfoo\\b', regex: true }, { query: '(a)|b', regex: true },
];
const REPLACEMENTS = ['X', '$1', '$2-$1', '$&!', '$$', '$<k>:$<v>', '$<nope>', '$12', '$0', '$', '$<', 'a$3b'];
const search = QUERIES.map((o) => {
  const b = Q.buildRegex(o);
  if (!b.ok) return { o, error: b.error, empty: !!b.empty };
  return {
    o,
    texts: TEXTS.map((t) => {
      const f = Q.findInText(t, b.re, 1000);
      const few = Q.findInText(t, b.re, 2);
      return {
        find: JSON.parse(JSON.stringify(f)), few: JSON.parse(JSON.stringify(few)),
        replace: REPLACEMENTS.map((r) => [Q.replaceText(t, b.re, r, { regex: !!o.regex }), Q.replaceText(t, b.re, r, { regex: !!o.regex, offsets: f.matches.filter((_, i) => i % 2).map((m) => m.offset) })]),
        preview: f.matches.slice(0, 3).map((m) => REPLACEMENTS.map((r) => Q.replacementFor(m, r, !!o.regex))),
      };
    }),
  };
});
const GLOBS = ['*.js', 'src', 'src/', 'lib', 'src/**/*.ts', 'src/*.ts', '*.{cs,cshtml}', '*.md, *.txt', '**/gen/**', './a/b', '/a', 'a?c.txt', '{a,b', 'node_modules', 'Views\\*.cshtml', '**', 'a/**', 'x.(y)', '  '];
const PATHS = ['a/b/c.js', 'a/b/c.jsx', 'src/a/b.txt', 'x/lib/y.txt', 'src/a/b/c.ts', 'src/c.ts', 'src/a/c.ts', 'Views/Home.CSHTML', 'notes.txt', 'a/gen/x/y.js', 'a/b', 'a/b/c', 'abc.txt', 'a/node_modules/x', 'Views\\Home.cshtml', 'x.(y)', 'SRC/C.TS', 'srcx/a'];
const globs = GLOBS.map((g) => {
  const out = {};
  for (const caseless of [true, false]) {
    const m = Q.globMatcher(g, caseless);
    out[caseless ? 'ci' : 'cs'] = m ? PATHS.map((p) => m(p)) : null;
  }
  return { g, split: Q.splitGlobs(g), ...out };
});
// ─────────────────────────────────────────────────────────

// ───── Record facts / interpret helpers / readonly ────────────────────────────────────────────────────
const L = (o) => JSON.stringify(o) + '\n';
const HEADS = [
  L({ type: 'ai-title', aiTitle: 'T1' }) + L({ type: 'user', cwd: 'C:\\a\\b', entrypoint: 'cli', message: { content: '  first\n prompt ' } }) + L({ type: 'custom-title', customTitle: 'Mine "q" \\ ✓' }) + L({ type: 'ai-title', aiTitle: 'T2' }),
  '{"type":"ai-title","sessionId":"s","aiTitle":"Order differs"}\n{"cwd":"C:\\\\x\\u0041"}\n{"cwd":"bad\\q"}\n',
  '{"type":"ai-title","aiTitle":"line\\nbreak"}\n{"type":"user","message":{"content":[{"type":"text","text":"<cmd>"},{"type":"text","text":"x"}]}}\n',
  L({ type: 'user', isMeta: true, message: { content: 'meta' } }) + L({ type: 'user', message: { content: 'z'.repeat(300) } }) + 'partial {"type":"user"',
  'garbage\n{"entrypoint":"sdk-ts"}{"entrypoint":"cli"}\n',
  '',
];
const facts = HEADS.map((h) => ({
  titles: F.titlesIn(h), cwdFirst: F.cwdIn(h), cwdLast: F.cwdIn(h, { last: true }), cwdStrict: F.cwdIn(h, { last: true, strict: true }),
  entry: F.entrypointIn(h), first: F.firstPromptIn(h), head: F.headPromptOf(h),
}));
const TEXTS2 = ['  hello   world  ', 'x'.repeat(95), '🚀'.repeat(50), 'a\u00a0b\u2028c\ufeffd\u0085e', '', 'é'.repeat(91)];
const clips = TEXTS2.map((t) => ({ clip: C.clip(t), clip10: C.clip(t, 10), cut5: F.cut(t, 5), path: C.shortPath(t) }));
const INPUTS2 = [
  ['Bash', { command: 'git log', description: 'd' }], ['Edit', { file_path: 'f', old_string: 'a\nb', new_string: 'c' }], ['MultiEdit', { file_path: 'f', edits: [{ old_string: 'x', new_string: 'y' }, {}] }],
  ['Write', { file_path: 'f', content: 'c'.repeat(3005) }], ['Write', {}], ['ExitPlanMode', { plan: '# P' }], ['Agent', { subagent_type: 'qa', description: 'd', prompt: 'p' }], ['Task', {}],
  ['TodoWrite', { todos: [{ content: 'a', status: 'done' }, { activeForm: 'b' }] }], ['TodoWrite', { todos: 'x' }], ['AskUserQuestion', { questions: [{ header: 'h', options: [{ label: 'l' }] }] }],
  ['Read', { file_path: 'C:/a/b/c.txt', limit: 10, offset: 1.5, x: null, y: '', z: { b: [1, 2], a: true } }], ['Read', null], ['WebFetch', { url: 'https://x', prompt: 'p'.repeat(1600) }],
  ['mcp__claude_ai_Figma__get_screenshot', { nodeId: '1:2', '3': 'three', '1': 'one' }], ['Grep', { pattern: 'p', path: '/a/b/c/d' }], ['Grep', { pattern: '' }], ['Glob', { pattern: '**/*.rs' }],
  ['Agent', { description: 'only desc' }], ['Skill', { skill: 'x:y' }], ['SendMessage', { to: 'bob', message: 'hi' }], ['Unknown', { command: 7, file_path: '  ', notebook_path: 'C:\\n\\b.ipynb' }],
  ['PowerShell', { command: 'Get-ChildItem -Recurse' }], ['Bash', { command: 'cat a.txt' }], ['Bash', { command: 'flutter   analyze' }], ['Bash', { command: 'ls && git push' }], ['mcp__x__y', {}],
];
const tools = INPUTS2.map(([n, i]) => ({ name: n, input: i, sig: I.sigOf(n, i), view: I.viewOf(n, i), preview: I.previewOf(n, i), classify: classify(n, i), read: R.isReadAction(n, i) }));
const REPLIES = ['[Subagent hand-back] x\nThe report follows: y\n    # A\n      b\n\n    c', '  a\n    b', 'no indent\n  x', '', '\n\n'];
const replies = REPLIES.map((r) => I.cleanReply(r));
const BG = ['Async agent launched successfully.\nagentId: a-1_b', '  Command running in background with ID: abc', 'Workflow launched in background. Task ID: w1', 'x Async agent launched successfully agentId: z', '<task-notification><task-id> t-9 </task-id>', ' <task-notification>\n<task-id>x</task-id>'];
const bg = BG.map((t) => [F.backgroundIdOf(t), F.taskNotificationIdOf(t)]);
const CMDS = ['ls -la', 'git log | head', 'echo a >/dev/null', 'echo a 2>&1', 'echo a &>/DEV/NULL', 'cat a >$NULL;ls', 'echo >&2', 'echo a>b', 'dir C:\\x', 'GIT STATUS', 'Git.EXE log',
  '/usr/local/bin/rg x', 'C:\\Program Files (x86)\\Git\\bin\\git.exe status', 'type x\r\nls', 'a \\\nb', 'sed -n "1p;2p" f', "sed -n -e 's/x/y/Ig' f", 'sed --quiet --expression=p f', 'sed -n -- p f',
  'sort -t, -k1 a', 'sort -kx --stable a', 'tree -L 2', 'git config --list --show-origin', 'git config --get-regexp a b c', 'git reflog -n 5', 'git branch --contains HEAD x', 'git remote show origin',
  'git -C a -C b status', 'git', 'Select-String -Pattern x a.txt | measure', 'echo ‘x’', 'echo "a\'b"', "echo 'a\"b'", '  ', 'ls ;; pwd', 'ls || pwd', 'ls | | pwd', '"" x'];
const shell = CMDS.map((c) => [R.isReadOnlyCommand(c), R.splitCommand(c)]);
// ─────────────────────────────────────────────────────────

// ───── Hub merge ────────────────────────────────────────────────────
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
const hub = new Map();
const hubSteps = eventStream(300, 11).map((ev) => {
  const k = SM.sessionKey(ev);
  hub.set(k, SM.hubSession(hub.get(k), ev));
  return { ev, key: k, after: JSON.parse(JSON.stringify(hub.get(k))) };
});
// ─────────────────────────────────────────────────────────

fs.writeFileSync(path.join(__dirname, '..', 'tests', 'fixtures', 'logic.expected.json'), JSON.stringify({ inputs: INPUTS, regex, search, globs, paths: PATHS, replacements: REPLACEMENTS, texts: TEXTS, heads: HEADS, facts, texts2: TEXTS2, clips, tools, replyInputs: REPLIES, replies, bgInputs: BG, bg, cmds: CMDS, shell, hubSteps }));
console.log('regex', regex.length, 'search', search.length, 'globs', globs.length, 'tools', tools.length, 'shell', shell.length, 'hub', hubSteps.length);
