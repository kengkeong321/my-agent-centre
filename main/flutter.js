// Flutter helpers for a session's project folder: clean + pub get, device list, flutter run with
// hot reload / restart, and flutter logs. Each folder has two channels — 'run' (clean or run, one at a
// time) and 'logs' (the device log stream) — so logs can stream while the app runs. Output streams to the page.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');

const WIN = process.platform === 'win32';
const SAFE_ARG = /^[\w.:@-]+$/;
const DEVICES_TIMEOUT = 30000;
const TRACK_RETRY = 5000;
const channelOf = (kind) => (kind === 'logs' ? 'logs' : 'run');

// The Android SDK's adb — the one flutter itself uses, so no second adb server gets started.
function sdkAdb() {
  const home = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT
    || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Android', 'Sdk');
  const adb = path.join(home, 'platform-tools', WIN ? 'adb.exe' : 'adb');
  return fs.existsSync(adb) ? adb : null;
}

// Start the adb server from a short-lived `adb start-server` before anything here talks to a device.
// Whatever adb client finds no server running forks it as its own child; if that client sits inside a
// tree this app later ends with `taskkill /T` (the device watcher, flutter devices, flutter run/logs,
// scrcpy), the server dies with it and every running `flutter run` loses its device. Started this way,
// the server's parent exits at once, so no tree kill can reach it. Never rejects.
const ADB_START_TIMEOUT = 15000;
function ensureAdbServer() {
  const adb = sdkAdb();
  if (!adb) return Promise.resolve();
  return new Promise((resolve) => {
    let child;
    try { child = spawn(adb, ['start-server'], { windowsHide: true, stdio: 'ignore' }); } catch { resolve(); return; }
    const timer = setTimeout(resolve, ADB_START_TIMEOUT);
    const done = () => { clearTimeout(timer); resolve(); };
    child.on('exit', done);
    child.on('error', done);
  });
}

class Flutter extends EventEmitter {
  constructor() {
    super();
    this.procs = new Map(); // `${normalized cwd}|${channel}` -> { child, kind, stopped }
    this.watchers = new Set(); // ids of pages showing the Flutter panel
    this.hooked = new Set(); // webContents ids whose 'destroyed' already stops their tracking
    this.tracker = null; // adb track-devices child while anyone watches
    this.trackRetry = null;
    this.trackStarting = false; // waiting on ensureAdbServer before the watcher spawns
  }

  key(cwd, channel = 'run') { return `${path.resolve(cwd).toLowerCase()}|${channel}`; }

  detect(cwd) {
    try {
      return { ok: !!cwd && fs.existsSync(path.join(cwd, 'pubspec.yaml')), running: this.status(cwd), logs: this.status(cwd, 'logs') === 'logs' };
    } catch { return { ok: false }; }
  }

  status(cwd, channel = 'run') {
    const p = cwd && this.procs.get(this.key(cwd, channel));
    return p ? p.kind : null;
  }

  // flutter is flutter.bat on Windows, which needs a shell to start; the shell gets one command line
  // built from arguments that are all fixed here or checked against SAFE_ARG.
  start(cwd, args) {
    const opts = { cwd, windowsHide: true, env: { ...process.env, NO_COLOR: '1' } };
    if (!WIN) return spawn('flutter', args, opts);
    return spawn(`flutter ${args.join(' ')}`, { ...opts, shell: true });
  }

  out(cwd, text, stream = 'out', channel = 'run') { this.emit('output', { cwd, stream, text, channel }); }

  run(cwd, kind, steps) {
    // flutter logs only reads the device, so it runs in any existing folder; clean and run need a project.
    if (kind === 'logs' ? !(cwd && fs.existsSync(cwd)) : !this.detect(cwd).ok) return { ok: false, error: kind === 'logs' ? 'Folder not found.' : 'No pubspec.yaml in this folder.' };
    const channel = channelOf(kind);
    const k = this.key(cwd, channel);
    if (this.procs.has(k)) return { ok: false, error: `flutter ${this.procs.get(k).kind} is already running here.` };
    const entry = { child: null, kind, stopped: false };
    this.procs.set(k, entry);
    this.emit('state', { cwd, channel, running: kind });
    const next = (i) => {
      if (i >= steps.length || entry.stopped) return this.finish(cwd, channel, 0);
      const args = steps[i];
      this.out(cwd, `\n$ flutter ${args.join(' ')}\n`, 'cmd', channel);
      const child = this.start(cwd, args);
      entry.child = child;
      child.stdout.on('data', (d) => this.out(cwd, d.toString(), 'out', channel));
      child.stderr.on('data', (d) => this.out(cwd, d.toString(), 'err', channel));
      child.on('error', (e) => { this.out(cwd, `${e.message}\n`, 'err', channel); this.finish(cwd, channel, 1); });
      child.on('close', (code) => {
        if (code && !entry.stopped) { this.out(cwd, `\nflutter ${args[0]} exited with code ${code}\n`, 'err', channel); return this.finish(cwd, channel, code); }
        next(i + 1);
      });
    };
    // clean never touches a device; run and logs do, so the adb server must exist outside their tree.
    if (kind === 'clean') next(0);
    else ensureAdbServer().then(() => next(0));
    return { ok: true };
  }

  finish(cwd, channel, code) {
    const k = this.key(cwd, channel);
    if (!this.procs.has(k)) return;
    this.procs.delete(k);
    this.emit('state', { cwd, channel, running: null, code });
  }

  cleanGet(cwd) { return this.run(cwd, 'clean', [['clean'], ['pub', 'get']]); }

  launch(cwd, deviceId) {
    if (!deviceId) return { ok: false, error: 'Pick a device first.' };
    if (!SAFE_ARG.test(deviceId)) return { ok: false, error: `Unexpected device id: ${deviceId}` };
    return this.run(cwd, 'run', [['run', '-d', deviceId]]);
  }

  // Device log stream (print / debugPrint from the app), whether or not it was started from here.
  logs(cwd, deviceId) {
    if (!deviceId) return { ok: false, error: 'Pick a device first.' };
    if (!SAFE_ARG.test(deviceId)) return { ok: false, error: `Unexpected device id: ${deviceId}` };
    return this.run(cwd, 'logs', [['logs', '-d', deviceId]]);
  }

  // r = hot reload, R = hot restart, q = quit.
  input(cwd, key) {
    const p = this.procs.get(this.key(cwd));
    if (!p || p.kind !== 'run' || !p.child || !['r', 'R', 'q'].includes(key)) return { ok: false };
    try { p.child.stdin.write(key); } catch { return { ok: false }; }
    return { ok: true };
  }

  stop(cwd, channel = 'run') {
    const k = this.key(cwd, channel);
    const p = this.procs.get(k);
    if (!p) return { ok: false };
    p.stopped = true;
    if (p.kind === 'run') this.input(cwd, 'q');
    // flutter run leaves dart.exe children behind if only the shell is killed; take down the tree.
    setTimeout(() => { if (this.procs.get(k) === p) this.kill(p.child); }, p.kind === 'run' ? 3000 : 0);
    return { ok: true };
  }

  kill(child) {
    if (!child || child.exitCode !== null) return;
    if (WIN) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    else child.kill('SIGTERM');
  }

  async devices(cwd) {
    await ensureAdbServer();
    return new Promise((resolve) => {
      const child = this.start(cwd && fs.existsSync(cwd) ? cwd : process.cwd(), ['devices', '--machine']);
      let text = '';
      let done = false;
      const end = (r) => { if (done) return; done = true; clearTimeout(timer); resolve(r); };
      // The list refreshes on its own now, so a stuck flutter devices must not hold it forever.
      const timer = setTimeout(() => {
        this.kill(child);
        end({ ok: false, error: 'flutter devices took too long to answer.', devices: [] });
      }, DEVICES_TIMEOUT);
      child.stdout.on('data', (d) => { text += d; });
      child.on('error', (e) => end({ ok: false, error: e.message, devices: [] }));
      child.on('close', () => {
        const json = text.slice(text.indexOf('['), text.lastIndexOf(']') + 1);
        try {
          const list = JSON.parse(json).map((d) => ({ id: d.id, name: d.name, platform: d.targetPlatform || '', emulator: !!d.emulator }));
          end({ ok: true, devices: list });
        } catch {
          end({ ok: false, error: 'Could not read the device list from flutter devices.', devices: [] });
        }
      });
    });
  }

  // Live device detection. While at least one page shows the Flutter panel, `adb track-devices` runs
  // and prints a block every time an Android device or emulator connects, disconnects or changes
  // state; each block becomes a 'devices-changed' event and the page re-reads flutter devices.
  track(id, on) {
    if (on) this.watchers.add(id);
    else this.watchers.delete(id);
    if (!this.watchers.size) { this.untrack(); return { ok: true }; }
    if (!sdkAdb()) return { ok: false, reason: 'no-adb' };
    this.startTracker();
    return { ok: true };
  }

  // track() for the page in webContents wc: a closed window stops watching.
  trackWindow(wc, on) {
    const id = wc.id;
    if (!this.hooked.has(id)) {
      this.hooked.add(id);
      wc.once('destroyed', () => { this.hooked.delete(id); this.track(id, false); });
    }
    return this.track(id, !!on);
  }

  startTracker() {
    if (this.tracker || this.trackRetry || this.trackStarting || !this.watchers.size) return;
    const adb = sdkAdb();
    if (!adb) return;
    this.trackStarting = true;
    ensureAdbServer().then(() => {
      this.trackStarting = false;
      if (!this.tracker && this.watchers.size) this.spawnTracker(adb);
    });
  }

  spawnTracker(adb) {
    let child;
    try {
      child = spawn(adb, ['track-devices'], { windowsHide: true });
    } catch { this.retryTracker(); return; }
    this.tracker = child;
    child.stdout.on('data', () => this.emit('devices-changed'));
    child.stderr.on('data', () => {});
    child.on('error', () => {});
    child.on('close', () => {
      if (this.tracker !== child) return;
      this.tracker = null;
      this.retryTracker();
    });
  }

  // adb exits when its server is killed (adb kill-server, SDK update); come back while still wanted.
  retryTracker() {
    if (!this.watchers.size || this.trackRetry) return;
    this.trackRetry = setTimeout(() => { this.trackRetry = null; this.startTracker(); }, TRACK_RETRY);
  }

  untrack() {
    clearTimeout(this.trackRetry);
    this.trackRetry = null;
    const child = this.tracker;
    this.tracker = null;
    // The watcher process only, never its tree: an adb server it forked is shared with flutter run.
    if (child && child.exitCode === null) { try { child.kill(); } catch { /* already gone */ } }
  }

  stopAll() {
    for (const p of this.procs.values()) { p.stopped = true; this.kill(p.child); }
    this.procs.clear();
    this.watchers.clear();
    this.untrack();
  }
}

module.exports = { Flutter, SAFE_ARG, sdkAdb, ensureAdbServer };
