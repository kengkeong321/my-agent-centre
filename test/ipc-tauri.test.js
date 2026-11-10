// The Tauri build's IPC contract (src-tauri). The page's window.stage there is main/preload.js itself,
// run by scripts/stage-tauri-runtime.js, so its calls and subscriptions are exactly Electron's. These
// tests check the Rust side answers all of them:
//   - every channel preload invokes is routed by src-tauri/src/ipc.rs, either by its own match arm or by
//     a prefix arm whose module (crates/cdt-*) names the channel or its method;
//   - every channel preload subscribes to is sent somewhere in the Rust sources.
// Static checks over the sources, so they run in the Electron CI with no Rust toolchain.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const TAURI = path.join(ROOT, 'src-tauri');
const read = (p) => fs.readFileSync(p, 'utf8');

function stageChannels() {
  const file = path.join(ROOT, 'main', 'preload.js');
  let exposed = null;
  const calls = [];
  const subs = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (k, v) => { exposed = v; } },
    ipcRenderer: { invoke: (ch) => { calls.push(ch); return Promise.resolve(); }, on: (ch) => { subs.push(ch); }, removeListener() {} },
    webUtils: { getPathForFile: () => '' },
  };
  vm.runInNewContext(read(file), { require: () => electron }, { filename: file });
  const walk = (o) => {
    for (const v of Object.values(o)) {
      if (typeof v === 'function') { try { v(() => {}); } catch { /* local helpers */ } } else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(exposed);
  return { calls: [...new Set(calls)], subs: [...new Set(subs)] };
}

function rustFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) { if (d.name !== 'target' && d.name !== 'web' && d.name !== 'gen') rustFiles(p, out); } else if (d.name.endsWith('.rs')) out.push(p);
  }
  return out;
}

// The app field a prefix arm hands its channels to, and that field's crate folder.
const FIELD_CRATE = {
  terminals: 'cdt-proc', flutter: 'cdt-proc', mirror: 'cdt-proc', notify: 'cdt-proc', mcp_live: 'cdt-proc',
  folders: 'cdt-fs', explorer: 'cdt-fs', search: 'cdt-fs', attachments: 'cdt-fs', watcher: 'cdt-fs', send_queue: 'cdt-fs',
  git: 'cdt-git', github: 'cdt-git', avatars: 'cdt-git',
  chats: 'cdt-claude', bridge: 'cdt-claude', usage: 'cdt-claude', updates: 'cdt-claude', vscode: 'cdt-claude',
};

const haveTauri = fs.existsSync(path.join(TAURI, 'src', 'ipc.rs'));

test('Tauri: every channel window.stage invokes is routed by ipc.rs', { skip: !haveTauri && 'no src-tauri' }, () => {
  const ipc = read(path.join(TAURI, 'src', 'ipc.rs'));
  const exact = new Set([...ipc.matchAll(/^\s*"([a-z-]+:[A-Za-z-]+|init|transcript)"\s*(?:\||=>)/gm)].map((m) => m[1]));
  for (const m of ipc.matchAll(/\|\s*"([a-z-]+:[A-Za-z-]+)"/g)) exact.add(m[1]);
  const prefixArms = [...ipc.matchAll(/c if c\.starts_with\("([a-z-]+:[A-Za-z]*)"\) => app\.(\w+)\.call/g)].map((m) => ({ prefix: m[1], field: m[2] }));
  const crateSrc = {};
  const srcOf = (crate) => (crateSrc[crate] ||= rustFiles(path.join(TAURI, 'crates', crate, 'src')).map(read).join('\n'));
  const missing = [];
  for (const ch of stageChannels().calls) {
    if (exact.has(ch)) continue;
    const arm = prefixArms.find((a) => ch.startsWith(a.prefix));
    if (!arm) { missing.push(`${ch}: no arm`); continue; }
    const crate = FIELD_CRATE[arm.field];
    if (!crate) { missing.push(`${ch}: app.${arm.field} has no crate in FIELD_CRATE`); continue; }
    const name = ch.slice(ch.indexOf(':') + 1);
    const src = srcOf(crate);
    if (!src.includes(`"${ch}"`) && !src.includes(`"${name}"`)) missing.push(`${ch}: ${crate} names neither "${ch}" nor "${name}"`);
  }
  assert.deepEqual(missing, []);
});

test('Tauri: every channel window.stage listens on is sent by the Rust side', { skip: !haveTauri && 'no src-tauri' }, () => {
  const all = [...rustFiles(path.join(TAURI, 'src')), ...rustFiles(path.join(TAURI, 'crates'))].map(read).join('\n');
  // Raised inside the page by the shim (main.js sent them from before-input-event).
  const local = new Set(['stage:key', 'stage:zoom']);
  const missing = stageChannels().subs.filter((ch) => !local.has(ch) && !all.includes(`"${ch}"`));
  assert.deepEqual(missing, []);
});

test('Tauri: the shim runs main/preload.js unchanged', { skip: !haveTauri && 'no src-tauri' }, () => {
  const stage = read(path.join(ROOT, 'scripts', 'stage-web.js'));
  assert.match(stage, /path\.join\(ROOT, 'main', 'preload\.js'\)/);
  const runtime = read(path.join(ROOT, 'scripts', 'stage-tauri-runtime.js'));
  assert.match(runtime, /function stageTauriRequire\(name\)/);
});
