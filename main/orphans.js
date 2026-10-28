// Claude processes left behind by a crashed or killed app. A clean quit closes every chat (before-quit),
// but a crash, a Task Manager kill or a power cut skips that, and the chats' claude.exe keep running with
// their MCP servers and database connections. Each start records this app's pid and start time; the next
// start finds claude.exe processes whose parent was that pid, started after it, and stops them (with their
// child processes). Windows only; elsewhere nothing is recorded or stopped.
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const FILE = 'app-process.json';
const CLOCK_SLACK_MS = 2000; // a child's creation time may read a little before the recorded start

// The pids to stop. prev = the record of the previous run, report = { parentAlive, procs: [{ pid, created,
// cmd }] } for claude.exe whose parent pid is prev.pid. A parent that is still alive (the pid was reused by
// another program) stops nothing. Only SDK chat processes (stream-json input) started after the previous run
// started are taken. Pure, so the tests can call it.
function pickOrphans(prev, report, selfPid) {
  if (!prev || !Number.isInteger(prev.pid) || prev.pid === selfPid || !report || report.parentAlive) return [];
  const since = Number(prev.startedAt) || 0;
  return (Array.isArray(report.procs) ? report.procs : [])
    .filter((p) => p && Number.isInteger(p.pid) && p.pid !== selfPid)
    .filter((p) => Number(p.created) >= since - CLOCK_SLACK_MS)
    .filter((p) => /--input-format[ =]stream-json/.test(String(p.cmd || '')))
    .map((p) => p.pid);
}

function readRecord(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

// claude.exe children of `pid`, and whether `pid` itself is still running. pid is an integer (checked).
function report(pid) {
  const ps = [
    `$p = @(Get-CimInstance Win32_Process -Filter "Name='claude.exe' AND ParentProcessId=${pid}" | ForEach-Object {`,
    '  [pscustomobject]@{ pid = [int]$_.ProcessId; created = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(); cmd = $_.CommandLine } });',
    `$alive = [bool](Get-Process -Id ${pid} -ErrorAction SilentlyContinue);`,
    '[pscustomobject]@{ parentAlive = $alive; procs = $p } | ConvertTo-Json -Depth 3 -Compress',
  ].join('\n');
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => {
      if (err) { reject(err); return; }
      try {
        const r = JSON.parse(String(out).trim() || '{}');
        resolve({ parentAlive: !!r.parentAlive, procs: [].concat(r.procs || []) });
      } catch (e) { reject(e); }
    });
  });
}

const kill = (pid) => new Promise((resolve) => {
  execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err) => resolve(!err));
});

// Records this run, then stops what the previous run left. Resolves to the pids that were stopped.
async function sweep(userDir, { log = (...a) => console.error(...a) } = {}) {
  if (process.platform !== 'win32') return [];
  const file = path.join(userDir, FILE);
  const prev = readRecord(file);
  try {
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
  } catch (e) { log('orphans: could not record this run:', e.message); }
  if (!prev || !Number.isInteger(prev.pid) || prev.pid === process.pid) return [];
  const pids = pickOrphans(prev, await report(prev.pid), process.pid);
  const stopped = [];
  for (const pid of pids) if (await kill(pid)) stopped.push(pid);
  if (stopped.length) log(`orphans: stopped ${stopped.length} Claude process(es) left by the previous run: ${stopped.join(', ')}`);
  return stopped;
}

module.exports = { sweep, pickOrphans, report, FILE };
