// Ghost text: the grey rest-of-line the code editor offers while you type, Tab to take it. Pure: this
// decides the typed prefix and the best match among the open file's own lines; the project's other
// files are learned by the main process (dt-logic line_index.rs, search:suggest), which applies the same
// rule. Keep the constants and the rank in step with it. A classic <script> that sets
// window.GhostText, and a module for the tests.
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.GhostText = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MIN_PREFIX = 3;
  const MIN_LINE = 4;
  const MAX_LINE = 200;

  // Lengths in characters (code points), as Rust's chars().count().
  const chars = (s) => Array.from(s).length;

  // The lowercase extension of the last path segment, without the dot ('' when there is none).
  function extOf(p) {
    const name = String(p || '').split(/[\\/]/).pop();
    const i = name.lastIndexOf('.');
    return i > 0 ? name.slice(i + 1).toLowerCase() : '';
  }

  // A prefix worth answering: long enough and not only punctuation.
  function prefixOk(p) {
    return chars(p) >= MIN_PREFIX && /[A-Za-z0-9_]/.test(p);
  }

  // The line as learned (trimmed), or null when it is too short or too long.
  function keepLine(l) {
    const t = String(l).trim();
    const n = chars(t);
    return n >= MIN_LINE && n <= MAX_LINE ? t : null;
  }

  // The typed prefix at a 1-based column: the text before it without leading whitespace. Null when
  // anything but whitespace follows the cursor or the prefix is not worth answering.
  function prefixAt(lineText, column) {
    const s = String(lineText);
    const at = Math.max(0, column - 1);
    if (s.slice(at).trim() !== '') return null;
    const p = s.slice(0, at).replace(/^\s+/, '');
    return prefixOk(p) ? p : null;
  }

  // The best of [line, count] candidates: the highest count, then the shorter line, then the first in
  // sorted order. Answers the rest of the line after the prefix, or null.
  function pick(prefix, cands) {
    let best = null;
    for (const [line, count] of cands) {
      if (line.length <= prefix.length || !line.startsWith(prefix)) continue;
      const n = chars(line);
      if (!best || count > best.count || (count === best.count && n < best.n)) best = { line, count, n };
    }
    return best ? best.line.slice(prefix.length) : null;
  }

  // The rest of the best line among the open file's lines, skipping the line being typed (0-based).
  function fromLines(lines, skip, prefix) {
    if (!prefixOk(prefix)) return null;
    const counts = new Map();
    lines.forEach((l, i) => {
      if (i === skip) return;
      const t = keepLine(l);
      if (t && t.startsWith(prefix)) counts.set(t, (counts.get(t) || 0) + 1);
    });
    return pick(prefix, [...counts.keys()].sort().map((k) => [k, counts.get(k)]));
  }

  return { MIN_PREFIX, MIN_LINE, MAX_LINE, extOf, prefixOk, keepLine, prefixAt, pick, fromLines };
});
