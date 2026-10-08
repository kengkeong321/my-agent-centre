// Folder identity (renderer/lib/paths.js): the rules the page and the main process share for
// "same folder", a folder's name, its parent and whether a path lies inside a root.
const test = require('node:test');
const assert = require('node:assert/strict');
const Paths = require('../renderer/lib/paths');

test('norm folds case, turns / into \\ and drops trailing separators', () => {
  assert.equal(Paths.norm('C:\\Users\\Bantu\\Repo'), 'c:\\users\\bantu\\repo');
  assert.equal(Paths.norm('C:/Users/Bantu/Repo'), 'c:\\users\\bantu\\repo');
  assert.equal(Paths.norm('C:\\Users\\Bantu\\Repo\\\\'), 'c:\\users\\bantu\\repo');
  assert.equal(Paths.norm('C:/Users/Bantu/Repo//'), 'c:\\users\\bantu\\repo');
  assert.equal(Paths.norm(null), '');
  assert.equal(Paths.norm(undefined), '');
  assert.equal(Paths.norm(''), '');
});

test('same: Windows case-insensitivity, either separator, trailing separators', () => {
  assert.ok(Paths.same('C:\\Users\\Bantu', 'c:\\users\\bantu'));
  assert.ok(Paths.same('C:/Users/Bantu', 'C:\\Users\\Bantu'));
  assert.ok(Paths.same('C:\\Users\\Bantu\\', 'C:\\Users\\Bantu'));
  assert.ok(Paths.same('c:/users/bantu/', 'C:\\USERS\\BANTU'));
  assert.ok(!Paths.same('C:\\Users\\Bantu', 'C:\\Users\\Bantu2'));
  // No resolution: relative and '..' are compared as written (main/claude.js sameDir resolves).
  assert.ok(!Paths.same('C:\\a\\..\\b', 'C:\\b'));
  // Empty values are all the same folder ("no folder").
  assert.ok(Paths.same(null, ''));
  assert.ok(Paths.same(undefined, null));
});

test('a drive root loses its separator: C:\\ and C: are the same key', () => {
  assert.equal(Paths.norm('C:\\'), 'c:');
  assert.equal(Paths.norm('C:/'), 'c:');
  assert.ok(Paths.same('C:\\', 'C:'));
  assert.ok(!Paths.same('C:\\', 'D:\\'));
});

test('UNC paths normalise like any other', () => {
  assert.equal(Paths.norm('\\\\BantuNAS\\IT\\'), '\\\\bantunas\\it');
  assert.ok(Paths.same('//BantuNAS/IT', '\\\\bantunas\\it\\'));
});

test('base: last non-empty segment, the input itself when there is none', () => {
  assert.equal(Paths.base('C:\\Users\\Bantu\\Repo'), 'Repo');
  assert.equal(Paths.base('C:/Users/Bantu/Repo/'), 'Repo');
  assert.equal(Paths.base('C:\\'), 'C:');
  assert.equal(Paths.base('C:'), 'C:');
  assert.equal(Paths.base('\\\\BantuNAS\\IT'), 'IT');
  assert.equal(Paths.base('\\\\BantuNAS\\IT\\'), 'IT');
  assert.equal(Paths.base('\\\\BantuNAS'), 'BantuNAS');
  assert.equal(Paths.base('\\'), '\\');
  assert.equal(Paths.base(''), '');
  assert.equal(Paths.base(null), '');
});

test('parent: text before the last separator; not root-aware', () => {
  assert.equal(Paths.parent('C:\\Users\\Bantu'), 'C:\\Users');
  assert.equal(Paths.parent('C:/Users/Bantu'), 'C:/Users');
  assert.equal(Paths.parent('C:\\Users/Bantu'), 'C:\\Users');
  // A drive root and its direct children both come back as the bare drive.
  assert.equal(Paths.parent('C:\\Users'), 'C:');
  assert.equal(Paths.parent('C:\\'), 'C:');
  assert.equal(Paths.parent('C:'), 'C:');
  // A trailing separator is not stripped first.
  assert.equal(Paths.parent('C:\\Users\\'), 'C:\\Users');
  // UNC: share -> server -> the leading '\', which is its own parent.
  assert.equal(Paths.parent('\\\\BantuNAS\\IT\\Docs'), '\\\\BantuNAS\\IT');
  assert.equal(Paths.parent('\\\\BantuNAS\\IT'), '\\\\BantuNAS');
  assert.equal(Paths.parent('\\\\BantuNAS'), '\\');
  assert.equal(Paths.parent('\\x'), '\\x');
  assert.equal(Paths.parent('file.txt'), 'file.txt');
});

test('isUnder: strictly inside, case- and separator-insensitive, no sibling prefix', () => {
  assert.ok(Paths.isUnder('C:\\a\\b\\c.txt', 'C:\\a\\b'));
  assert.ok(Paths.isUnder('c:/A/B/c.txt', 'C:\\a\\b\\'));
  assert.ok(Paths.isUnder('C:\\a\\b\\deep\\er', 'C:\\a'));
  assert.ok(!Paths.isUnder('C:\\a\\bc', 'C:\\a\\b'));
  assert.ok(!Paths.isUnder('C:\\a\\bc\\x', 'C:\\a\\b'));
  assert.ok(!Paths.isUnder('C:\\a\\b', 'C:\\a\\b'));
  assert.ok(!Paths.isUnder('C:\\a\\b\\', 'C:\\a\\b'));
  assert.ok(!Paths.isUnder('C:\\a', 'C:\\a\\b'));
  // A drive root holds everything on that drive.
  assert.ok(Paths.isUnder('C:\\a', 'C:\\'));
  assert.ok(!Paths.isUnder('D:\\a', 'C:\\'));
  // UNC.
  assert.ok(Paths.isUnder('\\\\BantuNAS\\IT\\Docs', '\\\\bantunas\\it'));
  assert.ok(!Paths.isUnder('\\\\BantuNAS\\ITx', '\\\\BantuNAS\\IT'));
  // No root: nothing is under it.
  assert.ok(!Paths.isUnder('C:\\a', null));
  assert.ok(!Paths.isUnder('C:\\a', ''));
});
