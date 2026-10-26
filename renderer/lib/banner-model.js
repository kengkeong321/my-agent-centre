// Banner model: what the one-line notice under the title bar (#banner) shows. Every source of a notice
// owns a key — 'config' for a config.json that would not load, 'bridge' for an approvals bridge that is
// not listening, 'replace' for files Replace All skipped, 'update' for update news, 'misc' for one-off
// failures — so clearing one source never wipes another's unread message. The banner shows the most
// severe entry (error, then warn, then info), the newest of those; dismissing it shows the next one.
// Pure: the same file serves the page (a classic <script> that sets window.BannerModel, used by ui.js)
// and the tests (require).
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.BannerModel = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const RANK = { error: 3, warn: 2, info: 1 };
  const SEVERITIES = Object.keys(RANK);
  const severityOf = (s) => (RANK[s] ? s : 'warn');

  function create() {
    const entries = new Map(); // key -> { key, text, severity, seq }
    let seq = 0;
    return {
      // Empty text clears only this key's entry.
      set(key, text, severity) {
        const k = String(key || 'misc');
        if (!text) { entries.delete(k); return; }
        entries.set(k, { key: k, text: String(text), severity: severityOf(severity), seq: ++seq });
      },
      clear(key) { entries.delete(String(key || 'misc')); },
      // Clears key only while it still shows text: a newer message under the same key stays.
      clearIf(key, text) {
        const e = entries.get(String(key || 'misc'));
        if (e && e.text === String(text)) entries.delete(e.key);
      },
      get(key) { return entries.get(String(key || 'misc')) || null; },
      // The entry the banner shows, or null when it is hidden.
      top() {
        let best = null;
        for (const e of entries.values()) {
          if (!best || RANK[e.severity] > RANK[best.severity] || (RANK[e.severity] === RANK[best.severity] && e.seq > best.seq)) best = e;
        }
        return best;
      },
      size: () => entries.size,
    };
  }

  return { create, SEVERITIES, severityOf };
});
