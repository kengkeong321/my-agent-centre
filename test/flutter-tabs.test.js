// Flutter project tabs (renderer/lib/flutter-tabs.js): the status dot and the tab selected after a close.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tabStatus, nextAfterClose, startupPct, reloadStep } = require('../renderer/lib/flutter-tabs');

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

// Lines as flutter_tools prints them (Windows, Android device).
test('startupPct: each startup step gives its percentage', () => {
  assert.equal(startupPct('Resolving dependencies...\n'), 10);
  assert.equal(startupPct('Got dependencies!\n'), 10);
  assert.equal(startupPct('Launching lib\\main.dart on SM A546E in debug mode...\n'), 15);
  assert.equal(startupPct("Running Gradle task 'assembleDebug'...\n"), 20);
  assert.equal(startupPct('Building Windows application...\n'), 20);
  assert.equal(startupPct('√ Built build\\app\\outputs\\flutter-apk\\app-debug.apk\n'), 80);
  assert.equal(startupPct('Installing build\\app\\outputs\\flutter-apk\\app-debug.apk...\n'), 85);
  assert.equal(startupPct('Syncing files to device SM A546E...\n'), 95);
  assert.equal(startupPct('Flutter run key commands.\n'), 100);
  assert.equal(startupPct('A Dart VM Service on SM A546E is available at: http://127.0.0.1:50123/x=/\n'), 100);
});

test('startupPct: never goes back, and the highest step in a chunk wins', () => {
  assert.equal(startupPct('Launching lib\\main.dart on X in debug mode...\n', 85), 85);
  assert.equal(startupPct("Launching lib\\main.dart on X in debug mode...\nRunning Gradle task 'assembleDebug'...   41.2s\n✓ Built build\\app\\outputs\\flutter-apk\\app-debug.apk\n"), 80);
});

test('startupPct: unrelated output keeps the previous value', () => {
  assert.equal(startupPct('I/flutter (1234): hello\n', 20), 20);
  assert.equal(startupPct(''), 0);
  assert.equal(startupPct(), 0);
  // "Built" and "Installing" only count at the start of a line.
  assert.equal(startupPct('I/flutter: Installing the widget tree\n', 20), 20);
});

test('reloadStep: start, done and fail', () => {
  assert.equal(reloadStep('Performing hot reload...\n'), 'start');
  assert.equal(reloadStep('Performing hot restart...\n'), 'start');
  assert.equal(reloadStep('Reloaded 3 of 812 libraries in 412ms (compile: 30 ms).\n'), 'done');
  assert.equal(reloadStep('Reloaded 0 libraries in 120ms.\n'), 'done');
  assert.equal(reloadStep('Restarted application in 1,204ms.\n'), 'done');
  assert.equal(reloadStep('Reloaded application in 300ms.\n'), 'done');
  assert.equal(reloadStep('Hot reload was rejected:\nConst class cannot become non-const\n'), 'fail');
  assert.equal(reloadStep('Try again after fixing the above error(s).\n'), 'fail');
});

test('reloadStep: fail beats done, done beats start, other output is null', () => {
  assert.equal(reloadStep('Performing hot reload...\nReloaded 1 of 812 libraries in 300ms.\n'), 'done');
  assert.equal(reloadStep('Performing hot reload...\nReloaded 0 libraries in 90ms.\nTry again after fixing the above error(s).\n'), 'fail');
  assert.equal(reloadStep('I/flutter (1234): hello\n'), null);
  assert.equal(reloadStep(), null);
});
