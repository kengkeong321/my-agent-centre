// VS Code itself (stable, Windows): which one is installed, what the update service offers for it, and
// the same background update VS Code runs for itself — the setup is downloaded into VS Code's own update
// cache and started beside the running copy, so VS Code switches to the new version the next time it
// restarts. The app never closes VS Code by itself; restart() does that only when the user asks.
//
// Layout of the user setup (versioned since 1.13x): <root>\Code.exe, <root>\bin\code.cmd, and one folder
// per installed commit, <root>\<commit10>\resources\app\{product,package}.json; bin\code.cmd names the
// active one. A staged update leaves <root>\updating_version (the new commit) and <root>\new_Code.exe
// until the setup swaps them in. The setup is driven exactly as VS Code's updateService.win32.ts does it:
// cache dir %TEMP%\vscode-<quality>-<target>-<arch>, installer CodeSetup-<quality>-<commit>.exe, a .flag
// file whose absence at swap time means "relaunch VS Code afterwards", and the progress / cancel /
// session-end files the setup (build/win32/code.iss) reads and writes.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile, execFileSync } = require('child_process');
const { EventEmitter, once } = require('events');
const { finished } = require('stream/promises');
const { cmpVersion } = require('./claude');

const FEED_TTL_MS = 30 * 60 * 1000;
const POLL_MS = 6 * 60 * 60 * 1000;
const FOCUS_RECHECK_MS = 60 * 60 * 1000;
const STAGE_WATCH_MS = 2000;
const AUTO_RETRY_MS = 60 * 60 * 1000;
const SETUP_DEADLINE_MS = 10 * 60 * 1000;
const DOWNLOAD_IDLE_MS = 60 * 1000;
const DOWNLOAD_PAGE = 'https://code.visualstudio.com/Download';
const DEFAULT_UPDATE_URL = 'https://update.code.visualstudio.com';
const WIN = process.platform === 'win32';
// Inno setups for VS Code (VS Code's own cached one, a manual download, and the swap helper).
const SETUP_IMAGE = /^(CodeSetup-stable-|VSCodeUserSetup|VSCodeSetup|inno_updater)/i;

const exists = (p) => { try { fs.accessSync(p); return true; } catch { return false; } };
const readText = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const rmQuiet = (p) => { try { fs.unlinkSync(p); } catch { /* absent or busy */ } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const localAppData = () => process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const sameCommit = (a, b) => !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();

// ───── Finding VS Code ────────────────────────────────────────────────────
// The VS Code command line: where/which, preferring the .cmd shim, then the user setup's default folder.
function findCode() {
  try {
    const out = execFileSync(WIN ? 'where' : 'which', ['code'], { encoding: 'utf8', windowsHide: true });
    const found = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    const cmd = found.find((x) => /\.cmd$/i.test(x)) || found[0];
    if (cmd) return cmd;
  } catch { /* not on PATH */ }
  const guess = path.join(localAppData(), 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd');
  return fs.existsSync(guess) ? guess : null;
}

// The machine field of the PE header: which VS Code build this is, not which arch this app runs on.
function readPeArch(exe) {
  let fd;
  try {
    fd = fs.openSync(exe, 'r');
    const head = Buffer.alloc(64);
    fs.readSync(fd, head, 0, 64, 0);
    const pe = Buffer.alloc(6);
    fs.readSync(fd, pe, 0, 6, head.readUInt32LE(0x3c));
    if (pe.readUInt32LE(0) !== 0x00004550) return 'x64'; // "PE\0\0"
    return { 0x8664: 'x64', 0xaa64: 'arm64', 0x14c: 'ia32' }[pe.readUInt16LE(4)] || 'x64';
  } catch { return 'x64'; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function sha256Of(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

// Rows of tasklist as { image, pid }; "INFO: No tasks…" and failures give [].
function tasklist(image) {
  return new Promise((resolve) => {
    const args = ['/FO', 'CSV', '/NH', ...(image ? ['/FI', `IMAGENAME eq ${image}`] : [])];
    execFile('tasklist', args, { windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
      if (err) return resolve([]);
      const rows = [];
      for (const line of String(out).split(/\r?\n/)) {
        const m = /^"([^"]*)","(\d+)"/.exec(line);
        if (m) rows.push({ image: m[1], pid: Number(m[2]) });
      }
      resolve(rows);
    });
  });
}
// ─────────────────────────────────────────────────────────

class VsCode extends EventEmitter {
  // getConfig: () => config.vscode ({ autoUpdate }); Settings may override it per machine (setPrefs).
  constructor(getConfig) {
    super();
    this.getConfig = getConfig || (() => ({}));
    this.cache = null; // { none } for "up to date", else { version, commit, url, sha256, published, raw }, plus at / forCommit
    this.error = null; // last update-service error
    this.failure = null; // last update / restart failure, shown on the card until the next success
    this.checkedAt = 0;
    this.lastVersion = null;
    this.lastRoot = null;
    this.phase = 'idle';
    this.pct = null;
    this.busy = false;
    this.prefs = {};
    this.prefsReady = false; // no automatic download before the page has sent its Settings
    this.autoFailedAt = 0;
    this.timer = null;
    this.stageTimer = null;
    this.lastStageSeen = null;
    this.fakeStaged = null; // CAS_FAKE_VSCODE simulation state
    this.fakeVersion = null;
  }

  opts() { return { autoUpdate: true, ...(this.getConfig() || {}), ...this.prefs }; }

  // ───── Detection ────────────────────────────────────────────────────
  // CAS_FAKE_VSCODE=<version>[:<commit>] (dev aid) pretends that version is installed and asks the update
  // service with a commit it does not know, so the newest release shows as available; "none" hides VS Code.
  detect() {
    const fake = process.env.CAS_FAKE_VSCODE;
    const missing = { found: false, root: null, kind: null, version: null, commit: null, staged: null, codeCmd: null, error: null };
    if (fake === 'none') return missing;
    const codeCmd = findCode();
    let root = codeCmd ? path.dirname(path.dirname(codeCmd)) : null;
    if (!root || !exists(path.join(root, 'Code.exe'))) {
      root = [path.join(localAppData(), 'Programs', 'Microsoft VS Code'), path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft VS Code')]
        .find((c) => exists(path.join(c, 'Code.exe'))) || null;
    }
    if (!root) return missing;
    const productOf = (dir) => path.join(dir, 'resources', 'app', 'product.json');
    const staging = (readText(path.join(root, 'updating_version')) || '').trim();
    let active = null;
    const m = /\\([0-9a-f]{10})\\resources\\app\\out\\cli\.js/i.exec(readText(path.join(root, 'bin', 'code.cmd')) || '');
    if (m && exists(productOf(path.join(root, m[1])))) active = path.join(root, m[1]);
    else if (exists(productOf(root))) active = root; // layout before versioned folders
    else {
      let dirs = [];
      try { dirs = fs.readdirSync(root).filter((d) => /^[0-9a-f]{10}$/i.test(d) && exists(productOf(path.join(root, d)))); } catch { /* unreadable */ }
      const pick = dirs.find((d) => d.toLowerCase() !== staging.slice(0, 10).toLowerCase()) || dirs[0];
      if (pick) active = path.join(root, pick);
    }
    const prod = active && readJson(productOf(active));
    const pkg = active && readJson(path.join(active, 'resources', 'app', 'package.json'));
    if (!prod || !pkg) return { ...missing, found: true, root, codeCmd, error: 'VS Code is installed but its version could not be read.' };
    if (prod.quality && prod.quality !== 'stable') return missing; // Insiders / Exploration are not handled
    const target = prod.target || null; // 'user' | 'system' from the setup build; absent for the zip
    const d = {
      found: true, root, codeCmd, error: null,
      kind: target === 'user' ? 'user' : target === 'system' || exists(path.join(root, 'unins000.exe')) ? 'system' : 'archive',
      target: target || 'archive',
      arch: readPeArch(path.join(root, 'Code.exe')),
      quality: prod.quality || 'stable',
      updateUrl: prod.updateUrl || DEFAULT_UPDATE_URL,
      version: pkg.version || null,
      commit: prod.commit || null,
      staged: null,
    };
    if (/^[0-9a-f]{40}$/i.test(staging) && !sameCommit(staging, d.commit)) {
      const sp = readJson(path.join(root, staging.slice(0, 10), 'resources', 'app', 'package.json'));
      const meta = sp ? null : readJson(path.join(this.cachePath(d), 'update-metadata.json'));
      d.staged = { commit: staging, version: (sp && sp.version) || (meta && sameCommit(meta.version, staging) && meta.productVersion) || null };
    }
    if (fake) {
      const [fv, fc] = fake.split(':');
      d.version = this.fakeVersion || fv;
      d.commit = fc || '0'.repeat(40);
      d.staged = this.fakeStaged;
    }
    return d;
  }

  // VS Code's own names for the update feed and its cache, so both updaters see the same files.
  platformId(d) { return `win32-${d.arch}${d.kind === 'user' ? '-user' : d.kind === 'archive' ? '-archive' : ''}`; }
  cachePath(d) { return path.join(os.tmpdir(), `vscode-${d.quality}-${d.target}-${d.arch}`); }
  setupFiles(d, commit) {
    const cache = this.cachePath(d);
    return {
      cache,
      exe: path.join(cache, `CodeSetup-${d.quality}-${commit}.exe`),
      flag: path.join(cache, `CodeSetup-${d.quality}-${commit}.flag`),
      progress: path.join(cache, 'update-progress'),
      cancel: path.join(cache, 'cancel.flag'),
      sessionEnd: path.join(cache, 'session-ending.flag'),
      relaunch: path.join(cache, `relaunch-args-${commit}`),
      meta: path.join(cache, 'update-metadata.json'),
    };
  }

  async isRunning() { return (await tasklist('Code.exe')).length > 0; }
  async setupRunning() { return (await tasklist()).some((r) => SETUP_IMAGE.test(r.image) && !/insider/i.test(r.image)); }

  // Asks VS Code to close (no /F: its windows get WM_CLOSE, hot exit keeps the work) and waits up to 30 s.
  async closeCode() {
    await new Promise((resolve) => execFile('taskkill', ['/IM', 'Code.exe'], { windowsHide: true }, () => resolve()));
    const until = Date.now() + 30000;
    while (Date.now() < until) {
      if (!(await this.isRunning())) return true;
      await sleep(1000);
    }
    return !(await this.isRunning());
  }
  // ─────────────────────────────────────────────────────────

  // ───── Update service ────────────────────────────────────────────────────
  async latest(d, force) {
    if (!force && this.cache && Date.now() - this.cache.at < FEED_TTL_MS && sameCommit(this.cache.forCommit, d.commit)) return this.cache.none ? null : this.cache;
    const keep = () => (this.cache && !this.cache.none && sameCommit(this.cache.forCommit, d.commit) ? this.cache : null);
    if (!d.commit) {
      this.error = 'This VS Code build has no commit id, so the update service cannot be asked.';
      this.checkedAt = Date.now();
      return keep();
    }
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15000);
    try {
      const res = await fetch(`${d.updateUrl}/api/update/${this.platformId(d)}/${d.quality}/${d.commit}`, { signal: ctl.signal, headers: { Accept: 'application/json' } });
      if (res.status === 204) {
        this.cache = { none: true, at: Date.now(), forCommit: d.commit };
        this.error = null;
        return null;
      }
      if (!res.ok) throw new Error(`The VS Code update service answered ${res.status}.`);
      const j = await res.json();
      if (!j || !j.url || !j.version) throw new Error('The VS Code update service gave an unexpected answer.');
      this.cache = {
        version: j.productVersion || j.name, commit: j.version, url: j.url, sha256: j.sha256hash || null,
        published: j.timestamp || null, raw: j, at: Date.now(), forCommit: d.commit,
      };
      this.error = null;
      return this.cache;
    } catch (e) {
      this.error = e.name === 'AbortError' ? 'The VS Code update service did not answer in time.' : e.message;
      return keep();
    } finally {
      clearTimeout(t);
      this.checkedAt = Date.now();
    }
  }

  async status(force) {
    const d = this.detect();
    const base = {
      phase: this.phase, pct: this.pct, checkedAt: this.checkedAt, autoUpdate: this.opts().autoUpdate !== false,
      failure: this.failure, downloadPage: DOWNLOAD_PAGE,
    };
    if (!d.found) {
      return { ...base, found: false, root: null, kind: null, arch: null, version: null, commit: null, running: false, setupRunning: false, latest: null, available: false, staged: null, error: d.error, canUpdate: false };
    }
    this.lastRoot = d.root;
    const [latest, running, setupRunning] = await Promise.all([d.commit ? this.latest(d, force) : null, this.isRunning(), this.setupRunning()]);
    const staged = d.staged && !sameCommit(d.staged.commit, d.commit) ? d.staged : null;
    const available = !!(latest && d.version && cmpVersion(latest.version, d.version) > 0 && !(staged && sameCommit(staged.commit, latest.commit)));
    return {
      ...base, found: true, root: d.root, kind: d.kind, arch: d.arch, version: d.version, commit: d.commit, running, setupRunning,
      latest: latest ? { version: latest.version, commit: latest.commit, url: latest.url, sha256: latest.sha256, published: latest.published } : null,
      available, staged, error: d.error || this.error,
      canUpdate: !!(latest && d.kind !== 'archive' && !(d.kind === 'system' && running)),
    };
  }

  // Pushes a status; 'installed' when the active version changed (our restart, or VS Code's own update).
  async poll(force) {
    const s = await this.status(force);
    if (this.lastVersion && s.version && s.version !== this.lastVersion) this.emit('installed', { from: this.lastVersion, to: s.version });
    if (s.version) this.lastVersion = s.version;
    this.emit('status', s);
    this.syncStageWatch(s);
    this.maybeAuto(s);
    return s;
  }

  // Downloads and stages by itself; never restarts VS Code. Waits for the page's Settings first, so a
  // switched-off auto update is not overridden by the defaults at every launch.
  maybeAuto(s) {
    if (!this.prefsReady || process.env.CAS_FAKE_VSCODE || this.busy || this.phase !== 'idle') return;
    if (!s.found || !s.autoUpdate || !s.available || s.staged || s.kind !== 'user' || s.setupRunning) return;
    if (Date.now() - this.autoFailedAt < AUTO_RETRY_MS) return;
    this.update({ manual: false }).then((r) => { if (!r.ok) this.autoFailedAt = Date.now(); });
  }

  setPrefs(p) {
    this.prefs = { ...(p || {}) };
    const first = !this.prefsReady;
    this.prefsReady = true;
    if (first) this.poll(false);
    else this.status(false).then((s) => this.emit('status', s)).catch(() => {});
  }

  // While an update is staged or running, watch updating_version so a swap VS Code finishes on its own
  // (the user quit VS Code) is noticed within seconds.
  syncStageWatch(s) {
    const need = s.found && (!!s.staged || this.phase !== 'idle' || this.busy);
    if (need && !this.stageTimer) {
      this.lastStageSeen = exists(path.join(s.root, 'updating_version'));
      this.stageTimer = setInterval(() => {
        if (!this.lastRoot) return;
        const now = exists(path.join(this.lastRoot, 'updating_version'));
        if (now !== this.lastStageSeen) {
          this.lastStageSeen = now;
          this.poll(false);
        }
      }, STAGE_WATCH_MS);
    } else if (!need && this.stageTimer) {
      clearInterval(this.stageTimer);
      this.stageTimer = null;
    }
  }

  start() {
    this.poll(false);
    this.timer = setInterval(() => this.poll(true), POLL_MS);
  }

  onFocus() {
    if (Date.now() - this.checkedAt > FOCUS_RECHECK_MS) this.poll(true);
    else {
      const d = this.detect();
      if (d.found && d.version !== this.lastVersion) this.poll(false);
    }
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.stageTimer);
    this.stageTimer = null;
  }

  setPhase(phase, pct) {
    const changed = phase !== this.phase;
    if (!changed && pct === this.pct) return;
    this.phase = phase;
    this.pct = pct;
    this.emit('progress', { phase, pct });
    if (changed) this.status(false).then((s) => this.emit('status', s)).catch(() => {});
  }
  // ─────────────────────────────────────────────────────────

  // ───── Update ────────────────────────────────────────────────────
  // Downloads the newest setup and installs it beside the running VS Code. Resolves { staged: true } when
  // the new version waits for a restart, { applied: true } when VS Code was not running and the swap is
  // already done. manual: false is the automatic path, which leaves system-wide installs alone (UAC).
  async update({ manual = false } = {}) {
    if (this.busy || this.phase !== 'idle') return { ok: false, error: 'An update is already running.' };
    const d = this.detect();
    if (!d.found) return { ok: false, error: 'VS Code was not found.' };
    if (d.kind === 'archive') return { ok: false, error: `This VS Code was installed from a zip. Download the new version from ${DOWNLOAD_PAGE}.` };
    const latest = await this.latest(d, false);
    if (!latest) return { ok: false, error: this.error || 'VS Code is up to date.' };
    if (d.staged && sameCommit(d.staged.commit, latest.commit)) return { ok: true, staged: true };
    if (process.env.CAS_FAKE_VSCODE) return this.simulateUpdate(latest);
    if (await this.setupRunning()) return { ok: false, error: 'A VS Code setup is already running. Let it finish, or restart VS Code to apply the downloaded update.' };
    if (d.kind === 'system' && !manual) return { ok: false, error: 'System-wide installs update only from the Updates window.' };
    if (d.kind === 'system' && await this.isRunning()) return { ok: false, error: 'Close VS Code first: a system-wide install cannot update while VS Code is running.' };
    this.busy = true;
    try {
      const exe = await this.download(d, latest);
      await verifyInstaller(exe);
      const r = d.kind === 'system' ? await this.installSystem(d, latest, exe) : await this.stage(d, latest, exe);
      this.failure = null;
      return r;
    } catch (e) {
      this.failure = e.message;
      return { ok: false, error: e.message };
    } finally {
      this.busy = false;
      this.setPhase('idle', null);
      await this.poll(false);
    }
  }

  // Into VS Code's cache under VS Code's name, so a copy VS Code already fetched is reused and VS Code can
  // finish a stage from our copy after a reboot. Streams to .part, checks sha256, renames.
  async download(d, latest) {
    if (!latest.sha256) throw new Error('The update service gave no checksum for this installer, so it was not downloaded.');
    const f = this.setupFiles(d, latest.commit);
    fs.mkdirSync(f.cache, { recursive: true });
    const part = `${f.exe}.part`;
    const writeMeta = () => { try { fs.writeFileSync(f.meta, JSON.stringify(latest.raw || {})); } catch { /* best effort */ } };
    if (exists(f.exe)) {
      if (latest.sha256 && await sha256Of(f.exe) === latest.sha256) { writeMeta(); return f.exe; }
      rmQuiet(f.exe);
    }
    rmQuiet(part);
    this.setPhase('downloading', 0);
    const ctl = new AbortController();
    let idle = setTimeout(() => ctl.abort(), DOWNLOAD_IDLE_MS);
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(part);
    try {
      const res = await fetch(latest.url, { signal: ctl.signal });
      if (!res.ok || !res.body) throw new Error(`The download answered ${res.status}.`);
      const total = Number(res.headers.get('content-length')) || 0;
      let got = 0;
      for await (const chunk of res.body) {
        clearTimeout(idle);
        idle = setTimeout(() => ctl.abort(), DOWNLOAD_IDLE_MS);
        hash.update(chunk);
        got += chunk.length;
        if (!out.write(chunk)) await once(out, 'drain');
        if (total) this.setPhase('downloading', Math.min(99, Math.floor((got * 100) / total)));
      }
      out.end();
      await finished(out);
      if (latest.sha256 && hash.digest('hex') !== latest.sha256) throw new Error('The downloaded installer did not match its checksum.');
      try {
        fs.renameSync(part, f.exe);
      } catch (e) {
        // VS Code may have finished its own download of the same file meanwhile.
        if (!(exists(f.exe) && latest.sha256 && await sha256Of(f.exe) === latest.sha256)) throw e;
      }
      this.setPhase('downloading', 100);
      writeMeta();
      return f.exe;
    } catch (e) {
      out.destroy();
      rmQuiet(part);
      throw e.name === 'AbortError' ? new Error('The download stalled.') : e;
    } finally {
      clearTimeout(idle);
    }
  }

  // The background-mode setup, with VS Code's own switches and files (see the header comment).
  spawnSetup(exe, f) {
    const args = [
      '/verysilent', '/log', `/update="${f.flag}"`, `/progress="${f.progress}"`, `/sessionend="${f.sessionEnd}"`,
      `/cancel="${f.cancel}"`, '/nocloseapplications', '/mergetasks=runcode,!desktopicon,!quicklaunchicon', `/relaunchargs="${f.relaunch}"`,
    ];
    return spawn(exe, args, {
      detached: true, stdio: 'ignore', windowsVerbatimArguments: true, windowsHide: true,
      env: { ...process.env, __COMPAT_LAYER: 'RunAsInvoker' },
    });
  }

  async stage(d, latest, exe) {
    const f = this.setupFiles(d, latest.commit);
    for (const p of [f.cancel, f.progress, f.relaunch]) rmQuiet(p);
    fs.writeFileSync(f.flag, 'flag'); // present at swap time = do not relaunch VS Code
    this.setPhase('installing', 0);
    const child = this.spawnSetup(exe, f);
    let exited = false;
    let spawnErr = null;
    child.once('exit', () => { exited = true; });
    child.once('error', (e) => { spawnErr = e; exited = true; });
    child.unref();
    const uv = path.join(d.root, 'updating_version');
    const deadline = Date.now() + SETUP_DEADLINE_MS;
    for (;;) {
      await sleep(500);
      if (spawnErr) throw new Error(`The VS Code setup could not be started: ${spawnErr.message}`);
      const txt = readText(f.progress);
      if (txt) {
        const [cur, max] = txt.split(',').map(Number);
        if (max > 0) this.setPhase('installing', Math.min(99, Math.floor((cur * 100) / max)));
      }
      if (sameCommit((readText(uv) || '').trim(), latest.commit)) break;
      if (exited) {
        if (sameCommit(this.detect().commit, latest.commit)) return { ok: true, applied: true };
        throw new Error('The VS Code setup exited before installing. Check the newest "Setup Log" file in %TEMP%.');
      }
      if (Date.now() > deadline) throw new Error('The VS Code setup did not finish in 10 minutes.');
    }
    this.setPhase('installing', 100);
    if (!(await this.isRunning())) {
      // Nothing holds the setup back: it swaps right away and leaves VS Code closed (the flag file is there).
      const until = Date.now() + 90000;
      while (exists(uv) && Date.now() < until) await sleep(1000);
      if (!exists(uv)) return { ok: true, applied: true };
    }
    return { ok: true, staged: true };
  }

  // System-wide install: a plain silent setup through UAC, only while VS Code is closed.
  async installSystem(d, latest, exe) {
    this.setPhase('installing', null);
    const quoted = exe.replace(/'/g, "''");
    const code = await new Promise((resolve) => {
      execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        `Start-Process -FilePath '${quoted}' -ArgumentList '/VERYSILENT','/NORESTART','/MERGETASKS=!runcode' -Verb RunAs -Wait`],
      { windowsHide: true }, (err) => resolve(err ? (err.code || 1) : 0));
    });
    if (code !== 0) throw new Error('Windows did not allow the installer to run (permission declined?).');
    if (!sameCommit(this.detect().commit, latest.commit)) throw new Error('The installer finished but VS Code did not change. See the newest "Setup Log" in %TEMP%.');
    return { ok: true, applied: true };
  }

  // Finishes a staged update: lets the waiting setup relaunch VS Code (flag file removed), asks VS Code
  // to close, and waits for the swap. Never force-kills; an unsaved-files prompt in VS Code wins.
  async restart() {
    if (this.busy || this.phase !== 'idle') return { ok: false, error: 'An update is still running.' };
    const d = this.detect();
    if (!d.found || !d.staged || sameCommit(d.staged.commit, d.commit)) return { ok: false, error: 'No downloaded VS Code update is waiting.' };
    if (process.env.CAS_FAKE_VSCODE) return this.simulateRestart(d);
    const f = this.setupFiles(d, d.staged.commit);
    const uv = path.join(d.root, 'updating_version');
    this.busy = true;
    this.setPhase('restarting', null);
    try {
      rmQuiet(f.flag);
      rmQuiet(f.relaunch);
      if (!(await this.setupRunning())) {
        // The waiting setup is gone (reboot, crash): run the cached one again; it swaps and relaunches.
        if (!exists(f.exe)) throw new Error('The downloaded installer is gone. Click Update VS Code to download it again.');
        await verifyInstaller(f.exe);
        const child = this.spawnSetup(f.exe, f);
        child.once('error', () => {});
        child.unref();
        const until = Date.now() + 60000;
        while (!(await this.setupRunning()) && Date.now() < until) await sleep(1000);
        if (!(await this.setupRunning())) throw new Error('The VS Code setup did not start.');
      }
      if (await this.isRunning() && !(await this.closeCode())) {
        try { fs.writeFileSync(f.flag, 'flag'); } catch { /* best effort */ }
        this.failure = 'VS Code is waiting for you (unsaved changes?). Finish there, then try again.';
        return { ok: false, waiting: true, error: this.failure };
      }
      let until = Date.now() + 90000;
      while (exists(uv) && Date.now() < until) await sleep(1000);
      if (exists(uv)) throw new Error('VS Code is still being updated. If it does not finish in a minute, start VS Code: it completes the update itself.');
      until = Date.now() + 15000;
      while (await this.setupRunning() && Date.now() < until) await sleep(1000);
      until = Date.now() + 10000;
      while (!(await this.isRunning()) && Date.now() < until) await sleep(1000);
      if (!(await this.isRunning())) spawn(path.join(d.root, 'Code.exe'), [], { detached: true, stdio: 'ignore' }).unref();
      this.failure = null;
      return { ok: true };
    } catch (e) {
      this.failure = e.message;
      return { ok: false, error: e.message };
    } finally {
      this.busy = false;
      this.setPhase('idle', null);
      await this.poll(false);
    }
  }
  // ─────────────────────────────────────────────────────────

  // ───── CAS_FAKE_VSCODE simulation ────────────────────────────────────────────────────
  async simulateUpdate(latest) {
    this.busy = true;
    try {
      for (let p = 0; p <= 100; p += 5) { this.setPhase('downloading', p); await sleep(250); }
      for (let p = 0; p <= 100; p += 10) { this.setPhase('installing', p); await sleep(350); }
      this.fakeStaged = { version: latest.version, commit: latest.commit };
      return { ok: true, staged: true };
    } finally {
      this.busy = false;
      this.setPhase('idle', null);
      await this.poll(false);
    }
  }

  async simulateRestart(d) {
    this.busy = true;
    this.setPhase('restarting', null);
    try {
      await sleep(2000);
      this.fakeVersion = d.staged.version;
      this.fakeStaged = null;
      return { ok: true };
    } finally {
      this.busy = false;
      this.setPhase('idle', null);
      await this.poll(false);
    }
  }
  // ─────────────────────────────────────────────────────────
}

// ───── Installer signature ────────────────────────────────────────────────────
// The setup runs with this user's rights, or elevated for a system-wide install, so it must be Microsoft's
// own: Windows reports a valid Authenticode signature whose certificate names Microsoft. The path reaches
// PowerShell through the environment, so it needs no quoting.
function installerSignature(exe) {
  const script = '$s = Get-AuthenticodeSignature -LiteralPath $env:CDT_SETUP; "$($s.Status)|$($s.SignerCertificate.Subject)"';
  return new Promise((resolve) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 60000, encoding: 'utf8', env: { ...process.env, CDT_SETUP: exe } },
      (err, out) => resolve(err ? '' : String(out).trim()));
  });
}
const trustedSignature = (sig) => /^Valid\|/.test(sig) && /\bO=Microsoft Corporation\b/i.test(sig);
async function verifyInstaller(exe, read = installerSignature) {
  if (!trustedSignature(await read(exe))) throw new Error('The downloaded installer is not signed by Microsoft, so it was not run.');
}
// ─────────────────────────────────────────────────────────

// ───── Open a session ────────────────────────────────────────────────────
// Brings the user to a VS Code session that is waiting on them. The extension's documented handler
// (vscode://anthropic.claude-code/open?session=) only finds sessions of the workspace in the active
// window, so the session's folder is opened/focused first, then the session tab.
// A prompt rides along in the same URI (the extension's /open takes session and prompt), which is how
// the app hands a message to a session VS Code is busy running.
// deps: validate (folders.validate), openExternal (shell.openExternal), waitMs between the two opens.
async function openSession({ project, sessionId, prompt }, { validate, openExternal, waitMs = 1500 }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return { ok: false, error: 'Unknown session id.' };
  const v = validate(project);
  if (!v.ok) return v;
  const p = prompt ? `&prompt=${encodeURIComponent(String(prompt).slice(0, 8000))}` : '';
  try {
    await openExternal(`vscode://file/${encodeURI(v.path.replace(/\\/g, '/'))}`);
    await sleep(waitMs);
    await openExternal(`vscode://anthropic.claude-code/open?session=${encodeURIComponent(sessionId)}${p}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `Could not open VS Code: ${e.message}` };
  }
}
// ─────────────────────────────────────────────────────────

module.exports = { VsCode, findCode, openSession, verifyInstaller, trustedSignature };
