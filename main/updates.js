// Keeps an eye on the Claude VS Code extension: the newest stable version on the Marketplace versus
// the newest one installed, and an upgrade through VS Code's own CLI. Chats pick the highest installed
// version on their next start (resolveClaude), so an upgrade needs no restart of this app.
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const { fromExtensions, cmpVersion } = require('./claude');
const { findCode } = require('./vscode');

const EXTENSION = 'anthropic.claude-code';
const PLATFORM = 'win32-x64';
const GALLERY = 'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery';
const LATEST_TTL_MS = 30 * 60 * 1000;
const POLL_MS = 6 * 60 * 60 * 1000;
const FOCUS_RECHECK_MS = 60 * 60 * 1000;
// `code --install-extension` can hang (a stuck download, a locked extension folder). Past this it is
// stopped, so `running` cannot stay true and block every later upgrade.
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

// Node's fetch, not Electron's net.fetch: the Marketplace answers net.fetch's Chromium request with 403.
const httpFetch = (url, opts) => fetch(url, opts);

// With `shell: true` the child is the cmd.exe wrapper; killing only it leaves code.cmd's process running.
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else child.kill('SIGTERM');
}

class Updates extends EventEmitter {
  constructor() {
    super();
    this.cache = null; // { version, published, at }
    this.error = null;
    this.checkedAt = 0;
    this.lastInstalled = null;
    this.timer = null;
    this.running = false;
    this.child = null; // the running `code --install-extension`, so stop() can end it
  }

  // CAS_FAKE_INSTALLED (dev aid) pretends an older version is installed, to show the update UI.
  installed() {
    if (process.env.CAS_FAKE_INSTALLED) return process.env.CAS_FAKE_INSTALLED;
    const x = fromExtensions();
    return x ? x.version : null;
  }

  async latest(force) {
    if (!force && this.cache && Date.now() - this.cache.at < LATEST_TTL_MS) return this.cache;
    const body = { filters: [{ criteria: [{ filterType: 7, value: EXTENSION }] }], flags: 17 };
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await httpFetch(GALLERY, {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json;api-version=7.2-preview.1' },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`Marketplace answered ${res.status}`);
      const data = await res.json();
      const ext = data.results && data.results[0] && data.results[0].extensions && data.results[0].extensions[0];
      if (!ext) throw new Error('The extension was not found on the Marketplace.');
      const stable = (ext.versions || []).filter((v) => (!v.targetPlatform || v.targetPlatform === PLATFORM)
        && !(v.properties || []).some((p) => p.key === 'Microsoft.VisualStudio.Code.PreRelease' && p.value === 'true'));
      stable.sort((a, b) => cmpVersion(b.version, a.version));
      if (!stable.length) throw new Error('No stable Windows version is listed.');
      this.cache = { version: stable[0].version, published: stable[0].lastUpdated || null, at: Date.now() };
      this.error = null;
      return this.cache;
    } catch (e) {
      this.error = e.name === 'AbortError' ? 'The Marketplace did not answer in time.' : e.message;
      return this.cache;
    } finally {
      clearTimeout(t);
      this.checkedAt = Date.now();
    }
  }

  async status(force) {
    const latest = await this.latest(force);
    const installed = this.installed();
    return {
      installed,
      latest: latest ? latest.version : null,
      published: latest ? latest.published : null,
      available: !!(latest && installed && cmpVersion(latest.version, installed) > 0),
      checkedAt: this.checkedAt,
      error: this.error,
      canUpgrade: !!findCode(),
      running: this.running,
    };
  }

  // Pushes a status when something changed: a newer version published, or a different version installed.
  async poll(force) {
    const s = await this.status(force);
    if (this.lastInstalled && s.installed && s.installed !== this.lastInstalled) this.emit('installed', { from: this.lastInstalled, to: s.installed });
    this.lastInstalled = s.installed;
    this.emit('status', s);
    return s;
  }

  start() {
    this.poll(false);
    this.timer = setInterval(() => this.poll(true), POLL_MS);
  }

  onFocus() {
    if (Date.now() - this.checkedAt > FOCUS_RECHECK_MS) this.poll(true);
    else if (this.installed() !== this.lastInstalled) this.poll(false);
  }

  stop() {
    clearInterval(this.timer);
    if (this.child) killTree(this.child);
  }

  upgrade() {
    if (this.running) return Promise.resolve({ ok: false, error: 'An upgrade is already running.' });
    const code = findCode();
    if (!code) return Promise.resolve({ ok: false, error: 'The VS Code command line (code) was not found. In VS Code run "Shell Command: Install \'code\' command in PATH".' });
    const from = this.installed();
    this.running = true;
    return new Promise((resolve) => {
      // Fixed arguments; code.cmd needs a shell to start on Windows.
      const cmd = `"${code}" --install-extension ${EXTENSION} --force`;
      const child = spawn(cmd, { shell: true, windowsHide: true });
      this.child = child;
      let settled = false;
      const finish = (result) => {
        if (settled) return false;
        settled = true;
        clearTimeout(deadline);
        this.running = false;
        if (this.child === child) this.child = null;
        resolve(result);
        return true;
      };
      const deadline = setTimeout(() => {
        killTree(child);
        finish({ ok: false, error: `The VS Code CLI did not finish within ${INSTALL_TIMEOUT_MS / 60000} minutes and was stopped.` });
      }, INSTALL_TIMEOUT_MS);
      let tail = '';
      const out = (d) => {
        const text = d.toString();
        tail = (tail + text).slice(-4000);
        this.emit('progress', text);
      };
      child.stdout.on('data', out);
      child.stderr.on('data', out);
      child.on('error', (e) => finish({ ok: false, error: e.message }));
      child.on('close', async (codeNum) => {
        if (settled) return; // already answered: the deadline stopped it
        if (codeNum) {
          finish({ ok: false, error: tail.trim().split(/\r?\n/).slice(-4).join('\n') || `The VS Code CLI exited with code ${codeNum}.` });
          return;
        }
        const to = this.installed();
        clearTimeout(deadline);
        this.running = false;
        if (this.child === child) this.child = null;
        await this.poll(false);
        finish({ ok: true, from, to });
      });
    });
  }
}

module.exports = { Updates };
