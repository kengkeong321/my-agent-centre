// Chat media: the image, GIF, audio and video files a finished assistant reply names, so the chat can show
// them under the text. A local path (absolute, or relative to the chat's project) is served by the app's
// dtmedia scheme (src-tauri/crates/dt-fs/src/media.rs keeps the same extension list); an https link is
// loaded as is. Pure: text in, a list out, so the same file serves the page (a classic <script> that
// sets window.ChatMedia) and the tests (require). Needs lib/file-types.js loaded first (window.FileTypes).
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory(require('./file-types'));
  else root.ChatMedia = factory(root.FileTypes);
})(typeof self !== 'undefined' ? self : this, function (FileTypes) {
  'use strict';

  // ───── Rules ────────────────────────────────────────────────────
  // Extensions shown. WebView2 cannot play mkv or avi, and ico is not a chat picture.
  const EXTS = Object.freeze(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif',
    'mp4', 'webm', 'mov', 'm4v', 'mp3', 'wav', 'ogg', 'oga', 'm4a', 'flac']);
  const MAX = 6;
  const ORIGIN = 'http://dtmedia.localhost/';

  // 'image' | 'audio' | 'video' for a name whose extension is shown, else null.
  function kindOf(name) {
    const e = FileTypes.extOf(name);
    if (!EXTS.includes(e)) return null;
    const m = FileTypes.mimeOf(name) || '';
    const k = m.split('/')[0];
    return k === 'image' || k === 'audio' || k === 'video' ? k : null;
  }

  // '.' and '..' segments folded, '/' as '\'. 'C:\a\..\b.png' -> 'C:\b.png'.
  function normalize(p) {
    const parts = p.replace(/\//g, '\\').split('\\');
    const out = [];
    for (const s of parts) {
      if (s === '' && out.length) continue;
      if (s === '.') continue;
      if (s === '..') { if (out.length > 1) out.pop(); continue; }
      out.push(s);
    }
    return out.join('\\');
  }

  // Wrapping quotes and brackets, trailing sentence punctuation and a :line(:col) suffix go.
  function clean(raw) {
    let s = String(raw).trim();
    for (let i = 0; i < 3; i++) {
      s = s.replace(/^[<"'([{]+/, '').replace(/[>"')\]}]+$/, '').replace(/[.,:;!?]+$/, '');
    }
    return s.replace(/:\d+(:\d+)?$/, '');
  }

  // One candidate to { kind, src, name, path }, or null. path: the file on disk (null for a link).
  function classify(raw, cwd) {
    const s = clean(raw);
    if (!s || /\s{2,}|\n/.test(s)) return null;
    if (/^https:\/\//i.test(s)) {
      if (/\s/.test(s)) return null;
      const bare = s.replace(/[?#].*$/, '');
      const kind = kindOf(bare);
      if (!kind) return null;
      let name = bare.slice(bare.lastIndexOf('/') + 1);
      try { name = decodeURIComponent(name); } catch { /* keep it encoded */ }
      return { kind, src: s, name, path: null };
    }
    // Any other scheme (http:, file:, data:…) and UNC or device paths are never loaded.
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^[\\/]{2}/.test(s)) return null;
    if (/[<>"|?*]/.test(s)) return null;
    let abs;
    if (/^[a-z]:[\\/]/i.test(s)) abs = s;
    else if (/^[a-z]:/i.test(s) || /^[\\/]/.test(s)) return null;
    else if (cwd) abs = `${String(cwd).replace(/[\\/]+$/, '')}\\${s}`;
    else return null;
    abs = normalize(abs);
    const kind = kindOf(abs);
    const name = abs.slice(abs.lastIndexOf('\\') + 1);
    if (!kind || /^\./.test(name)) return null;
    return { kind, src: ORIGIN + encodeURIComponent(abs), name, path: abs };
  }

  // ───── Scan ────────────────────────────────────────────────────
  // The media a reply names, in order of first appearance, at most MAX. Fenced code is skipped. A path
  // with spaces counts only inside `backticks`, ![alt](…) or [text](…); elsewhere a path ends at whitespace.
  function mediaRefs(text, cwd) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const kept = [];
    let fenced = false;
    for (const l of lines) {
      if (/^\s*```/.test(l)) { fenced = !fenced; continue; }
      if (!fenced) kept.push(l);
    }
    let body = kept.join('\n');
    const found = [];
    // Whole-span candidates first; their text is blanked so the token scan does not split them.
    const blank = (m) => ' '.repeat(m.length);
    // ![alt](src) and [text](src): the target counts, the label does not.
    body = body.replace(/!?\[[^\]\n]*\]\(([^)\n]+)\)/g,(m, src, at) => { found.push({ at, raw: src }); return blank(m); });
    body = body.replace(/`([^`\n]+)`/g, (m, src, at) => { found.push({ at, raw: src }); return blank(m); });
    for (const m of body.matchAll(/[^\s`'"<>[\]|,;*]+/g)) found.push({ at: m.index, raw: m[0] });
    found.sort((a, b) => a.at - b.at);
    const out = [];
    const seen = new Set();
    for (const f of found) {
      const r = classify(f.raw, cwd);
      if (!r) continue;
      const key = r.path ? r.path.toLowerCase() : r.src;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
      if (out.length >= MAX) break;
    }
    return out;
  }
  // ─────────────────────────────────────────────────────────

  return { EXTS, MAX, ORIGIN, kindOf, classify, mediaRefs };
});
