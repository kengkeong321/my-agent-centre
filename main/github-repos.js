// GithubRepos: every repository a GitHub account can reach, for the GitHub window's repository menu
// (grouped by owner the way GitHub Desktop shows them), and which of them are cloned on this PC
// (localMap). There is no sign-in of its own: the token comes
// from Git Credential Manager, which already holds it for git push / pull. The token stays in this
// process; the page only ever sees repository names and URLs.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Git, webUrl } = require('./git');

const API = 'https://api.github.com';
const TIMEOUT_MS = 15 * 1000;
const CACHE_MS = 5 * 60 * 1000;
const MAX_PAGES = 30; // 3000 repositories

// The next page's URL in a GitHub Link header, else null.
function nextLink(header) {
  for (const part of String(header || '').split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (m) return m[1];
  }
  return null;
}

// API repositories -> [{ owner, repos }], other owners A-Z first and the signed-in account's own last,
// as GitHub Desktop lists them. Repositories A-Z inside each owner.
function groupRepos(list, login) {
  const by = new Map();
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || !r.owner || !r.name) continue;
    const owner = String(r.owner.login);
    if (!by.has(owner)) by.set(owner, []);
    by.get(owner).push({
      name: String(r.name),
      fullName: String(r.full_name || `${owner}/${r.name}`),
      private: !!r.private,
      cloneUrl: String(r.clone_url || `https://github.com/${owner}/${r.name}.git`),
      htmlUrl: String(r.html_url || `https://github.com/${owner}/${r.name}`),
    });
  }
  const me = String(login || '').toLowerCase();
  const az = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });
  return [...by.entries()]
    .map(([owner, repos]) => ({ owner, repos: repos.sort((a, b) => az(a.name, b.name)) }))
    .sort((a, b) => {
      const am = a.owner.toLowerCase() === me, bm = b.owner.toLowerCase() === me;
      if (am !== bm) return am ? 1 : -1;
      return az(a.owner, b.owner);
    });
}

// Runs git with stdin and returns stdout ('' on failure). Never prompts: a missing credential fails.
function gitOut(args, input) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn('git', args, { windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });
    } catch { resolve(''); return; }
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.on('error', () => { clearTimeout(timer); resolve(''); });
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr.on('data', () => { /* GCM chatter; never logged, it can echo the request */ });
    child.stdin.on('error', () => { /* closed early */ });
    child.stdin.end(input || '');
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? out : ''); });
  });
}

// Git Credential Manager's GitHub accounts, and the one git uses for github.com by default.
async function gcmAccounts() {
  const [list, def] = await Promise.all([
    gitOut(['credential-manager', 'github', 'list']),
    gitOut(['config', '--get', 'credential.https://github.com.username']),
  ]);
  const accounts = list.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[a-z0-9-]{1,39}$/i.test(l));
  return { accounts, preferred: def.trim() || null };
}

// The token GCM holds for one account, or null.
async function gcmToken(login) {
  const out = await gitOut(['credential', 'fill'], `protocol=https\nhost=github.com\nusername=${login}\n\n`);
  const m = /^password=(.+)$/m.exec(out);
  return m ? m[1].trim() : null;
}

class GithubRepos {
  // fetch: Electron's net.fetch (system proxy). listAccounts / getToken default to Git Credential
  // Manager; tests pass their own. git: the Git (main/git.js) localMap asks about worktrees.
  constructor({ fetch, listAccounts = gcmAccounts, getToken = gcmToken, git = new Git() }) {
    this.fetch = fetch;
    this.listAccounts = listAccounts;
    this.getToken = getToken;
    this.git = git;
    this.cache = new Map(); // login -> { at, value }
    this.inflight = new Map(); // login -> promise
  }

  // { ok, accounts: [login], current } — current is the preferred account when it is in the list.
  async accounts() {
    try {
      const { accounts, preferred } = await this.listAccounts();
      const hit = accounts.find((a) => preferred && a.toLowerCase() === preferred.toLowerCase());
      return { ok: true, accounts, current: hit || accounts[0] || null };
    } catch (e) { return { ok: false, error: e.message, accounts: [], current: null }; }
  }

  // { ok, login, groups } or { ok: false, error } for one account; cached for five minutes.
  async list(login, { force = false } = {}) {
    const key = String(login || '').toLowerCase();
    if (!key) return { ok: false, error: 'No GitHub account is signed in to Git Credential Manager on this PC.' };
    const c = this.cache.get(key);
    if (!force && c && Date.now() - c.at < CACHE_MS) return c.value;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = this.load(login).then((value) => {
      if (value.ok) this.cache.set(key, { at: Date.now(), value });
      return value;
    }).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  // The repository menu's request { login, force } for list().
  repos(req) {
    const r = req || {};
    return this.list(r.login, { force: !!r.force });
  }

  // Which GitHub repositories are already cloned here. paths: known local repositories. Their sibling
  // folders and cloneDir's sub-folders are checked too, since clones usually sit side by side
  // (Downloads\repoA, Downloads\repoB).
  // Answers { ok, map: { 'owner/repo' (lower case): local path } } from each folder's origin URL.
  async localMap({ paths, cloneDir } = {}) {
    const set = new Map();
    const add = (p) => { if (p && typeof p === 'string') set.set(path.resolve(p).toLowerCase(), path.resolve(p)); };
    const known = (Array.isArray(paths) ? paths : []).filter((p) => p && typeof p === 'string').slice(0, 200);
    known.forEach(add);
    const dirs = new Map();
    for (const d of [cloneDir, ...known.map((p) => path.dirname(path.resolve(p)))]) if (d && typeof d === 'string') dirs.set(path.resolve(d).toLowerCase(), path.resolve(d));
    for (const dir of [...dirs.values()].slice(0, 30)) {
      try {
        for (const d of fs.readdirSync(dir, { withFileTypes: true }).slice(0, 300)) {
          if (d.isDirectory() && fs.existsSync(path.join(dir, d.name, '.git'))) add(path.join(dir, d.name));
        }
      } catch { /* folder gone */ }
    }
    // origin's URL straight from .git/config (no git process per folder); git itself for worktrees.
    const originOf = async (p) => {
      try {
        const cfg = fs.readFileSync(path.join(p, '.git', 'config'), 'utf8');
        const sec = /\[remote\s+"origin"\]([^[]*)/i.exec(cfg);
        const u = sec && /^\s*url\s*=\s*(.+?)\s*$/im.exec(sec[1]);
        return u ? u[1] : null;
      } catch {
        const r = await this.git.run(p, ['config', '--get', 'remote.origin.url']);
        return r.code === 0 ? r.stdout.trim() : null;
      }
    };
    const map = {};
    await Promise.all([...set.values()].map(async (p) => {
      if (!fs.existsSync(p)) return;
      const web = webUrl(await originOf(p));
      const m = web && /^https:\/\/github\.com\/([^/]+\/[^/]+)$/i.exec(web);
      if (m && !map[m[1].toLowerCase()]) map[m[1].toLowerCase()] = p;
    }));
    return { ok: true, map };
  }

  async load(login) {
    let token;
    try { token = await this.getToken(login); } catch { token = null; }
    if (!token) return { ok: false, error: `Git Credential Manager has no GitHub token for ${login}. Sign in once with git (push or fetch) as ${login}.` };
    const get = async (url) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
      try {
        return await this.fetch(url, {
          signal: ctl.signal,
          headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ClaudeDevTool' },
        });
      } finally { clearTimeout(timer); }
    };
    const fail = (r) => {
      if (r.status === 401) return `GitHub rejected the saved token for ${login}. Sign in again with git (push or fetch) as ${login}.`;
      if (r.status === 403 && String(r.headers.get('x-ratelimit-remaining')) === '0') return 'GitHub rate limit reached. Try again in a few minutes.';
      return `GitHub answered ${r.status}.`;
    };
    try {
      const u = await get(`${API}/user`);
      if (!u.ok) return { ok: false, error: fail(u) };
      const me = await u.json();
      const all = [];
      let url = `${API}/user/repos?per_page=100&affiliation=owner,collaborator,organization_member&sort=full_name`;
      for (let i = 0; url && i < MAX_PAGES; i++) {
        const r = await get(url);
        if (!r.ok) return { ok: false, error: fail(r) };
        const page = await r.json();
        if (Array.isArray(page)) all.push(...page);
        url = nextLink(r.headers.get('link'));
      }
      const name = (me && me.login) || login;
      return { ok: true, login: name, groups: groupRepos(all, name), count: all.length };
    } catch (e) {
      return { ok: false, error: e && e.name === 'AbortError' ? 'GitHub did not answer in time.' : `Could not reach GitHub: ${e.message}` };
    }
  }
}

module.exports = { GithubRepos, groupRepos, nextLink };
