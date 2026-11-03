// ───── Branch & pull requests ────────────────────────────────────────────────────
// Refspecs, default branch, compare, squash and merge.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { prFetchSpec } = require('../main/git');
const { hasGit, remoteRepo } = require('./support/git-repos');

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
// ─────────────────────────────────────────────────────────
