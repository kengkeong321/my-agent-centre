// The GitHub tab's git backend: the output parsers, and the commands against a throwaway repository.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Git, parseStatusV2, parseLog, parseNameStatus, webUrl } = require('../main/git');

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
  const g = new Git({ trash: async (p) => { trashed.push(p); fs.rmSync(p, { force: true }); } });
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
    assert.equal(trashed.length, 1);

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
    assert.equal((await g.info(dir)).stash, 1);
    const sf = await g.stashFiles(dir);
    assert.deepEqual(sf.files.map((f) => f.path).sort(), ['a.txt', 'u.txt']);
    const sd = await g.diff(dir, { mode: 'stash', sha: 'stash@{0}', path: 'u.txt', status: 'A' });
    assert.equal(sd.modified, 'untracked\n');
    assert.ok((await g.stashPop(dir)).ok);
    assert.equal(fs.readFileSync(path.join(dir, 'u.txt'), 'utf8'), 'untracked\n');
    assert.ok((await g.discard(dir, [{ path: 'a.txt', status: 'M' }, { path: 'u.txt', status: 'A', untracked: true }])).ok);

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
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
