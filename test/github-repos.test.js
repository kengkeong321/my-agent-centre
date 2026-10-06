// GithubRepos (main/github-repos.js): paging, grouping by owner, errors and the cache, against a fake GitHub.
const test = require('node:test');
const assert = require('node:assert/strict');
const { GithubRepos, groupRepos, nextLink } = require('../main/github-repos');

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
