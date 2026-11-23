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

  // The official changelog page sorts a version's bullets under Added / Improved / Changed / Fixed /
  // Removed headings by each bullet's first verb ("Windows: Fixed …" and "[VSCode] Added …" count too). Claude Code's
  // CHANGELOG.md is one flat list, so the pop-up groups it the same way. Notes that already carry
  // headings (Codex releases) or hold anything but bullets are returned unchanged.
  const KINDS = [['Added', /^Add/], ['Improved', /^Improv/], ['Changed', /^Chang/], ['Fixed', /^Fix/], ['Removed', /^(Remov|Deprecat)/]];
  function grouped(markdown) {
    const text = String(markdown || '').replace(/\r\n/g, '\n').trim();
    const lines = text.split('\n');
    if (!text || lines.some((l) => /^\s*#/.test(l)) || !/^[-*]\s/.test(lines[0])) return text;
    const items = [];
    for (const l of lines) {
      if (!l.trim()) continue;
      if (/^[-*]\s/.test(l)) items.push([l]);
      else if (/^\s/.test(l)) items[items.length - 1].push(l);
      else return text;
    }
    const groups = new Map([...KINDS.map(([k]) => [k, []]), ['Other', []]]);
    for (const it of items) {
      const lead = it[0].replace(/^[-*]\s+/, '').replace(/^\[[^\]]{1,30}\]\s*/, '').replace(/^[^:\s][^:]{0,40}:\s+/, '');
      const kind = KINDS.find(([, re]) => re.test(lead));
      groups.get(kind ? kind[0] : 'Other').push(it.join('\n').trimEnd());
    }
    const used = [...groups].filter(([, v]) => v.length);
    if (used.length === 1 && used[0][0] === 'Other') return text;
    return used.map(([k, v]) => `## ${k}\n\n${v.join('\n')}`).join('\n\n');
  }

  return { NAMES, title, pending, footNote, grouped };
});
