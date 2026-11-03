// Explorer: the file tree and editor behind the Explorer side view. Lists folders, reads and writes
// files, creates / renames / trashes entries, reports git status, and watches a root folder for
// changes. Tree calls name the root (the session's folder) and refuse paths outside it; editor calls
// take a file's absolute path.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { EventEmitter } = require('events');
const { shell } = require('electron');
const { Git } = require('./git');
const FileTypes = require('../renderer/lib/file-types'); // the extension -> MIME map, shared with the page

const IMAGE_MAX = 20 * 1024 * 1024;
const BAD_CHARS = /[\\/:*?"<>|\u0000-\u001f]/;
const collate = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;

// A name typed into New File / New Folder / Rename. Slashes are allowed for New File and New Folder
// (a/b/c.txt creates the folders on the way), never for Rename.
function checkName(raw, allowPath) {
  const n = String(raw || '').trim();
  if (!n) return { error: 'Enter a name.' };
  const parts = allowPath ? n.split(/[\\/]+/).filter(Boolean) : [n];
  if (!parts.length) return { error: 'Enter a name.' };
  for (const part of parts) {
    if (part === '.' || part === '..') return { error: 'A name cannot be . or ..' };
    if (BAD_CHARS.test(part)) return { error: 'A name cannot contain \\ / : * ? " < > |' };
    if (/[. ]$/.test(part)) return { error: 'A name cannot end with a space or a dot.' };
  }
  return { parts };
}

class Explorer extends EventEmitter {
  // opts.git: the Git (main/git.js) that answers gitStatus; main.js passes its shared one.
  constructor(getConfig, validateRoot, opts = {}) {
    super();
    this.getConfig = getConfig;
    this.validateRoot = validateRoot; // folders.validate: realpath + is-a-folder
    this.git = opts.git || new Git();
    this.watcher = null;
    this.watchRoot = null;
    this.pending = null;
    this.pendingPaths = new Set();
    this.pendingAll = false;
    this.pendingGit = false;
  }

  cfg() {
    const c = this.getConfig().explorer || {};
    return {
      exclude: new Set((Array.isArray(c.exclude) ? c.exclude : []).map((s) => String(s).toLowerCase())),
      maxFileBytes: Number(c.maxFileBytes) > 0 ? Number(c.maxFileBytes) : 5000000,
      gitDecorations: c.gitDecorations !== false,
    };
  }

  // Resolves p under root; refuses anything outside it.
  within(root, p) {
    const v = this.validateRoot(root);
    if (!v.ok) return v;
    const abs = path.resolve(v.path, String(p || ''));
    const rel = path.relative(v.path, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: 'That path is outside the folder.' };
    return { ok: true, root: v.path, abs, rel };
  }
  // within for an existing entry, with links followed: a symlink or junction inside the folder that
  // points outside it is refused. The result names the entry's real path.
  withinReal(root, p) {
    const w = this.within(root, p);
    if (!w.ok) return w;
    let real;
    try { real = fs.realpathSync.native(w.abs); } catch (e) { return { ok: false, error: e.code === 'ENOENT' ? 'File not found.' : e.message }; }
    return this.within(root, real);
  }

  // ───── Tree ────────────────────────────────────────────────────
  async list(root, dir) {
    const w = this.within(root, dir);
    if (!w.ok) return w;
    const { exclude } = this.cfg();
    let ents;
    try { ents = await fsp.readdir(w.abs, { withFileTypes: true }); } catch (e) { return { ok: false, error: e.code === 'ENOENT' ? 'Folder not found.' : e.message, missing: e.code === 'ENOENT' }; }
    const out = [];
    for (const d of ents) {
      if (exclude.has(d.name.toLowerCase())) continue;
      const full = path.join(w.abs, d.name);
      let isDir = d.isDirectory();
      const symlink = d.isSymbolicLink();
      if (symlink) { try { isDir = (await fsp.stat(full)).isDirectory(); } catch { /* dangling link: listed as a file */ } }
      out.push({ name: d.name, path: full, dir: isDir, symlink });
    }
    out.sort((a, b) => (a.dir !== b.dir ? (a.dir ? -1 : 1) : collate(a.name, b.name)));
    return { ok: true, root: w.root, path: w.abs, entries: out };
  }

  async create(root, parent, name, kind) {
    const w = this.within(root, parent);
    if (!w.ok) return w;
    const c = checkName(name, true);
    if (c.error) return { ok: false, error: c.error };
    const target = path.join(w.abs, ...c.parts);
    try {
      if (kind === 'dir') await fsp.mkdir(target, { recursive: c.parts.length > 1 });
      else {
        if (c.parts.length > 1) await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.writeFile(target, '', { flag: 'wx' });
      }
      return { ok: true, path: target };
    } catch (e) {
      return { ok: false, error: e.code === 'EEXIST' ? `${c.parts[c.parts.length - 1]} already exists.` : e.message };
    }
  }

  async rename(root, from, name) {
    const w = this.within(root, from);
    if (!w.ok) return w;
    if (w.abs === w.root) return { ok: false, error: 'The root folder cannot be renamed here.' };
    const c = checkName(name, false);
    if (c.error) return { ok: false, error: c.error };
    const to = path.join(path.dirname(w.abs), c.parts[0]);
    if (to === w.abs) return { ok: true, path: to, unchanged: true };
    try {
      // A case-only rename (readme → README) is allowed; anything else must not overwrite.
      if (to.toLowerCase() !== w.abs.toLowerCase() && fs.existsSync(to)) return { ok: false, error: `${c.parts[0]} already exists.` };
      await fsp.rename(w.abs, to);
      return { ok: true, path: to };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  async trash(root, p) {
    const w = this.within(root, p);
    if (!w.ok) return w;
    if (w.abs === w.root) return { ok: false, error: 'The root folder cannot be deleted here.' };
    try { await shell.trashItem(w.abs); return { ok: true }; } catch (e) { return { ok: false, error: `Could not move to the Recycle Bin: ${e.message}` }; }
  }
  // ─────────────────────────────────────────────────────────

  // ───── Files ────────────────────────────────────────────────────
  absFile(p) {
    const raw = String(p || '').trim();
    if (!raw || !path.isAbsolute(raw)) return null;
    return path.resolve(raw);
  }

  async stat(p) {
    const abs = this.absFile(p);
    if (!abs) return { ok: false, error: 'Not a file path.' };
    try {
      const st = await fsp.stat(abs);
      return { ok: true, path: abs, mtimeMs: st.mtimeMs, size: st.size, dir: st.isDirectory() };
    } catch (e) { return { ok: false, error: e.code === 'ENOENT' ? 'File not found.' : e.message, missing: e.code === 'ENOENT' }; }
  }

  // Text comes back with its BOM and line-ending style noted so a save writes the same shape back.
  async read(p) {
    const abs = this.absFile(p);
    if (!abs) return { ok: false, error: 'Not a file path.' };
    let st;
    try { st = await fsp.stat(abs); } catch (e) { return { ok: false, error: e.code === 'ENOENT' ? 'File not found.' : e.message, missing: e.code === 'ENOENT' }; }
    if (st.isDirectory()) return { ok: false, error: 'That is a folder.' };
    const base = { ok: true, path: abs, size: st.size, mtimeMs: st.mtimeMs };
    const mime = FileTypes.imageMime(abs);
    try {
      if (mime) {
        if (st.size > IMAGE_MAX) return { ...base, tooLarge: true };
        const buf = await fsp.readFile(abs);
        return { ...base, image: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
      }
      if (st.size > this.cfg().maxFileBytes) return { ...base, tooLarge: true };
      const buf = await fsp.readFile(abs);
      if (buf.subarray(0, 8192).includes(0)) return { ...base, binary: true };
      const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bom ? buf.subarray(3) : buf); } catch { return { ...base, binary: true }; }
      const crlf = (text.match(/\r\n/g) || []).length;
      const lf = (text.match(/\n/g) || []).length - crlf;
      const eol = crlf > lf ? '\r\n' : lf > 0 ? '\n' : process.platform === 'win32' ? '\r\n' : '\n';
      return { ...base, text, bom, eol };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  async write(req) {
    const { path: p, text, mtimeMs, bom, force } = req || {};
    const abs = this.absFile(p);
    if (!abs) return { ok: false, error: 'Not a file path.' };
    try {
      if (!force && mtimeMs != null) {
        const st = await fsp.stat(abs).catch(() => null);
        if (st && Math.abs(st.mtimeMs - mtimeMs) > 1) return { ok: false, conflict: true, error: 'The file changed on disk since it was opened.' };
      }
      await fsp.writeFile(abs, (bom ? '\ufeff' : '') + String(text == null ? '' : text));
      const st = await fsp.stat(abs);
      return { ok: true, mtimeMs: st.mtimeMs, size: st.size };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  async openVs(p) {
    const abs = this.absFile(p);
    if (!abs || !fs.existsSync(abs)) return { ok: false, error: 'File not found.' };
    try { await shell.openExternal(`vscode://file/${encodeURI(abs.replace(/\\/g, '/'))}`); return { ok: true }; } catch (e) { return { ok: false, error: `Could not open VS Code: ${e.message}` }; }
  }

  reveal(p) {
    const abs = this.absFile(p);
    if (!abs || !fs.existsSync(abs)) return { ok: false, error: 'File not found.' };
    shell.showItemInFolder(abs);
    return { ok: true };
  }
  // ─────────────────────────────────────────────────────────

  // ───── Git status ────────────────────────────────────────────────────
  // The tree's badges come from Git.statusMap (main/git.js): files: rel (posix, lower-case) -> letter;
  // dirs: the same for folders, where I is an ignored folder and any other letter is inherited from
  // its children. Off in settings, or no repository: empty maps and a reason.
  async gitStatus(root) {
    const v = this.validateRoot(root);
    if (!v.ok) return v;
    if (!this.cfg().gitDecorations) return { ok: true, repo: null, files: {}, dirs: {}, reason: 'off' };
    return this.git.statusMap(v.path);
  }
  // ─────────────────────────────────────────────────────────

  // ───── Watching ────────────────────────────────────────────────────
  // One recursive watcher on the root. Changes are collected for 150 ms and sent as one 'changed'
  // event: the paths touched (parent folders are enough to re-list), a git flag when the repository's
  // index or refs moved, or all:true after a storm (an npm install, a build) so the page re-lists
  // every open folder instead.
  watch(root) {
    const v = this.validateRoot(root);
    if (!v.ok) return v;
    if (this.watcher && this.watchRoot && this.watchRoot.toLowerCase() === v.path.toLowerCase()) return { ok: true, path: v.path };
    this.unwatch();
    try {
      const w = fs.watch(v.path, { recursive: true, persistent: false }, (_ev, name) => this.onFs(v.path, name));
      w.on('error', (e) => {
        this.unwatch();
        this.emit('changed', { root: v.path, paths: [], git: false, all: false, lost: e.message });
      });
      this.watcher = w;
      this.watchRoot = v.path;
      return { ok: true, path: v.path };
    } catch (e) {
      return { ok: true, path: v.path, lost: e.message };
    }
  }

  onFs(root, name) {
    if (!name) { this.pendingAll = true; this.pendingGit = true; }
    else {
      const rel = String(name).split('\\').join('/');
      const m = /(?:^|\/)\.git(?:\/(.*))?$/.exec(rel);
      if (m) {
        const inside = m[1] || '';
        if (!inside || /^(index|HEAD|ORIG_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|packed-refs|refs\/|rebase-)/.test(inside)) this.pendingGit = true;
        else return; // objects, logs, hooks: nothing the tree shows
      } else if (this.pendingPaths.size >= 1000) { this.pendingAll = true; this.pendingPaths.clear(); }
      else if (!this.pendingAll) this.pendingPaths.add(path.join(root, name));
    }
    if (!this.pending) this.pending = setTimeout(() => this.flush(root), 150);
  }

  flush(root) {
    const ev = { root, paths: [...this.pendingPaths], git: this.pendingGit, all: this.pendingAll };
    this.pendingPaths.clear();
    this.pendingGit = false;
    this.pendingAll = false;
    this.pending = null;
    if (ev.paths.length || ev.git || ev.all) this.emit('changed', ev);
  }

  unwatch() {
    if (this.pending) { clearTimeout(this.pending); this.pending = null; }
    this.pendingPaths.clear();
    this.pendingGit = false;
    this.pendingAll = false;
    if (this.watcher) { try { this.watcher.close(); } catch { /* already closed */ } }
    this.watcher = null;
    this.watchRoot = null;
    return { ok: true };
  }
  // ─────────────────────────────────────────────────────────
}

module.exports = { Explorer };
