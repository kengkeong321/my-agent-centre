// The GitHub tab's git backend: the output parsers, and the commands against a throwaway repository.
// The git test suite is split across test/git*.test.js so node --test runs it in parallel processes;
// each git call is a synchronous spawn, so one file would run them all one after another.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Git, parseStatusV2, parseLog, parseNameStatus, parseDiff, formatPatch, parseCoAuthor, withCoAuthors, webUrl } = require('../main/git');
const { hasGit } = require('./support/git-repos');

test('status v2: branch headers, renames, conflicts and untracked files', () => {
  const out = [
    '# branch.oid 1234567890abcdef', '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -1', '# stash 3',
    '1 .M N... 100644 100644 100644 aaa bbb src/a b.js',
    '2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt', 'old name.txt',
    'u UU N... 100644 100644 100644 100644 aaa bbb ccc clash.txt',
    '? fresh.txt',
    '1 A. N... 000000 100644 100644 000 bbb added.txt',
    '1 D. N... 100644 000000 000000 aaa 000 gone.txt', '',
  ].join('\0');
  const s = parseStatusV2(out);
  assert.equal(s.branch, 'main');
  assert.equal(s.upstream, 'origin/main');
  assert.deepEqual([s.ahead, s.behind, s.stash], [2, 1, 3]);
  assert.deepEqual(s.files.map((f) => [f.path, f.status]), [
    ['src/a b.js', 'M'], ['new name.txt', 'R'], ['clash.txt', 'C'], ['fresh.txt', 'A'], ['added.txt', 'A'], ['gone.txt', 'D'],
  ]);
  assert.equal(s.files[1].oldPath, 'old name.txt');
  assert.equal(s.files[0].staged, false);
  assert.equal(s.files[0].unstaged, true);
  assert.equal(s.files[3].untracked, true);
});

test('status v2: unborn and detached heads', () => {
  assert.equal(parseStatusV2('# branch.oid (initial)\0# branch.head main\0').oid, null);
  const d = parseStatusV2('# branch.oid abc\0# branch.head (detached)\0');
  assert.equal(d.detached, true);
  assert.equal(d.branch, null);
});

test('log and name-status parsers', () => {
  const rec = ['abc123', 'abc', 'p1 p2', 'Ann', 'a@x', '1700000000', 'HEAD -> main, origin/main', 'Fix it', 'Body line\n'].join('\x1f') + '\x1e';
  const c = parseLog(`${rec}\n${rec}`);
  assert.equal(c.length, 2);
  assert.deepEqual(c[0].parents, ['p1', 'p2']);
  assert.deepEqual(c[0].refs, ['HEAD -> main', 'origin/main']);
  assert.equal(c[0].date, 1700000000000);
  assert.equal(c[0].body, 'Body line');
  const f = parseNameStatus(['M', 'a.txt', 'R087', 'old.txt', 'new.txt', 'A', 'b c.txt', 'D', 'd.txt', ''].join('\0'));
  assert.deepEqual(f, [
    { status: 'M', oldPath: null, path: 'a.txt' }, { status: 'R', oldPath: 'old.txt', path: 'new.txt' },
    { status: 'A', oldPath: null, path: 'b c.txt' }, { status: 'D', oldPath: null, path: 'd.txt' },
  ]);
});

test('remote URLs become web pages', () => {
  assert.equal(webUrl('git@github.com:owner/repo.git'), 'https://github.com/owner/repo');
  assert.equal(webUrl('https://user@github.com/owner/repo.git'), 'https://github.com/owner/repo');
  assert.equal(webUrl('ssh://git@github.com:22/owner/repo'), 'https://github.com/owner/repo');
  assert.equal(webUrl('C:\\repos\\thing'), null);
  assert.equal(webUrl(''), null);
});

// ── Against a real repository
test('git commands on a scratch repository', { skip: !hasGit() && 'git not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-'));
  const remoteDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-remote-'));
  const trashed = [];
  // A folder sent to the bin is a Discard's backup: its files are read here before it goes.
  const binned = [];
  const g = new Git({ trash: async (p) => {
    trashed.push(p);
    if (fs.statSync(p).isDirectory()) {
      for (const f of fs.readdirSync(p, { recursive: true })) {
        const abs = path.join(p, f);
        if (fs.statSync(abs).isFile()) binned.push([path.basename(p), f.split(path.sep).join('/'), fs.readFileSync(abs, 'utf8')]);
      }
    }
    fs.rmSync(p, { recursive: true, force: true });
  } });
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  try {
    const init = await g.init(dir);
    assert.ok(init.ok, init.error);
    sh('config', 'user.name', 'Test');
    sh('config', 'user.email', 't@example.com');
    sh('config', 'commit.gpgsign', 'false');
    sh('config', 'core.autocrlf', 'false');
    sh('symbolic-ref', 'HEAD', 'refs/heads/main');
    const w = (n, t) => fs.writeFileSync(path.join(dir, n), t);

    // Initial commit of only the ticked file.
    w('a.txt', 'one\n');
    w('b [x].txt', 'bee\n');
    let info = await g.info(dir);
    assert.ok(info.ok, info.error);
    assert.equal(info.oid, null);
    assert.equal(info.files.length, 2);
    let r = await g.commit(dir, { summary: 'First', description: '#1 keeps its hash', paths: ['a.txt'] });
    assert.ok(r.ok, r.error);
    info = await g.info(dir);
    assert.deepEqual(info.files.map((f) => f.path), ['b [x].txt']);
    assert.match(sh('log', '-1', '--format=%B'), /#1 keeps its hash/);

    // Diff of a modified file, then commit the bracketed name (literal pathspec).
    w('a.txt', 'two\n');
    const d = await g.diff(dir, { path: 'a.txt', status: 'M' });
    assert.deepEqual([d.original, d.modified], ['one\n', 'two\n']);
    r = await g.commit(dir, { summary: 'Second', paths: ['a.txt', 'b [x].txt'] });
    assert.ok(r.ok, r.error);
    assert.equal((await g.info(dir)).files.length, 0);

    // History and one commit's files.
    const log = await g.log(dir);
    assert.deepEqual(log.commits.map((c) => c.summary), ['Second', 'First']);
    assert.equal(log.unpushed.length, 2);
    const cf = await g.commitFiles(dir, log.commits[0].sha);
    assert.deepEqual(cf.files.map((f) => [f.status, f.path]).sort(), [['A', 'b [x].txt'], ['M', 'a.txt']]);
    assert.deepEqual([cf.added, cf.removed], [2, 1]); // a.txt one → two (+1 −1), b [x].txt new (+1)
    const root = await g.commitFiles(dir, log.commits[1].sha);
    assert.deepEqual([root.added, root.removed], [1, 0]); // root commit: a.txt added with one line
    const cd = await g.diff(dir, { mode: 'commit', sha: log.commits[0].sha, path: 'a.txt', status: 'M' });
    assert.deepEqual([cd.original, cd.modified], ['one\n', 'two\n']);

    // Amend the message only.
    r = await g.commit(dir, { summary: 'Second, amended', amend: true, paths: [] });
    assert.ok(r.ok, r.error);
    assert.equal(sh('log', '-1', '--format=%s').trim(), 'Second, amended');

    // Deletions (one staged with git rm, one only gone from disk) and a staged rename commit cleanly.
    w('c.txt', 'c\n');
    w('d.txt', 'd\n');
    w('e.txt', 'e\n');
    assert.ok((await g.commit(dir, { summary: 'cde', paths: ['c.txt', 'd.txt', 'e.txt'] })).ok);
    sh('rm', '-q', 'c.txt');
    fs.rmSync(path.join(dir, 'd.txt'));
    sh('mv', 'e.txt', 'f.txt');
    info = await g.info(dir);
    assert.deepEqual(info.files.map((f) => [f.status, f.path]).sort(), [['D', 'c.txt'], ['D', 'd.txt'], ['R', 'f.txt']]);
    r = await g.commit(dir, { summary: 'Delete and rename', paths: info.files.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path])) });
    assert.ok(r.ok, r.error);
    assert.equal((await g.info(dir)).files.length, 0);

    // Discard: a tracked edit goes back, a new file goes to the bin.
    w('a.txt', 'changed\n');
    w('new.txt', 'new\n');
    r = await g.discard(dir, [{ path: 'a.txt', status: 'M' }, { path: 'new.txt', status: 'A', untracked: true }]);
    assert.ok(r.ok, r.error);
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'two\n');
    // The edit went to the bin first, in one "<repo> discarded <date time>" folder; then the new file.
    assert.equal(trashed.length, 2);
    assert.match(binned[0][0], new RegExp(`^${path.basename(dir)} discarded \\d{4}-\\d\\d-\\d\\d \\d\\d-\\d\\d-\\d\\d$`));
    assert.deepEqual(binned.map((b) => [b[1], b[2]]), [['a.txt', 'changed\n']]);
    assert.equal(path.basename(trashed[1]), 'new.txt');
    assert.ok(!fs.existsSync(path.dirname(trashed[0])), 'the temporary parent is removed');

    // A backup that cannot reach the bin discards nothing.
    w('a.txt', 'kept\n');
    const failing = new Git({ trash: async () => { throw new Error('bin full'); } });
    r = await failing.discard(dir, [{ path: 'a.txt', status: 'M' }]);
    assert.equal(r.ok, false);
    assert.match(r.error, /nothing was discarded: bin full/);
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'kept\n');
    r = await g.discard(dir, [{ path: 'a.txt', status: 'M' }]);
    assert.ok(r.ok, r.error);
    trashed.length = 0;
    binned.length = 0;

    // Branches: create, switch, commit, merge back, delete.
    r = await g.createBranch(dir, 'feature/x');
    assert.ok(r.ok, r.error);
    assert.equal((await g.createBranch(dir, 'bad name..')).ok, false);
    w('f.txt', 'feature\n');
    assert.ok((await g.commit(dir, { summary: 'Feature', paths: ['f.txt'] })).ok);
    assert.ok((await g.checkout(dir, 'main')).ok);
    r = await g.merge(dir, 'feature/x');
    assert.ok(r.ok, r.error);
    const br = await g.branches(dir);
    assert.deepEqual(br.local.map((b) => b.name).sort(), ['feature/x', 'main']);
    assert.ok(br.local.find((b) => b.name === 'main').current);
    assert.ok((await g.renameBranch(dir, 'feature/x', 'feature/y')).ok);
    assert.ok((await g.deleteBranch(dir, 'feature/y')).ok);

    // Stash and restore, including an untracked file.
    w('a.txt', 'stashed\n');
    w('u.txt', 'untracked\n');
    r = await g.stash(dir, 'wip');
    assert.ok(r.ok, r.error);
    assert.match(r.sha, /^[0-9a-f]{40}$/);
    const first = r.sha;
    assert.equal((await g.info(dir)).stash, 1);
    assert.equal((await g.stashList(dir)).list[0].sha, first);
    const sf = await g.stashFiles(dir, first);
    assert.deepEqual(sf.files.map((f) => f.path).sort(), ['a.txt', 'u.txt']);
    const sd = await g.diff(dir, { mode: 'stash', sha: first, path: 'u.txt', status: 'A' });
    assert.equal(sd.modified, 'untracked\n');
    // A second stash on top: pop and drop act on the stash whose sha they get, never on stash@{0}.
    w('b.txt', 'second\n');
    const second = (await g.stash(dir)).sha;
    assert.ok(second && second !== first);
    assert.equal((await g.stashPop(dir, 'stash@{0}')).error, 'That stash no longer exists.', 'positional refs are refused');
    { const sp = await g.stashPop(dir, first); assert.ok(sp.ok, sp.error); }
    assert.equal(fs.readFileSync(path.join(dir, 'u.txt'), 'utf8'), 'untracked\n');
    assert.equal(fs.existsSync(path.join(dir, 'b.txt')), false, 'the newer stash stayed stashed');
    assert.equal((await g.stashPop(dir, first)).error, 'That stash no longer exists.');
    assert.ok((await g.stashDrop(dir, second)).ok);
    assert.equal((await g.info(dir)).stash, 0);
    assert.ok((await g.discard(dir, [{ path: 'a.txt', status: 'M' }, { path: 'u.txt', status: 'A', untracked: true }])).ok);
    { const n = await g.stash(dir); assert.ok(n.ok && n.none && !n.sha, 'nothing to stash: no sha'); }

    // Conflict: merge stops, abort cleans up.
    assert.ok((await g.createBranch(dir, 'other')).ok);
    w('a.txt', 'other side\n');
    assert.ok((await g.commit(dir, { summary: 'Other', paths: ['a.txt'] })).ok);
    assert.ok((await g.checkout(dir, 'main')).ok);
    w('a.txt', 'main side\n');
    assert.ok((await g.commit(dir, { summary: 'Main', paths: ['a.txt'] })).ok);
    r = await g.merge(dir, 'other');
    assert.equal(r.ok, false);
    assert.equal(r.conflict, true);
    info = await g.info(dir);
    assert.equal(info.state, 'merge');
    assert.equal(info.conflicted, 1);
    assert.ok((await g.abort(dir)).ok);
    assert.equal((await g.info(dir)).state, null);

    // Undo the last commit: the change stays, the message comes back.
    r = await g.undoLastCommit(dir);
    assert.ok(r.ok, r.error);
    assert.equal(r.summary, 'Main');
    assert.equal((await g.info(dir)).files[0].path, 'a.txt');
    assert.ok((await g.commit(dir, { summary: 'Main again', paths: ['a.txt'] })).ok);

    // Revert.
    const head = (await g.log(dir)).commits[0].sha;
    assert.ok((await g.revert(dir, head)).ok);
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'two\n');

    // Publish to a bare remote, then a pushed commit cannot be undone.
    execFileSync('git', ['init', '--bare', '-q', remoteDir]);
    sh('remote', 'add', 'origin', remoteDir);
    r = await g.push(dir);
    assert.ok(r.ok, r.error);
    assert.equal(r.published, true);
    info = await g.info(dir);
    assert.equal(info.upstream, 'origin/main');
    assert.equal((await g.undoLastCommit(dir)).ok, false);
    assert.ok((await g.fetch(dir)).ok);
    assert.ok((await g.pull(dir)).ok);

    // Fetch many: the excluded repository, missing folders and repositories with no remote are skipped.
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-clone-'));
    const lone = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-lone-'));
    try {
      execFileSync('git', ['clone', '-q', remoteDir, clone]);
      execFileSync('git', ['init', '-q', lone]);
      const m = await g.fetchMany([dir, clone, clone, lone, path.join(os.tmpdir(), 'cas-git-missing-x')], { exclude: dir });
      assert.ok(m.ok, m.error);
      assert.deepEqual(m.fetched.map((p) => p.toLowerCase()), [fs.realpathSync.native(clone).toLowerCase()]);
      assert.deepEqual(m.failed, []);
      assert.equal(m.canceled, false);
    } finally {
      fs.rmSync(clone, { recursive: true, force: true });
      fs.rmSync(lone, { recursive: true, force: true });
    }

    // Ignore.
    assert.ok((await g.ignore(dir, '*.log')).ok);
    assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /^\*\.log$/m);

    // Paths outside the repository are refused.
    assert.equal((await g.diff(dir, { path: '../evil.txt' })).ok, false);
    assert.equal((await g.info(os.tmpdir())).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(remoteDir, { recursive: true, force: true });
  }
});

test('a merge resolved to one side commits with no files left', { skip: !hasGit() && 'git not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-merge-'));
  const g = new Git({ trash: async () => {} });
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  const w = (n, t) => fs.writeFileSync(path.join(dir, n), t);
  try {
    sh('init', '-q', '-b', 'main');
    sh('config', 'user.name', 'Test');
    sh('config', 'user.email', 't@example.com');
    sh('config', 'commit.gpgsign', 'false');
    sh('config', 'core.autocrlf', 'false');
    w('a.txt', 'base\n');
    sh('add', '-A');
    sh('commit', '-qm', 'base');
    sh('switch', '-qc', 'side');
    w('a.txt', 'side\n');
    sh('commit', '-qam', 'side');
    sh('switch', '-q', 'main');
    w('a.txt', 'main\n');
    sh('commit', '-qam', 'main');
    assert.equal((await g.merge(dir, 'side')).conflict, true);
    w('a.txt', 'main\n'); // keep main's side: nothing differs from HEAD afterwards
    assert.ok((await g.markResolved(dir, ['a.txt'])).ok);
    const info = await g.info(dir);
    assert.equal(info.state, 'merge');
    assert.equal(info.files.length, 0);
    const r = await g.commit(dir, { summary: "Merge branch 'side'", paths: [] });
    assert.ok(r.ok, r.error);
    assert.equal((await g.info(dir)).state, null);
    assert.equal(sh('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('diff parser and partial patches (GitHub Desktop formatPatch)', () => {
  const out = [
    'diff --git a/a.txt b/a.txt', 'index 1..2 100644', '--- a/a.txt', '+++ b/a.txt',
    '@@ -1,3 +1,4 @@', ' one', '-two', '+TWO', ' three', '+four', '',
  ].join('\n');
  const d = parseDiff(out);
  assert.equal(d.changes, 3);
  assert.deepEqual(d.hunks[0].lines.map((l) => [l.t, l.text, l.o, l.n, l.k]), [
    [' ', 'one', 1, 1, undefined], ['-', 'two', 2, null, 0], ['+', 'TWO', null, 2, 1], [' ', 'three', 3, 3, undefined], ['+', 'four', null, 4, 2],
  ]);
  const f = { path: 'a.txt', isNew: false };
  assert.equal(formatPatch(f, d.hunks, (k) => k === 2), '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,4 @@\n one\n two\n three\n+four\n');
  assert.equal(formatPatch(f, d.hunks, (k) => k < 2), '--- a/a.txt\n+++ b/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n');
  assert.equal(formatPatch(f, d.hunks, () => false), null);
  // A new file with no newline at its end: unselected lines are dropped, the marker follows its line.
  const n = parseDiff('--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+n1\n+n2\n\\ No newline at end of file\n');
  assert.equal(n.hunks[0].lines[1].noEol, true);
  assert.equal(formatPatch({ path: 'n.txt', isNew: true }, n.hunks, (k) => k === 1), '--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1 @@\n+n2\n\\ No newline at end of file\n');
});

test('co-author trailers', () => {
  assert.deepEqual(parseCoAuthor('Ann Example <ann@example.com>'), { name: 'Ann Example', email: 'ann@example.com' });
  assert.deepEqual(parseCoAuthor('bob@example.com'), { name: 'bob', email: 'bob@example.com' });
  assert.equal(parseCoAuthor('@ann'), null);
  assert.equal(parseCoAuthor('Ann'), null);
  const ann = { name: 'Ann', email: 'a@x.com' };
  assert.equal(withCoAuthors('Fix', [ann]), 'Fix\n\nCo-authored-by: Ann <a@x.com>\n');
  assert.equal(withCoAuthors('Fix\n\nBody text.', [ann, ann]), 'Fix\n\nBody text.\n\nCo-authored-by: Ann <a@x.com>\n');
  assert.equal(withCoAuthors('Fix\n\nSigned-off-by: Me <m@x.com>', [ann]), 'Fix\n\nSigned-off-by: Me <m@x.com>\nCo-authored-by: Ann <a@x.com>\n');
  assert.equal(withCoAuthors('Fix\n\nCo-authored-by: Ann <a@x.com>', [ann]), 'Fix\n\nCo-authored-by: Ann <a@x.com>\n');
  assert.equal(withCoAuthors('Fix', []), 'Fix\n');
});
