// Banner model (renderer/lib/banner-model.js): one notice per source key, the most severe shown, and
// clearing or dismissing one source never wipes another's unread message.
const test = require('node:test');
const assert = require('node:assert/strict');
const BannerModel = require('../renderer/lib/banner-model');

test('a clean Replace All clears only its own key: an unread config error stays', () => {
  const b = BannerModel.create();
  b.set('config', 'config.json could not be read, using defaults: Unexpected token', 'error');
  b.set('replace', '', 'warn');
  assert.equal(b.top().key, 'config');
  b.set('replace', 'Replaced 3. Not replaced: a.txt', 'warn');
  assert.equal(b.top().key, 'config', 'an error outranks a warning');
  b.set('replace', '', 'warn');
  assert.equal(b.top().text, 'config.json could not be read, using defaults: Unexpected token');
});

test('the most severe entry shows, the newest among equals; dismissing shows the next', () => {
  const b = BannerModel.create();
  assert.equal(b.top(), null);
  b.set('update', 'VS Code updated to 1.2.', 'info');
  b.set('replace', 'Not replaced: x', 'warn');
  assert.equal(b.top().key, 'replace');
  b.set('bridge', 'Approvals bridge is not listening.', 'error');
  b.set('misc', 'Could not open VS Code.', 'error');
  assert.equal(b.top().key, 'misc', 'newest error');
  b.clear('misc');
  assert.equal(b.top().key, 'bridge');
  b.clear('bridge');
  assert.equal(b.top().key, 'replace');
  b.clear('replace');
  assert.equal(b.top().severity, 'info');
  b.clear('update');
  assert.equal(b.top(), null);
});

test('clearAfter clears its own key only while it still shows that text', () => {
  const b = BannerModel.create();
  b.set('update', 'Claude updated to 2.0', 'info');
  b.set('update', 'VS Code updated to 1.2.', 'info');
  b.clearIf('update', 'Claude updated to 2.0');
  assert.equal(b.get('update').text, 'VS Code updated to 1.2.', 'a newer text under the key stays');
  b.set('config', 'bad config', 'error');
  b.clearIf('update', 'VS Code updated to 1.2.');
  assert.equal(b.get('update'), null);
  assert.equal(b.top().key, 'config');
});

test('unknown severities draw as warnings; a missing key is misc', () => {
  const b = BannerModel.create();
  b.set(null, 'x', 'bogus');
  assert.deepEqual([b.top().key, b.top().severity], ['misc', 'warn']);
});
