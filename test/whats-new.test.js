// The What's new pop-up rules (renderer/lib/whats-new.js): which engines pop up and how they are named.
const test = require('node:test');
const assert = require('node:assert/strict');
const { title, pending, footNote } = require('../renderer/lib/whats-new');

test('title: from → to, or the version alone', () => {
  assert.equal(title('claude', '2.1.310', '2.1.330'), 'Claude Code 2.1.310 → 2.1.330');
  assert.equal(title('codex', null, '0.171.0'), 'Codex 0.171.0');
  assert.equal(title('codex'), 'Codex');
});

test('pending: unshown entries of engines that are on, Claude first', () => {
  const news = { codex: { from: '0.170.0', to: '0.171.0', shown: false }, claude: { from: 'a', to: 'b', shown: false } };
  assert.deepEqual(pending(news), ['claude', 'codex']);
  assert.deepEqual(pending(news, (k) => k !== 'claude'), ['codex']);
  assert.deepEqual(pending({ claude: { from: 'a', to: 'b', shown: true } }), []);
  assert.deepEqual(pending({ claude: { shown: false } }), []);
  assert.deepEqual(pending(null), []);
});

test('footNote: says what is missing', () => {
  assert.equal(footNote({ ok: false, versions: [] }), 'The release notes could not be loaded.');
  assert.equal(footNote({ ok: true, versions: [] }), 'The release notes for this version are not published yet.');
  assert.equal(footNote({ ok: true, versions: [{}], more: true }), 'Older versions are on the full changelog.');
  assert.equal(footNote({ ok: true, versions: [{}] }), '');
});
