// Project folder choice: native dialog, path validation, and the quick list (config repos,
// folders that already have Claude transcripts, recently used).
const fs = require('fs');
const path = require('path');
const { dialog } = require('electron');
const { PROJECTS_ROOT, ignoreRegex } = require('./watcher');
const { cwdIn } = require('./record-facts');

// One spelling per folder: case and trailing slashes do not make a different folder on Windows.
const folderKey = (p) => (typeof p === 'string' ? p.trim().toLowerCase().replace(/[\\/]+$/, '') : '');

class Folders {
  constructor(userDir, getConfig) {
    this.recentPath = path.join(userDir, 'recent.json');
    this.hiddenPath = path.join(userDir, 'hidden-folders.json');
    this.getConfig = getConfig;
    this.cwdCache = new Map();
  }

  async pick(win, defaultPath) {
    const r = await dialog.showOpenDialog(win, {
      title: 'Choose a project folder to watch',
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory'],
    });
    if (r.canceled || !r.filePaths.length) return null;
    const v = this.validate(r.filePaths[0]);
    if (v.ok) this.unhide(v.path); // choosing a removed folder again brings it back to the list
    return v;
  }

  validate(p) {
    const raw = String(p || '').trim().replace(/^"(.*)"$/, '$1');
    if (!raw) return { ok: false, error: 'Enter a folder path.' };
    try {
      const full = fs.realpathSync.native(path.resolve(raw));
      if (!fs.statSync(full).isDirectory()) return { ok: false, error: 'That path is a file, not a folder.' };
      return { ok: true, path: full, name: path.basename(full) };
    } catch {
      return { ok: false, error: 'That folder does not exist.' };
    }
  }

  // Which of these paths are folders that exist now: one boolean per path, in order. Lets a list built
  // from session history (renderer) leave out folders that were deleted or moved.
  async exists(paths) {
    const list = Array.isArray(paths) ? paths : [];
    return Promise.all(list.map(async (p) => {
      if (typeof p !== 'string' || !p) return false;
      try { return (await fs.promises.stat(p)).isDirectory(); } catch { return false; }
    }));
  }

  recent() {
    try { return JSON.parse(fs.readFileSync(this.recentPath, 'utf8')).filter((x) => typeof x === 'string'); } catch { return []; }
  }

  // Folders the user removed from the quick list. Stored as keys (lower case, no trailing slash), so a
  // folder stays removed whichever list (recent, config, has sessions) would have offered it. Removing
  // never touches the config repos or the transcripts; choosing the folder again un-removes it.
  hidden() {
    try { return new Set(JSON.parse(fs.readFileSync(this.hiddenPath, 'utf8')).filter((x) => typeof x === 'string')); } catch { return new Set(); }
  }

  saveHidden(set) {
    fs.mkdirSync(path.dirname(this.hiddenPath), { recursive: true });
    fs.writeFileSync(this.hiddenPath, JSON.stringify([...set].sort(), null, 2));
  }

  hide(p) {
    const key = folderKey(p);
    if (!key) return { ok: false, error: 'No folder given.' };
    const set = this.hidden();
    set.add(key);
    try { this.saveHidden(set); } catch (e) { return { ok: false, error: `Could not save the folder list: ${e.message}` }; }
    return { ok: true };
  }

  unhide(p) {
    const key = folderKey(p);
    const set = this.hidden();
    if (!key || !set.delete(key)) return { ok: true };
    try { this.saveHidden(set); } catch (e) { return { ok: false, error: `Could not save the folder list: ${e.message}` }; }
    return { ok: true };
  }

  // A transcript folder name loses information (every ':' '\' '/' becomes '-'), so read the real
  // cwd out of the newest transcript instead of decoding the name.
  cwdOfProjectDir(dirName) {
    if (this.cwdCache.has(dirName)) return this.cwdCache.get(dirName);
    let cwd = null;
    try {
      const dir = path.join(PROJECTS_ROOT, dirName);
      const newest = fs.readdirSync(dir)
        .filter((n) => n.endsWith('.jsonl'))
        .map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs }))
        .sort((a, b) => b.t - a.t)[0];
      if (newest) {
        const fd = fs.openSync(path.join(dir, newest.n), 'r');
        const buf = Buffer.alloc(65536);
        const len = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        // The first cwd; strict: a value that does not decode leaves the folder unknown.
        cwd = cwdIn(buf.toString('utf8', 0, len), { strict: true });
      }
    } catch { /* unreadable project dir */ }
    this.cwdCache.set(dirName, cwd);
    return cwd;
  }

  known() {
    const seen = this.hidden(); // a removed folder counts as already listed, so no source adds it back
    const out = [];
    const add = (p, name, kind) => {
      if (!p) return;
      const key = folderKey(p);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ path: p, name: name || path.basename(p), kind, exists: fs.existsSync(p) });
    };
    for (const p of this.recent()) add(p, null, 'recent');
    for (const r of this.getConfig().repos || []) add(r.path, r.name, 'repo');
    const ignore = ignoreRegex(this.getConfig());
    try {
      for (const d of fs.readdirSync(PROJECTS_ROOT, { withFileTypes: true })) {
        if (d.isDirectory() && !(ignore && ignore.test(d.name))) add(this.cwdOfProjectDir(d.name), null, 'claude');
      }
    } catch { /* no projects yet */ }
    return out;
  }
}


module.exports = { Folders };
