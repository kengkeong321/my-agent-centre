// Explorer ghost rows (renderer/lib/ex-ghosts.js): the deleted files as a tree, and their place among
// the entries still on disk.
const test = require('node:test');
const assert = require('node:assert/strict');
const ExGhosts = require('../renderer/lib/ex-ghosts');

const del = (rel, more = {}) => ({ rel, path: rel, staged: false, ...more });
const entry = (name, dir = false, up = '') => ({ name, dir, rel: (up ? `${up}/${name}` : name).toLowerCase() });
const shown = (rows) => rows.map((r) => (r.ghost ? `~${r.ghost.name}` : r.entry.name));

test('nothing deleted: no ghosts', () => {
  for (const v of [[], undefined, null, 'x']) {
    const m = ExGhosts.build(v, 'C:\\r');
    assert.equal(m.size, 0);
    assert.deepEqual(m.in(''), []);
    assert.equal(m.get('a.txt'), null);
  }
});

test('a deleted file keeps its spelling, its absolute path and its git entry', () => {
  const d = del('Src/My File.TXT', { path: 'app/Src/My File.TXT', staged: true });
  const m = ExGhosts.build([d], 'C:\\Repo\\app');
  const g = m.get('src/my file.txt');
  assert.equal(g.name, 'My File.TXT');
  assert.equal(g.path, 'C:\\Repo\\app\\Src\\My File.TXT');
  assert.equal(g.dir, false);
  assert.deepEqual(g.files, [d]);
  assert.deepEqual(m.in('src'), [g]);
});

test('a folder stands for every deleted file below it', () => {
  const list = [del('lib/a.js'), del('lib/deep/b.js'), del('lib/deep/c.js'), del('top.txt')];
  const m = ExGhosts.build(list, 'C:\\r');
  assert.deepEqual(m.in('').map((g) => g.name), ['lib', 'top.txt']);
  assert.deepEqual(m.get('lib').files, list.slice(0, 3));
  assert.deepEqual(m.get('lib/deep').files, list.slice(1, 3));
  assert.deepEqual(m.in('lib').map((g) => `${g.name}${g.dir ? '/' : ''}`), ['deep/', 'a.js']);
  assert.equal(m.get('lib/deep').path, 'C:\\r\\lib\\deep');
});

test('files spelled with different case share one folder', () => {
  const m = ExGhosts.build([del('Lib/a.js'), del('lib/b.js')], 'C:\\r');
  assert.equal(m.in('').length, 1);
  assert.deepEqual(m.in('lib').map((g) => g.name), ['a.js', 'b.js']);
});

test('a ghost takes its sorted place: folders first, case ignored, digits as numbers', () => {
  const m = ExGhosts.build([del('b.txt'), del('file10.txt'), del('file2.txt'), del('Gone/x.txt'), del('zz.txt')], 'C:\\r');
  const disk = [entry('docs', true), entry('src', true), entry('A.txt'), entry('C.txt'), entry('file3.txt')];
  assert.deepEqual(shown(ExGhosts.merge(disk, m.in(''))), ['docs', '~Gone', 'src', 'A.txt', '~b.txt', 'C.txt', '~file2.txt', 'file3.txt', '~file10.txt', '~zz.txt']);
});

test('an empty folder, or one with no ghosts', () => {
  const m = ExGhosts.build([del('a/x.txt')], 'C:\\r');
  assert.deepEqual(shown(ExGhosts.merge([], m.in('a'))), ['~x.txt']);
  assert.deepEqual(shown(ExGhosts.merge([entry('y.txt')], m.in('b'))), ['y.txt']);
});

test('a name still on disk is never a ghost as well', () => {
  const m = ExGhosts.build([del('README.md'), del('src/gone.js'), del('was-dir/a.txt')], 'C:\\r');
  // A case rename, a folder that still exists, and a file where the folder was.
  const disk = [entry('src', true), entry('readme.md'), entry('was-dir')];
  assert.deepEqual(shown(ExGhosts.merge(disk, m.in(''))), ['src', 'readme.md', 'was-dir']);
  // Only the missing child shows inside the folder that still exists.
  assert.deepEqual(shown(ExGhosts.merge([entry('kept.js', false, 'src')], m.in('src'))), ['~gone.js', 'kept.js']);
});
