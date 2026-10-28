// Git merge-conflict blocks in a file's text, the way VS Code reads them: a block runs from a
// `<<<<<<<` line (Current, the local side) through an optional `|||||||` line (the diff3 base, which is
// dropped on accept), a `=======` line, and a `>>>>>>>` line (Incoming, the pulled side). Pure: it works
// on text or an array of lines, so the same file serves the page (a classic <script> that sets
// window.MergeConflicts) and the tests (require). It never touches the DOM or Monaco.
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.MergeConflicts = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ───── Parse ────────────────────────────────────────────────────
  // A trailing '\r' (CRLF text split on '\n') counts as whitespace, so both line endings match.
  const START = /^<{7}(?:\s|$)/;
  const BASE = /^\|{7}(?:\s|$)/;
  const SEP = /^={7}\s*$/;
  const END = /^>{7}(?:\s|$)/;
  const label = (line) => line.slice(7).trim();
  const toLines = (t) => (Array.isArray(t) ? t : String(t == null ? '' : t).split('\n'));

  // Blocks in file order. Line numbers are 1-based, like Monaco's:
  // { start, base, sep, end, currentLabel, incomingLabel, current: [lines], incoming: [lines] }
  // base is null without a diff3 section. A start with no matching end, or a second start before the
  // first block ends, is skipped (the second start opens a fresh block).
  function parseConflicts(text) {
    const lines = toLines(text);
    const out = [];
    let b = null;
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i];
      const n = i + 1;
      if (START.test(s)) { b = { start: n, base: null, sep: null, end: null, currentLabel: label(s) }; continue; }
      if (!b) continue;
      if (BASE.test(s) && b.base == null && b.sep == null) b.base = n;
      else if (SEP.test(s) && b.sep == null) b.sep = n;
      else if (END.test(s) && b.sep != null) {
        b.end = n;
        b.incomingLabel = label(s);
        b.current = lines.slice(b.start, (b.base || b.sep) - 1);
        b.incoming = lines.slice(b.sep, b.end - 1);
        out.push(b);
        b = null;
      }
    }
    return out;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Resolve ────────────────────────────────────────────────────
  // The lines that replace a whole block (start..end) for 'current', 'incoming' or 'both' (current first,
  // then incoming, as VS Code's Accept Both does).
  function resolve(block, side) {
    if (side === 'current') return block.current.slice();
    if (side === 'incoming') return block.incoming.slice();
    if (side === 'both') return block.current.concat(block.incoming);
    throw new Error(`Unknown side: ${side}`);
  }
  // The whole text with every block resolved to one side. Line endings are kept as they are.
  function resolveAll(text, side) {
    const lines = toLines(text);
    const blocks = parseConflicts(lines);
    const out = [];
    let at = 0;
    for (const b of blocks) {
      out.push(...lines.slice(at, b.start - 1), ...resolve(b, side));
      at = b.end;
    }
    out.push(...lines.slice(at));
    return Array.isArray(text) ? out : out.join('\n');
  }
  // ─────────────────────────────────────────────────────────

  return { parseConflicts, resolve, resolveAll };
});
