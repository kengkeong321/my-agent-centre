// Updates this app itself. CI publishes every push to main as a GitHub release in the public
// kengkeong321/my-agent-centre-releases repo (build.publish in package.json); electron-updater reads its
// latest.yml, downloads the new setup in the background, and installs it on restart or on the next quit.
// Only the installed (NSIS) build updates: a dev run (electron .) and the portable exe skip every check.
// It checks 10 s after launch and every 4 hours after that; the "Check for app update" menu item runs one now.
const { app } = require('electron');
const { EventEmitter } = require('events');

const FIRST_CHECK_MS = 10 * 1000;
const POLL_MS = 4 * 60 * 60 * 1000;

class SelfUpdate extends EventEmitter {
  constructor() {
    super();
    this.enabled = app.isPackaged && !process.env.PORTABLE_EXECUTABLE_DIR;
    this.state = 'idle'; // idle | checking | downloading | ready | error
    this.latest = null; // newest version the feed offered
    this.ready = null; // version downloaded and waiting for a restart
    this.percent = null;
    this.error = null;
    this.checkedAt = 0;
    this.first = null;
    this.timer = null;
    this.updater = null;
  }

  status() {
    return {
      enabled: this.enabled, current: app.getVersion(), state: this.state, latest: this.latest,
      ready: this.ready, percent: this.percent, error: this.error, checkedAt: this.checkedAt,
    };
  }

  set(patch) {
    Object.assign(this, patch);
    this.emit('status', this.status());
  }

  start() {
    if (!this.enabled) {
      console.log('selfupdate: skipped (not an installed build)');
      return;
    }
    const { autoUpdater } = require('electron-updater');
    this.updater = autoUpdater;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = { info: () => {}, warn: console.warn, error: console.error, debug: () => {} };
    autoUpdater.on('checking-for-update', () => this.set({ state: 'checking', error: null }));
    autoUpdater.on('update-not-available', () => this.set({ state: this.ready ? 'ready' : 'idle', checkedAt: Date.now() }));
    autoUpdater.on('update-available', (info) => this.set({ state: 'downloading', latest: info.version, percent: 0, checkedAt: Date.now() }));
    autoUpdater.on('download-progress', (p) => this.set({ state: 'downloading', percent: Math.round(p.percent) }));
    autoUpdater.on('update-downloaded', (info) => this.set({ state: 'ready', ready: info.version, latest: info.version, percent: null }));
    autoUpdater.on('error', (e) => {
      console.error('selfupdate:', e && e.message);
      this.set({ state: this.ready ? 'ready' : 'error', error: (e && e.message) || String(e), percent: null });
    });
    this.first = setTimeout(() => this.check(), FIRST_CHECK_MS);
    this.timer = setInterval(() => this.check(), POLL_MS);
  }

  async check() {
    if (!this.updater) return this.status();
    if (this.state === 'checking' || this.state === 'downloading') return this.status();
    try { await this.updater.checkForUpdates(); } catch { /* reported through the 'error' event */ }
    return this.status();
  }

  // Closes the app, runs the downloaded setup silently, and starts the new version.
  restart() {
    if (!this.updater || !this.ready) return { ok: false, error: 'No update is ready yet.' };
    setImmediate(() => this.updater.quitAndInstall(true, true));
    return { ok: true };
  }

  stop() {
    clearTimeout(this.first);
    clearInterval(this.timer);
    this.first = null;
    this.timer = null;
  }
}

module.exports = { SelfUpdate };
