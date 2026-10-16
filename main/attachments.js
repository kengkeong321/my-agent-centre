// Files pasted or dropped into the chat. A real file on disk is used where it is; data with no file
// behind it (a screenshot on the clipboard) is saved under <userData>/attachments/<date>/, and day
// folders older than KEEP_DAYS are removed on start. Messages carry images and PDFs inline and every
// file as a path (see Chats.content in claude.js).
const fs = require('fs');
const path = require('path');

const KEEP_DAYS = 14;
const MAX_BYTES = 200 * 1024 * 1024;
const IMAGE_VIEW_MAX = 25 * 1024 * 1024;
const TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml',
  pdf: 'application/pdf', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', wav: 'audio/wav', txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv',
  zip: 'application/zip', apk: 'application/vnd.android.package-archive',
};
const EXT_OF = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4', 'application/pdf': 'pdf' };

const typeOf = (p) => TYPES[path.extname(p).slice(1).toLowerCase()] || 'application/octet-stream';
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
    if (!safe || !path.extname(safe)) safe = `${safe || 'pasted'}.${EXT_OF[type] || 'bin'}`;
    const dir = path.join(this.root, day());
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}-${safe}`);
    fs.writeFileSync(file, buf);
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
