// Explorer ghost rows: the files git reports as deleted (explorer:gitStatus deleted), as a tree the
// Explorer draws into the folders on disk until they are committed or restored.
// deleted: [{ rel (posix, under the Explorer's folder), path (from the repository's top), staged }].
// A ghost: { name, rel (lower case, the shape git badges use), path (absolute), dir, files }; files are
// the deleted entries it stands for (one for a file, all below for a folder). Every folder above a
// deleted file is a ghost here; merge drops the ones still on disk.
// Pure: the same file serves the page (a classic <script> that sets window.ExGhosts, used by app.js)
// and the tests (require).
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.ExGhosts = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Folders first, then by name, ignoring case and counting digits as numbers: the order explorer:list uses.
  const names = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const order = (a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : names.compare(a.name, b.name));

  function build(deleted, root) {
    const byRel = new Map();
    const kids = new Map(); // a folder's rel ('' for the root) -> its ghosts
    for (const d of Array.isArray(deleted) ? deleted : []) {
      const parts = String((d && d.rel) || '').split('/').filter(Boolean);
      let up = '';
      parts.forEach((name, i) => {
        const shown = parts.slice(0, i + 1);
        const rel = shown.join('/').toLowerCase();
        let g = byRel.get(rel);
        if (!g) {
          g = { name, rel, path: [root, ...shown].join('\\'), dir: i < parts.length - 1, files: [] };
          byRel.set(rel, g);
          if (!kids.has(up)) kids.set(up, []);
          kids.get(up).push(g);
        }
        g.files.push(d);
        up = rel;
      });
    }
    for (const l of kids.values()) l.sort(order);
    return {
      size: byRel.size,
      get: (rel) => byRel.get(rel) || null,
      in: (rel) => kids.get(rel) || [],
    };
  }

  // A folder's rows: its entries on disk in their own order, with each ghost at its sorted place. A
  // ghost whose name is on disk is left out (a case rename, git rm --cached, a folder that still
  // exists, a file where the folder was). → [{ entry } | { ghost }]
  function merge(entries, ghosts) {
    const here = new Set(entries.map((e) => e.rel));
    const add = ghosts.filter((g) => !here.has(g.rel));
    const out = [];
    let i = 0;
    for (const e of entries) {
      while (i < add.length && order(add[i], e) < 0) out.push({ ghost: add[i++] });
      out.push({ entry: e });
    }
    while (i < add.length) out.push({ ghost: add[i++] });
    return out;
  }

  return { build, merge };
});
