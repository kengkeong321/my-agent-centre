// GithubRepos (main/github-repos.js): paging, grouping by owner, errors and the cache, against a fake GitHub.
const test = require('node:test');
const assert = require('node:assert/strict');
const { GithubRepos, groupRepos, nextLink, combineChecks, checkFromRun, checkFromStatus, shortDuration } = require('../main/github-repos');

const repo = (owner, name, priv = false) => ({ name, full_name: `${owner}/${name}`, private: priv, owner: { login: owner }, clone_url: `https://github.com/${owner}/${name}.git`, html_url: `https://github.com/${owner}/${name}` });
const res = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body,
});

test('nextLink finds rel="next" only', () => {
  assert.equal(nextLink('<https://api.github.com/user/repos?page=2>; rel="next", <https://api.github.com/user/repos?page=5>; rel="last"'), 'https://api.github.com/user/repos?page=2');
  assert.equal(nextLink('<https://api.github.com/user/repos?page=1>; rel="prev"'), null);
  assert.equal(nextLink(null), null);
});

test('groupRepos: other owners A-Z, own account last, repos A-Z, private flag kept', () => {
  const g = groupRepos([repo('me', 'zeta'), repo('bantu2udev1', 'myInsurAPI', true), repo('me', 'alpha'), repo('Bantu2U-Holdings-Sdn-Bhd', 'advisorv2', true), repo('bantu2udev1', 'Bantu2U_Center-Module', true)], 'Me');
  assert.deepEqual(g.map((x) => x.owner), ['Bantu2U-Holdings-Sdn-Bhd', 'bantu2udev1', 'me']);
  assert.deepEqual(g[1].repos.map((r) => r.name), ['Bantu2U_Center-Module', 'myInsurAPI']);
  assert.deepEqual(g[2].repos.map((r) => r.name), ['alpha', 'zeta']);
  assert.equal(g[0].repos[0].private, true);
  assert.equal(g[0].repos[0].cloneUrl, 'https://github.com/Bantu2U-Holdings-Sdn-Bhd/advisorv2.git');
});

test('list follows pages, sends the token only as Authorization, and caches', async () => {
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization });
    if (url.endsWith('/user')) return res(200, { login: 'kengkeong321' });
    if (url.includes('page=2')) return res(200, [repo('kengkeong321', 'my-agent-centre', true)]);
    return res(200, [repo('bantu2udev1', 'myInsurAPI', true)], { link: '<https://api.github.com/user/repos?page=2>; rel="next"' });
  };
  const gr = new GithubRepos({ fetch, getToken: async () => 'tok123', listAccounts: async () => ({ accounts: ['kengkeong321'], preferred: null }) });
  const r = await gr.list('kengkeong321');
  assert.equal(r.ok, true);
  assert.equal(r.count, 2);
  assert.deepEqual(r.groups.map((g) => g.owner), ['bantu2udev1', 'kengkeong321']);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.auth === 'Bearer tok123'));
  assert.ok(!JSON.stringify(r).includes('tok123'), 'token never in the result');
  await gr.list('kengkeong321');
  assert.equal(calls.length, 3, 'second call served from cache');
  await gr.list('kengkeong321', { force: true });
  assert.equal(calls.length, 6, 'force reloads');
});

test('list: no token, rejected token, rate limit', async () => {
  const none = new GithubRepos({ fetch: async () => res(200, {}), getToken: async () => null });
  assert.match((await none.list('Halol12332')).error, /no GitHub token for Halol12332/);
  const bad = new GithubRepos({ fetch: async () => res(401, {}), getToken: async () => 't' });
  assert.match((await bad.list('x')).error, /rejected the saved token/);
  const limited = new GithubRepos({ fetch: async () => res(403, {}, { 'x-ratelimit-remaining': '0' }), getToken: async () => 't' });
  assert.match((await limited.list('x')).error, /rate limit/);
  const empty = new GithubRepos({ fetch: async () => res(200, {}), getToken: async () => 't' });
  assert.equal((await empty.list('')).ok, false);
});

test('accounts picks the preferred account when present', async () => {
  const gr = new GithubRepos({ fetch: null, listAccounts: async () => ({ accounts: ['Halol12332', 'kengkeong321'], preferred: 'KengKeong321' }) });
  assert.deepEqual(await gr.accounts(), { ok: true, accounts: ['Halol12332', 'kengkeong321'], current: 'kengkeong321' });
  const gr2 = new GithubRepos({ fetch: null, listAccounts: async () => ({ accounts: ['Halol12332'], preferred: null }) });
  assert.equal((await gr2.accounts()).current, 'Halol12332');
});

test('user resolves a co-author handle to the noreply address, with the token, and caches', async () => {
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization });
    if (url.endsWith('/users/octo-cat')) return res(200, { login: 'octo-cat', id: 42, name: 'Octo Cat' });
    if (url.endsWith('/users/noname')) return res(200, { login: 'noname', id: 7, name: null });
    return res(404, {});
  };
  const gr = new GithubRepos({ fetch, getToken: async () => 'tok', listAccounts: async () => ({ accounts: ['me'], preferred: null }) });
  assert.deepEqual(await gr.user('@octo-cat'), { ok: true, login: 'octo-cat', name: 'Octo Cat', email: '42+octo-cat@users.noreply.github.com' });
  assert.equal(calls[0].auth, 'Bearer tok');
  await gr.user('Octo-Cat');
  assert.equal(calls.length, 1, 'cached, case-insensitive');
  assert.equal((await gr.user('noname')).name, 'noname');
  const miss = await gr.user('ghost');
  assert.equal(miss.ok, false);
  assert.match(miss.error, /no GitHub user @ghost/);
  assert.equal((await gr.user('bad name')).ok, false);
});

// ───── Pull requests and checks ────────────────────────────────────────────────────
test('pulls: open pull requests mapped as Desktop lists them, forks marked, cached, signed out', async () => {
  const calls = [];
  const pr = (number, head, extra = {}) => ({
    number, title: `PR ${number}`, user: { login: 'octo' }, draft: false, created_at: '2026-10-01T10:00:00Z', html_url: `https://github.com/o/r/pull/${number}`,
    head, base: { ref: 'main', repo: { full_name: 'o/r' } }, ...extra,
  });
  const fetch = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization });
    return res(200, [
      pr(5, { ref: 'feature', sha: 'a'.repeat(40), repo: { full_name: 'O/R' } }, { draft: true }),
      pr(4, { ref: 'main', sha: 'b'.repeat(40), repo: { full_name: 'someone/r' } }),
      pr(3, { ref: 'gone', sha: 'c'.repeat(40), repo: null }),
    ]);
  };
  const gr = new GithubRepos({ fetch, getToken: async () => 'tok', listAccounts: async () => ({ accounts: ['me'], preferred: null }) });
  const r = await gr.pulls({ repo: 'o/r' });
  assert.ok(r.ok, r.error);
  assert.match(calls[0].url, /\/repos\/o\/r\/pulls\?state=open/);
  assert.equal(calls[0].auth, 'Bearer tok');
  assert.deepEqual(r.pulls.map((p) => [p.number, p.headRef, p.fork, p.draft, p.author]), [[5, 'feature', false, true, 'octo'], [4, 'main', true, false, 'octo'], [3, 'gone', true, false, 'octo']]);
  assert.equal(r.pulls[0].created, Date.parse('2026-10-01T10:00:00Z'));
  assert.ok(!JSON.stringify(r).includes('tok'), 'token never in the result');
  await gr.pulls({ repo: 'o/r' });
  assert.equal(calls.length, 1, 'cached');
  await gr.pulls({ repo: 'o/r', force: true });
  assert.equal(calls.length, 2, 'Refresh asks again');
  assert.equal((await gr.pulls({ repo: 'not a repo' })).ok, false);
  const out = new GithubRepos({ fetch, getToken: async () => null, listAccounts: async () => ({ accounts: [], preferred: null }) });
  const s = await out.pulls({ repo: 'o/r' });
  assert.deepEqual([s.ok, s.signedOut], [false, true]);
  const nf = new GithubRepos({ fetch: async () => res(404, {}), getToken: async () => 't', listAccounts: async () => ({ accounts: ['me'], preferred: null }) });
  assert.match((await nf.pulls({ repo: 'o/r' })).error, /did not find this repository/);
});

test('check runs and legacy statuses combine as Desktop does', () => {
  const run = (name, status, conclusion, secs = 90) => ({ id: 1, name, status, conclusion, started_at: '2026-10-01T10:00:00Z', completed_at: new Date(Date.parse('2026-10-01T10:00:00Z') + secs * 1000).toISOString(), html_url: `https://x/${name}` });
  assert.equal(shortDuration(90 * 1000), '1m 30s');
  assert.equal(shortDuration(3720 * 1000), '1h 2m');
  assert.equal(shortDuration(NaN), '');
  assert.equal(checkFromRun(run('build', 'completed', 'success')).description, 'Successful in 1m 30s');
  assert.equal(checkFromRun(run('lint', 'completed', 'failure', 45)).description, 'Failed after 45s');
  assert.equal(checkFromRun(run('slow', 'in_progress', null)).description, 'In progress');
  assert.equal(checkFromRun(run('skip', 'completed', 'skipped')).state, 'success');
  assert.equal(checkFromRun(run('stop', 'completed', 'cancelled')).state, 'failure');
  assert.deepEqual(checkFromStatus({ context: 'ci/legacy', state: 'pending', description: '', target_url: 'u' }), { name: 'ci/legacy', state: 'pending', conclusion: null, description: 'In progress', url: 'u', app: '' });
  assert.equal(checkFromStatus({ context: 'x', state: 'error' }).state, 'failure');

  const ok = checkFromRun(run('build', 'completed', 'success'));
  const bad = checkFromRun(run('lint', 'completed', 'failure'));
  const wait = checkFromRun(run('slow', 'queued', null));
  assert.deepEqual(combineChecks([]), { state: null, title: 'Checks Summary', summary: '', checks: [] });
  assert.equal(combineChecks([wait]).state, 'pending', 'one check: its own state');
  let c = combineChecks([ok, ok]);
  assert.deepEqual([c.state, c.title, c.summary], ['success', 'All checks have passed', '2 successful checks']);
  c = combineChecks([ok, wait]);
  assert.deepEqual([c.state, c.title, c.summary], ['pending', 'Some checks haven\'t completed yet', '1 successful and 1 in progress checks']);
  c = combineChecks([ok, bad, wait]);
  assert.deepEqual([c.state, c.title], ['failure', 'Some checks were not successful']);
  assert.deepEqual(c.checks.map((x) => x.name), ['lint', 'slow', 'build'], 'failures first, then pending');
  assert.equal(combineChecks([bad, bad]).title, 'All checks have failed');
});

test('checks: both endpoints, newest run per name, cached by state', async () => {
  const calls = [];
  let pending = true;
  const fetch = async (url) => {
    calls.push(url);
    if (url.includes('/check-runs')) {
      return res(200, { check_runs: [
        { id: 1, name: 'build', status: 'completed', conclusion: 'failure' },
        { id: 2, name: 'build', status: pending ? 'in_progress' : 'completed', conclusion: pending ? null : 'success', started_at: '2026-10-01T10:00:00Z', completed_at: '2026-10-01T10:00:30Z' },
      ] });
    }
    return res(200, { state: 'success', statuses: [{ context: 'ci/legacy', state: 'success', description: 'Done', target_url: 'https://ci/1' }] });
  };
  const gr = new GithubRepos({ fetch, getToken: async () => 'tok', listAccounts: async () => ({ accounts: ['me'], preferred: null }) });
  const sha = 'd'.repeat(40);
  let r = await gr.checks({ repo: 'o/r', ref: sha });
  assert.ok(r.ok, r.error);
  assert.equal(calls.length, 2);
  assert.ok(calls.some((u) => u.endsWith(`/repos/o/r/commits/${sha}/status?per_page=100`)));
  assert.ok(calls.some((u) => u.includes(`/repos/o/r/commits/${sha}/check-runs`)));
  assert.deepEqual(r.checks.map((c) => `${c.name}:${c.state}`), ['build:pending', 'ci/legacy:success'], 'the re-run replaced the failed run');
  assert.equal(r.state, 'pending');
  await gr.checks({ repo: 'o/r', ref: sha });
  await gr.checks({ repo: 'o/r', ref: sha, force: true });
  assert.equal(calls.length, 2, 'cached: a forced ask within 15 s is served too');
  gr.checkCache.get(`o/r@${sha}`).at -= 61 * 1000; // a pending result is a minute old
  pending = false;
  r = await gr.checks({ repo: 'o/r', ref: sha });
  assert.equal(calls.length, 4);
  assert.deepEqual([r.state, r.title], ['success', 'All checks have passed']);
  gr.checkCache.get(`o/r@${sha}`).at -= 61 * 1000; // a finished one is kept five minutes
  await gr.checks({ repo: 'o/r', ref: sha });
  assert.equal(calls.length, 4);
  assert.equal((await gr.checks({ repo: 'o/r', ref: 'main; rm' })).ok, false);
});
// ─────────────────────────────────────────────────────────

// ───── Publish repository ────────────────────────────────────────────────────
// GitHub is a stub that records each request; the "created" repository's clone URL is a local bare
// repository, so the real push, upstream and set-head run without the network. Global git config is a
// temporary file, so init.defaultBranch and the identity never come from this PC.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Git } = require('../main/git');
const hasGit = (() => { try { execFileSync('git', ['--version']); return true; } catch { return false; } })();

test('Publish repository: POST creates it, origin is added, branches pushed with upstream, origin/HEAD set; the token never comes back', { skip: !hasGit && 'git not installed' }, async () => {
  const TOKEN = 'SECRET-TOKEN-4f9a';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-publish-'));
  const dir = path.join(root, 'my repo!');
  const bare = path.join(root, 'remote.git');
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  try {
    fs.mkdirSync(dir);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    sh('init', '-q', '-b', 'main');
    for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) sh('config', k, v);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    sh('add', '-A');
    sh('commit', '-qm', 'one');
    sh('switch', '-q', '-c', 'feature');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    sh('add', '-A');
    sh('commit', '-qm', 'two');
    const calls = [];
    let answer = (url, body) => res(201, { full_name: 'kim/' + body.name, html_url: 'https://github.com/kim/' + body.name, clone_url: bare, private: body.private });
    const fetch = async (url, opts) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      calls.push({ url, method: opts.method || 'GET', auth: opts.headers.Authorization, body });
      if (url.includes('/user/orgs')) return res(200, [{ login: 'zeta-org' }, { login: 'Alpha-Org' }]);
      return answer(url, body);
    };
    const gr = new GithubRepos({ fetch, getToken: async () => TOKEN, listAccounts: async () => ({ accounts: ['kim'], preferred: 'kim' }), git: new Git() });
    const lines = [];
    const r = await gr.publish({ repo: dir, name: 'my repo!', description: 'Demo', private: true, login: 'kim' }, { onProgress: (l) => lines.push(l) });
    assert.ok(r.ok, r.error);
    // The create call: POST /user/repos with the sanitized name, the token only as Authorization.
    const post = calls.find((c) => c.method === 'POST');
    assert.equal(post.url, 'https://api.github.com/user/repos');
    assert.deepEqual(post.body, { name: 'my-repo-', description: 'Demo', private: true });
    assert.equal(post.auth, 'Bearer ' + TOKEN);
    assert.equal(r.fullName, 'kim/my-repo-');
    // origin added; the default branch (main) went first, then the current one, each with its upstream.
    assert.equal(sh('remote', 'get-url', 'origin').trim(), bare);
    assert.deepEqual(r.pushed, ['main', 'feature']);
    assert.match(execFileSync('git', ['branch', '--list'], { cwd: bare, encoding: 'utf8' }), /feature[\s\S]*main|main[\s\S]*feature/);
    assert.equal(sh('rev-parse', '--abbrev-ref', 'feature@{upstream}').trim(), 'origin/feature');
    assert.equal(sh('rev-parse', '--abbrev-ref', 'main@{upstream}').trim(), 'origin/main');
    assert.equal(sh('symbolic-ref', 'refs/remotes/origin/HEAD').trim(), 'refs/remotes/origin/main', 'remote set-head origin -a');
    // Nothing the page sees carries the token: the result, the progress lines, an organization list.
    const orgs = await gr.orgs({ login: 'kim' });
    assert.deepEqual(orgs.orgs, ['Alpha-Org', 'zeta-org']);
    for (const v of [r, lines, orgs]) assert.ok(!JSON.stringify(v).includes(TOKEN), 'token never in a page-facing value');
    // A repository with a remote is not published again, and GitHub is not asked.
    const n = calls.length;
    const again = await gr.publish({ repo: dir, name: 'x', login: 'kim' });
    assert.equal(again.ok, false);
    assert.match(again.error, /already has a remote/);
    assert.equal(calls.length, n);
    // GitHub's refusal comes back as its message; an organization's as Desktop words it. No token either way.
    sh('remote', 'remove', 'origin');
    answer = () => res(422, { message: 'Repository creation failed.', errors: [{ resource: 'Repository', code: 'custom', field: 'name', message: 'name already exists on this account' }] });
    const taken = await gr.publish({ repo: dir, name: 'my-repo-', login: 'kim' });
    assert.equal(taken.ok, false);
    assert.equal(taken.error, 'Repository creation failed. (name already exists on this account)');
    const inOrg = await gr.publish({ repo: dir, name: 'my-repo-', org: 'zeta-org', private: false, login: 'kim' });
    assert.match(inOrg.error, /Unable to create repository for organization 'zeta-org'/);
    const orgPost = calls.filter((c) => c.method === 'POST').pop();
    assert.equal(orgPost.url, 'https://api.github.com/orgs/zeta-org/repos');
    assert.equal(orgPost.body.private, false);
    for (const v of [taken, inOrg]) assert.ok(!JSON.stringify(v).includes(TOKEN));
    assert.equal(sh('remote').trim(), '', 'a refused create adds no remote');
    assert.equal((await gr.publish({ repo: dir, name: '  ', login: 'kim' })).ok, false);
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Publish repository: an unborn repository gets its remote and no push; signed out asks nothing', { skip: !hasGit && 'git not installed' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-publish-unborn-'));
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
  try {
    const dir = path.join(root, 'fresh');
    fs.mkdirSync(dir);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    let asked = 0;
    const fetch = async (url, opts) => { asked++; return res(201, { full_name: 'kim/fresh', html_url: 'https://github.com/kim/fresh', clone_url: 'https://github.com/kim/fresh.git', private: JSON.parse(opts.body).private }); };
    const out = await new GithubRepos({ fetch, getToken: async () => null, listAccounts: async () => ({ accounts: [], preferred: null }), git: new Git() }).publish({ repo: dir, name: 'fresh' });
    assert.equal(out.signedOut, true);
    assert.equal(asked, 0);
    const gr = new GithubRepos({ fetch, getToken: async () => 'tok', listAccounts: async () => ({ accounts: ['kim'], preferred: 'kim' }), git: new Git() });
    const r = await gr.publish({ repo: dir, name: 'fresh', login: 'kim' });
    assert.ok(r.ok, r.error);
    assert.deepEqual(r.pushed, []);
    assert.equal(r.private, true, 'private unless asked otherwise');
    assert.equal(execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: dir, encoding: 'utf8' }).trim(), 'https://github.com/kim/fresh.git');
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
// ─────────────────────────────────────────────────────────
