// Search: the engine behind the Search side view (Ctrl+Shift+F). Finds a query in every text file under
// a root folder and replaces matches on disk. One instance per window (main.js searchFor), so a new
// search from a window cancels that window's previous one without touching another window's.
//
// The file list: inside a git repository, `git ls-files --cached --others --exclude-standard` (what
// .gitignore leaves); elsewhere a walk that skips the Explorer's excluded names and the usual build and
// dependency folders. Files are read with the Explorer's rules: too large, a NUL in the first 8 KB, or
// not UTF-8 means not searched.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const SearchQuery = require('../renderer/lib/search-query');

const MAX_MATCHES = 20000; // over every file: past this the answer says limitHit
const MAX_PER_FILE = 1000;
const YIELD_EVERY = 40; // files between breaks, so the main process keeps serving other windows
const PARALLEL = 8; // files read at once
const UNDO_CAP = 64 * 1024 * 1024; // characters of old text kept to undo a replace; past this, no undo
// Never walked into outside a repository: dependencies, build output, tool caches.
const SKIP_DIRS = ['node_modules', 'bin', 'obj', 'build', 'dist', 'out', '.dart_tool', '.gradle', '.idea', '.vs', '.next', '.nuxt', 'coverage', '__pycache__', '.venv', 'venv', 'Pods', 'packages'];
const caseless = process.platform === 'win32';
const tick = () => new Promise((r) => setImmediate(r));

class Search {
  // opts.explorer: the Explorer (root checks, config: exclude and maxFileBytes); opts.git: the shared Git.
  constructor(opts = {}) {
    this.explorer = opts.explorer;
    this.git = opts.git;
    this.seq = 0;
    // The last replace batch, so it can be undone: { id, files: [{ abs, before, mtimeMs, size }] }.
    this.undoCap = opts.undoCap || UNDO_CAP;
    this.undoBatch = null;
    this.undoSeq = 0;
  }

  // Stops the search in progress; its find() answers { ok: false, canceled: true }.
  cancel() {
    this.seq++;
    return { ok: true };
  }

  // ───── Find ────────────────────────────────────────────────────
  // req: { root, query, regex, matchCase, wholeWord, include, exclude }. Answers { ok, files: [{ path,
  // rel, mtimeMs, matches }], fileCount, matchCount, searched, limitHit, ms } or { ok: false, error }.
  async find(req = {}) {
    const my = ++this.seq;
    const t0 = Date.now();
    const q = SearchQuery.buildRegex(req);
    if (!q.ok) return { ok: false, error: q.error, empty: !!q.empty };
    const w = this.explorer.within(req.root, '');
    if (!w.ok) return w;
    const list = await this.files(w.root, req);
    if (my !== this.seq) return { ok: false, canceled: true };
    if (!list.ok) return list;
    const { maxFileBytes } = this.explorer.cfg();
    const files = [];
    let matchCount = 0;
    let limitHit = false;
    let searched = 0;
    for (let i = 0; i < list.rels.length && !limitHit; i += PARALLEL) {
      if (i && i % YIELD_EVERY < PARALLEL) await tick();
      if (my !== this.seq) return { ok: false, canceled: true };
      const batch = list.rels.slice(i, i + PARALLEL);
      // Each file gets its own RegExp: one shared lastIndex would race between parallel reads.
      const found = await Promise.all(batch.map(async (rel) => {
        const abs = path.join(w.root, rel);
        const f = await readText(abs, maxFileBytes);
        if (!f) return null;
        searched++;
        const r = SearchQuery.findInText(f.text, new RegExp(q.re.source, q.re.flags), MAX_PER_FILE);
        if (!r.matches.length) return null;
        return { path: abs, rel: rel.replace(/\\/g, '/'), mtimeMs: f.mtimeMs, matches: r.matches, more: r.more };
      }));
      for (const f of found) {
        if (!f) continue;
        if (matchCount + f.matches.length > MAX_MATCHES) { f.matches = f.matches.slice(0, MAX_MATCHES - matchCount); limitHit = true; }
        if (f.more) limitHit = true;
        if (!f.matches.length) continue;
        matchCount += f.matches.length;
        files.push(f);
        if (limitHit) break;
      }
    }
    if (my !== this.seq) return { ok: false, canceled: true };
    files.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true, sensitivity: 'base' }));
    return { ok: true, root: w.root, files, fileCount: files.length, matchCount, searched, limitHit, ms: Date.now() - t0 };
  }

  // The relative paths to search, with the include / exclude boxes applied.
  async files(root, req) {
    const inc = SearchQuery.globMatcher(req.include, caseless);
    const exc = SearchQuery.globMatcher(req.exclude, caseless);
    const keep = (rel) => (!inc || inc(rel)) && !(exc && exc(rel));
    const fromGit = await this.gitFiles(root);
    if (fromGit) return { ok: true, rels: fromGit.filter(keep) };
    const { exclude } = this.explorer.cfg();
    const skip = new Set([...exclude, ...SKIP_DIRS.map((s) => s.toLowerCase())]);
    const rels = [];
    const walk = async (dir, pre) => {
      let ents;
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const d of ents) {
        if (skip.has(d.name.toLowerCase())) continue;
        const rel = pre ? `${pre}/${d.name}` : d.name;
        // Folders are not followed through links: a link back up the tree would never end.
        if (d.isDirectory()) { if (!(exc && exc(`${rel}/`))) await walk(path.join(dir, d.name), rel); }
        else if (d.isFile() && keep(rel)) rels.push(rel);
      }
    };
    await walk(root, '');
    return { ok: true, rels };
  }

  // Files git would track under root (tracked plus untracked, not ignored), or null when root is not
  // inside a repository or git is missing.
  async gitFiles(root) {
    if (!this.git) return null;
    const r = await this.git.run(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
    if (r.code !== 0 || r.tooBig) return null;
    // --cached lists a file once per conflict stage; a deleted file still listed fails its read later.
    return [...new Set(r.stdout.split('\0').filter(Boolean))];
  }
  // ─────────────────────────────────────────────────────────

  // ───── Replace ────────────────────────────────────────────────────
  // req: { root, query, regex, matchCase, wholeWord, replacement, files: [{ path, mtimeMs, offsets }] }.
  // offsets (optional): replace only the matches starting there (one result row, or a file with rows
  // dismissed). A file changed since the search (mtimeMs differs) is left alone and reported stale.
  // The old text of every file written is kept as one batch, which undo() puts back. A new replace
  // drops the earlier batch. Answers { ok, results: [{ path, ok, count, stale, error }], count, undoId }
  // (undoId null when nothing was written or the old text was too large to keep).
  async replace(req = {}) {
    const q = SearchQuery.buildRegex(req);
    if (!q.ok) return { ok: false, error: q.error || 'Nothing to replace.' };
    const { maxFileBytes } = this.explorer.cfg();
    const results = [];
    const undo = [];
    let kept = 0;
    let count = 0;
    this.undoBatch = null;
    for (const f of Array.isArray(req.files) ? req.files : []) {
      const w = this.explorer.within(req.root, f && f.path);
      if (!w.ok) { results.push({ path: f && f.path, ok: false, error: w.error }); continue; }
      const cur = await readText(w.abs, maxFileBytes);
      if (!cur) { results.push({ path: w.abs, ok: false, error: 'The file can no longer be read as text.' }); continue; }
      if (f.mtimeMs != null && Math.abs(cur.mtimeMs - f.mtimeMs) > 1) { results.push({ path: w.abs, ok: false, stale: true, error: 'The file changed on disk since the search.' }); continue; }
      const r = SearchQuery.replaceText(cur.text, q.re, req.replacement, { regex: !!req.regex, offsets: f.offsets });
      if (!r.count) { results.push({ path: w.abs, ok: true, count: 0 }); continue; }
      try {
        await fsp.writeFile(w.abs, (cur.bom ? '﻿' : '') + r.text);
        const st = await fsp.stat(w.abs);
        results.push({ path: w.abs, ok: true, count: r.count, mtimeMs: st.mtimeMs });
        count += r.count;
        undo.push({ abs: w.abs, before: (cur.bom ? '﻿' : '') + cur.text, mtimeMs: st.mtimeMs, size: st.size });
        kept += cur.text.length;
      } catch (e) { results.push({ path: w.abs, ok: false, error: e.message }); }
    }
    let undoId = null;
    if (undo.length && kept <= this.undoCap) {
      undoId = ++this.undoSeq;
      this.undoBatch = { id: undoId, files: undo };
    }
    return { ok: true, results, count, undoId };
  }

  // req: { id } from replace(). Writes back the old text of every file in that batch, except a file
  // changed on disk since the replace (mtime or size differs), which is left alone and reported stale.
  // The batch is used up either way. Answers { ok, results: [{ path, ok, stale, error }], count }.
  async undo(req = {}) {
    const b = this.undoBatch;
    if (!b || !req || b.id !== req.id) return { ok: false, error: 'Nothing to undo.' };
    this.undoBatch = null;
    const results = [];
    let count = 0;
    for (const f of b.files) {
      let st;
      try { st = await fsp.stat(f.abs); } catch { results.push({ path: f.abs, ok: false, error: 'The file is gone.' }); continue; }
      if (Math.abs(st.mtimeMs - f.mtimeMs) > 1 || st.size !== f.size) { results.push({ path: f.abs, ok: false, stale: true, error: 'Changed on disk since the replace.' }); continue; }
      try {
        await fsp.writeFile(f.abs, f.before);
        results.push({ path: f.abs, ok: true });
        count++;
      } catch (e) { results.push({ path: f.abs, ok: false, error: e.message }); }
    }
    return { ok: true, results, count };
  }
  // ─────────────────────────────────────────────────────────
}

// A file's text with its BOM noted, or null when it is missing, too large, binary or not UTF-8 — the
// same rules as Explorer.read, so Search never offers a file the editor would refuse to open.
async function readText(abs, maxBytes) {
  let st;
  try { st = await fsp.stat(abs); } catch { return null; }
  if (!st.isFile() || st.size > maxBytes) return null;
  let buf;
  try { buf = await fsp.readFile(abs); } catch { return null; }
  if (buf.subarray(0, 8192).includes(0)) return null;
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bom ? buf.subarray(3) : buf); } catch { return null; }
  return { text, bom, mtimeMs: st.mtimeMs };
}

module.exports = { Search, readText, MAX_MATCHES, MAX_PER_FILE };
