// Flutter project tabs: what a tab's status dot shows, which tab takes over when one closes, and the
// percentage a tab shows while `flutter run` starts or a hot reload/restart runs.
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

  // `flutter run` startup steps, as flutter_tools prints them, and the share of the way to a live app
  // each one means. A step-based estimate: flutter never prints a real percentage.
  const STARTUP = [
    [/Resolving dependencies|Downloading packages|Got dependencies/, 10],
    [/^\s*Launching \S/m, 15],
    [/Running Gradle task|Running Xcode build|Building (Windows|macOS|Linux) application|Compiling lib/, 20],
    [/^\W*Built \S|Xcode build done/m, 80],
    [/^\s*Installing \S/m, 85],
    [/Syncing files to device|Waiting for connection from debug service/, 95],
    [/Flutter run key commands\.|A Dart VM Service on /, 100],
  ];
  // The percentage a startup has reached after this output. It never goes back.
  function startupPct(text = '', prev = 0) {
    let pct = prev;
    for (const [re, p] of STARTUP) if (p > pct && re.test(text)) pct = p;
    return pct;
  }

  // What this output says about a hot reload or restart: 'fail' wins over 'done', 'done' over 'start'.
  const RELOAD_FAIL = /Hot reload was rejected|hot reload failed|hot restart failed|Try again after fixing the above error/i;
  const RELOAD_DONE = /Reloaded \d+ (of \d+ )?librar|(Reloaded|Restarted) application in /;
  const RELOAD_START = /Performing hot (reload|restart)/;
  function reloadStep(text = '') {
    if (RELOAD_FAIL.test(text)) return 'fail';
    if (RELOAD_DONE.test(text)) return 'done';
    if (RELOAD_START.test(text)) return 'start';
    return null;
  }

  return { tabStatus, nextAfterClose, startupPct, reloadStep };
});
