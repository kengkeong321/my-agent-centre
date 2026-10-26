// The integrated terminal: real shells on pseudo-terminals (node-pty, ConPTY on Windows), one per
// terminal pane in the page. Each shell belongs to the window that opened it and dies with that page
// (closed, reloaded or crashed). Output is batched for a few milliseconds so a noisy command does not
// flood IPC with one message per chunk.
const fs = require('fs');
const os = require('os');
const { EventEmitter } = require('events');

const WIN = process.platform === 'win32';
const FLUSH_MS = 6;
let pty = null; // loaded on the first terminal, so a broken native module only breaks the terminal

function defaultShell() {
  if (WIN) return { file: 'powershell.exe', args: ['-NoLogo'], name: 'powershell' };
  const file = process.env.SHELL || '/bin/bash';
  return { file, args: ['-l'], name: file.split('/').pop() };
}

// One command line run through the same shell instead of an interactive prompt, so PATH, profile
// aliases and quoting resolve exactly as if it had been typed there; the pty ends when it does.
// PowerShell gets it base64-encoded (UTF-16LE), which needs no quoting at all.
function commandShell(command) {
  const sh = defaultShell();
  const line = String(command);
  if (WIN) return { file: sh.file, args: ['-NoLogo', '-EncodedCommand', Buffer.from(line, 'utf16le').toString('base64')], name: 'claude' };
  return { file: sh.file, args: ['-lc', line], name: 'claude' };
}

class Terminals extends EventEmitter {
  constructor() {
    super();
    this.procs = new Map(); // id -> { pty, owner, buf, timer }
    this.owners = new Set(); // webContents ids whose lifetime is already watched
    this.seq = 0;
  }

  // Starts a shell in cwd (the user's home when cwd is missing or gone) for the page in webContents wc.
  // With opts.command it runs that one command line instead (the middle tab's terminal Claude).
  create(wc, opts) {
    const { cwd, cols, rows, command } = opts || {};
    if (!pty) pty = require('node-pty');
    const dir = cwd && fs.existsSync(cwd) && fs.statSync(cwd).isDirectory() ? cwd : os.homedir();
    const sh = typeof command === 'string' && command.trim() ? commandShell(command) : defaultShell();
    const p = pty.spawn(sh.file, sh.args, {
      name: 'xterm-256color',
      cols: Math.max(2, cols | 0 || 80),
      rows: Math.max(1, rows | 0 || 24),
      cwd: dir,
      env: { ...process.env, TERM_PROGRAM: 'ClaudeDevTool', COLORTERM: 'truecolor' },
      useConpty: true,
    });
    const id = `t${++this.seq}`;
    const rec = { pty: p, owner: wc.id, buf: '', timer: null };
    this.procs.set(id, rec);
    this.watch(wc);
    p.onData((d) => {
      rec.buf += d;
      if (!rec.timer) rec.timer = setTimeout(() => this.flush(id), FLUSH_MS);
    });
    p.onExit(({ exitCode }) => {
      this.flush(id);
      this.procs.delete(id);
      this.emit('exit', { owner: rec.owner, id, code: exitCode });
    });
    const build = WIN ? Number(os.release().split('.')[2]) || 0 : 0; // the Windows build, for xterm.js
    return { ok: true, id, pid: p.pid, shell: sh.name, cwd: dir, build };
  }

  flush(id) {
    const rec = this.procs.get(id);
    if (!rec) return;
    clearTimeout(rec.timer);
    rec.timer = null;
    if (!rec.buf) return;
    const data = rec.buf;
    rec.buf = '';
    this.emit('data', { owner: rec.owner, id, data });
  }

  // A page's shells end with the page: on close, crash, and reload (a reload starts a new document
  // that knows nothing of the old shells).
  watch(wc) {
    if (this.owners.has(wc.id)) return;
    this.owners.add(wc.id);
    const owner = wc.id;
    const end = () => this.killOwnedBy(owner);
    wc.once('destroyed', () => { end(); this.owners.delete(owner); });
    wc.on('render-process-gone', end);
    wc.on('did-start-navigation', (e, _url, inPlace, mainFrame) => {
      const d = e && typeof e === 'object' && 'isMainFrame' in e ? e : { isMainFrame: mainFrame, isSameDocument: inPlace };
      if (d.isMainFrame && !d.isSameDocument) end();
    });
  }

  write(id, data) {
    const rec = this.procs.get(id);
    if (!rec) return { ok: false, error: 'This terminal has ended.' };
    rec.pty.write(String(data));
    return { ok: true };
  }

  resize(id, cols, rows) {
    const rec = this.procs.get(id);
    if (!rec || !(cols > 1) || !(rows > 0)) return { ok: false };
    try { rec.pty.resize(cols | 0, rows | 0); } catch { /* exited between the check and the call */ }
    return { ok: true };
  }

  // On Windows node-pty kills every process attached to the console, so a dev server started in the
  // shell goes too.
  kill(id) {
    const rec = this.procs.get(id);
    if (!rec) return { ok: true };
    this.procs.delete(id);
    clearTimeout(rec.timer);
    try { rec.pty.kill(); } catch { /* already gone */ }
    return { ok: true };
  }

  killOwnedBy(owner) {
    for (const [id, rec] of this.procs) if (rec.owner === owner) this.kill(id);
  }

  killAll() {
    for (const id of [...this.procs.keys()]) this.kill(id);
  }
}

module.exports = { Terminals, commandShell };
