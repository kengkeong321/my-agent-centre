// Claude Dev Tool — Electron main process: window, IPC, and the event hub that forwards
// what the transcript watcher sees to the page.
const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, clipboard, net, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { loadConfig } = require('./config');
const { makeClassifier } = require('./classify');
const { Watcher } = require('./watcher');
const { Folders } = require('./folders');
const { Chats } = require('./claude');
const { Flutter } = require('./flutter');
const { Mirror } = require('./mirror');
const { Updates } = require('./updates');
const { SelfUpdate } = require('./selfupdate');
const { VsCode } = require('./vscode');
const { Attachments } = require('./attachments');
const { Notifier } = require('./notify');
const { Explorer } = require('./explorer');
const { Bridge } = require('./bridge');
const { Terminals } = require('./terminal');
const { Git, webUrl } = require('./git');
const { Avatars } = require('./avatars');
const { GithubRepos } = require('./github-repos');
const { Usage } = require('./usage');

// The app used to be called Claude Agent Stage. Its data folder moves once to the new name:
// renamed when nothing holds it, copied when an old copy still runs. The copy skips the instance
// lockfile and any file the running copy holds open (Chromium caches); config and sessions are plain
// files that copy fine.
function migrateUserDir(oldDir, newDir) {
  if (fs.existsSync(newDir) || !fs.existsSync(oldDir)) return;
  try { fs.renameSync(oldDir, newDir); return; } catch { /* locked by a running old copy */ }
  const copyTree = (src, dst) => {
    fs.mkdirSync(dst, { recursive: true });
    for (const d of fs.readdirSync(src, { withFileTypes: true })) {
      if (d.name === 'lockfile') continue;
      const s = path.join(src, d.name), t = path.join(dst, d.name);
      try { if (d.isDirectory()) copyTree(s, t); else fs.copyFileSync(s, t); } catch { /* held open */ }
    }
  };
  try { copyTree(oldDir, newDir); } catch (e) { console.error('userData migration failed:', e.message); }
}

// CAS_USER_DIR (dev aid) runs a second copy beside the installed one; the single-instance lock is per folder.
if (!process.env.CAS_USER_DIR) migrateUserDir(path.join(app.getPath('appData'), 'ClaudeAgentStage'), path.join(app.getPath('appData'), 'ClaudeDevTool'));
app.setPath('userData', process.env.CAS_USER_DIR || path.join(app.getPath('appData'), 'ClaudeDevTool'));
const USER_DIR = app.getPath('userData');
// Same id as build.appId, so Windows groups and pins the window as this app. An unpackaged dev run
// (electron .) gets its own id: Windows creates a Start Menu shortcut to electron.exe for toast
// notifications, and a shortcut sharing the packaged id puts the Electron icon on the real app.
const APP_ID = app.isPackaged ? 'com.bantu2u.claude-dev-tool' : 'com.bantu2u.claude-dev-tool.dev';
app.setAppUserModelId(APP_ID);
const ICON_PATH = path.join(__dirname, '..', 'build', 'icon.png');

let win = null; // the primary main window: tray, toasts and a second launch bring this one up
let agentsWin = null; // the Agents view in its own window, at most one
let githubWin = null; // the GitHub view in its own window, at most one
// Main windows' project filters (webContents id -> folder), reported by each page. Choosing a folder
// another window already shows focuses that window instead of opening a duplicate.
const winProject = new Map();
const mainWindows = () => pages().filter((w) => w !== agentsWin && w !== githubWin);
const pages = () => BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed());
let tray = null;
let quitting = false;
let cfgInfo;
let config;
let classify;

// ───── Config ────────────────────────────────────────────────────
function applyConfig() {
  cfgInfo = loadConfig(USER_DIR);
  config = cfgInfo.config;
  classify = makeClassifier(config);
}

function publicConfig() {
  return {
    config, configPath: cfgInfo.path, configError: cfgInfo.error,
    userDir: USER_DIR, version: app.getVersion(), home: app.getPath('home'),
  };
}
// ─────────────────────────────────────────────────────────

applyConfig();

const watcher = new Watcher({ config, classify });
const folders = new Folders(USER_DIR, () => config);

// ───── Event hub ────────────────────────────────────────────────────
// Keeps the latest state per agent so a reloaded window can rebuild itself.
const hub = { agents: new Map(), sessions: new Map(), pending: [], timer: null };

function onEvent(ev) {
  if (ev.kind === 'agent' || ev.kind === 'session') {
    const sk = `${ev.source}|${ev.sessionId}`;
    const prev = hub.sessions.get(sk) || {};
    hub.sessions.set(sk, {
      ...prev, kind: 'session', source: ev.source, sessionId: ev.sessionId, projectKey: ev.projectKey || prev.projectKey,
      project: ev.project || prev.project, title: ev.title || prev.title,
    });
    if (ev.kind === 'agent') {
      // Only the latest event per agent is kept, so its prompt (sent once) rides along for a reloaded window.
      const ak = `${sk}|${ev.agentId}`;
      const old = hub.agents.get(ak);
      hub.agents.set(ak, !ev.prompt && old && old.prompt ? { ...ev, prompt: old.prompt } : ev);
    }
  }
  hub.pending.push(ev);
  if (!hub.timer) {
    hub.timer = setTimeout(() => {
      const batch = hub.pending;
      hub.pending = [];
      hub.timer = null;
      for (const w of pages()) w.webContents.send('stage:events', batch);
    }, 80);
  }
}

watcher.on('event', onEvent);

// Built before the IPC and window exist; it looks them up when a toast is due.
const notifier = new Notifier({
  getConfig: () => config.notify,
  getWindow: () => win,
  icon: ICON_PATH,
  sessionInfo: (id) => {
    for (const s of hub.sessions.values()) if (s.sessionId === id) return s;
    return null;
  },
});
watcher.on('event', (ev) => notifier.onWatcherEvent(ev));

const chats = new Chats();
const flutter = new Flutter();
const mirror = new Mirror();
const updates = new Updates();
const selfUpdate = new SelfUpdate();
const vscode = new VsCode(() => config.vscode);
const attachments = new Attachments(USER_DIR);
const explorer = new Explorer(() => config, (p) => folders.validate(p));
// The GitHub tab's git commands (main/git.js), shared by every window.
const git = new Git();
// Commit authors' GitHub profile pictures for that tab, as data: URLs (main/avatars.js).
const avatars = new Avatars({ dir: path.join(USER_DIR, 'avatars'), fetch: (url, opts) => net.fetch(url, opts) });
// Every repository the GitHub account can reach, for the GitHub window's repository menu (main/github-repos.js).
const githubRepos = new GithubRepos({ fetch: (url, opts) => net.fetch(url, opts) });
const toPage = (ch) => (payload) => { for (const w of pages()) w.webContents.send(ch, payload); };
chats.on('chat', toPage('chat:event'));
chats.on('permission', toPage('chat:permission'));
chats.on('chat', (ev) => notifier.onChatEvent(ev));
chats.on('permission', (p) => notifier.onPermission(p));
chats.on('permission-done', toPage('chat:permission-done'));
// Prompts from VS Code and terminal sessions arrive through the bridge's HTTP hook and land in the same
// asks map; the watcher tells it when the host answered one itself.
const bridge = new Bridge({ userDir: USER_DIR, chats, getConfig: () => config, version: app.getVersion() });
bridge.on('status', toPage('bridge:status'));
watcher.on('tool-result', (ev) => bridge.onToolResult(ev));
watcher.on('interrupted', (ev) => bridge.onInterrupted(ev));
// A prompt for a session the watcher has not listed yet (its first tool call): scan now, not in 5 s.
chats.on('permission', (p) => {
  if (!p.bridge || [...hub.sessions.values()].some((s) => s.sessionId === p.sessionId)) return;
  watcher.scan();
});
flutter.on('output', toPage('flutter:output'));
flutter.on('state', toPage('flutter:state'));
flutter.on('devices-changed', toPage('flutter:devicesChanged'));
mirror.on('state', toPage('mirror:state'));
// Live device detection runs while any window shows the Flutter panel; a closed window stops watching.
const flutterWatching = new Set(); // webContents ids with a 'destroyed' hook
function flutterTrack(wc, on) {
  const id = wc.id;
  if (!flutterWatching.has(id)) {
    flutterWatching.add(id);
    wc.once('destroyed', () => { flutterWatching.delete(id); flutter.track(id, false); });
  }
  return flutter.track(id, !!on);
}
updates.on('status', toPage('update:status'));
updates.on('progress', toPage('update:progress'));
updates.on('installed', toPage('update:installed'));
selfUpdate.on('status', toPage('app-update:status'));
vscode.on('status', toPage('vscode:status'));
vscode.on('progress', toPage('vscode:progress'));
vscode.on('installed', toPage('vscode:installed'));
// File-tree watchers, one per window: two windows on different folders must not steal one watcher
// from each other. The shared `explorer` serves the stateless calls (list, read, write, git).
const explorerWatchers = new Map(); // webContents id -> Explorer
function explorerFor(wc) {
  let x = explorerWatchers.get(wc.id);
  if (x) return x;
  x = new Explorer(() => config, (p) => folders.validate(p));
  x.on('changed', (ev) => { if (!wc.isDestroyed()) wc.send('explorer:changed', ev); });
  explorerWatchers.set(wc.id, x);
  const id = wc.id;
  wc.once('destroyed', () => { x.unwatch(); explorerWatchers.delete(id); });
  return x;
}
// Title-bar usage meter: polled every minute, and re-read soon after a turn ends or limits move.
const usage = new Usage(chats);
usage.on('update', toPage('usage:update'));
chats.on('rate-limit', () => usage.nudge());
chats.on('chat', (ev) => { if (ev.type === 'result') usage.nudge(); });
watcher.on('event', (ev) => { if (ev.kind === 'agent' && !ev.replay) usage.nudge(); });
// Terminal output goes only to the window that owns the shell.
const terminals = new Terminals();
const toOwner = (ch) => ({ owner, ...payload }) => {
  const w = pages().find((x) => x.webContents.id === owner);
  if (w) w.webContents.send(ch, payload);
};
terminals.on('data', toOwner('term:data'));
terminals.on('exit', toOwner('term:exit'));
// Windows whose page has a terminal focused: their shell gets Ctrl+W / Ctrl+T / Ctrl+1…9.
const termFocused = new Set();

function snapshot() {
  return {
    sessions: [...hub.sessions.values()],
    agents: [...hub.agents.values()],
  };
}
// ─────────────────────────────────────────────────────────

// ───── IPC ────────────────────────────────────────────────────
function registerIpc() {
  ipcMain.handle('init', () => ({ ...publicConfig(), snapshot: snapshot() }));

  ipcMain.handle('folders:pick', (e, def) => folders.pick(BrowserWindow.fromWebContents(e.sender) || win, def));
  ipcMain.handle('folders:validate', (_e, p) => folders.validate(p));
  ipcMain.handle('folders:known', () => folders.known());
  ipcMain.handle('folders:open', (_e, p) => {
    const v = folders.validate(p);
    if (v.ok) shell.openPath(v.path);
    return v;
  });

  ipcMain.handle('transcript', (_e, { projectKey, sessionId }) => watcher.transcript(projectKey, sessionId));

  // Brings the user to a VS Code session that is waiting on them. The extension's documented handler
  // (vscode://anthropic.claude-code/open?session=) only finds sessions of the workspace in the active
  // window, so the session's folder is opened/focused first, then the session tab.
  // A prompt rides along in the same URI (the extension's /open takes session and prompt), which is how
  // the app hands a message to a session VS Code is busy running.
  ipcMain.handle('vscode:session', async (_e, { project, sessionId, prompt }) => {
    if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return { ok: false, error: 'Unknown session id.' };
    const v = folders.validate(project);
    if (!v.ok) return v;
    const p = prompt ? `&prompt=${encodeURIComponent(String(prompt).slice(0, 8000))}` : '';
    try {
      await shell.openExternal(`vscode://file/${encodeURI(v.path.replace(/\\/g, '/'))}`);
      await new Promise((r) => setTimeout(r, 1500));
      await shell.openExternal(`vscode://anthropic.claude-code/open?session=${encodeURIComponent(sessionId)}${p}`);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `Could not open VS Code: ${e.message}` };
    }
  });

  // Tab-strip button with no file or VS Code session: open the folder in VS Code, or just VS Code.
  ipcMain.handle('vscode:open', async (_e, folder) => {
    const v = folder ? folders.validate(folder) : null;
    try {
      await shell.openExternal(v && v.ok ? `vscode://file/${encodeURI(v.path.replace(/\\/g, '/'))}` : 'vscode://');
      return { ok: true };
    } catch (e) {
      return { ok: false, error: `Could not open VS Code: ${e.message}` };
    }
  });

  ipcMain.handle('page:zoom', (e, dir) => {
    const wc = e.sender; // the window that asked
    wc.setZoomLevel(dir === 'reset' ? 0 : Math.max(-3, Math.min(3, wc.getZoomLevel() + (dir === 'in' ? 0.5 : -0.5))));
  });

  ipcMain.handle('agents:open', (_e, req) => { openAgentsWindow((req || {}).key); return { ok: true }; });
  ipcMain.handle('agents:defined', (_e, req) => definedAgents((req || {}).project));
  ipcMain.handle('github:open', (_e, req) => { openGithubWindow((req || {}).project); return { ok: true }; });

  ipcMain.handle('chat:runtime', () => chats.runtime());
  ipcMain.handle('chat:lists', async (_e, cwd) => {
    try { return { ok: true, ...(await chats.lists(cwd)) }; } catch (e) { return { ok: false, error: e.message, models: [], commands: [] }; }
  });
  ipcMain.handle('chat:send', async (_e, req) => {
    try { return await chats.send(req || {}); } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('chat:options', (_e, req) => chats.setOptions(req || {}));
  ipcMain.handle('chat:interrupt', (_e, req) => chats.interrupt(req || {}));
  ipcMain.handle('chat:reply', (_e, req) => chats.reply(req || {}));
  ipcMain.handle('chat:state', () => chats.state());
  ipcMain.handle('chat:control', (_e, req) => chats.control(req || {}));

  // Approvals bridge: its state, and the switch that writes or removes the hook in ~/.claude/settings.json.
  ipcMain.handle('bridge:status', () => bridge.status());
  ipcMain.handle('bridge:enable', (_e, on) => bridge.setEnabled(on !== false));

  // The sandboxed page has no clipboard module; Copy buttons go through here.
  ipcMain.handle('clipboard:write', (_e, text) => { clipboard.writeText(String(text || '')); return true; });
  ipcMain.handle('clipboard:read', () => clipboard.readText()); // the terminal's paste

  // Taskbar flash while an approval waits and the window is in the background; focus clears it.
  ipcMain.handle('window:attention', (e, on) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w && !w.isDestroyed() && !w.isFocused()) w.flashFrame(!!on);
  });

  // ───── Folder windows ────────────────────────────────────────────────────
  // Each main window reports its project filter, so a folder already showing can be found.
  ipcMain.handle('window:setProject', (e, p) => {
    if (p) winProject.set(e.sender.id, String(p)); else winProject.delete(e.sender.id);
    return true;
  });
  // The title-bar picker chose a folder. Another window already on it comes to the front; a window on
  // "All projects" takes the folder itself (inPlace); otherwise the folder opens in a new window.
  // newSession (the New session screen's folder choice) lands that window on its New session screen;
  // session (a sessions-menu row from another folder) lands it on that session.
  const normFolder = (x) => String(x || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  // The main window already showing a folder (null: one on "All projects"), other than `except`.
  const windowOn = (folder, except) => mainWindows().find((w) => w.webContents.id !== except
    && (folder == null ? !winProject.get(w.webContents.id) : normFolder(winProject.get(w.webContents.id)) === normFolder(folder)));
  const bringUp = (w) => { if (w.isMinimized()) w.restore(); w.show(); w.focus(); };
  ipcMain.handle('window:openFolder', (e, p, opts) => {
    const o = opts || {};
    const v = folders.validate(p);
    if (!v.ok) return v;
    const other = windowOn(v.path, e.sender.id);
    if (other) {
      bringUp(other);
      if (o.newSession) other.webContents.send('stage:key', 'new-session');
      if (o.session) other.webContents.send('stage:focus-session', { key: String(o.session) });
      return { ok: true, focused: true, path: v.path };
    }
    if (o.inPlace) return { ok: true, inPlace: true, path: v.path };
    createWindow(v.path, { newSession: !!o.newSession, session: o.session ? String(o.session) : null });
    return { ok: true, opened: true, path: v.path };
  });
  // A needs-you agent clicked in the 3D office: show its session in a main window. The window already on
  // the session's folder comes to the front (else one on "All projects"); only when neither exists does a
  // new window open on that folder. The renderer's stage:focus-session handler selects the session.
  ipcMain.handle('window:showSession', (e, o) => {
    const key = String((o && o.key) || '');
    if (!key) return { ok: false, error: 'No session to show.' };
    const v = o.project ? folders.validate(o.project) : { ok: false };
    const w = (v.ok && windowOn(v.path)) || windowOn(null) || (!v.ok && (win && !win.isDestroyed() ? win : mainWindows()[0]));
    if (w) {
      bringUp(w);
      w.webContents.send('stage:focus-session', { key });
      return { ok: true, focused: true };
    }
    createWindow(v.ok ? v.path : null, { session: key });
    return { ok: true, opened: true };
  });
  // ─────────────────────────────────────────────────────────
  // The Settings menu's notification switches; config.json "notify" holds the defaults.
  ipcMain.handle('notify:prefs', (_e, p) => { notifier.setPrefs(p); return true; });

  ipcMain.handle('flutter:detect', (_e, cwd) => flutter.detect(cwd));
  ipcMain.handle('flutter:devices', (_e, cwd) => flutter.devices(cwd));
  ipcMain.handle('flutter:track', (e, on) => flutterTrack(e.sender, on));
  ipcMain.handle('flutter:cleanGet', (_e, cwd) => flutter.cleanGet(cwd));
  ipcMain.handle('flutter:run', (_e, { cwd, deviceId }) => flutter.launch(cwd, deviceId));
  ipcMain.handle('flutter:input', (_e, { cwd, key }) => flutter.input(cwd, key));
  ipcMain.handle('flutter:stop', (_e, cwd, channel) => flutter.stop(cwd, channel));
  ipcMain.handle('flutter:logs', (_e, { cwd, deviceId }) => flutter.logs(cwd, deviceId));
  ipcMain.handle('mirror:start', (_e, { deviceId, name }) => mirror.start(deviceId, name));
  ipcMain.handle('mirror:stop', (_e, deviceId) => mirror.stop(deviceId));
  ipcMain.handle('mirror:running', () => mirror.running());

  // The two updaters take turns: the extension upgrade runs Code.exe with the active commit's cli.js,
  // which a VS Code swap would pull out from under it.
  ipcMain.handle('update:status', () => updates.status(false));
  ipcMain.handle('usage:get', () => usage.get());
  ipcMain.handle('update:check', () => updates.poll(true));
  ipcMain.handle('update:run', () => (vscode.phase !== 'idle' ? { ok: false, error: 'Wait for the VS Code update to finish first.' } : updates.upgrade()));

  // This app itself (main/selfupdate.js): releases from GitHub, installed on restart or quit.
  ipcMain.handle('app-update:status', () => selfUpdate.status());
  ipcMain.handle('app-update:check', () => selfUpdate.check());
  ipcMain.handle('app-update:restart', () => { const r = selfUpdate.restart(); if (r.ok) quitting = true; return r; });

  // VS Code itself (main/vscode.js): detection, the update service, background install, restart.
  ipcMain.handle('vscode:status', () => vscode.status(false));
  ipcMain.handle('vscode:check', () => vscode.poll(true));
  ipcMain.handle('vscode:update', () => (updates.running ? { ok: false, error: 'Wait for the Claude extension upgrade to finish first.' } : vscode.update({ manual: true })));
  ipcMain.handle('vscode:restart', () => vscode.restart());
  ipcMain.handle('vscode:prefs', (_e, p) => { vscode.setPrefs(p || {}); return true; });

  ipcMain.handle('attach:save', (_e, item) => {
    try { return attachments.save(item || {}); } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('attach:info', (_e, p) => attachments.info(String(p || '')));
  ipcMain.handle('attach:open', (_e, p) => {
    const i = attachments.info(String(p || ''));
    if (i.ok) shell.showItemInFolder(i.path);
    return i;
  });

  // Explorer side view and the editor: tree calls name the session folder as root, file calls take an
  // absolute path. Each answers { ok, ... } rather than throwing.
  const safe = (fn) => async (_e, ...a) => { try { return await fn(...a); } catch (e) { return { ok: false, error: e.message }; } };
  ipcMain.handle('explorer:list', safe((root, dir) => explorer.list(root, dir)));
  ipcMain.handle('explorer:create', safe(({ root, parent, name, kind }) => explorer.create(root, parent, name, kind)));
  ipcMain.handle('explorer:rename', safe(({ root, from, name }) => explorer.rename(root, from, name)));
  ipcMain.handle('explorer:trash', safe(({ root, path: p }) => explorer.trash(root, p)));
  ipcMain.handle('explorer:read', safe((p) => explorer.read(p)));
  ipcMain.handle('explorer:stat', safe((p) => explorer.stat(p)));
  ipcMain.handle('explorer:write', safe((req) => explorer.write(req || {})));
  ipcMain.handle('explorer:gitStatus', safe((root) => explorer.gitStatus(root)));
  ipcMain.handle('explorer:watch', async (e, root) => { try { return explorerFor(e.sender).watch(root); } catch (err) { return { ok: false, error: err.message }; } });
  ipcMain.handle('explorer:unwatch', async (e) => { try { return explorerFor(e.sender).unwatch(); } catch (err) { return { ok: false, error: err.message }; } });
  ipcMain.handle('explorer:openVs', safe((p) => explorer.openVs(p)));
  ipcMain.handle('explorer:reveal', safe((p) => explorer.reveal(p)));

  // ───── GitHub tab (main/git.js) ────────────────────────────────────────────────────
  // Read calls and writes answer { ok, ... }. Fetch / pull / push / clone stream git's progress lines to
  // the window that asked, as git:progress { repo, op, line }.
  const progressTo = (wc, repo, op) => (line) => { if (!wc.isDestroyed()) wc.send('git:progress', { repo, op, line }); };
  ipcMain.handle('git:top', safe((p) => git.top(p)));
  ipcMain.handle('git:info', safe((repo) => git.info(repo)));
  ipcMain.handle('git:aheadBehind', safe((paths) => git.aheadBehind(paths)));
  ipcMain.handle('git:diff', safe((repo, req) => git.diff(repo, req || {})));
  ipcMain.handle('git:log', safe((repo, opts) => git.log(repo, opts || {})));
  ipcMain.handle('git:commitFiles', safe((repo, sha) => git.commitFiles(repo, sha)));
  ipcMain.handle('git:branches', safe((repo) => git.branches(repo)));
  ipcMain.handle('git:stashList', safe((repo) => git.stashList(repo)));
  ipcMain.handle('git:stashFiles', safe((repo, ref) => git.stashFiles(repo, ref)));
  ipcMain.handle('git:commit', safe((repo, req) => git.commit(repo, req || {})));
  ipcMain.handle('git:discard', safe((repo, files) => git.discard(repo, Array.isArray(files) ? files : [])));
  ipcMain.handle('git:ignore', safe((repo, pattern) => git.ignore(repo, pattern)));
  ipcMain.handle('git:markResolved', safe((repo, paths) => git.markResolved(repo, Array.isArray(paths) ? paths : [])));
  ipcMain.handle('git:abort', safe((repo) => git.abort(repo)));
  ipcMain.handle('git:checkout', safe((repo, name, opts) => git.checkout(repo, name, opts || {})));
  ipcMain.handle('git:createBranch', safe((repo, name, opts) => git.createBranch(repo, name, opts || {})));
  ipcMain.handle('git:renameBranch', safe((repo, from, to) => git.renameBranch(repo, from, to)));
  ipcMain.handle('git:deleteBranch', safe((repo, name, opts) => git.deleteBranch(repo, name, opts || {})));
  ipcMain.handle('git:merge', safe((repo, name) => git.merge(repo, name)));
  ipcMain.handle('git:stash', safe((repo, msg) => git.stash(repo, msg)));
  ipcMain.handle('git:stashPop', safe((repo, ref) => git.stashPop(repo, ref)));
  ipcMain.handle('git:stashDrop', safe((repo, ref) => git.stashDrop(repo, ref)));
  ipcMain.handle('git:undo', safe((repo) => git.undoLastCommit(repo)));
  ipcMain.handle('git:revert', safe((repo, sha) => git.revert(repo, sha)));
  ipcMain.handle('git:init', safe((dir) => git.init(dir)));
  ipcMain.handle('git:cancel', safe((repo) => git.cancel(repo)));
  ipcMain.handle('git:fetchMany', safe((paths, opts) => git.fetchMany(paths, opts || {})));
  ipcMain.handle('git:cancelMany', safe(() => git.cancelMany()));
  ipcMain.handle('git:avatars', safe(async (emails) => ({ ok: true, map: await avatars.get(emails) })));
  for (const op of ['fetch', 'pull', 'push']) {
    ipcMain.handle(`git:${op}`, async (e, repo) => { try { return await git[op](repo, { onProgress: progressTo(e.sender, repo, op) }); } catch (err) { return { ok: false, error: err.message }; } });
  }
  ipcMain.handle('git:clone', async (e, { url, parent, name } = {}) => {
    try { return await git.clone(url, parent, name, { onProgress: progressTo(e.sender, null, 'clone') }); } catch (err) { return { ok: false, error: err.message }; }
  });
  // The repository menu's GitHub sections: Git Credential Manager's accounts, one account's repositories
  // grouped by owner, and which of them are already cloned here.
  ipcMain.handle('github:accounts', safe(() => githubRepos.accounts()));
  ipcMain.handle('github:repos', safe((req) => githubRepos.list((req || {}).login, { force: !!(req || {}).force })));
  // paths: known local repositories. Their sibling folders and cloneDir's sub-folders are checked too,
  // since clones usually sit side by side (Downloads\repoA, Downloads\repoB).
  // Answers { ok, map: { 'owner/repo' (lower case): local path } } from each folder's origin URL.
  ipcMain.handle('github:localMap', safe(async ({ paths, cloneDir } = {}) => {
    const set = new Map();
    const add = (p) => { if (p && typeof p === 'string') set.set(path.resolve(p).toLowerCase(), path.resolve(p)); };
    const known = (Array.isArray(paths) ? paths : []).filter((p) => p && typeof p === 'string').slice(0, 200);
    known.forEach(add);
    const dirs = new Map();
    for (const d of [cloneDir, ...known.map((p) => path.dirname(path.resolve(p)))]) if (d && typeof d === 'string') dirs.set(path.resolve(d).toLowerCase(), path.resolve(d));
    for (const dir of [...dirs.values()].slice(0, 30)) {
      try {
        for (const d of fs.readdirSync(dir, { withFileTypes: true }).slice(0, 300)) {
          if (d.isDirectory() && fs.existsSync(path.join(dir, d.name, '.git'))) add(path.join(dir, d.name));
        }
      } catch { /* folder gone */ }
    }
    // origin's URL straight from .git/config (no git process per folder); git itself for worktrees.
    const originOf = async (p) => {
      try {
        const cfg = fs.readFileSync(path.join(p, '.git', 'config'), 'utf8');
        const sec = /\[remote\s+"origin"\]([^[]*)/i.exec(cfg);
        const u = sec && /^\s*url\s*=\s*(.+?)\s*$/im.exec(sec[1]);
        return u ? u[1] : null;
      } catch {
        const r = await git.run(p, ['config', '--get', 'remote.origin.url']);
        return r.code === 0 ? r.stdout.trim() : null;
      }
    };
    const map = {};
    await Promise.all([...set.values()].map(async (p) => {
      if (!fs.existsSync(p)) return;
      const web = webUrl(await originOf(p));
      const m = web && /^https:\/\/github\.com\/([^/]+\/[^/]+)$/i.exec(web);
      if (m && !map[m[1].toLowerCase()]) map[m[1].toLowerCase()] = p;
    }));
    return { ok: true, map };
  }));
  // ─────────────────────────────────────────────────────────

  // Integrated terminal (main/terminal.js): shells belong to the window that asked for them.
  ipcMain.handle('term:create', async (e, opts) => { try { return terminals.create(e.sender, opts || {}); } catch (err) { return { ok: false, error: err.message }; } });
  ipcMain.handle('term:write', safe((id, data) => terminals.write(id, data)));
  ipcMain.handle('term:resize', safe((id, cols, rows) => terminals.resize(id, cols, rows)));
  ipcMain.handle('term:kill', safe((id) => terminals.kill(id)));
  ipcMain.handle('term:focus', (e, on) => { if (on) termFocused.add(e.sender.id); else termFocused.delete(e.sender.id); });

  ipcMain.handle('config:open', () => shell.openPath(cfgInfo.path));
  ipcMain.handle('config:reload', () => {
    applyConfig();
    watcher.setConfig(config, classify);
    return publicConfig();
  });
}
// ─────────────────────────────────────────────────────────

// ───── Window ────────────────────────────────────────────────────
const boundsPath = path.join(USER_DIR, 'window.json');

// Bounds saved on a monitor that is no longer attached land off-screen: drop x/y so Electron centers it.
function onScreen(b) {
  if (b.x == null || b.y == null) return b;
  const hit = screen.getAllDisplays().some(({ workArea: a }) =>
    b.x < a.x + a.width && b.x + (b.width || 0) > a.x && b.y < a.y + a.height && b.y + (b.height || 0) > a.y);
  if (hit) return b;
  const { x, y, ...rest } = b; // eslint-disable-line no-unused-vars
  return rest;
}

function loadBounds() {
  try { return onScreen(JSON.parse(fs.readFileSync(boundsPath, 'utf8'))); } catch { return { width: 1440, height: 900 }; }
}

// The first main window is the primary (`win`): it restores window.json and the saved project filter.
// A folder chosen in the title-bar picker opens a further main window on that folder (?project=path),
// cascaded from the window in front; only the primary saves its bounds or hides to the tray.
function createWindow(project = null, opts = {}) {
  const primary = !win || win.isDestroyed();
  let b = loadBounds();
  if (!primary) {
    const from = BrowserWindow.getFocusedWindow() || win;
    const r = from.getNormalBounds();
    b = { x: r.x + 30, y: r.y + 30, width: r.width, height: r.height };
  }
  const w = new BrowserWindow({
    ...b,
    minWidth: 380,
    minHeight: 520,
    title: 'Claude Dev Tool',
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    backgroundColor: '#1f1f1f',
    autoHideMenuBar: true,
    // The page draws the title bar (icon, title, usage meter); Windows still draws min/max/close over it.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#181818', symbolColor: '#cccccc', height: 32 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (primary) win = w;
  // The primary restores its saved state; a further folder window always opens maximized
  // (its cascaded bounds become the restore-down size).
  if (!primary || b.maximized) w.maximize();
  // The portable exe runs from a temp folder that changes every build; point a taskbar pin at the
  // portable exe itself so it keeps working after a rebuild.
  const portableExe = process.env.PORTABLE_EXECUTABLE_FILE;
  if (process.platform === 'win32' && portableExe) {
    w.setAppDetails({
      appId: APP_ID,
      relaunchCommand: `"${portableExe}"`,
      relaunchDisplayName: 'Claude Dev Tool',
      appIconPath: portableExe,
      appIconIndex: 0,
    });
  }
  w.once('ready-to-show', () => w.show());
  if (primary && process.env.CAS_SCREENSHOT && !process.env.CAS_WINDOW) devScreenshot(w);
  const page = path.join(__dirname, '..', 'renderer', 'index.html');
  // ?new=1 opens the folder window on its New session screen; ?session=<key> opens it on that session.
  if (project) w.loadFile(page, { query: { project, ...(opts.newSession ? { new: '1' } : {}), ...(opts.session ? { session: opts.session } : {}) } }); else w.loadFile(page);

  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());

  // Ctrl +/−/0 go to the page instead of the default menu's whole-window zoom: the page zooms the
  // Agents view when it is showing and asks for the window zoom otherwise (page:zoom).
  // Ctrl+W, Ctrl+T and Ctrl+1…9 are tab shortcuts (stage:key). They are taken here, before the default
  // menu sees them, because its Window > Close item would otherwise close the window on Ctrl+W.
  w.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt) return;
    const dir = { '=': 'in', '+': 'in', '-': 'out', '_': 'out', '0': 'reset' }[input.key];
    if (dir) {
      e.preventDefault();
      w.webContents.send('stage:zoom', dir);
      return;
    }
    if (input.shift || input.meta) return;
    if (termFocused.has(w.webContents.id)) return; // a focused terminal's shell gets these keys
    const k = String(input.key || '').toLowerCase();
    const cmd = k === 'w' ? 'close-tab' : k === 't' ? 'new-session' : /^[1-9]$/.test(k) ? `tab:${k}` : null;
    if (!cmd) return;
    e.preventDefault();
    w.webContents.send('stage:key', cmd);
  });

  w.on('close', (e) => {
    if (w !== win) return; // a folder window just closes
    try {
      fs.writeFileSync(boundsPath, JSON.stringify({ ...w.getNormalBounds(), maximized: w.isMaximized() }));
    } catch { /* non-fatal */ }
    if (!quitting && (config.ui || {}).minimizeToTray && tray) {
      e.preventDefault();
      w.hide();
    }
  });
  w.on('focus', () => { w.flashFrame(false); updates.onFocus(); vscode.onFocus(); usage.onFocus(); });
  const wcId = w.webContents.id;
  w.on('closed', () => {
    winProject.delete(wcId);
    if (win === w) win = mainWindows()[0] || null; // another main window takes over as primary
  });
}

// The agent types the office gives a desk to: ~/.claude/agents/*.md plus the folder's own
// .claude/agents/*.md. The name is the frontmatter's `name:`, else the file name.
function definedAgents(project) {
  const dirs = [path.join(app.getPath('home'), '.claude', 'agents')];
  if (project) dirs.push(path.join(String(project), '.claude', 'agents'));
  const names = new Set();
  for (const dir of dirs) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { continue; }
    for (const f of files) {
      let head = '';
      try { head = fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 2000); } catch { /* unreadable: the file name will do */ }
      const m = /^name:\s*["']?([^"'\r\n]+)/m.exec(head);
      names.add((m ? m[1] : f.slice(0, -3)).trim());
    }
  }
  return [...names].sort();
}

// The Agents view in its own window: the same page in "agents mode" (?view=agents&session=key). One
// window; opening again brings it up on the requested session.
const agentsBoundsPath = path.join(USER_DIR, 'agents-window.json');
function openAgentsWindow(key) {
  if (agentsWin && !agentsWin.isDestroyed()) {
    agentsWin.webContents.send('agents:show', key || null);
    if (agentsWin.isMinimized()) agentsWin.restore();
    if (onScreen(agentsWin.getBounds()).x == null) agentsWin.center();
    agentsWin.show();
    agentsWin.focus();
    return;
  }
  let b = { width: 1000, height: 720 };
  try { b = onScreen({ ...b, ...JSON.parse(fs.readFileSync(agentsBoundsPath, 'utf8')) }); } catch { /* first open */ }
  const w = new BrowserWindow({
    ...b,
    minWidth: 480,
    minHeight: 360,
    title: 'Agents',
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    backgroundColor: '#1f1f1f',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  agentsWin = w;
  w.once('ready-to-show', () => w.show());
  if (process.env.CAS_SCREENSHOT && process.env.CAS_WINDOW === 'agents') devScreenshot(w);
  w.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), { query: { view: 'agents', session: key || '' } });
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt) return;
    const dir = { '=': 'in', '+': 'in', '-': 'out', '_': 'out', '0': 'reset' }[input.key];
    if (!dir) return;
    e.preventDefault();
    w.webContents.send('stage:zoom', dir);
  });
  w.on('close', () => { try { fs.writeFileSync(agentsBoundsPath, JSON.stringify(w.getNormalBounds())); } catch { /* non-fatal */ } });
  w.on('closed', () => { if (agentsWin === w) agentsWin = null; });
}

// The GitHub view in its own window: the same page in "GitHub mode" (?view=github&project=folder), opened
// from the activity bar's GitHub icon. One window; opening again brings it to the front as it is.
const githubBoundsPath = path.join(USER_DIR, 'github-window.json');
function openGithubWindow(project) {
  if (githubWin && !githubWin.isDestroyed()) {
    if (githubWin.isMinimized()) githubWin.restore();
    if (onScreen(githubWin.getBounds()).x == null) githubWin.center();
    githubWin.show();
    githubWin.focus();
    // The window is already up on some repository: switch it to the folder this press came from.
    githubWin.webContents.send('github:show', project ? String(project) : '');
    return;
  }
  let b = { width: 1100, height: 760 };
  try { b = onScreen({ ...b, ...JSON.parse(fs.readFileSync(githubBoundsPath, 'utf8')) }); } catch { /* first open */ }
  const w = new BrowserWindow({
    ...b,
    minWidth: 640,
    minHeight: 420,
    title: 'GitHub',
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    backgroundColor: '#1f1f1f',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  githubWin = w;
  if (b.maximized) w.maximize();
  w.once('ready-to-show', () => w.show());
  if (process.env.CAS_SCREENSHOT && process.env.CAS_WINDOW === 'github') devScreenshot(w);
  w.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'), { query: { view: 'github', project: project ? String(project) : '' } });
  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt) return;
    const dir = { '=': 'in', '+': 'in', '-': 'out', '_': 'out', '0': 'reset' }[input.key];
    if (!dir) return;
    e.preventDefault();
    w.webContents.send('stage:zoom', dir);
  });
  w.on('close', () => { try { fs.writeFileSync(githubBoundsPath, JSON.stringify({ ...w.getNormalBounds(), maximized: w.isMaximized() })); } catch { /* non-fatal */ } });
  w.on('closed', () => { if (githubWin === w) githubWin = null; });
}

// Dev aid: CAS_SCREENSHOT=out.png [CAS_SCRIPT=js] [CAS_DELAY=ms] captures the window and quits.
function devScreenshot(w) {
  // The page's console too, so a headless run shows CSP refusals and worker errors.
  w.webContents.on('console-message', (ev, level, message) => {
    const d = ev && typeof ev === 'object' && 'message' in ev ? ev : { level, message };
    console.log(`[page:${d.level}] ${d.message}${d.sourceId ? ` (${String(d.sourceId).split(/[\/]/).pop()}:${d.lineNumber})` : ""}`);
  });
  w.webContents.once('did-finish-load', async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(Number(process.env.CAS_DELAY || 4000));
    if (process.env.CAS_SCRIPT) {
      try { console.log('CAS_SCRIPT:', await w.webContents.executeJavaScript(process.env.CAS_SCRIPT)); } catch (e) { console.error('CAS_SCRIPT failed:', e.message); }
      await wait(Number(process.env.CAS_AFTER || 1500));
    }
    const img = await w.webContents.capturePage();
    fs.writeFileSync(process.env.CAS_SCREENSHOT, img.toPNG());
    quitting = true;
    app.quit();
  });
}

function createTray() {
  if (!(config.ui || {}).minimizeToTray || !fs.existsSync(ICON_PATH)) return;
  tray = new Tray(nativeImage.createFromPath(ICON_PATH).resize({ width: 16, height: 16 }));
  tray.setToolTip('Claude Dev Tool');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Show', click: () => { if (win) { win.show(); win.focus(); } } },
    { label: 'Quit', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', () => { if (win) { win.show(); win.focus(); } });
}
// ─────────────────────────────────────────────────────────

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  });
  app.whenReady().then(() => {
    registerIpc();
    createWindow();
    // Dev aid: CAS_WINDOW=github [CAS_PROJECT=folder] also opens the GitHub window; CAS_SCREENSHOT captures it.
    if (process.env.CAS_WINDOW === 'github') openGithubWindow(process.env.CAS_PROJECT || null);
    // CAS_WINDOW=agents [CAS_SESSION=key] opens the Agents window (the 3D office) the same way.
    if (process.env.CAS_WINDOW === 'agents') openAgentsWindow(process.env.CAS_SESSION || null);
    createTray();
    watcher.start();
    bridge.start();
    updates.start();
    selfUpdate.start();
    vscode.start();
    usage.start();
    attachments.prune();
  });
  app.on('before-quit', () => {
    quitting = true;
    watcher.stop();
    for (const x of explorerWatchers.values()) x.unwatch();
    bridge.stop();
    chats.closeAll();
    flutter.stopAll();
    terminals.killAll();
    mirror.stopAll();
    updates.stop();
    selfUpdate.stop();
    vscode.stop();
    usage.stop();
  });
  app.on('window-all-closed', () => app.quit());
}
