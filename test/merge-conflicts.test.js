// Merge-conflict blocks (renderer/lib/merge-conflicts.js): parsing git's markers and the
// Accept Current / Incoming / Both replacements.
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../renderer/lib/merge-conflicts');

const TWO_WAY = [
  'top',
  '<<<<<<< HEAD',
  'mine 1',
  'mine 2',
  '=======',
  'theirs 1',
  '>>>>>>> 1a2b3c (remote change)',
  'bottom',
].join('\n');

test('parseConflicts: a two-way block, 1-based line numbers and labels', () => {
  const [b, more] = M.parseConflicts(TWO_WAY);
  assert.equal(more, undefined);
  assert.deepEqual(
    { start: b.start, base: b.base, sep: b.sep, end: b.end, cl: b.currentLabel, il: b.incomingLabel },
    { start: 2, base: null, sep: 5, end: 7, cl: 'HEAD', il: '1a2b3c (remote change)' });
  assert.deepEqual(b.current, ['mine 1', 'mine 2']);
  assert.deepEqual(b.incoming, ['theirs 1']);
});

test('parseConflicts: diff3 base section is recorded but left out of Current', () => {
  const t = ['<<<<<<< ours', 'a', '||||||| base', 'orig', '=======', 'b', '>>>>>>> theirs'].join('\n');
  const [b] = M.parseConflicts(t);
  assert.equal(b.base, 3);
  assert.deepEqual(b.current, ['a']);
  assert.deepEqual(b.incoming, ['b']);
  assert.equal(M.resolveAll(t, 'both'), 'a\nb');
});

test('parseConflicts: several blocks in file order', () => {
  const t = `${TWO_WAY}\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> other`;
  const bs = M.parseConflicts(t);
  assert.deepEqual(bs.map((b) => [b.start, b.end]), [[2, 7], [9, 13]]);
});

test('parseConflicts: empty sides', () => {
  const [b] = M.parseConflicts('<<<<<<< HEAD\n=======\nonly theirs\n>>>>>>> x');
  assert.deepEqual(b.current, []);
  assert.deepEqual(b.incoming, ['only theirs']);
  const [c] = M.parseConflicts('<<<<<<< HEAD\nonly mine\n=======\n>>>>>>> x');
  assert.deepEqual(c.incoming, []);
});

test('parseConflicts: unterminated and restarted blocks are skipped', () => {
  assert.deepEqual(M.parseConflicts('<<<<<<< HEAD\na\n=======\nb\n'), []);
  assert.deepEqual(M.parseConflicts('a\n=======\nb\n>>>>>>> x'), [], 'no start');
  assert.deepEqual(M.parseConflicts('<<<<<<< HEAD\na\n>>>>>>> x'), [], 'no separator');
  const bs = M.parseConflicts('<<<<<<< HEAD\nstray\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x');
  assert.equal(bs.length, 1);
  assert.equal(bs[0].start, 3);
});

test('parseConflicts: marker-like lines that are not markers', () => {
  assert.deepEqual(M.parseConflicts('<<<<<<<< eight\n========\n>>>>>>>> eight'), []);
  assert.deepEqual(M.parseConflicts('  <<<<<<< indented\n=======\n>>>>>>> x'), []);
});

test('parseConflicts: CRLF text', () => {
  const t = TWO_WAY.replace(/\n/g, '\r\n');
  const [b] = M.parseConflicts(t);
  assert.equal(b.currentLabel, 'HEAD');
  assert.equal(b.incomingLabel, '1a2b3c (remote change)');
  assert.equal(M.resolveAll(t, 'incoming'), 'top\r\ntheirs 1\r\nbottom');
});

test('resolve: current, incoming, and both with current first', () => {
  const [b] = M.parseConflicts(TWO_WAY);
  assert.deepEqual(M.resolve(b, 'current'), ['mine 1', 'mine 2']);
  assert.deepEqual(M.resolve(b, 'incoming'), ['theirs 1']);
  assert.deepEqual(M.resolve(b, 'both'), ['mine 1', 'mine 2', 'theirs 1']);
  assert.throws(() => M.resolve(b, 'base'));
});

test('resolveAll: text and line arrays', () => {
  assert.equal(M.resolveAll(TWO_WAY, 'current'), 'top\nmine 1\nmine 2\nbottom');
  assert.equal(M.resolveAll(TWO_WAY, 'incoming'), 'top\ntheirs 1\nbottom');
  assert.deepEqual(M.resolveAll(TWO_WAY.split('\n'), 'both'), ['top', 'mine 1', 'mine 2', 'theirs 1', 'bottom']);
  assert.equal(M.resolveAll('no conflicts\n', 'current'), 'no conflicts\n');
});
