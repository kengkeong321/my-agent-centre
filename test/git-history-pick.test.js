// ── History operations (GitHub Desktop's squash / reorder / cherry-pick, reset, tags), part 2:
// reset, cherry-pick, and a squash stopped on a conflict.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { hasGit, historyRepo } = require('./support/git-repos');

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
