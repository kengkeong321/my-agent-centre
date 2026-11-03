// ── History operations (GitHub Desktop's squash / reorder / cherry-pick, reset, tags), part 1:
// todo lists, reorder and squash with their undo, and rewriting pushed commits.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { squashTodo, reorderTodo } = require('../main/git');
const { hasGit, historyRepo } = require('./support/git-repos');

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
