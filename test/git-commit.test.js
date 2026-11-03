// The git backend: pull many, and what a commit stages (gitignored folders, selected lines, images).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Git } = require('../main/git');
const { hasGit } = require('./support/git-repos');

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
