// The browser pane's address rules: what typed text loads, and where each folder keeps its pane.
// Pure logic: the page (a classic <script> that sets window.BrowserUrl) and the tests (require) share it.
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.BrowserUrl = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Hosts a dev server answers on: typed without a scheme they load over http, everything else over https.
  const LOCAL = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d+)?$/i;

  // The app's own origins (Tauri serves them as http://<name>.localhost): never loaded in the pane.
  const own = (host) => /\.localhost$/i.test(host);

  // Typed text -> an http(s) address, or null when it is not one. "localhost:5000/x" -> http://localhost:5000/x,
  // "example.com" -> https://example.com/. Other schemes (file:, javascript:, …) and plain words are refused.
  function normalize(text) {
    const s = String(text == null ? '' : text).trim();
    if (!s || /\s/.test(s)) return null;
    let candidate = s;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
      if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s)) return null; // mailto:, javascript:, data: …
      const host = s.split(/[/?#]/)[0];
      if (!LOCAL.test(host) && !/^[^.]+\.[^.]/.test(host)) return null;
      candidate = `${LOCAL.test(host) ? 'http' : 'https'}://${s}`;
    }
    let u;
    try { u = new URL(candidate); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname || own(u.hostname)) return null;
    return u.href;
  }

  // The store key of a window's pane: one per folder, one for All projects.
  const storeKey = (folder) => (folder ? `browser:${folder}` : 'browser');

  return { normalize, storeKey };
});
