// Flutter device menu: which device to select after `flutter devices` is re-read.
// Pure logic, so the same file serves the page (a classic <script> that sets window.FlutterDevices) and
// the tests (require, module.exports).
//
// Order:
// 1. A phone or emulator that was not in the previous list (just plugged in or booted). Several at once:
//    the first in flutter's order. Desktop and web targets never take the selection by appearing.
// 2. The device on screen, while it is still connected.
// 3. The saved device, if connected.
// 4. The first phone or emulator, so a plugged-in phone beats Windows when nothing is saved.
// 5. The first device.
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.FlutterDevices = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // flutter's targetPlatform: android-arm64, android-x64, ios… for phones; windows-x64, web-javascript… otherwise.
  const isMobile = (d) => !!(d && /^(android|ios)/i.test(d.platform || ''));

  // prev: the list before this read (null on the first load). list: the list now.
  // keep: the id on screen. saved: the remembered id.
  // Returns { id, auto }; auto is true when a newly connected device was chosen (rule 1).
  function pickDevice({ prev = null, list = [], keep = '', saved = '' } = {}) {
    if (!list.length) return { id: '', auto: false };
    const has = (id) => !!id && list.some((d) => d.id === id);
    if (Array.isArray(prev)) {
      const before = new Set(prev.map((d) => d.id));
      const fresh = list.find((d) => isMobile(d) && !before.has(d.id));
      if (fresh) return { id: fresh.id, auto: true };
    }
    if (has(keep)) return { id: keep, auto: false };
    if (has(saved)) return { id: saved, auto: false };
    const mobile = list.find(isMobile);
    return { id: (mobile || list[0]).id, auto: false };
  }

  return { isMobile, pickDevice };
});
