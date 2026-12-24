// GitHub tab rules (renderer/lib/git-rules.js): the sync button, partial-commit line selection, the
// History filter and commit drags, and the text rules.
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../renderer/lib/git-rules');

const info = (o = {}) => ({ remote: 'origin', branch: 'main', upstream: 'origin/main', oid: 'abc', ahead: 0, behind: 0, lastFetched: 1, ...o });
const sync = (i, extra = {}) => R.syncState({ info: i, ago: () => '5m ago', ...extra });

test('syncState: what the one sync button offers, in GitHub Desktop order', () => {
  assert.deepEqual(sync(null), { label: 'Fetch origin', sub: '', disabled: true });
  assert.equal(sync(info(), { busy: 'pull' }).label, 'Pulling origin…');
  assert.equal(sync(info(), { busy: 'pull' }).cancel, true);
  assert.equal(sync(info({ remote: null })).action, 'publish');
  assert.equal(sync(info({ detached: true, behind: 3 })).action, 'fetch', 'detached HEAD only fetches');
  const pub = sync(info({ upstream: null, oid: null }));
  assert.equal(pub.label, 'Publish branch');
  assert.equal(pub.disabled, true);
  assert.equal(pub.title, 'Make a commit first.');
  assert.equal(sync(info({ ahead: 1, behind: 2 })).action, 'pull', 'diverged pulls first');
  assert.equal(sync(info({ ahead: 1, behind: 2 }), { forceHas: (b) => b === 'main' }).action, 'force-push', 'after a rewrite it force pushes');
  assert.equal(sync(info({ ahead: 2 })).label, 'Push origin');
  const tags = sync(info(), { tagsPending: ['v1', 'v2'] });
  assert.equal(tags.action, 'push');
  assert.equal(tags.title, 'Also pushes 2 tags: v1, v2');
  assert.deepEqual(sync(info()), { label: 'Fetch origin', sub: 'Last fetched 5m ago', action: 'fetch' });
  assert.equal(sync(info({ lastFetched: 0 })).sub, 'Never fetched');
});

test('stashLabel: a named stash, an unnamed one, and anything else', () => {
  assert.deepEqual(R.stashLabel('On development: Shorebird setup (a + b): two'), { name: 'Shorebird setup (a + b): two', branch: 'development' });
  assert.deepEqual(R.stashLabel('WIP on fix/x: 1a2b3c4 Add login'), { name: 'Unnamed, after Add login', branch: 'fix/x' });
  assert.deepEqual(R.stashLabel('custom'), { name: 'custom', branch: '' });
  assert.deepEqual(R.stashLabel(''), { name: 'Unnamed stash', branch: '' });
});

test('opState: a squash and merge waiting for its commit reads as squash', () => {
  assert.equal(R.opState(null), null);
  assert.equal(R.opState({ state: 'rebase' }), 'rebase');
  assert.equal(R.opState({ state: null, squash: true }), 'squash');
  assert.equal(R.opState({ state: null }), null);
});

test('partial commits: lines left out per file, whole-file in and out, hunk bars', () => {
  const sel = { unchecked: new Set(), lines: new Map() };
  const d = { path: 'a.js', total: 4, diffId: 'd1' };
  assert.equal(R.lineOn(sel, 'a.js', 2), true, 'a file with no entry goes in whole');
  R.setLines(sel, d, [1, 2], false);
  assert.deepEqual([...sel.lines.get('a.js').ex], [1, 2]);
  assert.equal(R.lineOn(sel, 'a.js', 1), false);
  assert.equal(R.lineOn(sel, 'a.js', 0), true);
  R.setLines(sel, d, [1, 2], true);
  assert.equal(sel.lines.has('a.js'), false, 'every line back in: the entry goes');
  R.setLines(sel, d, [0, 1, 2, 3], false);
  assert.equal(sel.lines.has('a.js'), false);
  assert.ok(sel.unchecked.has('a.js'), 'every line out: the file is left out whole');
  R.setLines(sel, d, [3], true);
  assert.equal(sel.unchecked.has('a.js'), false, 'one line in again from a left-out file');
  assert.deepEqual([...sel.lines.get('a.js').ex].sort(), [0, 1, 2]);
  assert.equal(sel.lines.get('a.js').id, 'd1');

  const h = { lines: [{ t: ' ', k: -1 }, { t: '-', k: 0 }, { t: '+', k: 1 }] };
  assert.deepEqual(R.hunkKeys(h), [0, 1], 'context lines are not selectable');
  assert.equal(R.hunkState(sel, 'a.js', h), null);
  assert.deepEqual(R.hunkToggle(sel, 'a.js', h), [[0, 1], true]);
  R.setLines(sel, d, [0], true);
  assert.equal(R.hunkState(sel, 'a.js', h), 'some');
  R.setLines(sel, d, [1], true);
  assert.equal(R.hunkState(sel, 'a.js', h), 'on');
  assert.deepEqual(R.hunkToggle(sel, 'a.js', h), [[0, 1], false]);
  assert.deepEqual(R.hunkKeys(undefined), []);
});

test('History: the filter matches summary, author, email or the start of the SHA', () => {
  const list = [
    { sha: 'abc123', summary: 'Fix login', author: 'Ann', email: 'ann@x.io' },
    { sha: 'def456', summary: 'Add tests', author: 'Bob', email: 'bob@y.io' },
  ];
  assert.equal(R.visibleCommits(null, 'x').length, 0);
  assert.equal(R.visibleCommits(list, '  ').length, 2);
  assert.deepEqual(R.visibleCommits(list, 'LOGIN').map((c) => c.sha), ['abc123']);
  assert.deepEqual(R.visibleCommits(list, 'bob').map((c) => c.sha), ['def456']);
  assert.deepEqual(R.visibleCommits(list, 'y.io').map((c) => c.sha), ['def456']);
  assert.deepEqual(R.visibleCommits(list, 'def').map((c) => c.sha), ['def456']);
  assert.deepEqual(R.visibleCommits(list, '456').map((c) => c.sha), [], 'the SHA matches from its start only');
});

test('commit drags: squash in the middle, reorder at the edges, never off a branch', () => {
  const z = (o) => R.dropZone({ y: 0.5, self: false, onBranch: true, filtered: false, ...o });
  assert.equal(z({}), 'onto');
  assert.equal(z({ self: true }), null);
  assert.equal(z({ y: 0.1 }), 'before');
  assert.equal(z({ y: 0.9 }), 'after');
  assert.equal(z({ y: 0.1, self: true }), 'before', 'a dragged row can still mark a reorder');
  assert.equal(z({ y: 0.1, filtered: true }), 'onto', 'no reorder while filtered');
  assert.equal(z({ onBranch: false }), null);

  const commits = ['a', 'b', 'c', 'd'].map((sha) => ({ sha }));
  assert.equal(R.dropBefore(commits, 2, 'after', []), 'c');
  assert.equal(R.dropBefore(commits, 2, 'before', []), 'b');
  assert.equal(R.dropBefore(commits, 2, 'before', ['b']), 'a', 'dragged commits are skipped');
  assert.equal(R.dropBefore(commits, 0, 'before', []), null, 'the top of the list');
});

test('text rules: login, folder, size, names, plural, owner/name, merge preview', () => {
  assert.equal(R.login('123+octo-cat@users.noreply.github.com'), 'octo-cat');
  assert.equal(R.login('octo@users.noreply.github.com'), 'octo');
  assert.equal(R.login('ann@example.com'), null);
  assert.equal(R.dirOf('C:\\a\\b\\c.txt'), 'C:\\a\\b');
  assert.equal(R.dirOf('c.txt'), 'c.txt');
  assert.equal(R.bytes(512), '512 B');
  assert.equal(R.bytes(2048), '2.0 KB');
  assert.equal(R.bytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(R.repoName('my repo 🚀!'), 'my-repo---');
  assert.equal(R.nameBad('...'), 'Name is invalid, it consists only of disallowed characters.');
  assert.equal(R.nameBad('feature/x'), null);
  assert.equal(R.nameBad('  '), null, 'empty is the caller\'s own check');
  assert.equal(R.plural(1, 'commit'), '1 commit');
  assert.equal(R.plural(3, 'commit'), '3 commits');
  assert.equal(R.plural(2, 'child', 'children'), '2 children');
  assert.equal(R.fullName('https://github.com/octo/app'), 'octo/app');
  assert.equal(R.fullName('https://gitlab.com/octo/app'), null);
  assert.equal(R.fullName(null), null);
  assert.deepEqual(R.mergeText({ ok: true, kind: 'clean', commits: 2 }, 'dev', 'main'), ['This will merge ', { b: '2 commits' }, ' from ', { b: 'dev' }, ' into ', { b: 'main' }]);
  assert.deepEqual(R.mergeText({ ok: true, kind: 'conflicts', conflicts: 1 }, 'dev', 'main')[1], { b: '1 conflicted file' });
  assert.deepEqual(R.mergeText({ ok: true, kind: 'upToDate' }, 'dev', 'main'), [{ b: 'main' }, ' is already up to date with ', { b: 'dev' }]);
  assert.deepEqual(R.mergeText({ ok: false, error: 'boom' }), ['boom']);
  assert.deepEqual(R.mergeText(null), ['Could not check the merge.']);
});

test('resolvable: only a conflicted file still on disk, outside a pull request preview', () => {
  assert.equal(R.resolvable({ path: 'a', status: 'M', conflicted: true }), true);
  assert.equal(R.resolvable({ path: 'a', status: 'A', conflicted: true }, null), true);
  assert.equal(R.resolvable({ path: 'a', status: 'M', conflicted: false }), false, 'a plain change');
  assert.equal(R.resolvable({ path: 'a', status: 'D', conflicted: true }), false, 'deleted on one side');
  assert.equal(R.resolvable({ path: 'a', status: 'M', conflicted: true }, { number: 7 }), false, 'pull request preview');
  assert.equal(R.resolvable(null), false);
});

test('liveTick: a poll tick re-reads the status while the tab is up, idle and not hidden', () => {
  assert.equal(R.liveTick({ live: true, busy: false, hidden: false }), true);
  assert.equal(R.liveTick({ live: false, busy: false, hidden: false }), false, 'the tab is not up');
  assert.equal(R.liveTick({ live: true, busy: true, hidden: false }), false, 'a write is running');
  assert.equal(R.liveTick({ live: true, busy: false, hidden: true }), false, 'the window is minimised');
});

test('badgeSig: one string for the repository menu\'s pills and dots, in row order', () => {
  const a = [{ path: 'C:\\a', behind: 1, ahead: 2, changed: true, stashed: false }, { path: 'C:\\b', behind: 0, ahead: 0, changed: false, stashed: true }];
  assert.equal(R.badgeSig(a), R.badgeSig(a.map((e) => ({ ...e }))), 'the same badges give the same string');
  assert.notEqual(R.badgeSig(a), R.badgeSig([{ ...a[0], changed: false }, a[1]]), 'a dot that changes flips it');
  assert.notEqual(R.badgeSig(a), R.badgeSig([{ ...a[0], behind: 3 }, a[1]]), 'a pill that changes flips it');
  assert.notEqual(R.badgeSig(a), R.badgeSig([a[1], a[0]]), 'row order counts');
  assert.equal(R.badgeSig([{ path: 'C:\\c' }]), R.badgeSig([{ path: 'C:\\c', behind: 0, ahead: 0, changed: false, stashed: false }]), 'missing fields count as 0 / off');
  assert.equal(R.badgeSig([]), '');
});
