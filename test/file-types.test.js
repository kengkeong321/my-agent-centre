// File types (renderer/lib/file-types.js): the one extension -> MIME map, the picture types, the one
// size format shared by main and the page.
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../renderer/lib/file-types');

test('extOf: the last extension of the file name, lower case', () => {
  assert.equal(F.extOf('a.PNG'), 'png');
  assert.equal(F.extOf('C:\\shots\\a.tar.GZ'), 'gz');
  assert.equal(F.extOf('src/lib/x.js'), 'js');
  assert.equal(F.extOf('C:\\a.b\\README'), '');
  assert.equal(F.extOf('noext'), '');
  assert.equal(F.extOf(null), '');
});

test('mimeOf / imageMime: one map, pictures include avif and ico', () => {
  assert.equal(F.mimeOf('a.AVIF'), 'image/avif');
  assert.equal(F.mimeOf('x.jpeg'), 'image/jpeg');
  assert.equal(F.mimeOf('song.m4a'), 'audio/mp4');
  assert.equal(F.mimeOf('a.OGG'), 'audio/ogg');
  assert.equal(F.mimeOf('a.oga'), 'audio/ogg');
  assert.equal(F.mimeOf('a.flac'), 'audio/flac');
  assert.equal(F.mimeOf('a.m4v'), 'video/mp4');
  assert.equal(F.extFor('video/mp4'), 'mp4');
  assert.equal(F.extFor('audio/ogg'), 'ogg');
  assert.equal(F.mimeOf('notes.txt'), 'text/plain');
  assert.equal(F.mimeOf('a.unknown'), null);
  assert.equal(F.mimeOf('toString'), null);
  assert.equal(F.mimeOf('a.constructor'), null);
  assert.equal(F.imageMime('x.avif'), 'image/avif');
  assert.equal(F.imageMime('favicon.ico'), 'image/x-icon');
  assert.equal(F.imageMime('a.svg'), 'image/svg+xml');
  assert.equal(F.imageMime('a.txt'), null);
  assert.equal(F.imageMime('clip.mp4'), null);
  for (const e of F.IMAGE_PREVIEW) assert.match(F.MIME[e], /^image\//, e);
});

test('extFor: the first extension listed for a MIME type', () => {
  assert.equal(F.extFor('image/jpeg'), 'jpg');
  assert.equal(F.extFor('image/png'), 'png');
  assert.equal(F.extFor('application/pdf'), 'pdf');
  assert.equal(F.extFor('application/x-nope'), null);
});

test('fmtBytes: one decimal for KB and MB', () => {
  assert.equal(F.fmtBytes(0), '0 B');
  assert.equal(F.fmtBytes(null), '0 B');
  assert.equal(F.fmtBytes(undefined), '0 B');
  assert.equal(F.fmtBytes(512), '512 B');
  assert.equal(F.fmtBytes(1023), '1023 B');
  assert.equal(F.fmtBytes(1536), '1.5 KB');
  assert.equal(F.fmtBytes(2048), '2.0 KB');
  assert.equal(F.fmtBytes(3 * 1048576), '3.0 MB');
});
