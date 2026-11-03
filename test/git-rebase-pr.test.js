// ───── Branch & pull requests ────────────────────────────────────────────────────
// Rebase current branch, and pull request preview and checkout.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { hasGit, remoteRepo } = require('./support/git-repos');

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
