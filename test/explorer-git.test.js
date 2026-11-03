// The Explorer tree's git badges: Git.statusMap against a throwaway repository, checked against the
// porcelain v1 reading the Explorer used to do itself, and the Explorer handing gitStatus to its Git.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Git, badgeOf } = require('../main/git');
const { Explorer } = require('../main/explorer');

function hasGit() { try { execFileSync('git', ['--version']); return true; } catch { return false; } }

// The Explorer's former porcelain v1 reader, verbatim, as the reference statusMap must match.
function v1Reference(stdout, repo, root) {
  const RANK = { C: 6, D: 5, M: 4, R: 4, A: 3, U: 2 };
  const codeOf = (xy) => {
    if (xy === '!!') return 'I';
    if (xy === '??') return 'U';
    if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'C';
    if (xy[0] === 'R' || xy[1] === 'R') return 'R';
    if (xy[0] === 'D' || xy[1] === 'D') return 'D';
    if (xy[0] === 'A') return 'A';
    if (/[MT]/.test(xy)) return 'M';
    return null;
  };
  const posix = (p) => String(p).split(path.sep).join('/');
  const files = {};
  const dirs = {};
  const recs = stdout.split('\0');
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (r.length < 4) continue;
    const xy = r.slice(0, 2);
    const p = r.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C') i++;
    const code = codeOf(xy);
    if (!code) continue;
    const rel = posix(path.relative(root, path.resolve(repo, p))).toLowerCase();
    if (rel.startsWith('../') || rel === '..' || path.isAbsolute(rel)) continue;
    const isDir = p.endsWith('/');
    const key = isDir ? rel.replace(/\/$/, '') : rel;
    if (isDir) dirs[key] = code; else files[key] = code;
    if (code === 'I') continue;
    const parts = key.split('/');
    for (let n = parts.length - 1; n > 0; n--) {
      const anc = parts.slice(0, n).join('/');
      const cur = dirs[anc];
      if (!cur || cur === 'I' || (RANK[code] || 0) > (RANK[cur] || 0)) dirs[anc] = code;
    }
  }
  return { files, dirs };
}

test('badgeOf: the letters VS Code shows', () => {
  assert.equal(badgeOf('!!'), 'I');
  assert.equal(badgeOf('??'), 'U');
  assert.equal(badgeOf('UU'), 'C');
  assert.equal(badgeOf('AA'), 'C');
  assert.equal(badgeOf('DD'), 'C');
  assert.equal(badgeOf('R.'), 'R');
  assert.equal(badgeOf('.D'), 'D');
  assert.equal(badgeOf('D.'), 'D');
  assert.equal(badgeOf('A.'), 'A');
  assert.equal(badgeOf('AM'), 'A');
  assert.equal(badgeOf('.M'), 'M');
  assert.equal(badgeOf('.T'), 'M');
  assert.equal(badgeOf('C.'), null); // a copy shows nothing
});

test('statusMap on a scratch repository', { skip: !hasGit() && 'git not installed' }, async () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cas-xgit-')));
  const g = new Git({ trash: async () => {} });
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const w = (n, t) => { const f = path.join(dir, n); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
  try {
    sh('init', '-q');
    sh('config', 'user.name', 'Test');
    sh('config', 'user.email', 't@example.com');
    sh('config', 'commit.gpgsign', 'false');
    sh('config', 'core.autocrlf', 'false');
    sh('symbolic-ref', 'HEAD', 'refs/heads/main');
    w('.gitignore', 'build/\n*.log\n');
    w('Mod.txt', 'one\n');
    w('del.txt', 'gone soon\n');
    w('wt del.txt', 'deleted in the working tree\n');
    w('old name.txt', 'a file long enough to be found as a rename\n');
    w('src/deep/a.txt', 'a\n');
    w('src/b.txt', 'b\n');
    w('clash.txt', 'base\n');
    sh('add', '-A');
    sh('commit', '-qm', 'base');
    // A conflict: both branches change clash.txt.
    sh('switch', '-q', '-c', 'other');
    w('clash.txt', 'other\n');
    sh('commit', '-qam', 'other');
    sh('switch', '-q', 'main');
    w('clash.txt', 'main\n');
    sh('commit', '-qam', 'main');
    assert.throws(() => sh('merge', '-q', 'other'));

    w('Mod.txt', 'two\n'); // modified (upper case on disk)
    sh('rm', '-q', 'del.txt'); // deleted, staged
    fs.unlinkSync(path.join(dir, 'wt del.txt')); // deleted, unstaged
    sh('mv', 'old name.txt', 'new name.txt'); // renamed
    w('added.txt', 'new\n');
    sh('add', 'added.txt'); // added
    w('untracked dir/u.txt', 'u\n'); // untracked, in a folder
    w('build/out.bin', 'b\n'); // ignored folder
    w('src/deep/x.log', 'l\n'); // ignored file: does not colour src/deep
    w('src/deep/a.txt', 'changed\n'); // modified, two folders down
    w('src/new.txt', 'n\n'); // untracked next to it: src stays M (M outranks U)

    const r = await g.statusMap(dir);
    assert.equal(r.ok, true);
    assert.equal(r.repo.toLowerCase(), dir.toLowerCase());
    assert.deepEqual(r.files, {
      'mod.txt': 'M',
      'del.txt': 'D',
      'wt del.txt': 'D',
      'new name.txt': 'R',
      'added.txt': 'A',
      'untracked dir/u.txt': 'U',
      'src/deep/x.log': 'I',
      'src/deep/a.txt': 'M',
      'src/new.txt': 'U',
      'clash.txt': 'C',
    });
    assert.deepEqual(r.dirs, { 'untracked dir': 'U', build: 'I', src: 'M', 'src/deep': 'M' });

    // Same answer as the porcelain v1 reading it replaces.
    const v1 = sh('--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching');
    assert.deepEqual({ files: r.files, dirs: r.dirs }, v1Reference(v1, r.repo, dir));

    // A folder inside the repository: keys are relative to it and the rest of the repository is left out.
    const sub = await g.statusMap(path.join(dir, 'src'));
    assert.deepEqual(sub.files, { 'deep/x.log': 'I', 'deep/a.txt': 'M', 'new.txt': 'U' });
    assert.deepEqual(sub.dirs, { deep: 'M' });
    assert.deepEqual({ files: sub.files, dirs: sub.dirs }, v1Reference(v1, r.repo, path.join(dir, 'src')));

    // A deletion outranks a modification in the same folder.
    fs.unlinkSync(path.join(dir, 'src', 'b.txt'));
    const d = await g.statusMap(dir);
    assert.equal(d.dirs.src, 'D');
    assert.equal(d.dirs['src/deep'], 'M');

    // No index rewrite: status ran without optional locks, so nothing is left behind.
    assert.equal(fs.existsSync(path.join(dir, '.git', 'index.lock')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('statusMap outside a repository', { skip: !hasGit() && 'git not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-xgit-none-'));
  try {
    const r = await new Git().statusMap(dir);
    assert.deepEqual(r, { ok: true, repo: null, files: {}, dirs: {}, reason: 'not a git repository' });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Explorer.gitStatus asks the injected git', async () => {
  const calls = [];
  const git = { statusMap: async (p) => { calls.push(p); return { ok: true, repo: 'R', files: { a: 'M' }, dirs: {} }; } };
  let decorations = true;
  const cfg = () => ({ explorer: { gitDecorations: decorations } });
  const x = new Explorer(cfg, (p) => (p === 'bad' ? { ok: false, error: 'nope' } : { ok: true, path: `/real/${p}` }), { git });
  assert.equal(x.git, git);
  assert.deepEqual(await x.gitStatus('proj'), { ok: true, repo: 'R', files: { a: 'M' }, dirs: {} });
  assert.deepEqual(calls, ['/real/proj']);
  assert.deepEqual(await x.gitStatus('bad'), { ok: false, error: 'nope' });
  decorations = false;
  assert.deepEqual(await x.gitStatus('proj'), { ok: true, repo: null, files: {}, dirs: {}, reason: 'off' });
  assert.equal(calls.length, 1);
});

// Explorer.within guards every path the page names, and the GitHub window's "open this conflicted file"
// request (main.js openFileInMain): resolved under the folder's real path, nothing outside it.
test('Explorer.within: a path under the folder resolves, anything outside is refused', () => {
  const root = path.resolve(os.tmpdir(), 'within-root');
  const x = new Explorer(() => ({}), (p) => (p === 'gone' ? { ok: false, error: 'That folder does not exist.' } : { ok: true, path: root }), { git: {} });
  const inside = x.within('repo', 'src/a.txt');
  assert.equal(inside.ok, true);
  assert.equal(inside.root, root);
  assert.equal(inside.abs, path.join(root, 'src', 'a.txt'));
  assert.equal(inside.rel, path.join('src', 'a.txt'));
  assert.equal(x.within('repo', '').rel, '', 'the folder itself: callers that need a file check rel');
  for (const p of ['../x.txt', 'src/../../x.txt', path.resolve(root, '..', 'other', 'x.txt')]) {
    assert.deepEqual(x.within('repo', p), { ok: false, error: 'That path is outside the folder.' }, p);
  }
  assert.deepEqual(x.within('gone', 'a.txt'), { ok: false, error: 'That folder does not exist.' });
});

// Explorer.withinReal follows links: a junction inside the folder that points outside it is refused,
// which within alone (path text only) lets through.
test('Explorer.withinReal: a link inside the folder that leads outside is refused', () => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'within-real-')));
  try {
    const root = path.join(base, 'repo');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, 'src', 'a.txt'), 'a');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 's');
    fs.symlinkSync(outside, path.join(root, 'link'), 'junction');
    const x = new Explorer(() => ({}), () => ({ ok: true, path: root }), { git: {} });
    const ok = x.withinReal('repo', 'src/a.txt');
    assert.equal(ok.ok, true);
    assert.equal(ok.abs, path.join(root, 'src', 'a.txt'));
    assert.equal(ok.rel, path.join('src', 'a.txt'));
    assert.equal(x.within('repo', 'link/secret.txt').ok, true, 'within checks the path text only');
    assert.deepEqual(x.withinReal('repo', 'link/secret.txt'), { ok: false, error: 'That path is outside the folder.' });
    assert.deepEqual(x.withinReal('repo', 'src/missing.txt'), { ok: false, error: 'File not found.' });
    assert.deepEqual(x.withinReal('repo', '../outside/secret.txt'), { ok: false, error: 'That path is outside the folder.' });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
