// ───── Repository settings: remote, .gitignore, identity ────────────────────────────────────────────────────
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { Git, sanitizedRepoName } = require('../main/git');
const { hasGit } = require('./support/git-repos');

// Global config goes to a temporary file (GIT_CONFIG_GLOBAL) for the length of the test; the real
// ~/.gitconfig is compared byte for byte before and after.
test('repository settings: set-url / add origin, the .gitignore, local vs global identity', { skip: !hasGit() && 'git not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-settings-'));
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-git-global-'));
  const globalFile = path.join(cfgDir, 'gitconfig');
  const realFile = path.join(os.homedir(), '.gitconfig');
  const real = fs.existsSync(realFile) ? fs.readFileSync(realFile) : null;
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalFile;
  const sh = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  try {
    sh('init', '-q', '-b', 'main');
    sh('config', 'core.autocrlf', 'false');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    sh('add', '-A');
    sh('-c', 'user.name=Setup', '-c', 'user.email=setup@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'one');
    const g = new Git();
    // Global identity: empty, then set (into the temporary file); a name git would refuse is refused.
    assert.deepEqual(await g.globalIdentity(), { ok: true, name: '', email: '' });
    let r = await g.setGlobalIdentity({ name: 'Global Gal', email: 'gg@example.com' });
    assert.ok(r.ok, r.error);
    assert.equal(r.name, 'Global Gal');
    assert.match(fs.readFileSync(globalFile, 'utf8'), /name = Global Gal/);
    assert.equal((await g.setGlobalIdentity({ name: '...', email: 'x@y' })).error, 'Name is invalid, it consists only of disallowed characters.');
    // The dialog's first read: no remote, no .gitignore, no local identity, the global one.
    let st = await g.settings(dir);
    assert.ok(st.ok, st.error);
    assert.equal(st.remote, null);
    assert.equal(st.ignore, null);
    assert.deepEqual(st.local, { name: null, email: null });
    assert.deepEqual(st.global, { name: 'Global Gal', email: 'gg@example.com' });
    assert.equal(st.description, '', "git init's placeholder description counts as none");
    // Remote: no remote adds origin; then set-url changes it; a blank URL is refused.
    r = await g.saveSettings(dir, { remoteUrl: ' https://example.com/one.git ' });
    assert.ok(r.ok, r.error);
    assert.equal(r.added, true);
    assert.equal(sh('remote', 'get-url', 'origin').trim(), 'https://example.com/one.git');
    r = await g.saveSettings(dir, { remoteUrl: 'git@github.com:owner/two.git' });
    assert.ok(r.ok, r.error);
    assert.equal(r.added, false);
    assert.equal(sh('remote', 'get-url', 'origin').trim(), 'git@github.com:owner/two.git');
    assert.equal(sh('remote').trim(), 'origin', 'set-url, not a second remote');
    assert.equal((await g.saveSettings(dir, { remoteUrl: '   ' })).ok, false);
    st = await g.settings(dir);
    assert.deepEqual(st.remote, { name: 'origin', url: 'git@github.com:owner/two.git', web: 'https://github.com/owner/two' });
    // .gitignore: written whole with a final newline, read back; CRLF kept for a CRLF file; '' deletes it.
    const ign = path.join(dir, '.gitignore');
    assert.ok((await g.saveSettings(dir, { ignore: 'node_modules/\n*.log' })).ok);
    assert.equal(fs.readFileSync(ign, 'utf8'), 'node_modules/\n*.log\n');
    assert.equal((await g.settings(dir)).ignore, 'node_modules/\n*.log\n');
    fs.writeFileSync(ign, 'a\r\nb\r\n');
    assert.ok((await g.saveSettings(dir, { ignore: 'a\nb\nc' })).ok);
    assert.equal(fs.readFileSync(ign, 'utf8'), 'a\r\nb\r\nc\r\n');
    assert.ok((await g.saveSettings(dir, { ignore: '' })).ok);
    assert.equal(fs.existsSync(ign), false);
    // Use a local Git config: this repository only; the global one stays.
    r = await g.saveSettings(dir, { config: { location: 'local', name: 'Local Lu', email: 'll@example.com' } });
    assert.ok(r.ok, r.error);
    assert.equal(sh('config', '--local', 'user.name').trim(), 'Local Lu');
    let info = await g.info(dir);
    assert.deepEqual([info.userName, info.userEmail], ['Local Lu', 'll@example.com']);
    assert.equal((await g.globalIdentity()).name, 'Global Gal');
    assert.deepEqual((await g.settings(dir)).local, { name: 'Local Lu', email: 'll@example.com' });
    assert.equal((await g.saveSettings(dir, { config: { location: 'local', name: '<>', email: 'x@y' } })).ok, false);
    // Back to the global config: the local values are removed (twice is fine: nothing left to remove).
    assert.ok((await g.saveSettings(dir, { config: { location: 'global' } })).ok);
    assert.ok((await g.saveSettings(dir, { config: { location: 'global' } })).ok);
    info = await g.info(dir);
    assert.deepEqual([info.userName, info.userEmail], ['Global Gal', 'gg@example.com']);
    assert.deepEqual((await g.settings(dir)).local, { name: null, email: null });
  } finally {
    if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = before;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cfgDir, { recursive: true, force: true });
    const now = fs.existsSync(realFile) ? fs.readFileSync(realFile) : null;
    assert.ok(real === null ? now === null : now !== null && real.equals(now), 'the real ~/.gitconfig is unchanged');
  }
});

test('sanitized repository names, as GitHub Desktop publishes them', () => {
  assert.equal(sanitizedRepoName('My Agent Centre'), 'My-Agent-Centre');
  assert.equal(sanitizedRepoName('a.b_c-d'), 'a.b_c-d');
  assert.equal(sanitizedRepoName('caf\u00e9 \ud83d\ude80!'), 'caf----', 'non-ASCII letters, emoji and punctuation become -');
});
// ─────────────────────────────────────────────────────────
