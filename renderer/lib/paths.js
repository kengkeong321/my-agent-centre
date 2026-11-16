// Folder identity: one set of rules for "is this the same folder", a folder's name and its parent.
// Windows rules on plain strings (no fs, no path module), so the same file serves the page (a classic
// <script> that sets window.Paths) and the tests (require, module.exports).
//
// The Rust claude module (cdt-claude same_dir) keeps its own rule on purpose: it resolves relative paths against the process
// folder and only folds case on Windows, which the page cannot do.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.Paths = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The comparison key: '/' becomes '\', trailing separators go, lower case. A drive root keeps no
  // separator ('C:\' -> 'c:'), and null / '' -> ''.
  const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

  // Same folder, however it was spelled. Two empty values are the same ('' / null / undefined).
  const same = (a, b) => norm(a) === norm(b);

  // The last non-empty segment; the input itself when there is none ('\' -> '\', 'C:\' -> 'C:').
  const base = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');

  // Everything before the last separator, either kind. A path with no separator past its first
  // character comes back unchanged. Not root-aware: 'C:\a' -> 'C:' and 'C:\' -> 'C:'.
  const parent = (p) => { const s = String(p); const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/')); return i > 0 ? s.slice(0, i) : s; };

  // Strictly inside root (root itself is not under itself); 'C:\a\bc' is not under 'C:\a\b'.
  // False when root is empty.
  const isUnder = (child, root) => { const r = norm(root); return !!r && norm(child).startsWith(`${r}\\`); };

  return { norm, same, base, parent, isUnder };
});
