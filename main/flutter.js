// Flutter helpers for a session's project folder: clean + pub get, device list, flutter run with
// hot reload / restart, and flutter logs. Each folder has two channels — 'run' (clean or run, one at a
// time) and 'logs' (the device log stream) — so logs can stream while the app runs. Output streams to the page.
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');

const WIN = process.platform === 'win32';
const SAFE_ARG = /^[\w.:@-]+$/;
const channelOf = (kind) => (kind === 'logs' ? 'logs' : 'run');

class Flutter extends EventEmitter {
  constructor() {
    super();
    this.procs = new Map(); // `${normalized cwd}|${channel}` -> { child, kind, stopped }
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
    if (!this.detect(cwd).ok) return { ok: false, error: 'No pubspec.yaml in this folder.' };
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
    next(0);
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

  devices(cwd) {
    return new Promise((resolve) => {
      const child = this.start(cwd && fs.existsSync(cwd) ? cwd : process.cwd(), ['devices', '--machine']);
      let text = '';
      child.stdout.on('data', (d) => { text += d; });
      child.on('error', (e) => resolve({ ok: false, error: e.message, devices: [] }));
      child.on('close', () => {
        const json = text.slice(text.indexOf('['), text.lastIndexOf(']') + 1);
        try {
          const list = JSON.parse(json).map((d) => ({ id: d.id, name: d.name, platform: d.targetPlatform || '', emulator: !!d.emulator }));
          resolve({ ok: true, devices: list });
        } catch {
          resolve({ ok: false, error: 'Could not read the device list from flutter devices.', devices: [] });
        }
      });
    });
  }

  stopAll() {
    for (const p of this.procs.values()) { p.stopped = true; this.kill(p.child); }
    this.procs.clear();
  }
}

module.exports = { Flutter, SAFE_ARG };
