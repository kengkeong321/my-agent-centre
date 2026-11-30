// Ghost text rules (renderer/lib/ghost-text.js): the typed prefix, and the best match among the open
// file's own lines. The same rule as dt-logic line_index.rs, which covers the project's other files.
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../renderer/lib/ghost-text');

test('extOf: lowercase, last segment only', () => {
  assert.equal(G.extOf('C:\\src\\A.CS'), 'cs');
  assert.equal(G.extOf('a.b/Makefile'), '');
  assert.equal(G.extOf('x.min.js'), 'js');
  assert.equal(G.extOf('.gitignore'), '');
});

test('prefixAt: only at the end of the line, leading whitespace dropped', () => {
  assert.equal(G.prefixAt('    await _db', 14), 'await _db');
  assert.equal(G.prefixAt('    await _db   ', 14), 'await _db');
  assert.equal(G.prefixAt('await _db.Run()', 10), null, 'mid-line');
  assert.equal(G.prefixAt('  re', 5), null, 'too short');
  assert.equal(G.prefixAt('}}}}', 5), null, 'punctuation only');
  assert.equal(G.prefixAt('', 1), null);
});

test('fromLines: skips the line being typed and ranks by count, then length', () => {
  const lines = ['showToast(\'saved\');', '  showToast(\'deleted\', \'warn\');', 'showToast(\'saved\');', 'showT'];
  assert.equal(G.fromLines(lines, 3, 'showT'), 'oast(\'saved\');');
  assert.equal(G.fromLines(['showT', 'showToast(\'a\');'], 0, 'showT'), 'oast(\'a\');');
  assert.equal(G.fromLines(['showToast(\'a\');'], 0, 'showT'), null, 'only the line being typed');
  assert.equal(G.fromLines(['const abc = 12345;', 'const abc = 1;'], -1, 'const abc'), ' = 1;');
  assert.equal(G.fromLines(['return result;'], -1, 'return result;'), null, 'nothing left to add');
  assert.equal(G.fromLines(['abc'], -1, 'abc'), null, 'a three-character line is not learned');
});

test('pick: ties go to the first in sorted order', () => {
  assert.equal(G.pick('let ', [['let a = 1;', 1], ['let b = 1;', 1]]), 'a = 1;');
  assert.equal(G.pick('let ', [['let a = 1;', 1], ['let b = 1;', 2]]), 'b = 1;');
});
