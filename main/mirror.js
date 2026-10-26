// Screen mirroring for Android devices through scrcpy, one window per device. scrcpy is found on PATH
// or in its winget package folder; the Android SDK's adb is handed to it (ADB) so its own bundled adb
// doesn't restart the adb server flutter is using.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync, execFile } = require('child_process');
const { EventEmitter } = require('events');
const { SAFE_ARG, sdkAdb, ensureAdbServer } = require('./flutter');

const WIN = process.platform === 'win32';
const INSTALL_HINT = 'scrcpy was not found. Install it with: winget install Genymobile.scrcpy';

function onPath(name) {
  try {
    const out = execFileSync(WIN ? 'where' : 'which', [name], { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || null;
  } catch { return null; }
}

function fromWinget() {
  const root = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Packages');
  let best = null;
  let pkgs = [];
  try { pkgs = fs.readdirSync(root).filter((d) => /^Genymobile\.scrcpy/i.test(d)); } catch { return null; }
  for (const p of pkgs) {
    let subs = [];
    try { subs = fs.readdirSync(path.join(root, p)); } catch { continue; }
    for (const s of subs) {
      const m = /^scrcpy-win64-v?([\d.]+)/i.exec(s);
      const exe = path.join(root, p, s, 'scrcpy.exe');
      if (!m || !fs.existsSync(exe)) continue;
      if (!best || m[1].localeCompare(best.version, undefined, { numeric: true }) > 0) best = { path: exe, version: m[1] };
    }
  }
  return best && best.path;
}

class Mirror extends EventEmitter {
  constructor() {
    super();
    this.procs = new Map(); // device id -> child
  }

  find() { return onPath('scrcpy') || fromWinget(); }

  running() { return [...this.procs.keys()]; }

  // audio: where the phone's sound plays. 'phone' keeps it on the phone (--no-audio), 'both' plays it on
  // the phone and the PC (--audio-dup, Android 13+), anything else forwards it to the PC (scrcpy's default).
  async start(deviceId, name, audio) {
    if (!deviceId || !SAFE_ARG.test(deviceId)) return { ok: false, error: 'Pick an Android device first.' };
    if (this.procs.has(deviceId)) return { ok: true, already: true };
    const exe = this.find();
    if (!exe) return { ok: false, error: INSTALL_HINT };
    // Stop kills scrcpy's whole tree, so the adb server must not be one of its children.
    await ensureAdbServer();
    if (this.procs.has(deviceId)) return { ok: true, already: true };
    const env = { ...process.env };
    const adb = sdkAdb();
    if (adb) env.ADB = adb;
    const title = `${String(name || deviceId).replace(/[^\w .()·-]/g, '')} · Claude Dev Tool`;
    const args = ['-s', deviceId, '--window-title', title];
    if (audio === 'phone') args.push('--no-audio');
    else if (audio === 'both') args.push('--audio-dup');
    let child;
    try {
      child = spawn(exe, args,{ cwd: path.dirname(exe), env, windowsHide: false });
    } catch (e) { return { ok: false, error: e.message }; }
    this.procs.set(deviceId, child);
    let tail = '';
    const keep = (d) => { tail = (tail + d.toString()).slice(-2000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('error', (e) => { tail += e.message; });
    child.on('close', (code) => {
      if (this.procs.get(deviceId) === child) this.procs.delete(deviceId);
      const error = code ? (tail.split(/\r?\n/).filter((l) => /error|ERROR|failed/i.test(l)).slice(-3).join('\n') || `scrcpy exited with code ${code}`) : null;
      this.emit('state', { deviceId, running: false, error });
    });
    this.emit('state', { deviceId, running: true });
    return { ok: true };
  }

  stop(deviceId) {
    const child = this.procs.get(deviceId);
    if (!child) return { ok: false };
    if (WIN) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    else child.kill('SIGTERM');
    return { ok: true };
  }

  stopAll() { for (const id of [...this.procs.keys()]) this.stop(id); }
}

module.exports = { Mirror };
