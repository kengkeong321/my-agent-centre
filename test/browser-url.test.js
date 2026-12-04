const test = require('node:test');
const assert = require('node:assert/strict');
const BrowserUrl = require('../renderer/lib/browser-url');

// ───── normalize ────────────────────────────────────────────────────
test('normalize: full http(s) addresses load as typed', () => {
  assert.equal(BrowserUrl.normalize('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(BrowserUrl.normalize('  http://localhost:5000/Home  '), 'http://localhost:5000/Home');
});

test('normalize: dev servers without a scheme load over http, other hosts over https', () => {
  assert.equal(BrowserUrl.normalize('localhost:5000'), 'http://localhost:5000/');
  assert.equal(BrowserUrl.normalize('localhost:44321/Account/Login'), 'http://localhost:44321/Account/Login');
  assert.equal(BrowserUrl.normalize('127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.equal(BrowserUrl.normalize('192.168.1.20:5000'), 'http://192.168.1.20:5000/');
  assert.equal(BrowserUrl.normalize('example.com'), 'https://example.com/');
  assert.equal(BrowserUrl.normalize('admin.example.com/x'), 'https://admin.example.com/x');
});

test('normalize: refuses other schemes, plain words and the app\'s own origins', () => {
  for (const bad of ['', '   ', 'hello', 'two words.com', 'file:///C:/x.html', 'javascript:alert(1)', 'data:text/html,x',
    'mailto:a@b.com', 'ftp://example.com', 'http://tauri.localhost/index.html', 'ipc.localhost', 'http://DTMEDIA.localhost/a.png', null, undefined]) {
    assert.equal(BrowserUrl.normalize(bad), null, String(bad));
  }
});
// ─────────────────────────────────────────────────────────

// ───── storeKey ────────────────────────────────────────────────────
test('storeKey: one pane per folder, one for All projects', () => {
  assert.equal(BrowserUrl.storeKey('c:/users/x/app'), 'browser:c:/users/x/app');
  assert.equal(BrowserUrl.storeKey(null), 'browser');
  assert.equal(BrowserUrl.storeKey(''), 'browser');
});
// ─────────────────────────────────────────────────────────
