// The GitHub tab's git backend: the output parsers, and the commands against a throwaway repository.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Git, parseStatusV2, parseLog, parseNameStatus, parseDiff, formatPatch, parseCoAuthor, withCoAuthors, webUrl, squashTodo, reorderTodo, prFetchSpec, sanitizedRepoName } = require('../main/git');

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
function hasGit() { try { execFileSync('git', ['--version']); return true; } catch { return false; } }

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

test('pull many fast-forwards clean clones and skips the rest', { skip: !hasGit() && 'git not installed' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-pullmany-'));
  const g = new Git({ trash: async () => {} });
  const at = (d) => (...a) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: d, encoding: 'utf8' });
  const p = (n) => path.join(root, n);
  const real = (n) => fs.realpathSync.native(p(n)).toLowerCase();
  const commit = (d, n, t) => { fs.writeFileSync(path.join(d, n), t); at(d)('add', '-A'); at(d)('commit', '-qm', t); };
  try {
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', p('origin.git')]);
    fs.mkdirSync(p('seed'));
    at(p('seed'))('init', '-q', '-b', 'main');
    commit(p('seed'), 'a.txt', 'one\n');
    at(p('seed'))('remote', 'add', 'origin', p('origin.git'));
    at(p('seed'))('push', '-q', '-u', 'origin', 'main');
    for (const n of ['ff', 'dirty', 'diverged', 'branch']) execFileSync('git', ['clone', '-q', p('origin.git'), p(n)]);
    at(p('branch'))('switch', '-qc', 'local-only');
    commit(p('seed'), 'b.txt', 'two\n');
    commit(p('seed'), 'c.txt', 'three\n');
    at(p('seed'))('push', '-q');
    execFileSync('git', ['clone', '-q', p('origin.git'), p('current')]);
    fs.writeFileSync(p('dirty/a.txt'), 'changed\n');
    commit(p('diverged'), 'd.txt', 'mine\n');
    fs.mkdirSync(p('plain'));

    const r = await g.pullMany([p('ff'), p('ff'), p('dirty'), p('current'), p('branch'), p('diverged'), p('plain')]);
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.failed, []);
    assert.equal(r.canceled, false);
    assert.deepEqual(r.pulled.map((x) => [x.repo.toLowerCase(), x.commits]), [[real('ff'), 2]]);
    assert.equal(fs.readFileSync(p('ff/c.txt'), 'utf8').trim(), 'three');
    const reasons = Object.fromEntries(r.skipped.map((x) => [fs.realpathSync.native(x.repo).toLowerCase(), x.reason]));
    assert.deepEqual(reasons, {
      [real('dirty')]: 'uncommitted changes', [real('current')]: 'up to date', [real('branch')]: 'no upstream',
      [real('diverged')]: 'diverged', [real('plain')]: 'not a repository',
    });
    assert.equal(fs.readFileSync(p('dirty/a.txt'), 'utf8'), 'changed\n');
    assert.equal(fs.existsSync(p('diverged/c.txt')), false);

    // aheadBehind also reports uncommitted changes (the repository menu's blue dot), upstream or not.
    fs.writeFileSync(p('branch/new.txt'), 'untracked\n');
    fs.writeFileSync(p('current/ignored.txt'), 'x\n');
    fs.writeFileSync(p('current/.git/info/exclude'), 'ignored.txt\n');
    // ...and a stash (the menu's orange dot), with the stashed change gone from the working tree.
    fs.writeFileSync(p('ff/stashed.txt'), 'stashed\n');
    at(p('ff'))('stash', 'push', '-q', '--include-untracked');
    const ab = await g.aheadBehind([p('dirty'), p('current'), p('branch'), p('diverged'), p('ff'), p('plain')]);
    assert.ok(ab.ok);
    assert.deepEqual(ab.map, {
      [p('dirty')]: { behind: 0, ahead: 0, changed: true, stashed: false }, // skipped before its fetch, so not behind yet
      [p('current')]: { behind: 0, ahead: 0, changed: false, stashed: false }, // an ignored file is not a change
      [p('branch')]: { behind: 0, ahead: 0, changed: true, stashed: false }, // no upstream, but an untracked file
      [p('diverged')]: { behind: 2, ahead: 1, changed: false, stashed: false },
      [p('ff')]: { behind: 0, ahead: 0, changed: false, stashed: true },
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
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

test('tracked files under a gitignored folder are left out of the commit, unstaged', { skip: !hasGit() && 'git not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-ignored-'));
  const g = new Git({ trash: async () => {} });
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  const w = (n, t) => fs.writeFileSync(path.join(dir, n), t);
  try {
    sh('init', '-q', '-b', 'main');
    sh('config', 'user.name', 'Test');
    sh('config', 'user.email', 't@example.com');
    sh('config', 'commit.gpgsign', 'false');
    sh('config', 'core.autocrlf', 'false');
    // As Flutter's macos/Flutter/ephemeral: tracked, and its folder ignored by a nested .gitignore.
    fs.mkdirSync(path.join(dir, 'macos', 'Flutter', 'ephemeral'), { recursive: true });
    w('macos/.gitignore', '**/Flutter/ephemeral/\n');
    w('macos/Flutter/ephemeral/gen.xcconfig', 'g1\n');
    w('a.txt', 'a1\n');
    sh('add', '-f', '-A');
    sh('commit', '-qm', 'base');
    w('macos/Flutter/ephemeral/gen.xcconfig', 'g2\n');
    w('a.txt', 'a2\n');
    w('b.txt', 'b\n');
    const eph = 'macos/Flutter/ephemeral/gen.xcconfig';

    let r = await g.commit(dir, { summary: 'Skip ignored', paths: ['a.txt', 'b.txt', eph] });
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.skipped, [eph]);
    assert.equal(sh('show', 'HEAD:a.txt'), 'a2\n');
    assert.equal(sh('show', 'HEAD:b.txt'), 'b\n');
    assert.equal(sh('show', `HEAD:${eph}`), 'g1\n', 'the ignored file keeps its old content in the commit');
    assert.equal(sh('diff', '--cached', '--name-only').trim(), '', 'nothing is left staged');
    assert.equal(sh('diff', '--name-only').trim(), eph, 'the ignored file is still a change');

    // Only the ignored file selected: nothing to commit, and it names the file.
    r = await g.commit(dir, { summary: 'Only ignored', paths: [eph] });
    assert.equal(r.ok, false);
    assert.deepEqual(r.skipped, [eph]);
    assert.equal(sh('diff', '--cached', '--name-only').trim(), '');

    // The same with a file committed in part (the temporary index).
    w('a.txt', 'a2\na3\n');
    const da = await g.diff(dir, { path: 'a.txt', status: 'M', lines: true });
    r = await g.commit(dir, { summary: 'Part skip', paths: [eph], partial: [{ path: 'a.txt', status: 'M', id: da.diffId, excluded: [] }] });
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.skipped, [eph]);
    assert.equal(sh('show', 'HEAD:a.txt'), 'a2\na3\n');
    assert.equal(sh('show', `HEAD:${eph}`), 'g1\n');
    assert.equal(sh('diff', '--cached', '--name-only').trim(), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('partial commits stage only the selected lines', { skip: !hasGit() && 'git not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-partial-'));
  const g = new Git({ trash: async () => {} });
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  const w = (n, t) => fs.writeFileSync(path.join(dir, n), t);
  const kOf = (d, text) => d.hunks.flatMap((h) => h.lines).find((l) => l.text === text && l.t !== ' ').k;
  try {
    sh('init', '-q', '-b', 'main');
    sh('config', 'user.name', 'Test');
    sh('config', 'user.email', 't@example.com');
    sh('config', 'commit.gpgsign', 'false');
    sh('config', 'core.autocrlf', 'false');
    w('a.txt', 'one\ntwo\nthree\n');
    w('b.txt', 'b1\nb2\nb3\n');
    w('other.txt', 'o\n');
    sh('add', '-A');
    sh('commit', '-qm', 'base');

    // A modified file, a new file and a staged rename, each in part; another file's staged change stays staged.
    w('a.txt', 'one\nTWO\nthree\nfour\n');
    w('new.txt', 'n1\nn2\nn3\n');
    sh('mv', 'b.txt', 'c.txt');
    w('c.txt', 'b1\nb2\nb3\nc4\nc5\n');
    w('other.txt', 'o staged\n');
    sh('add', 'other.txt');
    const da = await g.diff(dir, { path: 'a.txt', status: 'M', lines: true });
    assert.ok(da.ok, da.error);
    assert.equal(da.changes, 3);
    const dn = await g.diff(dir, { path: 'new.txt', status: 'A', untracked: true, lines: true });
    assert.equal(dn.changes, 3);
    const info = await g.info(dir);
    const ren = info.files.find((f) => f.path === 'c.txt');
    assert.equal(ren.status, 'R');
    const dc = await g.diff(dir, { path: 'c.txt', oldPath: ren.oldPath, status: 'R', lines: true });
    assert.equal(dc.changes, 2);
    let r = await g.commit(dir, {
      summary: 'Part', description: 'Body', paths: [], coAuthors: ['Ann Example <ann@example.com>'],
      partial: [
        { path: 'a.txt', status: 'M', id: da.diffId, excluded: [kOf(da, 'two'), kOf(da, 'TWO')] },
        { path: 'new.txt', status: 'A', untracked: true, id: dn.diffId, excluded: [kOf(dn, 'n2')] },
        { path: 'c.txt', oldPath: 'b.txt', status: 'R', id: dc.diffId, excluded: [kOf(dc, 'c5')] },
      ],
    });
    assert.ok(r.ok, r.error);
    assert.equal(sh('show', 'HEAD:a.txt'), 'one\ntwo\nthree\nfour\n');
    assert.equal(sh('show', 'HEAD:new.txt'), 'n1\nn3\n');
    assert.equal(sh('show', 'HEAD:c.txt'), 'b1\nb2\nb3\nc4\n');
    assert.equal(sh('ls-tree', '--name-only', 'HEAD', 'b.txt').trim(), '');
    assert.equal(sh('log', '-1', '--format=%B').trim(), 'Part\n\nBody\n\nCo-authored-by: Ann Example <ann@example.com>');
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\nTWO\nthree\nfour\n', 'the working tree is untouched');
    assert.equal(sh('diff', '--cached', '--name-only').trim(), 'other.txt', 'only the other staged file is still staged');
    assert.deepEqual((await g.info(dir)).files.map((f) => [f.status, f.path]).sort(), [['M', 'a.txt'], ['M', 'c.txt'], ['M', 'new.txt'], ['M', 'other.txt']]);

    // A selection made on an older diff is refused; hide-whitespace shows git diff -w but keeps the full diff's id.
    const d2 = await g.diff(dir, { path: 'a.txt', status: 'M', lines: true });
    w('a.txt', 'one\nTWO\nthree\nfour\nfive\n');
    r = await g.commit(dir, { summary: 'Stale', paths: [], partial: [{ path: 'a.txt', status: 'M', id: d2.diffId, excluded: [0] }] });
    assert.equal(r.ok, false);
    assert.equal(r.stale, 'a.txt');
    w('other.txt', '  o staged\n');
    const wsd = await g.diff(dir, { path: 'other.txt', status: 'M', lines: true, ws: true });
    const full = await g.diff(dir, { path: 'other.txt', status: 'M', lines: true });
    assert.equal(wsd.ws, true);
    assert.equal(wsd.diffId, full.diffId);
    assert.ok(full.changes > 0);

    // The whole-file path still works next to it, and a bad co-author is refused before anything runs.
    assert.equal((await g.commit(dir, { summary: 'X', paths: ['a.txt'], coAuthors: ['nobody'] })).ok, false);
    r = await g.commit(dir, { summary: 'Whole', paths: ['a.txt'] });
    assert.ok(r.ok, r.error);
    assert.equal(sh('show', 'HEAD:a.txt'), 'one\nTWO\nthree\nfour\nfive\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('image diffs and View file', { skip: !hasGit() && 'git not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-image-'));
  const g = new Git({ trash: async () => {} });
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  const png1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const png2 = Buffer.concat([png1, Buffer.from([0, 0, 0, 0])]);
  try {
    sh('init', '-q', '-b', 'main');
    sh('config', 'user.name', 'Test');
    sh('config', 'user.email', 't@example.com');
    sh('config', 'commit.gpgsign', 'false');
    sh('config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(dir, 'pic.png'), png1);
    fs.writeFileSync(path.join(dir, 'gone.txt'), 'bye\n');
    sh('add', '-A');
    sh('commit', '-qm', 'base');
    const base = sh('rev-parse', 'HEAD').trim();
    fs.writeFileSync(path.join(dir, 'pic.png'), png2);
    let d = await g.diff(dir, { path: 'pic.png', status: 'M', lines: true });
    assert.ok(d.ok && d.image, JSON.stringify(d).slice(0, 200));
    assert.equal(d.before.size, png1.length);
    assert.equal(d.after.size, png2.length);
    assert.match(d.after.dataUrl, /^data:image\/png;base64,/);
    d = await g.diff(dir, { path: 'pic.png', status: 'A', untracked: true });
    assert.equal(d.before, null);
    // .avif is a picture in the diff too, as it is in the Explorer (renderer/lib/file-types.js).
    fs.writeFileSync(path.join(dir, 'pic.avif'), png1);
    d = await g.diff(dir, { path: 'pic.avif', status: 'A', untracked: true });
    assert.deepEqual([d.ok, d.image, d.mime], [true, true, 'image/avif']);
    fs.unlinkSync(path.join(dir, 'pic.avif'));
    sh('rm', '-q', 'gone.txt');
    sh('commit', '-qam', 'change');
    const head = sh('rev-parse', 'HEAD').trim();
    d = await g.diff(dir, { mode: 'commit', sha: head, path: 'pic.png', status: 'M' });
    assert.deepEqual([d.image, d.before.size, d.after.size], [true, png1.length, png2.length]);

    // View file: the working tree, a commit, a deleted file at the commit's parent.
    fs.writeFileSync(path.join(dir, 'pic.png'), png1);
    let v = await g.fileAt(dir, { path: 'pic.png' });
    assert.equal(v.size, png1.length);
    assert.equal(v.image, true);
    v = await g.fileAt(dir, { path: 'pic.png', rev: head });
    assert.equal(v.size, png2.length);
    v = await g.fileAt(dir, { path: 'gone.txt', rev: `${head}^` });
    assert.equal(v.text, 'bye\n');
    v = await g.fileAt(dir, { path: 'gone.txt', rev: base });
    assert.equal(v.text, 'bye\n');
    assert.equal((await g.fileAt(dir, { path: 'gone.txt', rev: head })).ok, false);
    assert.equal((await g.fileAt(dir, { path: 'gone.txt', rev: '--evil' })).ok, false);
    assert.equal((await g.fileAt(dir, { path: '../x.txt' })).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── History operations (GitHub Desktop's squash / reorder / cherry-pick, reset, tags)
test('squash and reorder todo lists, as GitHub Desktop writes them', () => {
  const cs = ['A', 'B', 'C', 'D', 'E'].map((sha) => ({ sha, summary: `s${sha}` }));
  const order = (todo) => todo.trim().split('\n').map((l) => l.split(' ').slice(0, 2).join(' '));
  // Desktop's own example (reorder.ts): A and E moved before C → B, A, E, C, D.
  assert.deepEqual(order(reorderTodo(cs, ['A', 'E'], 'C')), ['pick B', 'pick A', 'pick E', 'pick C', 'pick D']);
  assert.deepEqual(order(reorderTodo(cs, ['B'], null)), ['pick A', 'pick C', 'pick D', 'pick E', 'pick B']);
  assert.equal(reorderTodo(cs, ['A'], 'C').split('\n')[0], 'pick B sB');
  assert.throws(() => reorderTodo(cs, ['A'], 'Z'), /not on this branch/);
  assert.throws(() => reorderTodo(cs, ['C'], 'C'), /itself/);
  // Squash: older commits move up to just after onto; newer ones squash in place.
  assert.deepEqual(order(squashTodo(cs, ['A', 'D'], 'C')), ['pick B', 'pick C', 'squash A', 'squash D', 'pick E']);
  assert.deepEqual(order(squashTodo(cs, ['E'], 'B')), ['pick A', 'pick B', 'squash E', 'pick C', 'pick D']);
  assert.throws(() => squashTodo(cs, ['C'], 'C'), /itself/);
  assert.throws(() => squashTodo(cs, ['A'], 'Z'), /not on this branch/);
});

// A scratch repository with commits one..five, each adding its own file. → { dir, g, sh, shas, subjects }
function historyRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const g = new Git({ trash: async (p) => fs.rmSync(p, { recursive: true, force: true }) });
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.name', 'Test');
  sh('config', 'user.email', 't@example.com');
  sh('config', 'commit.gpgsign', 'false');
  sh('config', 'core.autocrlf', 'false');
  const shas = {};
  for (const n of ['one', 'two', 'three', 'four', 'five']) {
    fs.writeFileSync(path.join(dir, `${n}.txt`), `${n}\n`);
    sh('add', '-A');
    sh('commit', '-qm', n, '-m', `body of ${n}`);
    shas[n] = sh('rev-parse', 'HEAD').trim();
  }
  const subjects = () => sh('log', '--format=%s').trim().split('\n');
  return { dir, g, sh, shas, subjects };
}

test('reorder, squash and their undo', { skip: !hasGit() && 'git not installed' }, async () => {
  const { dir, g, sh, shas, subjects } = historyRepo('cas-git-rewrite-');
  try {
    // Reorder: five moved to just below three (before three in the replay).
    let r = await g.reorder(dir, { shas: [shas.five], before: shas.three });
    assert.ok(r.ok, r.error);
    assert.deepEqual(subjects(), ['four', 'three', 'five', 'two', 'one']);
    assert.equal(r.undo, shas.five);
    assert.equal(r.branch, 'main');
    assert.equal(r.rewrotePushed, false);
    for (const n of ['one', 'two', 'three', 'four', 'five']) assert.ok(fs.existsSync(path.join(dir, `${n}.txt`)));
    // Nothing would move: no rebase at all.
    const head = sh('rev-parse', 'HEAD').trim();
    r = await g.reorder(dir, { shas: [sh('rev-parse', 'HEAD~1').trim()], before: head });
    assert.ok(r.ok && r.noop, JSON.stringify(r));
    // Undo puts the branch back where it was.
    r = await g.undoRewrite(dir, { branch: 'main', sha: shas.five, head });
    assert.ok(r.ok, r.error);
    assert.deepEqual(subjects(), ['five', 'four', 'three', 'two', 'one']);

    // Squash four and two onto three, with a new message and a co-author.
    r = await g.squash(dir, { shas: [shas.four, shas.two], onto: shas.three, summary: 'three+', description: 'all in one', coAuthors: ['Ann <ann@example.com>'] });
    assert.ok(r.ok, r.error);
    assert.equal(r.count, 3);
    assert.deepEqual(subjects(), ['five', 'three+', 'one']);
    assert.equal(sh('log', '-1', '--format=%B', 'HEAD~1').trim(), 'three+\n\nall in one\n\nCo-authored-by: Ann <ann@example.com>');
    assert.deepEqual(sh('show', '--name-only', '--format=', 'HEAD~1').trim().split('\n').sort(), ['four.txt', 'three.txt', 'two.txt']);
    assert.equal(fs.existsSync(path.join(sh('rev-parse', '--absolute-git-dir').trim(), 'cas-rewrite')), false, 'the todo and message are cleaned up');
    // Squashing onto the first commit rebases from the root.
    const now = sh('log', '--format=%H').trim().split('\n');
    r = await g.squash(dir, { shas: [now[1]], onto: now[2], summary: 'root' });
    assert.ok(r.ok, r.error);
    assert.deepEqual(subjects(), ['five', 'root']);

    // Refused like Desktop: changes in the working tree, no summary, a commit squashed onto itself.
    fs.writeFileSync(path.join(dir, 'loose.txt'), 'x\n');
    const top = sh('rev-parse', 'HEAD').trim();
    r = await g.squash(dir, { shas: [top], onto: sh('rev-parse', 'HEAD~1').trim(), summary: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.dirty, true);
    assert.equal(r.error, 'Unable to squash when changes are present on your branch.');
    r = await g.reorder(dir, { shas: [top], before: null });
    assert.equal(r.error, 'Unable to reorder when changes are present on your branch.');
    r = await g.undoRewrite(dir, { branch: 'main', sha: shas.five });
    assert.equal(r.ok, false, 'undo would lose the working tree');
    fs.rmSync(path.join(dir, 'loose.txt'));
    assert.equal((await g.squash(dir, { shas: [top], onto: top, summary: 'x' })).ok, false);
    assert.equal((await g.squash(dir, { shas: [top], onto: sh('rev-parse', 'HEAD~1').trim(), summary: ' ' })).error, 'Enter a summary.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rewriting pushed commits needs force; push carries tags', { skip: !hasGit() && 'git not installed' }, async () => {
  const { dir, g, sh, shas, subjects } = historyRepo('cas-git-pushed-');
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-bare-'));
  try {
    execFileSync('git', ['init', '-q', '--bare', remote]);
    sh('remote', 'add', 'origin', remote);
    sh('push', '-q', '-u', 'origin', 'main');
    let r = await g.squash(dir, { shas: [shas.five], onto: shas.four, summary: 'merged' });
    assert.equal(r.ok, false);
    assert.equal(r.pushed, true);
    assert.deepEqual(subjects()[0], 'five', 'nothing changed');
    r = await g.squash(dir, { shas: [shas.five], onto: shas.four, summary: 'merged', force: true });
    assert.ok(r.ok, r.error);
    assert.equal(r.rewrotePushed, true);
    assert.equal(r.upstreamSha, shas.five, 'the lease: where origin/main was when the history was rewritten');
    const lease = r.upstreamSha;
    // A plain push is rejected; a force push with no lease sha is refused (never a bare --force-with-lease).
    r = await g.push(dir);
    assert.equal(r.ok, false);
    r = await g.push(dir, { force: true });
    assert.equal(r.ok, false);
    assert.match(r.error, /needs the commit the remote branch was at/);
    // Someone else pushes, and a Fetch moves origin/main: a bare lease would now pass, the recorded sha does not.
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-other-'));
    try {
      execFileSync('git', ['clone', '-q', '-b', 'main', remote, other]);
      fs.writeFileSync(path.join(other, 'theirs.txt'), 'theirs\n');
      execFileSync('git', ['-C', other, 'add', '-A']);
      execFileSync('git', ['-C', other, '-c', 'user.name=Other', '-c', 'user.email=o@x', 'commit', '-qm', 'theirs']);
      execFileSync('git', ['-C', other, 'push', '-q', 'origin', 'main']);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
    sh('fetch', '-q', 'origin');
    r = await g.push(dir, { force: true, lease });
    assert.equal(r.ok, false);
    assert.equal(r.rejected, true);
    // Leasing against what the remote is now (after looking at their commit) goes through.
    r = await g.push(dir, { force: true, lease: sh('rev-parse', 'origin/main').trim() });
    assert.ok(r.ok, r.error);
    // Tags: annotated, shown in the log's refs, pushed when named, deleted locally.
    assert.equal((await g.createTag(dir, 'bad name', shas.one)).ok, false);
    r = await g.createTag(dir, 'v1.0', shas.one);
    assert.ok(r.ok, r.error);
    assert.equal(sh('cat-file', '-t', 'v1.0').trim(), 'tag');
    assert.equal((await g.createTag(dir, 'v1.0', shas.two)).error, 'A tag named v1.0 already exists.');
    const log = await g.log(dir, {});
    assert.ok(log.commits.find((c) => c.sha === shas.one).refs.includes('tag: v1.0'));
    r = await g.push(dir, { tags: ['v1.0', '--bad'] });
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.tags, ['v1.0']);
    assert.match(execFileSync('git', ['ls-remote', '--tags', remote], { encoding: 'utf8' }), /refs\/tags\/v1\.0/);
    assert.ok((await g.deleteTag(dir, 'v1.0')).ok);
    assert.equal(sh('tag', '-l').trim(), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(remote, { recursive: true, force: true });
  }
});

test('reset to commit keeps the changes; checkout commit detaches', { skip: !hasGit() && 'git not installed' }, async () => {
  const { dir, g, sh, shas, subjects } = historyRepo('cas-git-reset-');
  try {
    let r = await g.resetTo(dir, shas.three);
    assert.ok(r.ok, r.error);
    assert.deepEqual(subjects(), ['three', 'two', 'one']);
    const i = await g.info(dir);
    assert.deepEqual(i.files.map((f) => f.path).sort(), ['five.txt', 'four.txt'], 'four and five are uncommitted changes now');
    assert.equal((await g.resetTo(dir, 'nothing')).ok, false);
    sh('add', '-A');
    sh('commit', '-qm', 'again');
    r = await g.checkout(dir, shas.two, { detach: true });
    assert.ok(r.ok, r.error);
    const d = await g.info(dir);
    assert.equal(d.detached, true);
    assert.equal(d.oid, shas.two);
    assert.ok((await g.checkout(dir, 'main')).ok);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cherry-pick onto another branch, its undo, and a conflict continued or aborted', { skip: !hasGit() && 'git not installed' }, async () => {
  const { dir, g, sh, shas } = historyRepo('cas-git-pick-');
  try {
    sh('branch', 'feature', shas.one);
    // Two commits, oldest first, copied to feature: Desktop switches there and stays.
    let r = await g.cherryPick(dir, { shas: [shas.three, shas.four], branch: 'feature' });
    assert.ok(r.ok, r.error);
    assert.deepEqual([r.from, r.to, r.undo, r.count], ['main', 'feature', shas.one, 2]);
    assert.equal(sh('branch', '--show-current').trim(), 'feature');
    assert.deepEqual(sh('log', '--format=%s').trim().split('\n'), ['four', 'three', 'one']);
    // Undo: feature back to its old tip, and back to main.
    r = await g.undoRewrite(dir, { branch: 'feature', sha: shas.one, back: 'main' });
    assert.ok(r.ok, r.error);
    assert.equal(sh('rev-parse', 'feature').trim(), shas.one);
    assert.equal(sh('branch', '--show-current').trim(), 'main');
    assert.equal((await g.cherryPick(dir, { shas: [shas.two], branch: 'main' })).ok, false, 'not onto the current branch');
    assert.equal((await g.cherryPick(dir, { shas: [shas.two], branch: 'nope' })).ok, false);

    // A conflict: feature changes two.txt differently.
    sh('switch', '-q', 'feature');
    fs.writeFileSync(path.join(dir, 'two.txt'), 'other\n');
    sh('add', '-A');
    sh('commit', '-qm', 'clash');
    sh('switch', '-q', 'main');
    fs.writeFileSync(path.join(dir, 'x.txt'), 'dirty\n');
    r = await g.cherryPick(dir, { shas: [shas.two], branch: 'feature' });
    assert.equal(r.dirty, true);
    assert.equal(r.error, 'Unable to cherry-pick when changes are present on your branch.');
    fs.rmSync(path.join(dir, 'x.txt'));
    r = await g.cherryPick(dir, { shas: [shas.two, shas.three], branch: 'feature' });
    assert.equal(r.ok, false);
    assert.equal(r.conflict, true);
    assert.deepEqual([r.from, r.to], ['main', 'feature']);
    let i = await g.info(dir);
    assert.equal(i.state, 'cherry-pick');
    assert.equal(i.conflicted, 1);
    assert.equal((await g.continueOp(dir)).ok, false, 'conflicts left');
    fs.writeFileSync(path.join(dir, 'two.txt'), 'two\nother\n');
    assert.ok((await g.markResolved(dir, ['two.txt'])).ok);
    r = await g.continueOp(dir);
    assert.ok(r.ok, r.error);
    assert.equal(r.done, true);
    i = await g.info(dir);
    assert.equal(i.state, null);
    assert.deepEqual(sh('log', '--format=%s', '-3').trim().split('\n'), ['three', 'two', 'clash']);

    // The same conflict, aborted: feature is as it was.
    const tip = sh('rev-parse', 'feature').trim();
    sh('switch', '-q', 'main');
    sh('switch', '-q', '-c', 'side', shas.one);
    fs.writeFileSync(path.join(dir, 'two.txt'), 'side\n');
    sh('add', '-A');
    sh('commit', '-qm', 'side clash');
    sh('switch', '-q', 'main');
    r = await g.cherryPick(dir, { shas: [shas.two], branch: 'side' });
    assert.equal(r.conflict, true);
    assert.ok((await g.abort(dir)).ok);
    assert.equal((await g.info(dir)).state, null);
    assert.equal(sh('rev-parse', 'feature').trim(), tip);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a squash that stops on a conflict continues with its own message', { skip: !hasGit() && 'git not installed' }, async () => {
  const { dir, g, sh, shas, subjects } = historyRepo('cas-git-squash-conflict-');
  try {
    // five edits one.txt; reordering it below two... squashing it onto one with three edits in between conflicts.
    fs.writeFileSync(path.join(dir, 'one.txt'), 'one\nsix\n');
    sh('commit', '-qam', 'six');
    fs.writeFileSync(path.join(dir, 'one.txt'), 'one\nsix\nseven\n');
    sh('commit', '-qam', 'seven');
    const seven = sh('rev-parse', 'HEAD').trim();
    // seven moved onto two needs six's line first: a conflict.
    let r = await g.squash(dir, { shas: [seven], onto: shas.two, summary: 'two and seven' });
    assert.equal(r.ok, false);
    assert.equal(r.conflict, true);
    assert.equal((await g.info(dir)).state, 'rebase');
    fs.writeFileSync(path.join(dir, 'one.txt'), 'one\nseven\n');
    assert.ok((await g.markResolved(dir, ['one.txt'])).ok);
    r = await g.continueOp(dir);
    if (!r.ok && r.conflict) { // six on top of the squash conflicts in turn
      fs.writeFileSync(path.join(dir, 'one.txt'), 'one\nsix\nseven\n');
      assert.ok((await g.markResolved(dir, ['one.txt'])).ok);
      r = await g.continueOp(dir);
    }
    assert.ok(r.ok, r.error);
    assert.deepEqual(subjects(), ['six', 'five', 'four', 'three', 'two and seven', 'one']);
    assert.equal(fs.readFileSync(path.join(dir, 'one.txt'), 'utf8'), 'one\nsix\nseven\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ───── Branch & pull requests ────────────────────────────────────────────────────
// historyRepo's one..five pushed to a bare origin (main), with a helper to commit one file.
function remoteRepo(prefix) {
  const h = historyRepo(prefix);
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}bare-`));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  h.sh('remote', 'add', 'origin', remote);
  h.sh('push', '-q', '-u', 'origin', 'main');
  const commit = (n, t, msg) => { fs.writeFileSync(path.join(h.dir, n), t); h.sh('add', '-A'); h.sh('commit', '-qm', msg || n); return h.sh('rev-parse', 'HEAD').trim(); };
  return { ...h, remote, commit, done: () => { fs.rmSync(h.dir, { recursive: true, force: true }); fs.rmSync(remote, { recursive: true, force: true }); } };
}

test('pull request checkout refspecs, as GitHub Desktop fetches them', () => {
  assert.deepEqual(prFetchSpec({ number: 12, headRef: 'feature/x', fork: false }, 'origin'),
    { refspec: '+refs/heads/feature/x:refs/remotes/origin/feature/x', branch: 'feature/x', start: 'origin/feature/x', track: true });
  assert.deepEqual(prFetchSpec({ number: 7, headRef: 'main', fork: true }, 'origin'),
    { refspec: 'refs/pull/7/head', branch: 'pr/7', start: 'FETCH_HEAD', track: false });
  assert.equal(prFetchSpec({ number: 8, headRef: '', fork: false }, 'origin').branch, 'pr/8', 'no head branch (its fork is gone): pull/<n>/head');
  assert.ok(prFetchSpec({ number: 0 }, 'origin').error);
  assert.ok(prFetchSpec({ number: 3, headRef: '--upload-pack=x' }, 'origin').error);
  assert.ok(prFetchSpec({ number: 3, headRef: 'a..b' }, 'origin').error);
  assert.ok(prFetchSpec({ number: 3, headRef: 'a b' }, 'origin').error);
});

test('default branch from origin/HEAD, else main or master', { skip: !hasGit() && 'git not installed' }, async () => {
  const R = remoteRepo('cas-git-default-');
  try {
    let d = await R.g.defaultBranch(R.dir);
    assert.deepEqual([d.name, d.ref], ['main', 'origin/main'], 'no origin/HEAD yet: origin/main');
    R.sh('branch', 'trunk');
    R.sh('push', '-q', 'origin', 'trunk');
    R.sh('remote', 'set-head', 'origin', 'trunk');
    d = await R.g.defaultBranch(R.dir);
    assert.deepEqual([d.name, d.ref, d.remote], ['trunk', 'origin/trunk', 'origin'], 'origin/HEAD wins');
    R.sh('remote', 'remove', 'origin');
    d = await R.g.defaultBranch(R.dir);
    assert.deepEqual([d.name, d.ref], ['main', 'main'], 'no remote: the local main');
  } finally { R.done(); }
});

test('compare ahead / behind and the merge-tree preview', { skip: !hasGit() && 'git not installed' }, async () => {
  const R = remoteRepo('cas-git-compare-');
  try {
    R.sh('switch', '-q', '-c', 'feature', R.shas.three);
    const f1 = R.commit('f1.txt', 'f1\n');
    R.commit('f2.txt', 'f2\n');
    let c = await R.g.compare(R.dir, 'main');
    assert.ok(c.ok, c.error);
    assert.deepEqual([c.aheadCount, c.behindCount], [2, 2]);
    assert.deepEqual(c.ahead.map((x) => x.summary), ['f2.txt', 'f1.txt']);
    assert.deepEqual(c.behind.map((x) => x.summary), ['five', 'four']);
    c = await R.g.compare(R.dir, 'main', { limit: 0 });
    assert.deepEqual([c.aheadCount, c.behindCount, c.ahead.length], [2, 2, 0], 'limit 0: counts only');
    assert.equal((await R.g.compare(R.dir, 'nope')).ok, false);
    assert.equal((await R.g.compare(R.dir, '--all')).ok, false);

    let p = await R.g.mergePreview(R.dir, 'main');
    assert.deepEqual([p.kind, p.commits], ['clean', 2]);
    // main changes three.txt one way, feature another: a conflict, found without touching the tree.
    R.sh('switch', '-q', 'main');
    R.commit('three.txt', 'main side\n', 'main three');
    R.sh('switch', '-q', 'feature');
    R.commit('three.txt', 'feature side\n', 'feature three');
    p = await R.g.mergePreview(R.dir, 'main');
    assert.equal(p.kind, 'conflicts');
    assert.deepEqual(p.files, ['three.txt']);
    assert.equal(p.conflicts, 1);
    assert.equal((await R.g.info(R.dir)).files.length, 0, 'the preview wrote nothing to the working tree');
    p = await R.g.mergePreview(R.dir, f1);
    assert.equal(p.kind, 'upToDate');
    // Unrelated histories.
    R.sh('switch', '-q', '--orphan', 'island');
    R.commit('i.txt', 'i\n');
    p = await R.g.mergePreview(R.dir, 'main');
    assert.equal(p.kind, 'invalid');
  } finally { R.done(); }
});

test('squash and merge stages the branch for one commit; abort goes back', { skip: !hasGit() && 'git not installed' }, async () => {
  const R = remoteRepo('cas-git-squashmerge-');
  try {
    R.sh('switch', '-q', '-c', 'feature');
    R.commit('a.txt', 'a\n');
    R.commit('b.txt', 'b\n');
    R.sh('switch', '-q', 'main');
    fs.writeFileSync(path.join(R.dir, 'dirty.txt'), 'x\n');
    let r = await R.g.squashMerge(R.dir, 'feature');
    assert.equal(r.dirty, true, 'a dirty tree is refused');
    fs.rmSync(path.join(R.dir, 'dirty.txt'));
    r = await R.g.squashMerge(R.dir, 'feature');
    assert.ok(r.ok, r.error);
    assert.match(r.message, /^Squashed commit of the following:/);
    let i = await R.g.info(R.dir);
    assert.equal(i.squash, true);
    assert.equal(i.state, null);
    assert.match(i.mergeMsg, /a\.txt/);
    assert.deepEqual(i.files.map((f) => f.path).sort(), ['a.txt', 'b.txt']);
    // Abort: everything back, SQUASH_MSG gone.
    assert.ok((await R.g.abort(R.dir)).ok);
    i = await R.g.info(R.dir);
    assert.deepEqual([i.squash, i.files.length], [false, 0]);
    assert.equal(fs.existsSync(path.join(R.dir, 'a.txt')), false);
    // Again, committed through the commit box: one commit, no merge parent, SQUASH_MSG gone.
    r = await R.g.squashMerge(R.dir, 'feature');
    assert.ok(r.ok, r.error);
    i = await R.g.info(R.dir);
    r = await R.g.commit(R.dir, { summary: 'Feature, squashed', paths: i.files.map((f) => f.path) });
    assert.ok(r.ok, r.error);
    assert.equal(R.sh('rev-list', '--parents', '-n', '1', 'HEAD').trim().split(' ').length, 2, 'one parent');
    assert.equal((await R.g.info(R.dir)).squash, false);
    r = await R.g.squashMerge(R.dir, 'feature');
    assert.ok(r.ok);
    assert.equal(r.upToDate, true, 'nothing left to bring in');
    assert.equal((await R.g.info(R.dir)).squash, false);
    // Conflicts stop it with the files conflicted and no merge in progress; abort cleans up.
    R.sh('switch', '-q', 'feature');
    R.commit('one.txt', 'feature one\n');
    R.sh('switch', '-q', 'main');
    R.commit('one.txt', 'main one\n');
    r = await R.g.squashMerge(R.dir, 'feature');
    assert.equal(r.conflict, true);
    i = await R.g.info(R.dir);
    assert.deepEqual([i.squash, i.conflicted, i.state], [true, 1, null]);
    assert.ok((await R.g.abort(R.dir)).ok);
    i = await R.g.info(R.dir);
    assert.deepEqual([i.squash, i.files.length], [false, 0]);
    assert.equal(fs.readFileSync(path.join(R.dir, 'one.txt'), 'utf8'), 'main one\n');
  } finally { R.done(); }
});

test('rebase current branch: refusals, a pushed branch needs force, conflicts continue', { skip: !hasGit() && 'git not installed' }, async () => {
  const R = remoteRepo('cas-git-rebase-');
  try {
    R.sh('switch', '-q', '-c', 'feature', R.shas.three);
    R.commit('f1.txt', 'f1\n');
    R.commit('f2.txt', 'f2\n');
    assert.equal((await R.g.rebase(R.dir, { base: 'feature' })).error, 'You are not able to rebase this branch onto itself.');
    assert.equal((await R.g.rebase(R.dir, { base: 'nope' })).ok, false);
    fs.writeFileSync(path.join(R.dir, 'x.txt'), 'dirty\n');
    let r = await R.g.rebase(R.dir, { base: 'main' });
    assert.equal(r.dirty, true);
    assert.equal(r.error, 'Unable to rebase when changes are present on your branch.');
    fs.rmSync(path.join(R.dir, 'x.txt'));
    // Published: the rewrite needs force first.
    R.sh('push', '-q', '-u', 'origin', 'feature');
    // Pushed and dirty: the force question comes before the offer to stash, so nothing is stashed early.
    fs.writeFileSync(path.join(R.dir, 'x.txt'), 'dirty\n');
    r = await R.g.rebase(R.dir, { base: 'main' });
    assert.deepEqual([r.pushed, !!r.dirty], [true, false]);
    r = await R.g.rebase(R.dir, { base: 'main', force: true });
    assert.equal(r.dirty, true);
    fs.rmSync(path.join(R.dir, 'x.txt'));
    r = await R.g.rebase(R.dir, { base: 'main' });
    assert.equal(r.pushed, true);
    r = await R.g.rebase(R.dir, { base: 'main', force: true });
    assert.ok(r.ok, r.error);
    assert.equal(r.upstreamSha, R.sh('rev-parse', 'origin/feature').trim());
    assert.deepEqual([r.branch, r.base, r.count, r.rewrotePushed], ['feature', 'main', 2, true]);
    assert.deepEqual(R.subjects(), ['f2.txt', 'f1.txt', 'five', 'four', 'three', 'two', 'one']);
    const i = await R.g.info(R.dir);
    assert.deepEqual([i.ahead, i.behind], [4, 2], 'diverged from origin/feature: a force push follows');
    assert.ok((await R.g.push(R.dir, { force: true, lease: r.upstreamSha })).ok);
    r = await R.g.rebase(R.dir, { base: 'main' });
    assert.equal(r.upToDate, true);
    assert.equal(r.error, 'feature is already up to date with main.');

    // A conflict: continue after resolving.
    R.sh('switch', '-q', 'main');
    R.commit('f1.txt', 'main f1\n', 'main f1');
    R.sh('switch', '-q', 'feature');
    r = await R.g.rebase(R.dir, { base: 'main', force: true });
    assert.equal(r.conflict, true, r.error);
    assert.equal((await R.g.info(R.dir)).state, 'rebase');
    fs.writeFileSync(path.join(R.dir, 'f1.txt'), 'both\n');
    assert.ok((await R.g.markResolved(R.dir, ['f1.txt'])).ok);
    r = await R.g.continueOp(R.dir);
    assert.ok(r.ok, r.error);
    assert.deepEqual(R.subjects().slice(0, 3), ['f2.txt', 'f1.txt', 'main f1']);
  } finally { R.done(); }
});

test('pull request preview diff, and checkout of same-repository and fork pull requests', { skip: !hasGit() && 'git not installed' }, async () => {
  const R = remoteRepo('cas-git-pr-');
  try {
    R.sh('switch', '-q', '-c', 'feature');
    R.commit('one.txt', 'one\nmore\n', 'edit one');
    R.commit('new.txt', 'new\n', 'add new');
    const p = await R.g.prPreview(R.dir, 'origin/main');
    assert.ok(p.ok, p.error);
    assert.equal(p.commits, 2);
    assert.equal(p.mergeBase, R.shas.five);
    assert.deepEqual(p.files.map((f) => `${f.status} ${f.path}`).sort(), ['A new.txt', 'M one.txt']);
    assert.deepEqual([p.added, p.removed], [2, 0]);
    const d = await R.g.diff(R.dir, { mode: 'range', base: p.mergeBase, sha: p.head, path: 'one.txt', status: 'M' });
    assert.deepEqual([d.original, d.modified], ['one\n', 'one\nmore\n']);
    assert.equal((await R.g.diff(R.dir, { mode: 'range', base: 'HEAD~1; rm', sha: p.head, path: 'one.txt' })).ok, false);

    // The remote gets a branch of its own and a fork's pull request (refs/pull/9/head), as GitHub keeps them.
    R.sh('push', '-q', 'origin', 'feature:topic');
    R.sh('push', '-q', 'origin', `${R.shas.two}:refs/pull/9/head`);
    R.sh('switch', '-q', 'main');
    let r = await R.g.checkoutPR(R.dir, { number: 4, headRef: 'topic', fork: false });
    assert.ok(r.ok, r.error);
    assert.equal(r.branch, 'topic');
    assert.equal(R.sh('branch', '--show-current').trim(), 'topic');
    assert.equal(R.sh('rev-parse', '--abbrev-ref', 'topic@{u}').trim(), 'origin/topic', 'tracks the remote branch');
    r = await R.g.checkoutPR(R.dir, { number: 9, headRef: 'main', fork: true });
    assert.ok(r.ok, r.error);
    assert.equal(r.branch, 'pr/9');
    assert.equal(R.sh('rev-parse', 'HEAD').trim(), R.shas.two);
    // Again from elsewhere: the existing pr/9 is switched to.
    R.sh('switch', '-q', 'main');
    r = await R.g.checkoutPR(R.dir, { number: 9, fork: true });
    assert.ok(r.ok, r.error);
    assert.equal(R.sh('branch', '--show-current').trim(), 'pr/9');
    assert.equal((await R.g.checkoutPR(R.dir, { number: 'x' })).ok, false);
  } finally { R.done(); }
});
// ─────────────────────────────────────────────────────────
// ───── Repository settings: remote, .gitignore, identity ────────────────────────────────────────────────────
// Global config goes to a temporary file (GIT_CONFIG_GLOBAL) for the length of the test; the real
// ~/.gitconfig is compared byte for byte before and after.
test('repository settings: set-url / add origin, the .gitignore, local vs global identity', { skip: !hasGit() && 'git not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-settings-'));
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-global-'));
  const globalFile = path.join(cfgDir, 'gitconfig');
  const realFile = path.join(os.homedir(), '.gitconfig');
  const real = fs.existsSync(realFile) ? fs.readFileSync(realFile) : null;
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalFile;
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  try {
    sh('init', '-q', '-b', 'main');
    sh('config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    sh('add', '-A');
    sh('-c', 'user.name=Setup', '-c', 'user.email=setup@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'one');
    const g = new Git();
    // Global identity: empty, then set (into the temporary file); a name git would refuse is refused.
    assert.deepEqual(await g.globalIdentity(), { ok: true, name: '', email: '' });
    let r = await g.setGlobalIdentity({ name: 'Global Gal', email: 'gg@example.com' });
    assert.ok(r.ok, r.error);
    assert.equal(r.name, 'Global Gal');
    assert.match(fs.readFileSync(globalFile, 'utf8'), /name = Global Gal/);
    assert.equal((await g.setGlobalIdentity({ name: '...', email: 'x@y' })).error, 'Name is invalid, it consists only of disallowed characters.');
    // The dialog's first read: no remote, no .gitignore, no local identity, the global one.
    let st = await g.settings(dir);
    assert.ok(st.ok, st.error);
    assert.equal(st.remote, null);
    assert.equal(st.ignore, null);
    assert.deepEqual(st.local, { name: null, email: null });
    assert.deepEqual(st.global, { name: 'Global Gal', email: 'gg@example.com' });
    assert.equal(st.description, '', "git init's placeholder description counts as none");
    // Remote: no remote adds origin; then set-url changes it; a blank URL is refused.
    r = await g.saveSettings(dir, { remoteUrl: ' https://example.com/one.git ' });
    assert.ok(r.ok, r.error);
    assert.equal(r.added, true);
    assert.equal(sh('remote', 'get-url', 'origin').trim(), 'https://example.com/one.git');
    r = await g.saveSettings(dir, { remoteUrl: 'git@github.com:owner/two.git' });
    assert.ok(r.ok, r.error);
    assert.equal(r.added, false);
    assert.equal(sh('remote', 'get-url', 'origin').trim(), 'git@github.com:owner/two.git');
    assert.equal(sh('remote').trim(), 'origin', 'set-url, not a second remote');
    assert.equal((await g.saveSettings(dir, { remoteUrl: '   ' })).ok, false);
    st = await g.settings(dir);
    assert.deepEqual(st.remote, { name: 'origin', url: 'git@github.com:owner/two.git', web: 'https://github.com/owner/two' });
    // .gitignore: written whole with a final newline, read back; CRLF kept for a CRLF file; '' deletes it.
    const ign = path.join(dir, '.gitignore');
    assert.ok((await g.saveSettings(dir, { ignore: 'node_modules/\n*.log' })).ok);
    assert.equal(fs.readFileSync(ign, 'utf8'), 'node_modules/\n*.log\n');
    assert.equal((await g.settings(dir)).ignore, 'node_modules/\n*.log\n');
    fs.writeFileSync(ign, 'a\r\nb\r\n');
    assert.ok((await g.saveSettings(dir, { ignore: 'a\nb\nc' })).ok);
    assert.equal(fs.readFileSync(ign, 'utf8'), 'a\r\nb\r\nc\r\n');
    assert.ok((await g.saveSettings(dir, { ignore: '' })).ok);
    assert.equal(fs.existsSync(ign), false);
    // Use a local Git config: this repository only; the global one stays.
    r = await g.saveSettings(dir, { config: { location: 'local', name: 'Local Lu', email: 'll@example.com' } });
    assert.ok(r.ok, r.error);
    assert.equal(sh('config', '--local', 'user.name').trim(), 'Local Lu');
    let info = await g.info(dir);
    assert.deepEqual([info.userName, info.userEmail], ['Local Lu', 'll@example.com']);
    assert.equal((await g.globalIdentity()).name, 'Global Gal');
    assert.deepEqual((await g.settings(dir)).local, { name: 'Local Lu', email: 'll@example.com' });
    assert.equal((await g.saveSettings(dir, { config: { location: 'local', name: '<>', email: 'x@y' } })).ok, false);
    // Back to the global config: the local values are removed (twice is fine: nothing left to remove).
    assert.ok((await g.saveSettings(dir, { config: { location: 'global' } })).ok);
    assert.ok((await g.saveSettings(dir, { config: { location: 'global' } })).ok);
    info = await g.info(dir);
    assert.deepEqual([info.userName, info.userEmail], ['Global Gal', 'gg@example.com']);
    assert.deepEqual((await g.settings(dir)).local, { name: null, email: null });
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
    const now = fs.existsSync(realFile) ? fs.readFileSync(realFile) : null;
    assert.ok(real === null ? now === null : now !== null && real.equals(now), 'the real ~/.gitconfig is unchanged');
  }
});

test('sanitized repository names, as GitHub Desktop publishes them', () => {
  assert.equal(sanitizedRepoName('My Agent Centre'), 'My-Agent-Centre');
  assert.equal(sanitizedRepoName('a.b_c-d'), 'a.b_c-d');
  assert.equal(sanitizedRepoName('caf\u00e9 \ud83d\ude80!'), 'caf----', 'non-ASCII letters, emoji and punctuation become -');
});
// ─────────────────────────────────────────────────────────
