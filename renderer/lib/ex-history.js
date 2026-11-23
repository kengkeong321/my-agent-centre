// Explorer Undo / Redo history: the New File / New Folder / Rename / Delete steps made in one Explorer
// root, newest last. A step moves between the two stacks only after the caller reports that undoing or
// redoing it worked, so a step that could not apply stays where it was. A new step clears Redo.
// Steps:
//   { kind: 'create', path, dir }        (at: once undone, when it went to the Recycle Bin)
//   { kind: 'rename', from, to, dir }
//   { kind: 'delete', path, dir, at }    (at: when it went to the Recycle Bin, unix seconds)
// Pure: the same file serves the page (a classic <script> that sets window.ExHistory, used by app.js)
// and the tests (require).
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.ExHistory = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LIMIT = 100;
  const base = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');

  // What a step did, for the button tooltips: "Rename a.txt → b.txt", "Delete src", "New File x.js".
  function describe(s) {
    if (!s) return '';
    if (s.kind === 'create') return `New ${s.dir ? 'Folder' : 'File'} ${base(s.path)}`;
    if (s.kind === 'rename') return `Rename ${base(s.from)} → ${base(s.to)}`;
    if (s.kind === 'delete') return `Delete ${base(s.path)}`;
    return '';
  }

  function create(limit = LIMIT) {
    let undo = [];
    let redo = [];
    return {
      push(step) {
        undo.push(step);
        if (undo.length > limit) undo = undo.slice(undo.length - limit);
        redo = [];
      },
      // The step Undo / Redo would apply next, or null.
      nextUndo: () => (undo.length ? undo[undo.length - 1] : null),
      nextRedo: () => (redo.length ? redo[redo.length - 1] : null),
      // The caller undid nextUndo(): it moves to Redo, as next when given (a delete's new at).
      undone(next) {
        const s = undo.pop();
        if (s) redo.push(next || s);
      },
      redone(next) {
        const s = redo.pop();
        if (s) undo.push(next || s);
      },
      canUndo: () => undo.length > 0,
      canRedo: () => redo.length > 0,
      sizes: () => ({ undo: undo.length, redo: redo.length }),
      clear() { undo = []; redo = []; },
    };
  }

  return { create, describe, LIMIT };
});
