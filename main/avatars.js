// Avatars: GitHub profile pictures for the GitHub tab, looked up by commit email the way GitHub Desktop
// does (no sign-in needed). The page's CSP allows only data: images, so pictures are fetched here and
// handed over as data: URLs. Pictures are cached on disk for a week; failures are remembered for an hour
// so an unknown email is not asked about on every redraw.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const FileTypes = require('../renderer/lib/file-types'); // the extension -> MIME map, shared with the page

const SIZE = 64;
const TIMEOUT_MS = 10 * 1000;
const PARALLEL = 4;
const MAX_BYTES = 512 * 1024;
const DISK_TTL = 7 * 24 * 60 * 60 * 1000;
const FAIL_TTL = 60 * 60 * 1000;
const MAX_PER_CALL = 200;
// The picture types kept on disk: ext -> MIME (MIME) and MIME -> ext (EXT), from the shared map.
const AVATAR_EXTS = ['png', 'jpg', 'gif', 'webp'];
const MIME = Object.fromEntries(AVATAR_EXTS.map((e) => [e, FileTypes.MIME[e]]));
const EXT = Object.fromEntries(AVATAR_EXTS.map((e) => [FileTypes.MIME[e], e]));

const norm = (e) => String(e || '').trim().toLowerCase();

// The GitHub login in a noreply address (12345+login@ or login@users.noreply.github.com), else null.
function loginOf(email) {
  const m = /^(?:(\d+)\+)?([a-z0-9](?:[a-z0-9-]{0,38}))@users\.noreply\.github\.com$/i.exec(norm(email));
  return m ? m[2] : null;
}

// The picture's URL for an email. Noreply addresses map straight to the account; any other address goes
// through GitHub's lookup by email, which answers the account's picture or a generated one.
function avatarUrl(email, size = SIZE) {
  const e = norm(email);
  if (!e || !e.includes('@')) return null;
  const s = Math.max(16, Math.min(460, Number(size) || SIZE));
  const m = /^(\d+)\+[^@]+@users\.noreply\.github\.com$/.exec(e);
  if (m) return `https://avatars.githubusercontent.com/u/${m[1]}?s=${s}&v=4`;
  const login = loginOf(e);
  if (login) return `https://github.com/${login}.png?size=${s}`;
  return `https://avatars.githubusercontent.com/u/e?email=${encodeURIComponent(e)}&s=${s}`;
}

class Avatars {
  // dir: the disk cache folder. fetch: Electron's net.fetch (system proxy); tests pass their own.
  constructor({ dir, fetch }) {
    this.dir = dir;
    this.fetch = fetch;
    this.mem = new Map(); // email -> data URL
    this.failed = new Map(); // email -> time it failed
    this.inflight = new Map(); // email -> promise
    this.queue = [];
    this.active = 0;
  }

  // { [email]: dataUrl | null } for up to 200 emails.
  async get(emails) {
    const list = [...new Set((Array.isArray(emails) ? emails : []).map(norm).filter((e) => e.includes('@')))].slice(0, MAX_PER_CALL);
    const out = {};
    await Promise.all(list.map(async (e) => { out[e] = await this.one(e); }));
    return out;
  }

  // The GitHub tab's request: { ok, map } where map is get(emails).
  async lookup(emails) {
    return { ok: true, map: await this.get(emails) };
  }

  one(email) {
    if (this.mem.has(email)) return Promise.resolve(this.mem.get(email));
    const f = this.failed.get(email);
    if (f && Date.now() - f < FAIL_TTL) return Promise.resolve(null);
    if (this.inflight.has(email)) return this.inflight.get(email);
    const p = this.load(email).then((v) => {
      this.inflight.delete(email);
      if (v) { this.mem.set(email, v); this.failed.delete(email); } else this.failed.set(email, Date.now());
      return v;
    }, () => { this.inflight.delete(email); this.failed.set(email, Date.now()); return null; });
    this.inflight.set(email, p);
    return p;
  }

  async load(email) {
    const base = path.join(this.dir, crypto.createHash('sha1').update(email).digest('hex'));
    for (const ext of Object.keys(MIME)) {
      try {
        const st = await fsp.stat(`${base}.${ext}`);
        if (Date.now() - st.mtimeMs < DISK_TTL) return `data:${MIME[ext]};base64,${(await fsp.readFile(`${base}.${ext}`)).toString('base64')}`;
      } catch { /* not cached */ }
    }
    const url = avatarUrl(email);
    if (!url) return null;
    const got = await this.limited(() => this.download(url));
    if (!got) return null;
    try {
      await fsp.mkdir(this.dir, { recursive: true });
      for (const ext of Object.keys(MIME)) await fsp.unlink(`${base}.${ext}`).catch(() => {});
      await fsp.writeFile(`${base}.${EXT[got.type]}`, got.buf);
    } catch { /* the cache is optional */ }
    return `data:${got.type};base64,${got.buf.toString('base64')}`;
  }

  // At most PARALLEL downloads at a time.
  limited(fn) {
    return new Promise((resolve) => {
      const run = async () => {
        this.active++;
        try { resolve(await fn()); } catch { resolve(null); } finally {
          this.active--;
          const next = this.queue.shift();
          if (next) next();
        }
      };
      if (this.active < PARALLEL) run(); else this.queue.push(run);
    });
  }

  async download(url) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const r = await this.fetch(url, { signal: ctl.signal, redirect: 'follow', headers: { Accept: 'image/*' } });
      if (!r.ok) return null;
      const type = String(r.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!EXT[type]) return null;
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length || buf.length > MAX_BYTES) return null;
      return { type, buf };
    } finally { clearTimeout(timer); }
  }
}

module.exports = { Avatars, avatarUrl, loginOf };
