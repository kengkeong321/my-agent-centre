// The "What's new" pop-up after Claude Code or Codex updated (app.js, What's new section). engines.rs keeps
// one news entry per engine ({ from, to, shown }); this file decides which entries pop up and how the
// pop-up names them. Plain data only, so the page (window.WhatsNew) and the tests share it.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.WhatsNew = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const NAMES = { claude: 'Claude Code', codex: 'Codex' };

  // "Claude Code 2.1.310 → 2.1.330", or "Claude Code 2.1.330" when there is no earlier version.
  function title(engine, from, to) {
    const name = NAMES[engine] || engine;
    if (!to) return name;
    return from ? `${name} ${from} → ${to}` : `${name} ${to}`;
  }

  // The engines whose news has not been shown yet, Claude first. `isOn(engine)` hides a switched-off engine.
  function pending(news, isOn) {
    const out = [];
    for (const k of Object.keys(NAMES)) {
      const e = news && news[k];
      if (e && e.to && e.shown !== true && (!isOn || isOn(k))) out.push(k);
    }
    return out;
  }

  // The footer line under the notes: what is missing, if anything.
  function footNote(r) {
    if (!r) return '';
    if (!r.ok) return 'The release notes could not be loaded.';
    if (!r.versions || !r.versions.length) return 'The release notes for this version are not published yet.';
    if (r.more) return 'Older versions are on the full changelog.';
    return '';
  }

  return { NAMES, title, pending, footNote };
});
