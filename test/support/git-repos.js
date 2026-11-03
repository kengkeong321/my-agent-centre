// Scratch git repositories shared by test/git*.test.js (not a test file: node --test runs only *.test.js).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Git } = require('../../main/git');

function hasGit() { try { execFileSync('git', ['--version']); return true; } catch { return false; } }

// A scratch repository with commits one..five, each adding its own file. → { dir, g, sh, shas, subjects }
function historyRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const g = new Git({ trash: async (p) => fs.rmSync(p, { recursive: true, force: true }) });
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  sh('init', '-q', '-b', 'main');
  sh('config', 'user.name', 'Test');
  sh('config', 'user.email', 't@example.com');
  sh('config', 'commit.gpgsign', 'false');
  sh('config', 'core.autocrlf', 'false');
  const shas = {};
  for (const n of ['one', 'two', 'three', 'four', 'five']) {
    fs.writeFileSync(path.join(dir, `${n}.txt`), `${n}\n`);
    sh('add', '-A');
    sh('commit', '-qm', n, '-m', `body of ${n}`);
    shas[n] = sh('rev-parse', 'HEAD').trim();
  }
  const subjects = () => sh('log', '--format=%s').trim().split('\n');
  return { dir, g, sh, shas, subjects };
}

// historyRepo's one..five pushed to a bare origin (main), with a helper to commit one file.
function remoteRepo(prefix) {
  const h = historyRepo(prefix);
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}bare-`));
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  h.sh('remote', 'add', 'origin', remote);
  h.sh('push', '-q', '-u', 'origin', 'main');
  const commit = (n, t, msg) => { fs.writeFileSync(path.join(h.dir, n), t); h.sh('add', '-A'); h.sh('commit', '-qm', msg || n); return h.sh('rev-parse', 'HEAD').trim(); };
  return { ...h, remote, commit, done: () => { fs.rmSync(h.dir, { recursive: true, force: true }); fs.rmSync(remote, { recursive: true, force: true }); } };
}

module.exports = { hasGit, historyRepo, remoteRepo };
