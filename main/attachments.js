// Files pasted or dropped into the chat. A real file on disk is used where it is; data with no file
// behind it (a screenshot on the clipboard) is saved under <userData>/attachments/<date>/, and day
// folders older than KEEP_DAYS are removed on start. Messages carry images and PDFs inline and every
// file as a path (see Chats.content in claude.js).
const fs = require('fs');
const path = require('path');
const FileTypes = require('../renderer/lib/file-types'); // the extension -> MIME map, shared with the page

const KEEP_DAYS = 14;
const MAX_BYTES = 200 * 1024 * 1024;
const IMAGE_VIEW_MAX = 25 * 1024 * 1024;
const typeOf = (p) => FileTypes.mimeOf(p) || 'application/octet-stream';
const day = (d = new Date()) => d.toISOString().slice(0, 10);

class Attachments {
  constructor(userDir) {
    this.root = path.join(userDir, 'attachments');
  }

  save({ name, type, bytes }) {
    const buf = Buffer.from(bytes || []);
    if (!buf.length) return { ok: false, error: 'The pasted item was empty.' };
    if (buf.length > MAX_BYTES) return { ok: false, error: 'That item is larger than 200 MB.' };
    let safe = String(name || '').replace(/[^\w.\- ]+/g, '_').trim().slice(0, 80);
    if (!safe || !path.extname(safe)) safe = `${safe || 'pasted'}.${FileTypes.extFor(type) || 'bin'}`;
    const dir = path.join(this.root, day());
    fs.mkdirSync(dir, { recursive: true });
    // HHMMSS-name; two pastes with one name in the same second get -2, -3… and never overwrite each other
    // (the 'wx' flag fails on an existing file, so two saves at once cannot both take one name).
    const stem = `${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}-${safe}`;
    const ext = path.extname(stem);
    let file = null;
    for (let n = 1; n < 1000 && !file; n++) {
      const f = path.join(dir, n === 1 ? stem : `${stem.slice(0, stem.length - ext.length)}-${n}${ext}`);
      try { fs.writeFileSync(f, buf, { flag: 'wx' }); file = f; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    if (!file) return { ok: false, error: 'Too many attachments with that name this second.' };
    return { ok: true, path: file, name: safe, type: type || typeOf(file), size: buf.length };
  }

  info(p) {
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) return { ok: false, error: 'That is a folder, not a file.' };
      return { ok: true, path: p, name: path.basename(p), type: typeOf(p), size: st.size };
    } catch {
      return { ok: false, error: 'That file no longer exists.' };
    }
  }

  // An image's bytes for the page's viewer (a sent message's chip). Images only, up to IMAGE_VIEW_MAX.
  image(p) {
    const i = this.info(p);
    if (!i.ok) return i;
    if (!/^image\//.test(i.type)) return { ok: false, error: 'That file is not an image.' };
    if (i.size > IMAGE_VIEW_MAX) return { ok: false, error: 'That image is larger than 25 MB.' };
    try {
      return { ok: true, path: i.path, name: i.name, type: i.type, bytes: fs.readFileSync(i.path) };
    } catch {
      return { ok: false, error: 'Could not read that image.' };
    }
  }

  prune() {
    const cutoff = day(new Date(Date.now() - KEEP_DAYS * 86400000));
    let dirs = [];
    try { dirs = fs.readdirSync(this.root); } catch { return; }
    for (const d of dirs) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < cutoff) {
        try { fs.rmSync(path.join(this.root, d), { recursive: true, force: true }); } catch { /* in use; next start */ }
      }
    }
  }
}

module.exports = { Attachments, typeOf };
