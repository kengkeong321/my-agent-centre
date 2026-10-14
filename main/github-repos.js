// GithubRepos: every repository a GitHub account can reach, for the GitHub window's repository menu
// (grouped by owner the way GitHub Desktop shows them), and which of them are cloned on this PC
// (localMap); the open repository's pull requests (pulls) and a commit's CI checks (checks), cached and
// asked at most four at a time; and Publish repository (publish, orgs), which creates the repository on GitHub
// and hands the git half to main/git.js. There is no sign-in of its own: the token comes
// from Git Credential Manager, which already holds it for git push / pull. The token stays in this
// process; the page only ever sees repository names and URLs.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Git, webUrl, sanitizedRepoName } = require('./git');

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

// ───── Pull requests and checks: GitHub Desktop's shapes ────────────────────────────────────────────────────
// An open pull request from the REST API → the branch menu's row. fork: the head branch lives in another
// repository (or its repository is gone), so it is checked out from refs/pull/<n>/head.
function mapPull(p, full) {
  const head = (p && p.head) || {};
  const headRepo = head.repo && head.repo.full_name ? String(head.repo.full_name) : null;
  return {
    number: Number(p.number), title: String(p.title || ''), author: p.user && p.user.login ? String(p.user.login) : '',
    draft: !!p.draft, created: Date.parse(p.created_at) || 0, htmlUrl: String(p.html_url || ''),
    headRef: String(head.ref || ''), headSha: String(head.sha || ''), headRepo,
    fork: !headRepo || headRepo.toLowerCase() !== String(full).toLowerCase(),
    baseRef: p.base && p.base.ref ? String(p.base.ref) : '',
  };
}

// Desktop's check states (app/src/lib/ci-checks/ci-checks.ts): a completed check is a success (success,
// neutral, skipped), a failure (failure, action required) or incomplete (timed out, stale, cancelled);
// anything still running is pending.
const CHECK_SUCCESS = new Set(['success', 'neutral', 'skipped']);
const CHECK_FAILURE = new Set(['failure', 'action_required', 'timed_out', 'stale', 'cancelled', 'startup_failure']);
const CHECK_ADJECTIVE = {
  action_required: 'Action required', cancelled: 'Canceled', timed_out: 'Timed out', failure: 'Failed', neutral: 'Neutral',
  success: 'Successful', skipped: 'Skipped', stale: 'Marked as stale', startup_failure: 'Failed',
};
// A duration as Desktop's short form: 1h 2m, 1m 30s, 45s.
function shortDuration(ms) {
  if (!(ms > 0)) return '';
  const s = Math.round(ms / 1000);
  const parts = [[Math.floor(s / 3600), 'h'], [Math.floor((s % 3600) / 60), 'm'], [s % 60, 's']].filter(([n]) => n > 0);
  return parts.slice(0, 2).map(([n, u]) => `${n}${u}`).join(' ');
}
// One check run → { name, state ('success' | 'failure' | 'pending'), conclusion, description, url, app }.
function checkFromRun(r) {
  const done = r.status === 'completed' && r.conclusion;
  const state = !done ? 'pending' : CHECK_SUCCESS.has(r.conclusion) ? 'success' : 'failure';
  let description = 'In progress';
  if (done) {
    const adj = CHECK_ADJECTIVE[r.conclusion] || r.conclusion;
    const d = ['action_required', 'skipped', 'stale'].includes(r.conclusion) ? '' : shortDuration(Date.parse(r.completed_at) - Date.parse(r.started_at));
    description = d ? `${adj} ${r.conclusion === 'success' ? 'in' : 'after'} ${d}` : adj;
  }
  return { name: String(r.name || ''), state, conclusion: done ? r.conclusion : null, description, url: String(r.html_url || r.details_url || ''), app: r.app && r.app.name ? String(r.app.name) : '' };
}
// One legacy commit status (the combined status's statuses) → the same shape.
function checkFromStatus(s) {
  const state = s.state === 'success' ? 'success' : s.state === 'pending' ? 'pending' : 'failure';
  const description = s.description ? String(s.description) : state === 'success' ? 'Successful' : state === 'pending' ? 'In progress' : 'Failed';
  return { name: String(s.context || ''), state, conclusion: state === 'pending' ? null : state === 'success' ? 'success' : 'failure', description, url: String(s.target_url || ''), app: '' };
}
// Check runs plus legacy statuses → { state, title, summary, checks } as Desktop's
// createCombinedCheckFromChecks and its popover title: no checks is state null; one check is its own state;
// any failure fails; all successful passes; otherwise pending.
function combineChecks(checks) {
  const list = Array.isArray(checks) ? checks : [];
  const failed = list.filter((c) => c.state === 'failure').length;
  const passed = list.filter((c) => c.state === 'success').length;
  const pending = list.length - failed - passed;
  let state = null;
  if (list.length === 1) state = list[0].state;
  else if (list.length) state = failed ? 'failure' : passed === list.length ? 'success' : 'pending';
  let title = 'Checks Summary';
  if (list.length) {
    if (pending && !failed) title = 'Some checks haven\'t completed yet';
    else if (failed === list.length) title = 'All checks have failed';
    else if (passed === list.length) title = 'All checks have passed';
    else title = 'Some checks were not successful';
  }
  const groups = new Map();
  for (const c of list) {
    const adj = (c.conclusion ? CHECK_ADJECTIVE[c.conclusion] || c.conclusion : 'In progress').toLowerCase();
    groups.set(adj, (groups.get(adj) || 0) + 1);
  }
  const parts = [...groups].map(([adj, n]) => `${n} ${adj}`);
  const sentence = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts[0] || '';
  const summary = list.length ? `${sentence} check${list.length > 1 ? 's' : ''}` : '';
  const rank = { failure: 0, pending: 1, success: 2 };
  const sorted = [...list].sort((a, b) => rank[a.state] - rank[b.state] || a.name.localeCompare(b.name));
  return { state, title, summary, checks: sorted };
}

// The API's error as one line for the page.
function failText(r, login) {
  if (r.status === 401) return `GitHub rejected the saved token${login ? ` for ${login}` : ''}. Sign in again with git (push or fetch)${login ? ` as ${login}` : ''}.`;
  if (r.status === 403 && String(r.headers.get('x-ratelimit-remaining')) === '0') return 'GitHub rate limit reached. Try again in a few minutes.';
  if (r.status === 404) return 'GitHub did not find this repository with the signed-in account.';
  return `GitHub answered ${r.status}.`;
}
const FULL_RE = /^[\w.-]+\/[\w.-]+$/;
const PULLS_MS = 60 * 1000; // as Desktop: the API's own max-age
const CHECKS_PENDING_MS = 60 * 1000;
const CHECKS_DONE_MS = 5 * 60 * 1000;
const CHECKS_FORCE_MS = 15 * 1000; // a forced refresh (after push / fetch) still waits this long between asks
const TOKEN_MS = 10 * 60 * 1000;
const netErr = (e) => (e && e.name === 'AbortError' ? 'GitHub did not answer in time.' : `Could not reach GitHub: ${e && e.message}`);
// ─────────────────────────────────────────────────────────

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

  // A co-author typed as @username in the commit box: { ok, login, name, email } with the user's
  // GitHub noreply address (id+login@users.noreply.github.com), which GitHub credits to the account,
  // as GitHub Desktop does. Asks with the signed-in account's token when there is one; cached.
  async user(handle) {
    const login = String(handle || '').trim().replace(/^@/, '');
    if (!/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(login)) return { ok: false, error: `"${handle}" is not a GitHub username.` };
    this.users = this.users || new Map();
    const hit = this.users.get(login.toLowerCase());
    if (hit) return hit;
    let token = null;
    try {
      const a = await this.accounts();
      if (a.ok && a.current) token = await this.getToken(a.current);
    } catch { token = null; }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ClaudeDevTool' };
      if (token) headers.Authorization = `Bearer ${token}`;
      const r = await this.fetch(`${API}/users/${encodeURIComponent(login)}`, { signal: ctl.signal, headers });
      if (r.status === 404) return { ok: false, error: `There is no GitHub user @${login}.` };
      if (!r.ok) return { ok: false, error: `GitHub answered ${r.status} for @${login}.` };
      const u = await r.json();
      const value = { ok: true, login: String(u.login), name: String(u.name || u.login), email: `${u.id}+${u.login}@users.noreply.github.com` };
      this.users.set(login.toLowerCase(), value);
      return value;
    } catch (e) {
      return { ok: false, error: e && e.name === 'AbortError' ? 'GitHub did not answer in time.' : `Could not reach GitHub: ${e.message}` };
    } finally { clearTimeout(timer); }
  }

  // ── Pull requests and CI checks for the open repository (owner/name from its GitHub remote)
  // The signed-in account's token, kept in this process for a while so a list and its checks do not ask
  // Git Credential Manager each time. login: the account the page uses, else GCM's current one.
  // → { login, token } | { error, signedOut: true }
  async tokenFor(login) {
    let who = String(login || '').trim();
    if (!who) {
      const a = await this.accounts();
      who = (a.ok && a.current) || '';
    }
    if (!who) return { signedOut: true, error: 'No GitHub account is signed in to Git Credential Manager on this PC. Push or fetch once with git to sign in.' };
    this.tokens = this.tokens || new Map();
    const hit = this.tokens.get(who.toLowerCase());
    if (hit && Date.now() - hit.at < TOKEN_MS) return { login: who, token: hit.token };
    let token = null;
    try { token = await this.getToken(who); } catch { token = null; }
    if (!token) return { signedOut: true, error: `Git Credential Manager has no GitHub token for ${who}. Sign in once with git (push or fetch) as ${who}.` };
    this.tokens.set(who.toLowerCase(), { at: Date.now(), token });
    return { login: who, token };
  }
  // GET with the token; at most four at a time (a pull request list asks for many checks).
  async api(url, token) {
    this.slots = this.slots == null ? 4 : this.slots;
    this.waiting = this.waiting || [];
    if (this.slots <= 0) await new Promise((res) => this.waiting.push(res));
    this.slots--;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      return await this.fetch(url, {
        signal: ctl.signal,
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ClaudeDevTool' },
      });
    } finally {
      clearTimeout(timer);
      this.slots++;
      const next = this.waiting.shift();
      if (next) next();
    }
  }
  // A cached call: map's key → { at, value, ttl }; fresh while younger than its ttl (force: younger than
  // min). Two asks for the same key while it loads share one request.
  async cached(map, key, ttlOf, force, min, load) {
    const c = map.get(key);
    if (c && Date.now() - c.at < (force ? min : c.ttl)) return c.value;
    this.loads = this.loads || new WeakMap(); // cache map → its loads in flight
    if (!this.loads.has(map)) this.loads.set(map, new Map());
    const inflight = this.loads.get(map);
    if (inflight.has(key)) return inflight.get(key);
    const p = load().then((value) => {
      if (value.ok) map.set(key, { at: Date.now(), value, ttl: ttlOf(value) });
      if (map.size > 300) map.delete(map.keys().next().value);
      return value;
    }).finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  // The branch menu's Pull requests tab: the repository's open pull requests, newest first.
  // req: { repo: 'owner/name', login, force }. → { ok, repo, login, pulls: [mapPull] } |
  // { ok: false, signedOut, error }. Cached for a minute (Desktop refreshes on the same beat).
  async pulls(req) {
    const r = req || {};
    const full = String(r.repo || '');
    if (!FULL_RE.test(full)) return { ok: false, error: 'Pull requests are available for repositories on GitHub.' };
    const t = await this.tokenFor(r.login);
    if (!t.token) return { ok: false, signedOut: true, error: t.error };
    this.pullCache = this.pullCache || new Map();
    return this.cached(this.pullCache, `${t.login.toLowerCase()}|${full.toLowerCase()}`, () => PULLS_MS, !!r.force, 0, async () => {
      try {
        const all = [];
        let url = `${API}/repos/${full}/pulls?state=open&per_page=100&sort=created&direction=desc`;
        for (let i = 0; url && i < 3; i++) {
          const res = await this.api(url, t.token);
          if (!res.ok) return { ok: false, error: failText(res, t.login) };
          const page = await res.json();
          if (Array.isArray(page)) all.push(...page);
          url = nextLink(res.headers.get('link'));
        }
        return { ok: true, repo: full, login: t.login, pulls: all.map((p) => mapPull(p, full)) };
      } catch (e) { return { ok: false, error: netErr(e) }; }
    });
  }

  // The combined CI status of one commit: its check runs and its legacy commit statuses together, as
  // Desktop's commit status store asks for them. req: { repo, ref (a commit sha), login, force }.
  // → { ok, ref, state (null when there are no checks), title, summary, checks }. A pending result is
  // asked again after a minute, a finished one after five; force (after a push or fetch) after 15 s.
  async checks(req) {
    const r = req || {};
    const full = String(r.repo || '');
    const ref = String(r.ref || '');
    if (!FULL_RE.test(full)) return { ok: false, error: 'Checks are available for repositories on GitHub.' };
    if (!/^[0-9a-f]{7,40}$/i.test(ref)) return { ok: false, error: 'Unknown commit.' };
    const t = await this.tokenFor(r.login);
    if (!t.token) return { ok: false, signedOut: true, error: t.error };
    this.checkCache = this.checkCache || new Map();
    return this.cached(this.checkCache, `${full.toLowerCase()}@${ref.toLowerCase()}`, (v) => (v.state === 'pending' ? CHECKS_PENDING_MS : CHECKS_DONE_MS), !!r.force, CHECKS_FORCE_MS, async () => {
      try {
        const [runs, st] = await Promise.all([
          this.api(`${API}/repos/${full}/commits/${ref}/check-runs?per_page=100&filter=latest`, t.token),
          this.api(`${API}/repos/${full}/commits/${ref}/status?per_page=100`, t.token),
        ]);
        if (!runs.ok && !st.ok) return { ok: false, error: failText(runs, t.login) };
        const list = [];
        if (st.ok) { const b = await st.json(); for (const s of (b && b.statuses) || []) list.push(checkFromStatus(s)); }
        if (runs.ok) {
          const b = await runs.json();
          const latest = new Map(); // the newest run per name (a re-run replaces the old one)
          for (const x of (b && b.check_runs) || []) {
            const k = String(x.name);
            const cur = latest.get(k);
            if (!cur || Number(x.id) > Number(cur.id)) latest.set(k, x);
          }
          for (const x of latest.values()) list.push(checkFromRun(x));
        }
        return { ok: true, ref, ...combineChecks(list) };
      } catch (e) { return { ok: false, error: netErr(e) }; }
    });
  }

  // ── Publish repository (GitHub Desktop's Publish dialog)
  // POST with the token and a JSON body. Answers the response; the token never leaves this call.
  async post(url, token, body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      return await this.fetch(url, {
        method: 'POST', signal: ctl.signal, body: JSON.stringify(body),
        headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'ClaudeDevTool' },
      });
    } finally { clearTimeout(timer); }
  }

  // The organizations the account belongs to, A-Z, for the Publish dialog's Organization list. As Desktop's
  // fetchOrgs, a failure is an empty list. req: { login }. → { ok, login, orgs: [login] } | { ok: false, signedOut, error }
  async orgs(req) {
    const r = req || {};
    const t = await this.tokenFor(r.login);
    if (!t.token) return { ok: false, signedOut: true, error: t.error };
    this.orgCache = this.orgCache || new Map();
    return this.cached(this.orgCache, t.login.toLowerCase(), () => CACHE_MS, !!r.force, 0, async () => {
      const orgs = [];
      try {
        let url = `${API}/user/orgs?per_page=100`;
        for (let i = 0; url && i < 5; i++) {
          const res = await this.api(url, t.token);
          if (!res.ok) break;
          const page = await res.json();
          if (Array.isArray(page)) for (const o of page) if (o && o.login) orgs.push(String(o.login));
          url = nextLink(res.headers.get('link'));
        }
      } catch { /* none listed */ }
      orgs.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
      return { ok: true, login: t.login, orgs };
    });
  }

  // Publish repository: creates the repository on GitHub (POST /user/repos, or /orgs/{org}/repos for an
  // organization), then git adds origin, pushes and sets origin/HEAD (Git.publishTo). Offered only for a
  // repository with no remote at all. req: { repo, name (sanitized as Desktop does), description, private,
  // org, login }. → { ok, fullName, htmlUrl, cloneUrl, private, pushed } | { ok: false, error, created? }
  async publish(req, { onProgress } = {}) {
    const r = req || {};
    const name = sanitizedRepoName(String(r.name || '').trim());
    if (!name) return { ok: false, error: 'Enter a name for the repository.' };
    const org = r.org ? String(r.org) : null;
    if (org && !/^[a-z0-9](?:[a-z0-9-]{0,38})$/i.test(org)) return { ok: false, error: `"${org}" is not a GitHub organization.` };
    const info = await this.git.info(r.repo);
    if (!info.ok) return { ok: false, error: info.error };
    if (info.remotes.length) return { ok: false, error: 'This repository already has a remote, so there is nothing to publish.' };
    const t = await this.tokenFor(r.login);
    if (!t.token) return { ok: false, signedOut: true, error: t.error };
    let made;
    try {
      const res = await this.post(org ? `${API}/orgs/${encodeURIComponent(org)}/repos` : `${API}/user/repos`, t.token,
        { name, description: String(r.description || ''), private: r.private !== false });
      if (!res.ok) {
        if (org && res.status !== 401) return { ok: false, error: `Unable to create repository for organization '${org}'. Verify that the repository does not already exist and that you have permission to create a repository there.` };
        let body = null;
        try { body = await res.json(); } catch { /* no body */ }
        const why = body && Array.isArray(body.errors) ? body.errors.map((e) => (e && (e.message || e.code)) || '').filter(Boolean).join('; ') : '';
        return { ok: false, error: res.status === 401 || !body || !body.message ? failText(res, t.login) : `${body.message}${why ? ` (${why})` : ''}` };
      }
      made = await res.json();
    } catch (e) {
      return { ok: false, error: e && e.name === 'AbortError' ? 'GitHub did not answer in time.' : 'Unable to publish repository. Please check if you have an internet connection and try again.' };
    }
    const out = { fullName: String(made.full_name || ''), htmlUrl: String(made.html_url || ''), cloneUrl: String(made.clone_url || ''), private: !!made.private };
    const g = await this.git.publishTo(info.repo, out.cloneUrl, { onProgress });
    if (!g.ok) return { ok: false, created: true, ...out, pushed: g.pushed || [], error: `${out.fullName} was created on GitHub, but publishing it failed: ${g.error}` };
    return { ok: true, ...out, pushed: g.pushed };
  }
}

module.exports = { GithubRepos, groupRepos, nextLink, mapPull, combineChecks, checkFromRun, checkFromStatus, shortDuration };
