// The Search side view (Ctrl+Shift+F): the query logic in renderer/lib/search-query.js and the engine in
// main/search.js against throwaway folders — a plain folder and a git repository.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const Q = require('../renderer/lib/search-query');
const { Search } = require('../main/search');
const { Explorer } = require('../main/explorer');
const { Git } = require('../main/git');

function hasGit() { try { execFileSync('git', ['--version']); return true; } catch { return false; } }

// A folder with the given files ({ 'a/b.txt': 'text' or a Buffer }).
function tree(files) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cas-search-')));
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  }
  return root;
}
const validate = (p) => {
  try { const r = fs.realpathSync.native(p); return fs.statSync(r).isDirectory() ? { ok: true, path: r } : { ok: false, error: 'not a folder' }; } catch { return { ok: false, error: 'missing' }; }
};
function engine(cfg = {}, git = null) {
  const explorer = new Explorer(() => ({ explorer: { exclude: ['.git'], ...cfg } }), validate, { git: new Git() });
  return new Search({ explorer, git });
}
const rels = (r) => r.files.map((f) => f.rel);

// ───── Query logic ────────────────────────────────────────────────────
test('buildRegex: literal text is escaped, case and whole word apply', () => {
  const t = (o, s) => { const r = Q.buildRegex(o); assert.ok(r.ok); return Q.findInText(s, r.re).matches.length; };
  assert.equal(t({ query: 'a.b' }, 'a.b axb'), 1);
  assert.equal(t({ query: 'Foo' }, 'foo FOO Foo'), 3);
  assert.equal(t({ query: 'Foo', matchCase: true }, 'foo FOO Foo'), 1);
  assert.equal(t({ query: 'cat', wholeWord: true }, 'cat cats concat cat_x (cat)'), 2);
  assert.equal(t({ query: '-x', wholeWord: true }, 'a -x b'), 1);
  assert.equal(t({ query: 'f\\w+', regex: true }, 'foo fib f'), 2);
  assert.equal(t({ query: '^b', regex: true }, 'a\nb\nab'), 1, '^ is per line');
});

test('buildRegex: a bad expression or one matching empty text is an error, empty query is empty', () => {
  assert.equal(Q.buildRegex({ query: '(', regex: true }).error, 'Invalid regular expression: Unterminated group');
  assert.match(Q.buildRegex({ query: 'x*', regex: true }).error, /empty text/);
  assert.equal(Q.buildRegex({ query: '' }).empty, true);
});

test('findInText: 1-based line and column, trimmed preview, CRLF lines', () => {
  const r = Q.buildRegex({ query: 'needle' });
  const { matches } = Q.findInText('one\r\n    a needle here\r\nneedle', r.re);
  assert.deepEqual(matches.map((m) => [m.line, m.col, m.len]), [[2, 7, 6], [3, 1, 6]]);
  assert.equal(matches[0].preview, 'a needle here', 'indent and \\r dropped');
  assert.equal(matches[0].preview.slice(matches[0].pcol, matches[0].pcol + 6), 'needle');
});

test('findInText: max cuts the list and says so', () => {
  const r = Q.buildRegex({ query: 'x' });
  const out = Q.findInText('x'.repeat(10), r.re, 4);
  assert.equal(out.matches.length, 4);
  assert.equal(out.more, true);
});

test('replaceText: literal $ stays, regex expands captures and lookarounds keep working', () => {
  assert.equal(Q.replaceText('a b a', Q.buildRegex({ query: 'a' }).re, '$1$').text, '$1$ b $1$');
  const re = Q.buildRegex({ query: '(\\w+)@(\\w+)', regex: true }).re;
  assert.equal(Q.replaceText('me@home x', re, '$2 at $1 ($&) $$', { regex: true }).text, 'home at me (me@home) $ x');
  const look = Q.buildRegex({ query: 'foo(?=bar)', regex: true }).re;
  assert.equal(Q.replaceText('foobar foobaz', look, 'X', { regex: true }).text, 'Xbar foobaz');
  const named = Q.buildRegex({ query: '(?<k>\\d+)', regex: true }).re;
  assert.equal(Q.replaceText('v1', named, '[$<k>]', { regex: true }).text, 'v[1]');
});

test('replaceText: offsets limit it to chosen matches', () => {
  const re = Q.buildRegex({ query: 'a' }).re;
  assert.deepEqual(Q.replaceText('a a a', re, 'b', { offsets: [2] }), { text: 'a b a', count: 1 });
});

test('replacementFor previews a regex replacement from captured groups', () => {
  const re = Q.buildRegex({ query: '(\\w+)=(\\w+)', regex: true }).re;
  const m = Q.findInText('k=v', re).matches[0];
  assert.equal(Q.replacementFor(m, '$2=$1', true), 'v=k');
});

test('globMatcher: names at any depth, folders, ** and braces', () => {
  const g = (list, rel) => Q.globMatcher(list, true)(rel);
  assert.equal(Q.globMatcher('  ', true), null);
  assert.ok(g('*.js', 'a/b/c.js'));
  assert.ok(!g('*.js', 'a/b/c.jsx'));
  assert.ok(g('src', 'src/a/b.txt'));
  assert.ok(g('lib', 'x/lib/y.txt'), 'a bare folder name matches at any depth');
  assert.ok(g('src/**/*.ts', 'src/a/b/c.ts'));
  assert.ok(g('src/**/*.ts', 'src/c.ts'));
  assert.ok(!g('src/*.ts', 'src/a/c.ts'));
  assert.ok(g('*.{cs,cshtml}', 'Views/Home.CSHTML'));
  assert.ok(g('*.md, *.txt', 'notes.txt'));
});
// ─────────────────────────────────────────────────────────

// ───── Engine ────────────────────────────────────────────────────
test('find: a plain folder skips node_modules, binary and oversized files', async () => {
  const root = tree({
    'a.txt': 'hello world', 'sub/b.js': 'say hello\nhello again', 'node_modules/x/c.js': 'hello',
    'bin.dat': Buffer.from([104, 101, 108, 108, 111, 0, 1]), 'big.txt': `hello ${'x'.repeat(200)}`,
  });
  const r = await engine({ maxFileBytes: 100 }).find({ root, query: 'hello' });
  assert.ok(r.ok, r.error);
  assert.deepEqual(rels(r), ['a.txt', 'sub/b.js']);
  assert.equal(r.matchCount, 3);
  assert.equal(r.files[1].path, path.join(root, 'sub', 'b.js'));
  assert.deepEqual(r.files[1].matches.map((m) => m.line), [1, 2]);
});

test('find: include and exclude boxes', async () => {
  const root = tree({ 'a.js': 'k', 'b.ts': 'k', 'src/c.js': 'k', 'src/gen/d.js': 'k' });
  const s = engine();
  assert.deepEqual(rels(await s.find({ root, query: 'k', include: '*.js' })), ['a.js', 'src/c.js', 'src/gen/d.js']);
  assert.deepEqual(rels(await s.find({ root, query: 'k', include: 'src', exclude: 'gen' })), ['src/c.js']);
});

test('find: inside a git repository, .gitignore decides', { skip: !hasGit() }, async () => {
  const root = tree({ '.gitignore': 'ignored/\n*.log\n', 'kept.txt': 'zz', 'ignored/x.txt': 'zz', 'a.log': 'zz', 'new.txt': 'zz', 'node_modules/m.js': 'zz' });
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', 'kept.txt'], { cwd: root });
  const r = await engine({}, new Git()).find({ root, query: 'zz' });
  assert.deepEqual(rels(r), ['kept.txt', 'new.txt', 'node_modules/m.js'], 'untracked files count; ignored ones do not');
});

test('find: a newer search cancels the one in progress', async () => {
  const files = {};
  for (let i = 0; i < 300; i++) files[`f${i}.txt`] = 'match me';
  const root = tree(files);
  const s = engine();
  const first = s.find({ root, query: 'match' });
  const second = s.find({ root, query: 'me' });
  assert.deepEqual(await first, { ok: false, canceled: true });
  assert.equal((await second).fileCount, 300);
});

test('find: a bad expression comes back as an error', async () => {
  const r = await engine().find({ root: tree({ 'a.txt': 'x' }), query: '[', regex: true });
  assert.equal(r.ok, false);
  assert.match(r.error, /Invalid regular expression/);
});

test('replace keeps the BOM and CRLF line endings', async () => {
  const root = tree({ 'a.txt': Buffer.from('﻿old one\r\nold two\r\n', 'utf8') });
  const s = engine();
  const f = (await s.find({ root, query: 'old' })).files[0];
  const r = await s.replace({ root, query: 'old', replacement: 'new', files: [{ path: f.path, mtimeMs: f.mtimeMs }] });
  assert.equal(r.count, 2);
  assert.deepEqual(fs.readFileSync(f.path), Buffer.from('﻿new one\r\nnew two\r\n', 'utf8'));
});

test('replace: only the chosen offsets, and a file changed since the search is left alone', async () => {
  const root = tree({ 'a.txt': 'x x x', 'b.txt': 'x' });
  const s = engine();
  const found = await s.find({ root, query: 'x' });
  const [a, b] = found.files;
  fs.writeFileSync(b.path, 'x changed');
  fs.utimesSync(b.path, new Date(), new Date(Date.now() + 5000));
  const r = await s.replace({ root, query: 'x', replacement: 'y', files: [{ path: a.path, mtimeMs: a.mtimeMs, offsets: [a.matches[1].offset] }, { path: b.path, mtimeMs: b.mtimeMs }] });
  assert.equal(fs.readFileSync(a.path, 'utf8'), 'x y x');
  assert.equal(r.results[1].stale, true);
  assert.equal(fs.readFileSync(b.path, 'utf8'), 'x changed');
});

test('replace refuses a path outside the root', async () => {
  const root = tree({ 'a.txt': 'x' });
  const other = tree({ 'b.txt': 'x' });
  const r = await engine().replace({ root, query: 'x', replacement: 'y', files: [{ path: path.join(other, 'b.txt') }] });
  assert.equal(r.results[0].ok, false);
  assert.equal(fs.readFileSync(path.join(other, 'b.txt'), 'utf8'), 'x');
});

test('undo puts back the exact bytes, BOM and CRLF included, and only once', async () => {
  const before = Buffer.from('﻿old one\r\nold two\r\n', 'utf8');
  const root = tree({ 'a.txt': before, 'b.txt': 'old' });
  const s = engine();
  const files = (await s.find({ root, query: 'old' })).files.map((f) => ({ path: f.path, mtimeMs: f.mtimeMs }));
  const r = await s.replace({ root, query: 'old', replacement: 'new', files });
  assert.equal(typeof r.undoId, 'number');
  const u = await s.undo({ id: r.undoId });
  assert.equal(u.ok, true);
  assert.equal(u.count, 2);
  assert.deepEqual(fs.readFileSync(path.join(root, 'a.txt')), before);
  assert.equal(fs.readFileSync(path.join(root, 'b.txt'), 'utf8'), 'old');
  assert.equal((await s.undo({ id: r.undoId })).ok, false);
});

test('undo leaves a file changed after the replace alone, and refuses an older batch', async () => {
  const root = tree({ 'a.txt': 'x', 'b.txt': 'x' });
  const s = engine();
  const files = (await s.find({ root, query: 'x' })).files.map((f) => ({ path: f.path, mtimeMs: f.mtimeMs }));
  const first = await s.replace({ root, query: 'x', replacement: 'y', files });
  const again = (await s.find({ root, query: 'y' })).files.map((f) => ({ path: f.path, mtimeMs: f.mtimeMs }));
  const second = await s.replace({ root, query: 'y', replacement: 'z', files: again });
  assert.equal((await s.undo({ id: first.undoId })).ok, false);
  const b = path.join(root, 'b.txt');
  fs.writeFileSync(b, 'z edited');
  fs.utimesSync(b, new Date(), new Date(Date.now() + 5000));
  const u = await s.undo({ id: second.undoId });
  assert.equal(u.count, 1);
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'y');
  assert.equal(u.results.find((x) => x.path === b).stale, true);
  assert.equal(fs.readFileSync(b, 'utf8'), 'z edited');
});

test('replace keeps no undo when the old text is over the cap', async () => {
  const root = tree({ 'a.txt': 'x x x x' });
  const s = engine();
  s.undoCap = 3;
  const f = (await s.find({ root, query: 'x' })).files[0];
  const r = await s.replace({ root, query: 'x', replacement: 'y', files: [{ path: f.path, mtimeMs: f.mtimeMs }] });
  assert.equal(r.count, 4);
  assert.equal(r.undoId, null);
});
// ─────────────────────────────────────────────────────────
