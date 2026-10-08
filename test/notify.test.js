// Toasts belong to the window showing the session's folder: its focus hides them, only it flashes,
// and a click shows the session there.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Notifier } = require('../main/notify');

class FakeNotification {
  static isSupported() { return true; }
  constructor(o) { this.o = o; this.handlers = {}; FakeNotification.made.push(this); }
  on(ev, fn) { this.handlers[ev] = fn; }
  show() { this.shown = true; }
}
FakeNotification.made = [];

const fakeWindow = (folder, { focused = false } = {}) => ({
  folder, focused, flashes: [], fronted: 0,
  isDestroyed: () => false,
  isVisible: () => true,
  isFocused() { return this.focused; },
  isMinimized: () => false,
  restore() {},
  show() {},
  focus() { this.fronted++; },
  flashFrame(on) { this.flashes.push(on); },
});

function setup(windows, sessions) {
  FakeNotification.made = [];
  const shownSessions = [];
  const n = new Notifier({
    getConfig: () => ({}),
    ownerWindow: (project) => windows.find((w) => w.folder && w.folder === project) || windows.find((w) => !w.folder) || null,
    showSession: (key, project) => shownSessions.push({ key, project }),
    sessionInfo: (id) => sessions[id] || null,
    icon: null,
    Notification: FakeNotification,
  });
  return { n, shownSessions };
}

const SESSIONS = { s1: { source: 'cli', sessionId: 's1', project: 'C:\\Y', title: 'Fix bug' } };

test('owner window focused: no toast', () => {
  const a = fakeWindow('C:\\X');
  const b = fakeWindow('C:\\Y', { focused: true });
  const { n } = setup([a, b], SESSIONS);
  n.show('s1', 'done', 'All done');
  assert.equal(FakeNotification.made.length, 0);
  assert.deepEqual(a.flashes, []);
  assert.deepEqual(b.flashes, []);
});

test('another window focused: toast, and only the owner flashes', () => {
  const a = fakeWindow('C:\\X', { focused: true });
  const b = fakeWindow('C:\\Y');
  const { n } = setup([a, b], SESSIONS);
  n.show('s1', 'done', 'All done');
  assert.equal(FakeNotification.made.length, 1);
  assert.equal(FakeNotification.made[0].o.body, 'Fix bug\nAll done');
  assert.deepEqual(a.flashes, []);
  assert.deepEqual(b.flashes, [true]);
});

test('no window shows the folder: toast, no flash anywhere', () => {
  const a = fakeWindow('C:\\X');
  const { n } = setup([a], SESSIONS);
  n.show('s1', 'ask', 'Bash');
  assert.equal(FakeNotification.made.length, 1);
  assert.deepEqual(a.flashes, []);
});

test('an "All projects" window owns folders no window shows', () => {
  const a = fakeWindow('C:\\X');
  const all = fakeWindow(null);
  const { n } = setup([a, all], SESSIONS);
  n.show('s1', 'error', 'boom');
  assert.deepEqual(a.flashes, []);
  assert.deepEqual(all.flashes, [true]);
});

test('click shows the session through the window router', () => {
  const b = fakeWindow('C:\\Y');
  const { n, shownSessions } = setup([b], SESSIONS);
  n.show('s1', 'done', '');
  FakeNotification.made[0].handlers.click();
  assert.deepEqual(shownSessions, [{ key: 'cli|s1', project: 'C:\\Y' }]);
});

test('click without a session source brings up the owner window', () => {
  const b = fakeWindow('C:\\Y');
  const { n, shownSessions } = setup([b], {});
  n.show('s9', 'ask', 'Edit', { project: 'C:\\Y' });
  FakeNotification.made[0].handlers.click();
  assert.deepEqual(shownSessions, []);
  assert.equal(b.fronted, 1);
});
