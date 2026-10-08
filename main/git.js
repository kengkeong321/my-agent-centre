// Git: the backend of the GitHub tab (a GitHub Desktop-style view). Runs the system git for one
// repository at a time: status, diffs, commit, discard, branches, merge, fetch / pull / push, history,
// stash, undo and revert. Every method answers { ok, ... } or { ok: false, error } and never throws.
// The page's arguments reach the methods as they are (main/ipc.js), so an options object may be null
// and a list may be anything: each method defaults them itself.
// Writes to one repository run one after another (a queue per repository), so two quick clicks never
// collide on .git/index.lock.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const LOCAL_MS = 60 * 1000;
const NET_MS = 10 * 60 * 1000;
const STATUS_MS = 15 * 1000; // the Explorer's badges: a refresh comes along soon anyway
const MAX_OUT = 64 * 1024 * 1024;
const MAX_DIFF = 2 * 1024 * 1024;
const US = '\x1f';
const RS = '\x1e';
const posix = (p) => String(p).split(path.sep).join('/');

// ───── Parsers ────────────────────────────────────────────────────
// One letter per file, as GitHub Desktop shows it: A new, M modified, D deleted, R renamed, C conflict
// (and I for an ignored entry, which only statusMap asks for).
function letterOf(x, y, kind) {
  if (kind === 'u') return 'C';
  if (kind === '?') return 'A';
  if (kind === '!') return 'I';
  if (x === 'R' || y === 'R' || kind === '2') return 'R';
  if (x === 'A') return 'A';
  if (x === 'D' || y === 'D') return 'D';
  return 'M';
}

// `git status --porcelain=v2 --branch --show-stash -z` → branch headers and one entry per file.
function parseStatusV2(out) {
  const r = { oid: null, branch: null, detached: false, upstream: null, ahead: 0, behind: 0, stash: 0, files: [] };
  const recs = String(out || '').split('\0');
  for (let i = 0; i < recs.length; i++) {
    const line = recs[i];
    if (!line) continue;
    if (line.startsWith('# ')) {
      const sp = line.indexOf(' ', 2);
      const key = sp < 0 ? line.slice(2) : line.slice(2, sp);
      const val = sp < 0 ? '' : line.slice(sp + 1);
      if (key === 'branch.oid') r.oid = val === '(initial)' ? null : val;
      else if (key === 'branch.head') { if (val === '(detached)') r.detached = true; else r.branch = val; }
      else if (key === 'branch.upstream') r.upstream = val;
      else if (key === 'branch.ab') { const m = /\+(\d+) -(\d+)/.exec(val); if (m) { r.ahead = Number(m[1]); r.behind = Number(m[2]); } }
      else if (key === 'stash') r.stash = Number(val) || 0;
      continue;
    }
    const kind = line[0];
    const parts = line.split(' ');
    let xy = '..';
    let p = null;
    let oldPath = null;
    if (kind === '1') { xy = parts[1]; p = parts.slice(8).join(' '); }
    else if (kind === '2') { xy = parts[1]; p = parts.slice(9).join(' '); oldPath = recs[++i] || null; }
    else if (kind === 'u') { xy = parts[1]; p = parts.slice(10).join(' '); }
    else if (kind === '?') { xy = '??'; p = line.slice(2); }
    else if (kind === '!') { xy = '!!'; p = line.slice(2); } // only with --ignored (the Explorer's statusMap)
    else continue;
    const x = xy[0];
    const y = xy[1];
    r.files.push({
      path: p, oldPath, x, y,
      status: letterOf(x, y, kind),
      untracked: kind === '?',
      ignored: kind === '!',
      conflicted: kind === 'u',
      staged: kind !== '?' && kind !== 'u' && kind !== '!' && x !== '.',
      unstaged: kind === '?' || kind === 'u' || (kind !== '!' && y !== '.'),
    });
  }
  return r;
}

// The Explorer tree's letter for one status entry, as VS Code shows it: U untracked, A added, M modified,
// D deleted, R renamed, C conflict, I ignored; null when there is nothing to show (a copy). xy is the
// entry's two status letters ('??' untracked, '!!' ignored). A folder carries the strongest letter
// among its children, by BADGE_RANK.
const BADGE_RANK = { C: 6, D: 5, M: 4, R: 4, A: 3, U: 2 };
function badgeOf(xy) {
  if (xy === '!!') return 'I';
  if (xy === '??') return 'U';
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'C';
  if (xy[0] === 'R' || xy[1] === 'R') return 'R';
  if (xy[0] === 'D' || xy[1] === 'D') return 'D';
  if (xy[0] === 'A') return 'A';
  if (/[MT]/.test(xy)) return 'M';
  return null;
}

// The log format below: fields split by US, commits by RS.
const LOG_FORMAT = ['%H', '%h', '%P', '%an', '%ae', '%at', '%D', '%s', '%b'].join('%x1f') + '%x1e';
function parseLog(out) {
  const commits = [];
  for (const rec of String(out || '').split(RS)) {
    const t = rec.replace(/^\s+/, '');
    if (!t) continue;
    const f = t.split(US);
    if (f.length < 9) continue;
    commits.push({
      sha: f[0], short: f[1], parents: f[2] ? f[2].split(' ') : [], author: f[3], email: f[4],
      date: Number(f[5]) * 1000, refs: f[6] ? f[6].split(', ').filter(Boolean) : [], summary: f[7], body: f[8].replace(/\s+$/, ''),
    });
  }
  return commits;
}

// `--name-status -z` output → [{ status, path, oldPath }]. Renames and copies carry two paths.
function parseNameStatus(out) {
  const recs = String(out || '').split('\0');
  const files = [];
  for (let i = 0; i < recs.length; i++) {
    const s = recs[i];
    if (!s) continue;
    const code = s[0];
    if (code === 'R' || code === 'C') { files.push({ status: 'R', oldPath: recs[i + 1], path: recs[i + 2] }); i += 2; }
    else { files.push({ status: code === 'A' ? 'A' : code === 'D' ? 'D' : code === 'U' ? 'C' : 'M', oldPath: null, path: recs[i + 1] }); i += 1; }
  }
  return files.filter((f) => f.path);
}

// A remote URL as a web page: git@github.com:o/r.git, ssh://git@host/o/r, https://user@host/o/r.git
// all become https://host/o/r. null when the URL is not a host/owner/repo shape (a local path).
function webUrl(url) {
  const u = String(url || '').trim();
  let host = null;
  let rest = null;
  let m = /^[\w.-]+@([\w.-]+):(?!\/)(.+)$/.exec(u); // scp-like
  if (m) { host = m[1]; rest = m[2]; }
  else if ((m = /^(?:ssh|git|https?):\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/(.+)$/i.exec(u))) { host = m[1]; rest = m[2]; }
  if (!host || !rest) return null;
  rest = rest.replace(/\.git\/?$/, '').replace(/\/+$/, '');
  if (!/^[^/]+\/[^/]+/.test(rest)) return null;
  return `https://${host}/${rest}`;
}

// git's own message, without hints and blank lines: the first few lines are what the user needs.
function errText(r, fallback) {
  if (r.spawnError) return r.spawnError.code === 'ENOENT' ? 'git is not installed or not on PATH.' : r.spawnError.message;
  if (r.timedOut) return 'git took too long and was stopped.';
  if (r.canceled) return 'Canceled.';
  const lines = `${r.stderr}\n${r.code ? r.stdout : ''}`.split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l && !/^hint:/i.test(l) && !/^(remote: )?(Counting|Compressing|Writing|Receiving|Resolving|Enumerating|Total) /.test(l));
  return lines.slice(0, 6).join('\n') || fallback || `git exited with code ${r.code}.`;
}
// ─────────────────────────────────────────────────────────

// ───── Git ────────────────────────────────────────────────────
class Git {
  // trash: moves a file to the Recycle Bin (Electron's shell.trashItem); tests pass their own.
  constructor(opts = {}) {
    this.trash = opts.trash || ((p) => require('electron').shell.trashItem(p));
    this.queues = new Map(); // repo key -> tail promise
    this.running = new Map(); // repo key -> network child process
  }

  // Runs git and collects its output. o: { input, timeout, onProgress, key (for Cancel), literal }.
  run(cwd, args, o = {}) {
    return new Promise((resolve) => {
      const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...(o.env || {}) };
      const full = ['-c', 'core.quotepath=false', '-c', 'color.ui=false', ...(o.literal ? ['--literal-pathspecs'] : []), ...args];
      const out = [];
      let size = 0;
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let tooBig = false;
      let spawnError = null;
      let child;
      const finish = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (o.key && this.running.get(o.key) === child) this.running.delete(o.key);
        const buf = Buffer.concat(out);
        resolve({ code: spawnError ? -1 : code, buf, stdout: buf.toString('utf8'), stderr, timedOut, tooBig, spawnError, canceled: !!(child && child._canceled) });
      };
      try {
        child = spawn('git', full, { cwd, env, windowsHide: true });
      } catch (e) { spawnError = e; finish(-1); return; }
      if (o.key) this.running.set(o.key, child);
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, o.timeout || LOCAL_MS);
      child.on('error', (e) => { spawnError = e; finish(-1); });
      child.stdout.on('data', (c) => { size += c.length; if (size > MAX_OUT) { tooBig = true; child.kill(); } else out.push(c); });
      child.stderr.on('data', (c) => {
        const s = c.toString('utf8');
        stderr += s;
        if (stderr.length > 256 * 1024) stderr = stderr.slice(-128 * 1024);
        if (o.onProgress) for (const l of s.split(/[\r\n]+/)) if (l.trim()) o.onProgress(l.trim());
      });
      child.stdin.on('error', () => { /* git closed stdin early */ });
      if (o.input != null) child.stdin.end(o.input); else child.stdin.end();
      child.on('close', (code) => finish(code));
    });
  }

  // Serialises writes per repository.
  queue(repo, fn) {
    const k = repo.toLowerCase();
    const prev = this.queues.get(k) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.queues.set(k, tail);
    tail.then(() => { if (this.queues.get(k) === tail) this.queues.delete(k); });
    return next;
  }

  // The repository's top-level folder for any folder inside it.
  async top(p) {
    const raw = String(p || '').trim();
    if (!raw) return { ok: false, error: 'No repository selected.' };
    let dir;
    try {
      dir = fs.realpathSync.native(path.resolve(raw));
      if (!fs.statSync(dir).isDirectory()) return { ok: false, error: 'That path is not a folder.' };
    } catch { return { ok: false, error: 'That folder does not exist.' }; }
    const r = await this.run(dir, ['rev-parse', '--show-toplevel']);
    if (r.code !== 0) return { ok: false, error: r.spawnError ? errText(r) : 'This folder is not a git repository.', notRepo: !r.spawnError };
    return { ok: true, repo: path.resolve(r.stdout.trim()) };
  }

  // Resolves the repository, then runs fn(top) — inside the write queue when write is true.
  async with(repo, fn, write) {
    try {
      const t = await this.top(repo);
      if (!t.ok) return t;
      return await (write ? this.queue(t.repo, () => fn(t.repo)) : fn(t.repo));
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // A path from the page, relative to the repository (posix). Refuses anything outside it.
  rel(repo, p) {
    const abs = path.resolve(repo, String(p || ''));
    const r = path.relative(repo, abs);
    if (!r || r.startsWith('..') || path.isAbsolute(r)) throw new Error(`Path is outside the repository: ${p}`);
    return posix(r);
  }

  async checkRef(repo, name) {
    const n = String(name || '').trim();
    if (!n) return { ok: false, error: 'Enter a branch name.' };
    const r = await this.run(repo, ['check-ref-format', '--branch', n]);
    return r.code === 0 ? { ok: true, name: r.stdout.trim() } : { ok: false, error: `"${n}" is not a valid branch name.` };
  }

  async gitDir(repo) {
    const r = await this.run(repo, ['rev-parse', '--absolute-git-dir']);
    return r.code === 0 ? path.resolve(r.stdout.trim()) : path.join(repo, '.git');
  }

  // ── Read
  // Everything the toolbar and the Changes list need in one call.
  info(repo) {
    return this.with(repo, async (top) => {
      const [st, gd, remotes, pullRebase, userName, userEmail] = await Promise.all([
        this.run(top, ['status', '--porcelain=v2', '--branch', '--show-stash', '-z', '--untracked-files=all', '--find-renames']),
        this.gitDir(top),
        this.run(top, ['remote', '-v']),
        this.run(top, ['config', '--get', 'pull.rebase']),
        this.run(top, ['config', '--get', 'user.name']),
        this.run(top, ['config', '--get', 'user.email']),
      ]);
      if (st.code !== 0) return { ok: false, error: errText(st) };
      const s = parseStatusV2(st.stdout);
      const has = (f) => fs.existsSync(path.join(gd, f));
      const state = has('rebase-merge') || has('rebase-apply') ? 'rebase' : has('MERGE_HEAD') ? 'merge' : has('CHERRY_PICK_HEAD') ? 'cherry-pick' : has('REVERT_HEAD') ? 'revert' : null;
      let mergeMsg = null;
      if (state) { try { mergeMsg = fs.readFileSync(path.join(gd, 'MERGE_MSG'), 'utf8').replace(/^#.*$/gm, '').trim(); } catch { /* none */ } }
      let lastFetched = null;
      try { lastFetched = fs.statSync(path.join(gd, 'FETCH_HEAD')).mtimeMs; } catch { /* never fetched */ }
      const rm = new Map();
      for (const l of remotes.stdout.split(/\r?\n/)) { const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(l.trim()); if (m) rm.set(m[1], m[2]); }
      const list = [...rm].map(([name, url]) => ({ name, url, web: webUrl(url) }));
      const origin = list.find((x) => x.name === 'origin') || list[0] || null;
      return {
        ok: true, repo: top, name: path.basename(top), ...s, state, mergeMsg, lastFetched,
        conflicted: s.files.filter((f) => f.conflicted).length,
        remotes: list, remote: origin ? origin.name : null, webUrl: origin ? origin.web : null,
        pullRebase: pullRebase.stdout.trim() || null,
        userName: userName.stdout.trim() || null, userEmail: userEmail.stdout.trim() || null, // who commits here
      };
    });
  }

  // The Explorer tree's badges for the folder dir (a repository's top level or any folder inside it).
  // → { ok, repo, files, dirs }: files maps a path under dir (posix, lower-case) to its letter (badgeOf);
  // dirs the same for folders, where I is an ignored folder and any other letter is the strongest among
  // its children. Entries elsewhere in the repository are left out. Not a repository, or no git:
  // { ok: true, repo: null, files: {}, dirs: {}, reason }. Read-only and outside the write queue;
  // GIT_OPTIONAL_LOCKS=0 (run) keeps status from rewriting .git/index, which the Explorer's watcher
  // would otherwise see as a change and ask for another status: a loop.
  async statusMap(dir) {
    const none = (reason) => ({ ok: true, repo: null, files: {}, dirs: {}, reason });
    try {
      const base = path.resolve(String(dir || ''));
      const t = await this.top(base);
      if (!t.ok) return none(t.notRepo === false && /not installed/.test(t.error) ? 'git is not installed' : 'not a git repository');
      const repo = t.repo;
      const st = await this.run(repo, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignored=matching'], { timeout: STATUS_MS });
      if (st.code !== 0) return { ...none(st.stderr.trim() || errText(st)), repo };
      const files = {};
      const dirs = {};
      for (const f of parseStatusV2(st.stdout).files) {
        const code = badgeOf(f.x + f.y);
        if (!code) continue;
        const rel = posix(path.relative(base, path.resolve(repo, f.path))).toLowerCase();
        if (rel.startsWith('../') || rel === '..' || path.isAbsolute(rel)) continue; // elsewhere in the repo
        const isDir = f.path.endsWith('/');
        const key = isDir ? rel.replace(/\/$/, '') : rel;
        if (isDir) dirs[key] = code; else files[key] = code;
        if (code === 'I') continue; // ignored entries do not colour their folders
        const parts = key.split('/');
        for (let n = parts.length - 1; n > 0; n--) {
          const anc = parts.slice(0, n).join('/');
          const cur = dirs[anc];
          if (!cur || cur === 'I' || (BADGE_RANK[code] || 0) > (BADGE_RANK[cur] || 0)) dirs[anc] = code;
        }
      }
      return { ok: true, repo, files, dirs };
    } catch (e) { return none(e.message); }
  }

  // Commits to pull / push for many repositories, from the last fetch (no network), for the repository menu.
  // → { ok, map: { [path]: { behind, ahead } } }; a path with no upstream or no repository is left out.
  async aheadBehind(paths) {
    const map = {};
    await Promise.all((Array.isArray(paths) ? paths : []).filter(Boolean).map(async (p) => {
      try {
        if (!fs.statSync(p).isDirectory()) return;
        const r = await this.run(p, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD']);
        const m = r.code === 0 && /^(\d+)\s+(\d+)/.exec(r.stdout.trim());
        if (m) map[p] = { behind: Number(m[1]), ahead: Number(m[2]) };
      } catch { /* missing folder */ }
    }));
    return { ok: true, map };
  }

  // A blob at rev:path as text, or null when it is not there.
  async blob(repo, spec) {
    const r = await this.run(repo, ['cat-file', 'blob', spec]);
    return r.code === 0 ? r.buf : null;
  }

  // Both sides of one file's change, for Monaco's diff editor.
  // mode 'work': HEAD (or the old path of a rename) against the working file.
  // mode 'commit': the commit's first parent against the commit. mode 'stash': the stash's base
  // against the stash (untracked files live in the stash's third parent).
  diff(repo, opts) {
    const req = opts || {};
    return this.with(repo, async (top) => {
      const p = this.rel(top, req.path);
      const old = req.oldPath ? this.rel(top, req.oldPath) : p;
      const status = req.status || 'M';
      let a = null;
      let b = null;
      if (req.mode === 'commit' || req.mode === 'stash') {
        const rev = String(req.sha || '');
        if (!/^[0-9a-f]{4,64}$/i.test(rev) && !/^stash@\{\d+\}$/.test(rev)) return { ok: false, error: 'Unknown commit.' };
        if (status !== 'A') a = await this.blob(top, `${rev}^:${old}`);
        if (status !== 'D') {
          b = await this.blob(top, `${rev}:${p}`);
          if (b == null && req.mode === 'stash') b = await this.blob(top, `${rev}^3:${p}`);
        }
      } else {
        if (!req.untracked && status !== 'A') a = await this.blob(top, `HEAD:${old}`);
        if (status !== 'D') {
          try {
            const abs = path.join(top, p);
            const st = await fsp.stat(abs);
            if (st.size > MAX_DIFF) return { ok: true, tooLarge: true };
            b = await fsp.readFile(abs);
          } catch { b = null; }
        }
      }
      const big = (x) => x && x.length > MAX_DIFF;
      if (big(a) || big(b)) return { ok: true, tooLarge: true };
      const bin = (x) => !!x && x.subarray(0, 8000).includes(0);
      if (bin(a) || bin(b)) return { ok: true, binary: true };
      return { ok: true, original: a ? a.toString('utf8') : '', modified: b ? b.toString('utf8') : '' };
    });
  }

  // History: newest first, `limit` at a time. unpushed: the shas not on the upstream (or on no remote).
  log(repo, opts) {
    const { skip = 0, limit = 100 } = opts || {};
    return this.with(repo, async (top) => {
      const head = await this.run(top, ['rev-parse', '--verify', '-q', 'HEAD']);
      if (head.code !== 0) return { ok: true, commits: [], unpushed: [], more: false };
      const n = Math.max(1, Math.min(500, Number(limit) || 100));
      const r = await this.run(top, ['log', `--format=${LOG_FORMAT}`, `--skip=${Math.max(0, Number(skip) || 0)}`, `--max-count=${n + 1}`, 'HEAD']);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const commits = parseLog(r.stdout);
      const more = commits.length > n;
      let unpushed = [];
      if (!skip) {
        const up = await this.run(top, ['rev-parse', '--verify', '-q', '@{u}']);
        const u = up.code === 0
          ? await this.run(top, ['rev-list', '--max-count=1000', '@{u}..HEAD'])
          : await this.run(top, ['rev-list', '--max-count=1000', 'HEAD', '--not', '--remotes']);
        if (u.code === 0) unpushed = u.stdout.split(/\s+/).filter(Boolean);
      }
      return { ok: true, commits: commits.slice(0, n), unpushed, more };
    });
  }

  // The files one commit changed (against its first parent) and its full message.
  commitFiles(repo, sha) {
    return this.with(repo, async (top) => {
      if (!/^[0-9a-f]{4,64}$/i.test(String(sha))) return { ok: false, error: 'Unknown commit.' };
      const par = await this.run(top, ['rev-list', '--parents', '-n', '1', sha]);
      if (par.code !== 0) return { ok: false, error: errText(par) };
      const parents = par.stdout.trim().split(/\s+/).slice(1);
      const r = parents.length
        ? await this.run(top, ['diff', '--name-status', '-z', '-M', `${sha}^`, sha])
        : await this.run(top, ['diff-tree', '--root', '-r', '-z', '-M', '--name-status', '--no-commit-id', sha]);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const body = await this.run(top, ['log', '-1', '--format=%B', sha]);
      return { ok: true, files: parseNameStatus(r.stdout), message: body.stdout.replace(/\s+$/, ''), parents };
    });
  }

  // Local branches (with upstream and ahead/behind), remote branches, and the recently checked-out ones.
  branches(repo) {
    return this.with(repo, async (top) => {
      const fmt = ['%(refname)', '%(refname:short)', '%(upstream:short)', '%(upstream:track)', '%(committerdate:unix)', '%(HEAD)', '%(objectname)'].join('%1f') + '%1e';
      const [r, rl] = await Promise.all([
        this.run(top, ['for-each-ref', `--format=${fmt}`, '--sort=-committerdate', 'refs/heads', 'refs/remotes']),
        this.run(top, ['log', '-g', '--format=%gs', '-n', '300', 'HEAD']),
      ]);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const local = [];
      const remote = [];
      for (const rec of r.stdout.split(RS)) {
        const f = rec.replace(/^\s+/, '').split(US);
        if (f.length < 7) continue;
        const [ref, short, upstream, track, date, head, sha] = f;
        if (ref.startsWith('refs/heads/')) {
          const a = /ahead (\d+)/.exec(track);
          const b = /behind (\d+)/.exec(track);
          local.push({ name: short, upstream: upstream || null, gone: /gone/.test(track), ahead: a ? Number(a[1]) : 0, behind: b ? Number(b[1]) : 0, date: Number(date) * 1000, current: head === '*', sha });
        } else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) {
          const rest = ref.slice('refs/remotes/'.length);
          const i = rest.indexOf('/');
          if (i < 0) continue;
          remote.push({ name: rest, remote: rest.slice(0, i), branch: rest.slice(i + 1), date: Number(date) * 1000, sha });
        }
      }
      const recent = [];
      const names = new Set(local.map((b) => b.name));
      for (const l of rl.stdout.split(/\r?\n/)) {
        const m = /^checkout: moving from .+ to (.+)$/.exec(l.trim());
        if (m && names.has(m[1]) && !recent.includes(m[1])) recent.push(m[1]);
        if (recent.length >= 5) break;
      }
      return { ok: true, local, remote, recent };
    });
  }

  stashList(repo) {
    return this.with(repo, async (top) => {
      const r = await this.run(top, ['stash', 'list', `--format=%gd${US}%s${US}%ct${RS}`]);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const list = r.stdout.split(RS).map((x) => x.replace(/^\s+/, '').split(US)).filter((f) => f.length >= 3)
        .map(([ref, message, ct]) => ({ ref, message, date: Number(ct) * 1000 }));
      return { ok: true, list };
    });
  }

  stashFiles(repo, ref = 'stash@{0}') {
    return this.with(repo, async (top) => {
      if (!/^stash@\{\d+\}$/.test(ref)) return { ok: false, error: 'Unknown stash.' };
      const r = await this.run(top, ['stash', 'show', '--name-status', '-z', '-M', '--include-untracked', ref]);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      return { ok: true, files: parseNameStatus(r.stdout) };
    });
  }

  // ── Changes
  // Commits exactly the given files (GitHub Desktop's ticked files), with their working-tree content.
  // Staged changes in other files stay staged. With no files and amend, only the message changes.
  // During a merge every file goes in (git refuses a partial commit then).
  commit(repo, opts) {
    const req = opts || {};
    return this.with(repo, async (top) => {
      const summary = String(req.summary || '').trim();
      if (!summary) return { ok: false, error: 'Enter a summary.' };
      const desc = String(req.description || '').replace(/\s+$/, '');
      const message = desc ? `${summary}\n\n${desc}\n` : `${summary}\n`;
      const paths = [...new Set((req.paths || []).map((p) => this.rel(top, p)))];
      const gd = await this.gitDir(top);
      const merging = fs.existsSync(path.join(gd, 'MERGE_HEAD'));
      // A merge commit may have nothing left to change (the conflicts were resolved to one side).
      if (!paths.length && !req.amend && !merging) return { ok: false, error: 'Select at least one file to commit.' };
      const msgFile = path.join(os.tmpdir(), `cas-commit-${process.pid}-${Date.now()}.txt`);
      await fsp.writeFile(msgFile, message, 'utf8');
      try {
        // Files on disk are added; missing ones are deletions (git add fails on a path that is in
        // neither the working tree nor the index, e.g. after git rm).
        const onDisk = paths.filter((p) => fs.existsSync(path.join(top, p)));
        const gone = paths.filter((p) => !onDisk.includes(p));
        if (onDisk.length) {
          const add = await this.run(top, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: onDisk.join('\0'), literal: true });
          if (add.code !== 0) return { ok: false, error: errText(add) };
        }
        if (gone.length) {
          const rm = await this.run(top, ['rm', '--cached', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: gone.join('\0'), literal: true });
          if (rm.code !== 0) return { ok: false, error: errText(rm) };
        }
        const args = ['commit', '-F', msgFile, '--cleanup=whitespace'];
        if (req.amend) args.push('--amend');
        let input = null;
        if (!merging) {
          args.push('--only');
          if (paths.length) { args.push('--pathspec-from-file=-', '--pathspec-file-nul'); input = paths.join('\0'); }
        }
        const r = await this.run(top, args, { input, literal: true, timeout: NET_MS }); // hooks can be slow
        if (r.code !== 0) return { ok: false, error: errText(r, 'Commit failed.') };
        const sha = await this.run(top, ['rev-parse', 'HEAD']);
        return { ok: true, sha: sha.stdout.trim() };
      } finally { fsp.unlink(msgFile).catch(() => {}); }
    }, true);
  }

  // Throws away changes. Files in HEAD go back to HEAD; new files go to the Recycle Bin.
  // files: [{ path, oldPath, status, untracked }].
  discard(repo, list) {
    const files = Array.isArray(list) ? list : [];
    return this.with(repo, async (top) => {
      const head = await this.run(top, ['rev-parse', '--verify', '-q', 'HEAD']);
      const born = head.code === 0;
      const restore = [];
      const fresh = [];
      for (const f of files) {
        const p = this.rel(top, f.path);
        if (!born || f.untracked || f.status === 'A') fresh.push(p);
        else if (f.status === 'R') { fresh.push(p); if (f.oldPath) restore.push(this.rel(top, f.oldPath)); }
        else restore.push(p);
      }
      if (restore.length) {
        const r = await this.run(top, ['restore', '--source=HEAD', '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: restore.join('\0'), literal: true });
        if (r.code !== 0) return { ok: false, error: errText(r) };
      }
      if (fresh.length) {
        await this.run(top, ['rm', '--cached', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: fresh.join('\0'), literal: true });
        for (const p of fresh) {
          const abs = path.join(top, p);
          if (fs.existsSync(abs)) await this.trash(abs);
        }
      }
      return { ok: true };
    }, true);
  }

  // Adds a line to the repository's .gitignore.
  ignore(repo, pattern) {
    return this.with(repo, async (top) => {
      const line = String(pattern || '').trim();
      if (!line || /[\r\n]/.test(line)) return { ok: false, error: 'Nothing to ignore.' };
      const file = path.join(top, '.gitignore');
      let cur = '';
      try { cur = await fsp.readFile(file, 'utf8'); } catch { /* new file */ }
      if (cur.split(/\r?\n/).includes(line)) return { ok: true };
      const nl = cur.includes('\r\n') ? '\r\n' : '\n';
      await fsp.writeFile(file, `${cur}${cur && !cur.endsWith('\n') ? nl : ''}${line}${nl}`, 'utf8');
      return { ok: true };
    }, true);
  }

  // Marks a conflicted file resolved (stages it as it is now).
  markResolved(repo, list) {
    const paths = Array.isArray(list) ? list : [];
    return this.with(repo, async (top) => {
      const ps = paths.map((p) => this.rel(top, p));
      const r = await this.run(top, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: ps.join('\0'), literal: true });
      return r.code === 0 ? { ok: true } : { ok: false, error: errText(r) };
    }, true);
  }

  // Abandons a merge, rebase, cherry-pick or revert in progress.
  abort(repo) {
    return this.with(repo, async (top) => {
      const gd = await this.gitDir(top);
      const has = (f) => fs.existsSync(path.join(gd, f));
      const cmd = has('rebase-merge') || has('rebase-apply') ? 'rebase' : has('MERGE_HEAD') ? 'merge' : has('CHERRY_PICK_HEAD') ? 'cherry-pick' : has('REVERT_HEAD') ? 'revert' : null;
      if (!cmd) return { ok: true };
      const r = await this.run(top, [cmd, '--abort']);
      return r.code === 0 ? { ok: true } : { ok: false, error: errText(r) };
    }, true);
  }

  // ── Branches
  // Switches branch. A remote branch with no local one gets a local tracking branch.
  // dirty: true when local changes would be overwritten (the page offers to stash them first).
  checkout(repo, name, opts) {
    const { remote = false } = opts || {};
    return this.with(repo, async (top) => {
      const n = String(name || '').trim();
      if (!n || n.startsWith('-')) return { ok: false, error: 'Unknown branch.' };
      const r = remote
        ? await this.run(top, ['switch', '--track', `${n}`])
        : await this.run(top, ['switch', n]);
      if (r.code === 0) return { ok: true };
      const error = errText(r);
      if (remote && /already exists/.test(error)) {
        const local = n.slice(n.indexOf('/') + 1);
        const r2 = await this.run(top, ['switch', local]);
        if (r2.code === 0) return { ok: true };
        return { ok: false, error: errText(r2), dirty: /would be overwritten/.test(r2.stderr) };
      }
      return { ok: false, error, dirty: /would be overwritten|commit your changes or stash/i.test(r.stderr) };
    }, true);
  }

  createBranch(repo, name, opts) {
    const { from = null, checkout = true } = opts || {};
    return this.with(repo, async (top) => {
      const c = await this.checkRef(top, name);
      if (!c.ok) return c;
      const start = from ? String(from) : null;
      if (start && (start.startsWith('-') || /\s/.test(start))) return { ok: false, error: 'Unknown start point.' };
      const args = checkout ? ['switch', '-c', c.name] : ['branch', c.name];
      if (start) args.push(start);
      const r = await this.run(top, args);
      return r.code === 0 ? { ok: true, name: c.name } : { ok: false, error: errText(r) };
    }, true);
  }

  renameBranch(repo, from, to) {
    return this.with(repo, async (top) => {
      const c = await this.checkRef(top, to);
      if (!c.ok) return c;
      if (!from || String(from).startsWith('-')) return { ok: false, error: 'Unknown branch.' };
      const r = await this.run(top, ['branch', '-m', String(from), c.name]);
      return r.code === 0 ? { ok: true, name: c.name } : { ok: false, error: errText(r) };
    }, true);
  }

  // unmerged: true when git refused because the branch is not merged (the page asks again to force).
  deleteBranch(repo, name, opts) {
    const { force = false } = opts || {};
    return this.with(repo, async (top) => {
      const n = String(name || '');
      if (!n || n.startsWith('-')) return { ok: false, error: 'Unknown branch.' };
      const r = await this.run(top, ['branch', force ? '-D' : '-d', n]);
      if (r.code === 0) return { ok: true };
      return { ok: false, error: errText(r), unmerged: /not fully merged/.test(r.stderr) };
    }, true);
  }

  // Merges a branch into the current one. conflict: true when it stopped on conflicts.
  merge(repo, name) {
    return this.with(repo, async (top) => {
      const n = String(name || '');
      if (!n || n.startsWith('-')) return { ok: false, error: 'Unknown branch.' };
      const r = await this.run(top, ['merge', '--no-edit', n]);
      if (r.code === 0) return { ok: true, upToDate: /Already up to date/i.test(r.stdout) };
      return { ok: false, error: errText(r), conflict: /CONFLICT/.test(r.stdout) };
    }, true);
  }

  // ── Remote
  async remoteOf(top) {
    const r = await this.run(top, ['remote']);
    const list = r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    return list.includes('origin') ? 'origin' : list[0] || null;
  }

  fetch(repo, { onProgress } = {}) {
    return this.with(repo, async (top) => {
      if (!(await this.remoteOf(top))) return { ok: false, error: 'This repository has no remote.' };
      const r = await this.run(top, ['fetch', '--all', '--prune', '--progress'], { timeout: NET_MS, onProgress, key: top.toLowerCase() });
      return r.code === 0 ? { ok: true } : { ok: false, error: errText(r) };
    }, true);
  }

  // Fetches every repository in paths, four at a time, for "Fetch origin" fetching all known repositories.
  // exclude: the repository the page fetches itself. Folders that are gone, are not repositories or have
  // no remote are skipped. → { ok, fetched: [repo], failed: [{ repo, error }], canceled }
  async fetchMany(paths, opts) {
    const { exclude } = opts || {};
    const run = { canceled: false, keys: new Set() };
    this.many = this.many || new Set();
    this.many.add(run);
    try {
      const skip = exclude ? await this.top(exclude) : null;
      const tops = new Map();
      for (const t of await Promise.all((Array.isArray(paths) ? paths : []).filter(Boolean).map((p) => this.top(p)))) {
        if (t.ok && !(skip && skip.ok && skip.repo.toLowerCase() === t.repo.toLowerCase())) tops.set(t.repo.toLowerCase(), t.repo);
      }
      const todo = [];
      for (const repo of tops.values()) if (await this.remoteOf(repo)) todo.push(repo);
      const fetched = [];
      const failed = [];
      const worker = async () => {
        while (todo.length && !run.canceled) {
          const repo = todo.shift();
          run.keys.add(repo.toLowerCase());
          const r = await this.fetch(repo);
          run.keys.delete(repo.toLowerCase());
          if (r.ok) fetched.push(repo);
          else if (r.error !== 'Canceled.') failed.push({ repo, error: r.error });
        }
      };
      await Promise.all([1, 2, 3, 4].map(worker));
      return { ok: true, fetched, failed, canceled: run.canceled };
    } catch (e) { return { ok: false, error: e.message }; } finally { this.many.delete(run); }
  }

  // Fast-forwards every repository in paths to its upstream, four at a time, for "Pull all repositories".
  // Never merges or rebases: a repository that is dirty, detached, mid-merge, has no upstream, is up to
  // date or has diverged is skipped with the reason.
  // → { ok, pulled: [{ repo, commits }], skipped: [{ repo, reason }], failed: [{ repo, error }], canceled }
  async pullMany(paths, opts) {
    const { exclude } = opts || {};
    const run = { canceled: false, keys: new Set() };
    this.many = this.many || new Set();
    this.many.add(run);
    const pulled = [];
    const skipped = [];
    const failed = [];
    const first = (r) => errText(r).split('\n')[0];
    try {
      const skip = exclude ? await this.top(exclude) : null;
      const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
      const todo = [];
      const list = (Array.isArray(paths) ? paths : []).filter(Boolean);
      const tops = await Promise.all(list.map((p) => this.top(p)));
      tops.forEach((t, i) => {
        if (!t.ok) {
          if (t.notRepo || /does not exist|not a folder/.test(t.error)) { if (!skipped.some((s) => same(s.repo, String(list[i])))) skipped.push({ repo: String(list[i]), reason: 'not a repository' }); }
          else failed.push({ repo: String(list[i]), error: t.error });
        } else if (!(skip && skip.ok && same(skip.repo, t.repo)) && !todo.some((r) => same(r, t.repo))) todo.push(t.repo);
      });
      const one = async (repo) => {
        const st = await this.run(repo, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=no']);
        if (st.code !== 0) return { error: first(st) };
        const s = parseStatusV2(st.stdout);
        if (s.detached) return { reason: 'detached HEAD' };
        const gd = await this.gitDir(repo);
        const has = (f) => fs.existsSync(path.join(gd, f));
        const state = has('rebase-merge') || has('rebase-apply') ? 'rebase' : has('MERGE_HEAD') ? 'merge' : has('CHERRY_PICK_HEAD') ? 'cherry-pick' : has('REVERT_HEAD') ? 'revert' : null;
        if (state) return { reason: `${state} in progress` };
        if (!s.upstream) return { reason: 'no upstream' };
        if (s.files.length) return { reason: 'uncommitted changes' };
        run.keys.add(repo.toLowerCase());
        const f = await this.run(repo, ['fetch', '--all', '--prune', '--quiet'], { timeout: NET_MS, key: repo.toLowerCase() });
        run.keys.delete(repo.toLowerCase());
        if (f.canceled || run.canceled) return { canceled: true };
        if (f.code !== 0) return { error: first(f) };
        const ab = await this.run(repo, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD']);
        const m = ab.code === 0 && /^(\d+)\s+(\d+)/.exec(ab.stdout.trim());
        if (!m) return { error: ab.code === 0 ? 'Could not count commits behind the upstream.' : first(ab) };
        const behind = Number(m[1]);
        const ahead = Number(m[2]);
        if (!behind) return { reason: 'up to date' };
        if (ahead) return { reason: 'diverged' };
        const mg = await this.run(repo, ['merge', '--ff-only', '--quiet', '@{u}']);
        if (mg.code !== 0) return { error: first(mg) };
        return { commits: behind };
      };
      const worker = async () => {
        while (todo.length && !run.canceled) {
          const repo = todo.shift();
          let r;
          try { r = await this.queue(repo, () => one(repo)); } catch (e) { r = { error: e.message }; }
          if (r.canceled) continue;
          if (r.error) failed.push({ repo, error: r.error });
          else if (r.reason) skipped.push({ repo, reason: r.reason });
          else pulled.push({ repo, commits: r.commits });
        }
      };
      await Promise.all([1, 2, 3, 4].map(worker));
      return { ok: true, pulled, skipped, failed, canceled: run.canceled };
    } catch (e) { return { ok: false, error: e.message }; } finally { this.many.delete(run); }
  }

  // Stops every fetchMany and pullMany: the running fetches are killed and the queued ones never start.
  cancelMany() {
    for (const run of this.many || []) {
      run.canceled = true;
      for (const k of run.keys) { const c = this.running.get(k); if (c) { c._canceled = true; c.kill(); } }
    }
    return { ok: true };
  }

  // Pull merges unless the user's own git config says rebase (GitHub Desktop's default too).
  pull(repo, { onProgress } = {}) {
    return this.with(repo, async (top) => {
      const cfg = await this.run(top, ['config', '--get', 'pull.rebase']);
      const args = ['pull', '--progress'];
      if (!cfg.stdout.trim()) args.push('--no-rebase');
      const r = await this.run(top, args, { timeout: NET_MS, onProgress, key: top.toLowerCase() });
      if (r.code === 0) return { ok: true };
      return { ok: false, error: errText(r), conflict: /CONFLICT/.test(r.stdout) };
    }, true);
  }

  // Push; a branch with no upstream is published (push -u <remote> <branch>).
  push(repo, { onProgress } = {}) {
    return this.with(repo, async (top) => {
      const st = parseStatusV2((await this.run(top, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=no'])).stdout);
      if (st.detached || !st.branch) return { ok: false, error: 'Check out a branch before pushing.' };
      if (!st.oid) return { ok: false, error: 'Make a commit before pushing.' };
      const args = ['push', '--progress'];
      if (!st.upstream) {
        const remote = await this.remoteOf(top);
        if (!remote) return { ok: false, error: 'This repository has no remote. Add one with: git remote add origin <url>' };
        args.push('--set-upstream', remote, st.branch);
      }
      const r = await this.run(top, args, { timeout: NET_MS, onProgress, key: top.toLowerCase() });
      if (r.code === 0) return { ok: true, published: !st.upstream };
      const error = errText(r);
      return { ok: false, error, rejected: /rejected|fetch first|non-fast-forward/i.test(error) };
    }, true);
  }

  // Stops the fetch / pull / push / clone running for that repository.
  cancel(repo) {
    const c = this.running.get(String(repo || '').toLowerCase()) || this.running.get(path.resolve(String(repo || '')).toLowerCase());
    if (!c) return { ok: false, error: 'Nothing is running.' };
    c._canceled = true;
    c.kill();
    return { ok: true };
  }

  // Clones into parent\name (name defaults to the repository's name in the URL).
  async clone(url, parent, name, { onProgress } = {}) {
    try {
      const u = String(url || '').trim();
      if (!u || u.startsWith('-') || /\s/.test(u)) return { ok: false, error: 'Enter a repository URL.' };
      let dir;
      try { dir = fs.realpathSync.native(path.resolve(String(parent || ''))); } catch { return { ok: false, error: 'Choose a folder to clone into.' }; }
      const guess = u.replace(/[\\/]+$/, '').replace(/\.git$/, '').split(/[\\/:]/).pop();
      const n = String(name || guess || '').trim();
      if (!n || /[\\/:*?"<>|]/.test(n) || n === '.' || n === '..') return { ok: false, error: 'Enter a folder name.' };
      const dest = path.join(dir, n);
      if (fs.existsSync(dest) && fs.readdirSync(dest).length) return { ok: false, error: `${dest} already exists and is not empty.` };
      const r = await this.run(dir, ['clone', '--progress', '--', u, dest], { timeout: NET_MS, onProgress, key: dest.toLowerCase() });
      return r.code === 0 ? { ok: true, repo: dest } : { ok: false, error: errText(r) };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // git init in a folder that is not already a repository's top level.
  async init(dir) {
    try {
      let d;
      try { d = fs.realpathSync.native(path.resolve(String(dir || ''))); } catch { return { ok: false, error: 'That folder does not exist.' }; }
      const t = await this.top(d);
      if (t.ok && t.repo.toLowerCase() === d.toLowerCase()) return { ok: true, repo: t.repo, existed: true };
      const r = await this.run(d, ['init']);
      return r.code === 0 ? { ok: true, repo: d } : { ok: false, error: errText(r) };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // ── Stash
  stash(repo, message) {
    return this.with(repo, async (top) => {
      const args = ['stash', 'push', '--include-untracked'];
      if (message) args.push('-m', String(message).slice(0, 200));
      const r = await this.run(top, args);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      return { ok: true, none: /No local changes to save/i.test(r.stdout) };
    }, true);
  }

  stashPop(repo, ref = 'stash@{0}') {
    return this.with(repo, async (top) => {
      if (!/^stash@\{\d+\}$/.test(ref)) return { ok: false, error: 'Unknown stash.' };
      const r = await this.run(top, ['stash', 'pop', ref]);
      if (r.code === 0) return { ok: true };
      return { ok: false, error: errText(r), conflict: /CONFLICT/.test(r.stdout) };
    }, true);
  }

  stashDrop(repo, ref = 'stash@{0}') {
    return this.with(repo, async (top) => {
      if (!/^stash@\{\d+\}$/.test(ref)) return { ok: false, error: 'Unknown stash.' };
      const r = await this.run(top, ['stash', 'drop', ref]);
      return r.code === 0 ? { ok: true } : { ok: false, error: errText(r) };
    }, true);
  }

  // ── History actions
  // Undo the last commit: its changes stay in the working tree and the message comes back for editing.
  // Refused once the commit is on a remote.
  undoLastCommit(repo) {
    return this.with(repo, async (top) => {
      const head = await this.run(top, ['rev-parse', '--verify', '-q', 'HEAD']);
      if (head.code !== 0) return { ok: false, error: 'There is no commit to undo.' };
      const on = await this.run(top, ['branch', '-r', '--contains', 'HEAD']);
      if (on.stdout.trim()) return { ok: false, error: 'That commit is already pushed. Revert it instead.' };
      const gd = await this.gitDir(top);
      if (fs.existsSync(path.join(gd, 'MERGE_HEAD'))) return { ok: false, error: 'Finish or abort the merge first.' };
      const msg = await this.run(top, ['log', '-1', '--format=%B', 'HEAD']);
      const par = await this.run(top, ['rev-list', '--parents', '-n', '1', 'HEAD']);
      const hasParent = par.stdout.trim().split(/\s+/).length > 1;
      const r = hasParent ? await this.run(top, ['reset', '--soft', 'HEAD~1']) : await this.run(top, ['update-ref', '-d', 'HEAD']);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const text = msg.stdout.replace(/\s+$/, '');
      const nl = text.indexOf('\n');
      return { ok: true, summary: nl < 0 ? text : text.slice(0, nl), description: nl < 0 ? '' : text.slice(nl + 1).replace(/^\s*\n/, '') };
    }, true);
  }

  revert(repo, sha) {
    return this.with(repo, async (top) => {
      if (!/^[0-9a-f]{4,64}$/i.test(String(sha))) return { ok: false, error: 'Unknown commit.' };
      const par = await this.run(top, ['rev-list', '--parents', '-n', '1', sha]);
      const args = ['revert', '--no-edit'];
      if (par.stdout.trim().split(/\s+/).length > 2) args.push('-m', '1');
      args.push(sha);
      const r = await this.run(top, args);
      if (r.code === 0) return { ok: true };
      return { ok: false, error: errText(r), conflict: /CONFLICT/.test(r.stdout) };
    }, true);
  }
}
// ─────────────────────────────────────────────────────────

module.exports = { Git, parseStatusV2, badgeOf, parseLog, parseNameStatus, webUrl, errText };
