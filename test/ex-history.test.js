// Explorer Undo / Redo history (renderer/lib/ex-history.js): steps move between the stacks only once
// the caller reports success, a new step clears Redo, and the tooltips name what a step did.
const test = require('node:test');
const assert = require('node:assert/strict');
const ExHistory = require('../renderer/lib/ex-history');

const create = { kind: 'create', path: 'C:\\r\\a.txt', dir: false };
const rename = { kind: 'rename', from: 'C:\\r\\a.txt', to: 'C:\\r\\b.txt', dir: false };
const del = { kind: 'delete', path: 'C:\\r\\b.txt', dir: false, at: 100 };

test('undo walks back newest first, redo walks forward', () => {
  const h = ExHistory.create();
  assert.equal(h.canUndo(), false);
  assert.equal(h.nextUndo(), null);
  h.push(create); h.push(rename); h.push(del);
  assert.equal(h.nextUndo(), del);
  h.undone(); assert.equal(h.nextUndo(), rename);
  h.undone(); assert.equal(h.nextUndo(), create);
  assert.equal(h.nextRedo(), rename);
  h.redone(); assert.equal(h.nextRedo(), del);
  assert.deepEqual(h.sizes(), { undo: 2, redo: 1 });
});

test('a step that could not apply stays where it was', () => {
  const h = ExHistory.create();
  h.push(rename);
  // The caller tried and failed: it does not call undone(), so nothing moves.
  assert.equal(h.nextUndo(), rename);
  assert.equal(h.canRedo(), false);
});

test('a new step clears Redo', () => {
  const h = ExHistory.create();
  h.push(create); h.push(rename);
  h.undone();
  assert.equal(h.canRedo(), true);
  h.push(del);
  assert.equal(h.canRedo(), false);
  assert.equal(h.nextUndo(), del);
});

test('undone / redone can replace the step (a delete redone carries its new Recycle Bin time)', () => {
  const h = ExHistory.create();
  h.push(del);
  h.undone();
  h.redone({ ...del, at: 200 });
  assert.equal(h.nextUndo().at, 200);
  h.undone({ ...create, at: 300 });
  assert.equal(h.nextRedo().at, 300);
});

test('clear empties both stacks; the history keeps at most the limit', () => {
  const h = ExHistory.create(3);
  for (let i = 0; i < 5; i++) h.push({ kind: 'create', path: `C:\\r\\${i}.txt` });
  assert.deepEqual(h.sizes(), { undo: 3, redo: 0 });
  assert.equal(h.nextUndo().path, 'C:\\r\\4.txt');
  h.undone();
  h.clear();
  assert.deepEqual(h.sizes(), { undo: 0, redo: 0 });
});

test('describe names what a step did', () => {
  assert.equal(ExHistory.describe(create), 'New File a.txt');
  assert.equal(ExHistory.describe({ kind: 'create', path: 'C:\\r\\src', dir: true }), 'New Folder src');
  assert.equal(ExHistory.describe(rename), 'Rename a.txt → b.txt');
  assert.equal(ExHistory.describe(del), 'Delete b.txt');
  assert.equal(ExHistory.describe(null), '');
});
