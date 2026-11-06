// Flutter project tabs: what a tab's status dot shows, and which tab takes over when one closes.
// Pure logic, so the same file serves the page (a classic <script> that sets window.FlutterTabs) and
// the tests (require, module.exports).
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.FlutterTabs = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // running: 'run' | 'clean' | null. logs: the device log stream is on. exit: the last run's exit code.
  // A live process wins over an old failure.
  function tabStatus({ running = null, logs = false, exit = 0 } = {}) {
    if (running || logs) return 'running';
    return exit ? 'failed' : 'idle';
  }

  // keys: the tabs in strip order, the closing one included. Right neighbour, else left, else null.
  function nextAfterClose(keys = [], closed = '') {
    const i = keys.indexOf(closed);
    if (i < 0) return null;
    if (i + 1 < keys.length) return keys[i + 1];
    return i > 0 ? keys[i - 1] : null;
  }

  return { tabStatus, nextAfterClose };
});
