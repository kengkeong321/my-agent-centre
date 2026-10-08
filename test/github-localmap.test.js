// GithubRepos.localMap (main/github-repos.js): which GitHub repositories are cloned on this PC, read from
// throwaway folders with fake .git/config files. No git process runs except through the fake Git.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { GithubRepos } = require('../main/github-repos');

// A temp folder; spec maps a sub-folder name to its origin URL (a .git/config is written), to
// { worktree: url } (.git is a file, so git itself is asked), or to null (a plain folder).
function tree(spec) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-localmap-'));
  const worktrees = {};
  for (const [name, v] of Object.entries(spec)) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    if (v && typeof v === 'object') {
      fs.writeFileSync(path.join(dir, '.git'), 'gitdir: elsewhere\n');
      worktrees[path.resolve(dir).toLowerCase()] = v.worktree;
    } else if (v === '') {
      fs.mkdirSync(path.join(dir, '.git'));
      fs.writeFileSync(path.join(dir, '.git', 'config'), '[core]\n\tbare = false\n');
    } else if (typeof v === 'string') {
      fs.mkdirSync(path.join(dir, '.git'));
      fs.writeFileSync(path.join(dir, '.git', 'config'), `[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/someone/fork.git\n[remote "origin"]\n\turl = ${v}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n`);
    }
  }
  const asked = [];
  const git = {
    run: async (cwd, args) => {
      asked.push({ cwd, args });
      const url = worktrees[path.resolve(cwd).toLowerCase()];
      return url ? { code: 0, stdout: `${url}\n` } : { code: 1, stdout: '' };
    },
  };
  return { root, git, asked, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('localMap: known repos and their siblings, by origin URL (https and ssh), lower-case keys', async (t) => {
  const f = tree({
    myInsurAPI: 'https://github.com/Bantu2U/myInsurAPI.git',
    advisorv2: 'git@github.com:Bantu2U-Holdings/advisorv2.git',
    notes: null, // no .git: not a repository
    gitlab: 'https://gitlab.com/x/y.git', // not GitHub
    noOrigin: '', // a repository with no origin
  });
  t.after(f.done);
  const r = await new GithubRepos({ fetch: null, git: f.git }).localMap({ paths: [path.join(f.root, 'myInsurAPI')] });
  assert.equal(r.ok, true);
  assert.deepEqual(r.map, {
    'bantu2u/myinsurapi': path.join(f.root, 'myInsurAPI'),
    'bantu2u-holdings/advisorv2': path.join(f.root, 'advisorv2'),
  });
  // noOrigin has a readable config, so git is never asked about it.
  assert.deepEqual(f.asked, []);
});

test('localMap: cloneDir sub-folders count; a worktree (.git file) asks git for its origin', async (t) => {
  const f = tree({ a: 'https://github.com/o/a', wt: { worktree: 'https://github.com/o/wt.git' } });
  t.after(f.done);
  const r = await new GithubRepos({ fetch: null, git: f.git }).localMap({ cloneDir: f.root });
  assert.deepEqual(r.map, { 'o/a': path.join(f.root, 'a'), 'o/wt': path.join(f.root, 'wt') });
  assert.equal(f.asked.length, 1);
  assert.deepEqual(f.asked[0].args, ['config', '--get', 'remote.origin.url']);
  assert.equal(path.resolve(f.asked[0].cwd), path.join(f.root, 'wt'));
});

test('localMap: the first folder found keeps a repository cloned twice', async (t) => {
  const f = tree({ one: 'https://github.com/o/r.git', two: 'https://github.com/O/R' });
  t.after(f.done);
  const r = await new GithubRepos({ fetch: null, git: f.git }).localMap({ paths: [path.join(f.root, 'one')] });
  assert.deepEqual(Object.keys(r.map), ['o/r']);
  assert.ok([path.join(f.root, 'one'), path.join(f.root, 'two')].includes(r.map['o/r']));
});

test('localMap: nothing, junk and missing folders answer an empty map', async () => {
  const gr = new GithubRepos({ fetch: null, git: { run: async () => ({ code: 1, stdout: '' }) } });
  assert.deepEqual(await gr.localMap(), { ok: true, map: {} });
  assert.deepEqual(await gr.localMap({ paths: 'C:/not-a-list', cloneDir: 42 }), { ok: true, map: {} });
  const gone = path.join(os.tmpdir(), `cas-localmap-gone-${process.pid}`, 'repo');
  assert.deepEqual(await gr.localMap({ paths: [gone, null, 7], cloneDir: path.dirname(gone) }), { ok: true, map: {} });
});

test('repos: the menu request { login, force } goes to list(login, { force })', async () => {
  const gr = new GithubRepos({ fetch: null, git: null });
  const seen = [];
  gr.list = async (login, o) => { seen.push([login, o]); return { ok: true }; };
  await gr.repos({ login: 'me', force: 1 });
  await gr.repos(null);
  assert.deepEqual(seen, [['me', { force: true }], [undefined, { force: false }]]);
});
