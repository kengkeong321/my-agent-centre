// Flutter project tabs (renderer/lib/flutter-tabs.js): the status dot and the tab selected after a close.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tabStatus, nextAfterClose } = require('../renderer/lib/flutter-tabs');

test('tabStatus: run, clean and logs all count as running', () => {
  assert.equal(tabStatus({ running: 'run' }), 'running');
  assert.equal(tabStatus({ running: 'clean' }), 'running');
  assert.equal(tabStatus({ logs: true }), 'running');
});

test('tabStatus: a non-zero exit with nothing live is failed', () => {
  assert.equal(tabStatus({ exit: 1 }), 'failed');
});

test('tabStatus: a live process wins over an old failure', () => {
  assert.equal(tabStatus({ running: 'run', exit: 1 }), 'running');
  assert.equal(tabStatus({ logs: true, exit: 1 }), 'running');
});

test('tabStatus: nothing live and no failure is idle', () => {
  assert.equal(tabStatus({}), 'idle');
  assert.equal(tabStatus(), 'idle');
  assert.equal(tabStatus({ running: null, logs: false, exit: 0 }), 'idle');
});

test('nextAfterClose: the right neighbour first', () => {
  assert.equal(nextAfterClose(['a', 'b', 'c'], 'a'), 'b');
  assert.equal(nextAfterClose(['a', 'b', 'c'], 'b'), 'c');
});

test('nextAfterClose: the left neighbour for the last tab', () => {
  assert.equal(nextAfterClose(['a', 'b', 'c'], 'c'), 'b');
});

test('nextAfterClose: null for the only tab or an unknown tab', () => {
  assert.equal(nextAfterClose(['a'], 'a'), null);
  assert.equal(nextAfterClose(['a', 'b'], 'z'), null);
  assert.equal(nextAfterClose(), null);
});
