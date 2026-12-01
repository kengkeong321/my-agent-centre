// Chat media (renderer/lib/chat-media.js): which files and links in a finished reply the chat shows as
// pictures and players, and how a local file becomes a dtmedia URL.
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../renderer/lib/chat-media');

const CWD = 'C:\\proj';
const paths = (text, cwd = CWD) => M.mediaRefs(text, cwd).map((r) => r.path || r.src);
const local = (p) => M.ORIGIN + encodeURIComponent(p);

test('absolute paths, both slash kinds, and the kind of each', () => {
  const r = M.mediaRefs('Saved C:\\out\\logo.png and C:/out/clip.MP4 and D:\\a\\song.mp3.', CWD);
  assert.deepEqual(r.map((x) => x.kind), ['image', 'video', 'audio']);
  assert.deepEqual(r.map((x) => x.path), ['C:\\out\\logo.png', 'C:\\out\\clip.MP4', 'D:\\a\\song.mp3']);
  assert.equal(r[0].src, local('C:\\out\\logo.png'));
  assert.equal(r[0].name, 'logo.png');
});

test('relative paths and bare names join the project folder', () => {
  assert.deepEqual(paths('See brand-preview.png, out/a.gif and ./b\\c.webp'), ['C:\\proj\\brand-preview.png', 'C:\\proj\\out\\a.gif', 'C:\\proj\\b\\c.webp']);
  assert.deepEqual(paths('../up.png'), ['C:\\up.png']);
  assert.deepEqual(paths('a.png', 'C:\\proj\\'), ['C:\\proj\\a.png']);
  assert.deepEqual(paths('a.png', null), []);
});

test('https links count, query allowed; http and other schemes do not', () => {
  const r = M.mediaRefs('Here https://x.example/i/cat%20one.gif?w=2 and http://x.example/a.png and file:///C:/a.png', CWD);
  assert.deepEqual(r.map((x) => x.src), ['https://x.example/i/cat%20one.gif?w=2']);
  assert.equal(r[0].name, 'cat one.gif');
  assert.equal(r[0].path, null);
});

test('markdown image and link targets count; the label does not', () => {
  assert.deepEqual(paths('![shot](C:/x y/a.png) and [clip](https://x.example/v.webm) and [b.png](https://x.example/page)'),
    ['C:\\x y\\a.png', 'https://x.example/v.webm']);
});

test('a path with spaces counts inside backticks only', () => {
  assert.deepEqual(paths('`C:/x y/a.png`'), ['C:\\x y\\a.png']);
  assert.deepEqual(paths('`Read("a.png")`'), []);
});

test('trailing punctuation, brackets and :line go', () => {
  assert.deepEqual(paths('(a.png). "b.jpg", c.mp3: d.png:12:3!'), ['C:\\proj\\a.png', 'C:\\proj\\b.jpg', 'C:\\proj\\c.mp3', 'C:\\proj\\d.png']);
});

test('fenced code is skipped', () => {
  assert.deepEqual(paths('```\nC:\\x\\in-code.png\n```\nafter.png'), ['C:\\proj\\after.png']);
});

test('duplicates once, case-insensitive for files, cap of six', () => {
  assert.deepEqual(paths('a.png A.PNG C:\\proj\\a.png'), ['C:\\proj\\a.png']);
  const many = Array.from({ length: 9 }, (_, i) => `f${i}.png`).join(' ');
  assert.equal(M.mediaRefs(many, CWD).length, M.MAX);
  assert.equal(M.MAX, 6);
});

test('refused: UNC and device paths, rooted without a drive, other types, wildcards, dot names', () => {
  assert.deepEqual(paths('\\\\host\\share\\a.png //host/share/b.png \\\\?\\C:\\c.png \\rooted.png C:rel.png'), []);
  assert.deepEqual(paths('app.exe movie.mkv clip.avi icon.ico notes.txt *.png .png'), []);
});

test('kindOf', () => {
  assert.equal(M.kindOf('a.flac'), 'audio');
  assert.equal(M.kindOf('a.m4v'), 'video');
  assert.equal(M.kindOf('a.svg'), 'image');
  assert.equal(M.kindOf('a.pdf'), null);
});
