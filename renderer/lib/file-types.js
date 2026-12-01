// File types and sizes: one extension -> MIME type map, the image types shown as pictures, and one size
// format. Pure strings (no fs, no path module), so the same file serves the page (a classic <script> that
// sets window.FileTypes) and the tests (require, module.exports).
//
// The Rust claude module (dt-claude) keeps INLINE_IMAGE apart on purpose: it is the set the Claude API accepts inline, not a
// file-type rule.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.FileTypes = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ───── Types ────────────────────────────────────────────────────
  // Extension (no dot, lower case) -> MIME type. For a type with two extensions the first one listed is
  // the one extFor gives back (jpg before jpeg).
  const MIME = Object.freeze({
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
    ico: 'image/x-icon', svg: 'image/svg+xml', avif: 'image/avif',
    pdf: 'application/pdf',
    mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo', m4v: 'video/mp4',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac',
    txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv',
    zip: 'application/zip', apk: 'application/vnd.android.package-archive',
  });
  // The extensions shown as pictures: the GitHub diff (2-up), the Explorer and View file.
  const IMAGE_PREVIEW = Object.freeze(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif']);

  // The last extension of a name or path, lower case; '' when there is none ('a\.git' -> 'git', 'README' -> '').
  const extOf = (name) => {
    const s = String(name || '');
    const file = s.slice(Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/')) + 1);
    const i = file.lastIndexOf('.');
    return i >= 0 ? file.slice(i + 1).toLowerCase() : '';
  };
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  // The MIME type a name's extension names, or null.
  const mimeOf = (name) => { const e = extOf(name); return has(MIME, e) ? MIME[e] : null; };
  // The MIME type when the name is a picture we show, else null.
  const imageMime = (name) => { const e = extOf(name); return IMAGE_PREVIEW.includes(e) ? MIME[e] : null; };
  // The extension for a MIME type ('image/jpeg' -> 'jpg'), or null.
  const extFor = (mime) => Object.keys(MIME).find((e) => MIME[e] === mime) || null;
  // ─────────────────────────────────────────────────────────

  // ───── Sizes ────────────────────────────────────────────────────
  // 512 B, 1.5 KB, 2.0 KB, 3.0 MB. Nothing (null, undefined, 0) is '0 B'.
  const fmtBytes = (n) => (!(n >= 1024) ? `${n || 0} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
  // ─────────────────────────────────────────────────────────

  return { MIME, IMAGE_PREVIEW, extOf, mimeOf, imageMime, extFor, fmtBytes };
});
