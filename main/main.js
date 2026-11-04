// Claude Dev Tool — Electron main process: window, IPC, and the event hub that forwards
// what the transcript watcher sees to the page.
const { app, BrowserWindow, ipcMain: rawIpcMain, shell, Tray, Menu, nativeImage, clipboard, net, screen } = require('electron');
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
const { VsCode, openSession } = require('./vscode');
const { Attachments } = require('./attachments');
const { SendQueue } = require('./send-queue');
const { Notifier } = require('./notify');
const { Explorer } = require('./explorer');
const { Search } = require('./search');
const { Bridge } = require('./bridge');
const { Terminals } = require('./terminal');
const { Git } = require('./git');
const { Avatars } = require('./avatars');
const { GithubRepos } = require('./github-repos');
const { Usage } = require('./usage');
const { McpLive } = require('./mcp-live');
const { definedAgents } = require('./defined-agents');
const { forward, guardIpc } = require('./ipc');
const { Lifecycle } = require('./lifecycle');
const orphans = require('./orphans');
const Paths = require('../renderer/lib/paths'); // folder identity, shared with the page
const SessionModel = require('../renderer/lib/session-model'); // how an event merges into its session, shared with the page

// The CAS_* variables are dev aids (one runs a script in the page). An installed copy drops them, so
// nothing that can set this process's environment can drive it, and its child processes never see them.
if (app.isPackaged) for (const k of Object.keys(process.env)) if (/^CAS_/i.test(k)) delete process.env[k];

// Every channel below answers only this app's own page (main/ipc.js).
const ipcMain = guardIpc(rawIpcMain, path.join(__dirname, '..', 'renderer', 'index.html'));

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
// The main window already showing a folder (null: one on "All projects"), other than `except`.
const windowOn = (folder, except) => mainWindows().find((w) => w.webContents.id !== except
  && (folder == null ? !winProject.get(w.webContents.id) : Paths.same(winProject.get(w.webContents.id), folder)));
const bringUp = (w) => { if (w.isMinimized()) w.restore(); w.show(); w.focus(); };
// The window a session's toast belongs to: the one on its folder, else one on "All projects". Null when
// no window shows that folder, so no other window flashes for it.
const ownerWindow = (project) => (project && windowOn(project)) || windowOn(null) || null;
// Show a session in a main window: the one already on its folder comes to the front (else one on
// "All projects"); only when neither exists does a new window open on that folder. The renderer's
// stage:focus-session handler selects the session.
function showSessionWindow(key, project) {
  const v = project ? folders.validate(project) : { ok: false };
  const w = (v.ok && windowOn(v.path)) || windowOn(null) || (!v.ok && (win && !win.isDestroyed() ? win : mainWindows()[0]));
  if (w) {
    bringUp(w);
    w.webContents.send('stage:focus-session', { key });
    return { ok: true, focused: true };
  }
  createWindow(v.ok ? v.path : null, { session: key });
  return { ok: true, opened: true };
}
// Open a repository's file in a main window's editor (a conflicted file double-clicked in the GitHub
// window): the window on that folder comes to the front (else one on "All projects"), else a new window
// opens on the folder. The GitHub window stays open behind it. Only files inside the folder are opened.
// rel is relative to the repository; Explorer.withinReal resolves it, links followed, under the folder's
// real path.
function openFileInMain(project, rel) {
  if (!project) return { ok: false, error: 'The repository folder is not available.' };
  const r = explorer.withinReal(project, rel);
  if (!r.ok) return r;
  if (!r.rel) return { ok: false, error: 'Choose a file, not the repository folder.' };
  const w = windowOn(r.root) || windowOn(null);
  if (w) {
    bringUp(w);
    w.webContents.send('stage:open-file', { path: r.abs });
    return { ok: true, focused: true };
  }
  createWindow(r.root, { openFile: r.abs });
  return { ok: true, opened: true };
}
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

// history-index.json caches older transcripts' titles and folders, so a restart lists them without re-reading.
const watcher = new Watcher({ config, classify, indexFile: path.join(USER_DIR, 'history-index.json') });
const folders = new Folders(USER_DIR, () => config);

// ───── Event hub ────────────────────────────────────────────────────
// Keeps the latest state per agent so a reloaded window can rebuild itself.
const hub = { agents: new Map(), sessions: new Map(), pending: [], timer: null };

function onEvent(ev) {
  if (ev.kind === 'agent' || ev.kind === 'session') {
    // Merged by the page's own rules (SessionModel.mergeSessionFacts); the hub's dormant rule is in hubSession.
    const sk = SessionModel.sessionKey(ev);
    hub.sessions.set(sk, SessionModel.hubSession(hub.sessions.get(sk), ev));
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

// Built before the IPC and windows exist; it looks them up when a toast is due. Each toast belongs to
// the window showing that session's folder: only that window's focus hides it, flashes, or opens on click.
const notifier = new Notifier({
  getConfig: () => config.notify,
  ownerWindow,
  showSession: showSessionWindow,
  icon: ICON_PATH,
  sessionInfo: (id) => {
    for (const s of hub.sessions.values()) if (s.sessionId === id) return s;
    return null;
  },
});
watcher.on('event', (ev) => notifier.onWatcherEvent(ev));

const chats = new Chats({ getConfig: () => config });
// Messages waiting for another process's turn to end (main/send-queue.js). It follows the watcher from the
// first event, so the transcript tails replayed at start-up say whether a turn ended while the app was closed.
const sendQueue = new SendQueue({ file: path.join(USER_DIR, 'send-queue.json'), send: (req) => chats.send(req) });
watcher.on('event', (ev) => {
  sendQueue.onWatcherEvent(ev);
  // Quiet too long to be tailed: read its tail, or a queued message would never learn the turn's end.
  if (ev.kind === 'session' && ev.dormant && sendQueue.has(ev.sessionId)) watcher.promoteSession(ev.sessionId);
});
const flutter = new Flutter();
const mirror = new Mirror();
const updates = new Updates();
const selfUpdate = new SelfUpdate();
const vscode = new VsCode(() => config.vscode);
const attachments = new Attachments(USER_DIR);
// The GitHub tab's git commands (main/git.js), shared by every window; the Explorer's badges use it too.
const git = new Git();
const explorer = new Explorer(() => config, (p) => folders.validate(p), { git });
// Commit authors' GitHub profile pictures for that tab, as data: URLs (main/avatars.js).
const avatars = new Avatars({ dir: path.join(USER_DIR, 'avatars'), fetch: (url, opts) => net.fetch(url, opts) });
// Every repository the GitHub account can reach, for the GitHub window's repository menu (main/github-repos.js).
// Dev aid: CAS_PUBLISH_STUB=<bare repository folder> stands in for GitHub during headless checks of Publish
// repository: a fake signed-in account, and every call answered here (a create answers with that folder as
// the clone URL), so nothing reaches GitHub and no real repository is ever made.
function githubStub(bare) {
  const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, json: async () => body });
  return {
    listAccounts: async () => ({ accounts: ['stub-user'], preferred: 'stub-user' }),
    getToken: async () => 'stub-token',
    fetch: async (url, opts) => {
      const u = String(url);
      if (opts && opts.method === 'POST') {
        const b = JSON.parse(opts.body || '{}');
        const owner = (/\/orgs\/([^/]+)\/repos$/.exec(u) || [null, 'stub-user'])[1];
        return reply(201, { full_name: `${owner}/${b.name}`, html_url: `https://github.com/${owner}/${b.name}`, clone_url: bare, private: !!b.private });
      }
      if (/\/user\/orgs/.test(u)) return reply(200, [{ login: 'stub-org' }]);
      if (/\/user$/.test(u)) return reply(200, { login: 'stub-user' });
      if (/\/user\/repos/.test(u)) return reply(200, []);
      return reply(404, { message: 'Not Found' });
    },
  };
}
const githubRepos = new GithubRepos(process.env.CAS_PUBLISH_STUB ? { ...githubStub(process.env.CAS_PUBLISH_STUB), git } : { fetch: (url, opts) => net.fetch(url, opts), git });
// ───── Lifecycle (main/lifecycle.js) ────────────────────────────────────────────────────
// Every long-lived module is registered here or where it is built: its page events (module event ->
// channel, sent to every window) and how it stops at quit (before-quit). An entry added after wire() is
// wired on add, so each page listener keeps its place among that module's other listeners.
const toPage = (ch, payload) => { for (const w of pages()) w.webContents.send(ch, payload); };
const life = new Lifecycle();
life.wire(toPage);
life.add('watcher', watcher, { stop: (x) => x.stop() });
life.add('chats', chats, {
  stop: (x) => x.closeAll(),
  events: { chat: 'chat:event', permission: 'chat:permission', 'permission-done': 'chat:permission-done', 'auto-allowed': 'chat:auto-allowed' },
});
life.add('sendQueue', sendQueue, { stop: (x) => x.stop(), events: { changed: 'chat:queue' } });
life.add('flutter', flutter, {
  stop: (x) => x.stopAll(),
  events: { output: 'flutter:output', state: 'flutter:state', 'devices-changed': 'flutter:devicesChanged' },
});
life.add('mirror', mirror, { stop: (x) => x.stopAll(), events: { state: 'mirror:state' } });
life.add('updates', updates, {
  stop: (x) => x.stop(),
  events: { status: 'update:status', progress: 'update:progress', installed: 'update:installed' },
});
life.add('selfUpdate', selfUpdate, { stop: (x) => x.stop(), events: { status: 'app-update:status' } });
life.add('vscode', vscode, {
  stop: (x) => x.stop(),
  events: { status: 'vscode:status', progress: 'vscode:progress', installed: 'vscode:installed' },
});
// ─────────────────────────────────────────────────────────
// A chat this app started writes a new transcript: look for it now rather than at the next 5 s scan,
// and poll at once whenever its turn moves, so the chat pane follows without waiting for the timer.
chats.on('chat', (ev) => {
  if (ev.type === 'init') { for (const ms of [150, 800, 2000]) setTimeout(() => { try { watcher.scan(); } catch { /* next scan */ } }, ms); }
  else if (ev.type === 'assistant' || ev.type === 'activity' || ev.type === 'result') watcher.kick();
});
chats.on('chat', (ev) => notifier.onChatEvent(ev));
chats.on('permission', (p) => notifier.onPermission(p));
// Prompts from VS Code and terminal sessions arrive through the bridge's HTTP hook and land in the same
// asks map; the watcher tells it when the host answered one itself.
const bridge = new Bridge({ userDir: USER_DIR, chats, getConfig: () => config, version: app.getVersion() });
life.add('bridge', bridge, { stop: (x) => x.stop(), events: { status: 'bridge:status' } });
watcher.on('tool-result', (ev) => bridge.onToolResult(ev));
watcher.on('interrupted', (ev) => bridge.onInterrupted(ev));
// A prompt for a session the watcher has not listed yet (its first tool call): scan now, not in 5 s.
chats.on('permission', (p) => {
  if (!p.bridge || [...hub.sessions.values()].some((s) => s.sessionId === p.sessionId)) return;
  watcher.scan();
});
// File-tree watchers, one per window: two windows on different folders must not steal one watcher
// from each other. The shared `explorer` serves the stateless calls (list, read, write, git).
const explorerWatchers = new Map(); // webContents id -> Explorer
life.add('explorerWatchers', explorerWatchers, { stop: (m) => { for (const x of m.values()) x.unwatch(); } });
function explorerFor(wc) {
  let x = explorerWatchers.get(wc.id);
  if (x) return x;
  x = new Explorer(() => config, (p) => folders.validate(p), { git });
  x.on('changed', (ev) => { if (!wc.isDestroyed()) wc.send('explorer:changed', ev); });
  explorerWatchers.set(wc.id, x);
  const id = wc.id;
  wc.once('destroyed', () => { x.unwatch(); explorerWatchers.delete(id); });
  return x;
}
// The Search side view, one engine per window: a new search cancels only that window's previous one.
const searches = new Map(); // webContents id -> Search
function searchFor(wc) {
  let x = searches.get(wc.id);
  if (x) return x;
  x = new Search({ explorer, git });
  searches.set(wc.id, x);
  const id = wc.id;
  wc.once('destroyed', () => { x.cancel(); searches.delete(id); });
  return x;
}
// Title-bar usage meter: polled every minute, and re-read soon after a turn ends or limits move.
const usage = new Usage(chats);
life.add('usage', usage, { stop: (x) => x.stop(), events: { update: 'usage:update' } });
chats.on('rate-limit', () => usage.nudge());
chats.on('chat', (ev) => { if (ev.type === 'result') usage.nudge(); });
watcher.on('event', (ev) => { if (ev.kind === 'agent' && !ev.replay) usage.nudge(); });
// Title-bar MCP meter: live MCP server processes of every Claude session on this computer (main/mcp-live.js).
const mcpLive = new McpLive(chats);
life.add('mcpLive', mcpLive, { stop: (x) => x.stop(), events: { update: 'mcplive:update' } });
// Terminal output goes only to the window that owns the shell, so its fan-out stays here (toOwner).
const terminals = new Terminals();
life.add('terminals', terminals, { stop: (x) => x.killAll() });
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
  ipcMain.handle('folders:exists', (_e, ps) => folders.exists(ps));
  ipcMain.handle('folders:hide', (_e, p) => folders.hide(p));
  ipcMain.handle('folders:unhide', (_e, p) => folders.unhide(p));
  ipcMain.handle('folders:open', (_e, p) => {
    const v = folders.validate(p);
    if (v.ok) shell.openPath(v.path);
    return v;
  });

  ipcMain.handle('transcript', (_e, { projectKey, sessionId }) => watcher.transcript(projectKey, sessionId));

  // Brings the user to a VS Code session that is waiting on them, with an optional prompt (main/vscode.js).
  ipcMain.handle('vscode:session', (_e, req) => openSession(req, {
    validate: (p) => folders.validate(p),
    openExternal: (url) => shell.openExternal(url),
  }));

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

  ipcMain.handle('agents:open', (_e, req) => { openAgentsWindow((req || {}).key, (req || {}).project); return { ok: true }; });
  ipcMain.handle('agents:defined', (_e, req) => definedAgents((req || {}).project, app.getPath('home')));
  ipcMain.handle('github:open', (_e, req) => { openGithubWindow((req || {}).project); return { ok: true }; });
  ipcMain.handle('github:isOpen', () => !!(githubWin && !githubWin.isDestroyed()));
  ipcMain.handle('github:openFile', (_e, o) => openFileInMain((o || {}).project, (o || {}).path));

  ipcMain.handle('chat:runtime', () => chats.runtime());
  ipcMain.handle('chat:lists', async (_e, cwd) => {
    try { return { ok: true, ...(await chats.lists(cwd)) }; } catch (e) { return { ok: false, error: e.message, models: [], commands: [] }; }
  });
  ipcMain.handle('chat:send', async (_e, req) => {
    try { return await chats.send(req || {}); } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('chat:queueAdd', (_e, req) => sendQueue.add(req || {}));
  ipcMain.handle('chat:queueCancel', (_e, req) => sendQueue.cancel((req || {}).id));
  ipcMain.handle('chat:queueSendNow', (_e, req) => sendQueue.sendNow((req || {}).sessionId));
  ipcMain.handle('chat:queueList', () => sendQueue.list());
  ipcMain.handle('chat:options', (_e, req) => chats.setOptions(req || {}));
  ipcMain.handle('chat:interrupt', (_e, req) => chats.interrupt(req || {}));
  ipcMain.handle('chat:reply', (_e, req) => chats.reply(req || {}));
  ipcMain.handle('chat:state', () => chats.state());
  ipcMain.handle('chat:control', (_e, req) => chats.control(req || {}));
  ipcMain.handle('chat:reloadCommands', async (_e, cwd) => {
    try { return { ok: true, ...(await chats.reloadCommands(cwd)) }; } catch (e) { return { ok: false, error: e.message, models: [], commands: [] }; }
  });

  // Approvals bridge: its state, and the switch that writes or removes the hook in ~/.claude/settings.json.
  ipcMain.handle('bridge:status', () => bridge.status());
  ipcMain.handle('bridge:enable', (_e, on) => bridge.setEnabled(on !== false));

  // The sandboxed page has no clipboard module; Copy buttons go through here.
  ipcMain.handle('clipboard:write', (_e, text) => { clipboard.writeText(String(text || '')); return true; });
  ipcMain.handle('clipboard:read', () => clipboard.readText()); // the terminal's paste

  // Taskbar flash while an approval waits and the window is in the background; focus clears it.
  // With { project }, only the window that owns that folder (ownerWindow) flashes.
  ipcMain.handle('window:attention', (e, on, o) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w || w.isDestroyed() || w.isFocused()) return;
    if (on && o && 'project' in o && ownerWindow(o.project) !== w) return;
    w.flashFrame(!!on);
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
  // A needs-you agent clicked in the 3D office: show its session in a main window (showSessionWindow).
  ipcMain.handle('window:showSession', (e, o) => {
    const key = String((o && o.key) || '');
    if (!key) return { ok: false, error: 'No session to show.' };
    return showSessionWindow(key, o.project);
  });
  // ─────────────────────────────────────────────────────────
  // The Settings menu's notification switches; config.json "notify" holds the defaults.
  ipcMain.handle('notify:prefs', (_e, p) => { notifier.setPrefs(p); return true; });

  // The two updaters take turns: the extension upgrade runs Code.exe with the active commit's cli.js,
  // which a VS Code swap would pull out from under it.
  ipcMain.handle('update:status', () => updates.status(false));
  ipcMain.handle('usage:get', () => usage.get());
  ipcMain.handle('mcplive:get', () => mcpLive.get());
  ipcMain.handle('mcplive:scan', () => mcpLive.scan());
  ipcMain.handle('mcplive:stop', (_e, pid) => mcpLive.stopServer(pid));
  ipcMain.handle('mcplive:remote', () => mcpLive.remote());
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
  ipcMain.handle('attach:image', (_e, p) => attachments.image(String(p || '')));
  ipcMain.handle('attach:open', (_e, p) => {
    const i = attachments.info(String(p || ''));
    if (i.ok) shell.showItemInFolder(i.path);
    return i;
  });

  // ───── Forwarded channels (main/ipc.js) ────────────────────────────────────────────────────
  // git, explorer, github (accounts / repos / localMap), term, flutter and mirror calls that only hand
  // the page's arguments to one module method. The allowlist and its per-channel notes live in ipc.js.
  forward(ipcMain, { git, avatars, explorer, explorerFor, searchFor, githubRepos, terminals, flutter, mirror });
  // ─────────────────────────────────────────────────────────

  // ───── GitHub tab (main/git.js) ────────────────────────────────────────────────────
  // The rest of the tab forwards through ipc.js. Fetch / pull / push / clone stream git's progress lines
  // to the window that asked, as git:progress { repo, op, line }.
  const progressTo = (wc, repo, op) => (line) => { if (!wc.isDestroyed()) wc.send('git:progress', { repo, op, line }); };
  // push also takes { tags, force, lease }: the tags made here and not pushed yet, force-with-lease after a
  // rewrite, against lease (the upstream sha recorded when the history was rewritten).
  for (const op of ['fetch', 'pull', 'push']) {
    ipcMain.handle(`git:${op}`, async (e, repo, opts) => {
      const o = op === 'push' && opts ? { tags: Array.isArray(opts.tags) ? opts.tags.map(String) : [], force: !!opts.force, lease: typeof opts.lease === 'string' ? opts.lease : null } : {};
      try { return await git[op](repo, { ...o, onProgress: progressTo(e.sender, repo, op) }); } catch (err) { return { ok: false, error: err.message }; }
    });
  }
  ipcMain.handle('git:clone', async (e, { url, parent, name } = {}) => {
    try { return await git.clone(url, parent, name, { onProgress: progressTo(e.sender, null, 'clone') }); } catch (err) { return { ok: false, error: err.message }; }
  });
  // Publish repository (main/github-repos.js): creates it on GitHub, then the push streams as git:progress.
  ipcMain.handle('github:publish', async (e, req) => {
    try { return await githubRepos.publish(req, { onProgress: progressTo(e.sender, req && req.repo, 'push') }); } catch (err) { return { ok: false, error: err.message }; }
  });
  // ─────────────────────────────────────────────────────────

  // Integrated terminal: a focused terminal's shell gets Ctrl+W / Ctrl+T / Ctrl+1…9 (makeWindow).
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

// One window of the page. kind: 'main' (the primary or a folder window), 'agents' or 'github' — the
// same index.html, put in that mode by its query string (renderer/lib/window-kind.js reads it). Every
// kind shares what is here: the sandboxed webPreferences, the open/navigate guards, Ctrl +/−/0 zoom,
// the CAS_SCREENSHOT hook, showing on ready-to-show and saving its bounds on close.
// o = {
//   bounds, minWidth, minHeight, title — the BrowserWindow's own (bounds is spread in as it is)
//   titleBar      — the page draws the title bar: titleBarStyle 'hidden' plus Windows' overlay buttons
//   maximize      — maximize before the first show
//   query         — the page's query ({ view, project, session, new }); none: the plain page
//   primary       — the primary main window (the one CAS_SCREENSHOT captures when CAS_WINDOW is unset)
//   boundsPath    — saved there on close: getNormalBounds(), plus `maximized` when saveMaximized
//   persistIf(w)  — checked on close; false skips saving and onClose (default: always saves)
//   onClose(e, w) — after the bounds are saved (the primary's hide-to-tray)
// }
// Returns the window; the caller keeps its own reference and adds its own focus / closed handlers.
const PAGE = path.join(__dirname, '..', 'renderer', 'index.html');
function makeWindow(kind, o) {
  const w = new BrowserWindow({
    ...o.bounds,
    minWidth: o.minWidth,
    minHeight: o.minHeight,
    title: o.title,
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    backgroundColor: '#1f1f1f',
    autoHideMenuBar: true,
    // The page draws the title bar (icon, title, usage meter); Windows still draws min/max/close over it.
    ...(o.titleBar ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#181818', symbolColor: '#cccccc', height: 32 } } : {}),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (o.maximize) w.maximize();
  w.once('ready-to-show', () => w.show());
  const shot = kind === 'main' ? o.primary && !process.env.CAS_WINDOW : process.env.CAS_WINDOW === kind;
  if (process.env.CAS_SCREENSHOT && shot) devScreenshot(w);
  if (o.query) w.loadFile(PAGE, { query: o.query }); else w.loadFile(PAGE);

  w.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());

  // A crashed or killed page leaves a blank window: load it again. Capped so a page that dies on load
  // does not reload forever. reload() keeps the URL and its query, and the webContents id stays the same.
  const reloads = [];
  w.webContents.on('render-process-gone', (_e, d) => {
    if (quitting || w.isDestroyed() || d.reason === 'clean-exit') return;
    const now = Date.now();
    while (reloads.length && now - reloads[0] > 60000) reloads.shift();
    if (reloads.length >= 3) {
      console.error(`window ${kind}: page gone (${d.reason}) 3 times in a minute; not reloading`);
      return;
    }
    reloads.push(now);
    console.error(`window ${kind}: page gone (${d.reason}, exit ${d.exitCode}); reloading`);
    w.webContents.reload();
  });

  // Ctrl +/−/0 go to the page instead of the default menu's whole-window zoom: the page zooms the
  // Agents view when it is showing and asks for the window zoom otherwise (page:zoom).
  // Main windows only: Ctrl+W, Ctrl+T and Ctrl+1…9 are tab shortcuts (stage:key). They are taken here,
  // before the default menu sees them, because its Window > Close item would otherwise close the window
  // on Ctrl+W.
  w.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt) return;
    const dir = { '=': 'in', '+': 'in', '-': 'out', '_': 'out', '0': 'reset' }[input.key];
    if (dir) {
      e.preventDefault();
      w.webContents.send('stage:zoom', dir);
      return;
    }
    if (kind !== 'main') return; // the Agents and GitHub windows have no tabs
    if (input.shift || input.meta) return;
    if (termFocused.has(w.webContents.id)) return; // a focused terminal's shell gets these keys
    const k = String(input.key || '').toLowerCase();
    const cmd = k === 'w' ? 'close-tab' : k === 't' ? 'new-session' : /^[1-9]$/.test(k) ? `tab:${k}` : null;
    if (!cmd) return;
    e.preventDefault();
    w.webContents.send('stage:key', cmd);
  });

  w.on('close', (e) => {
    if (o.persistIf && !o.persistIf(w)) return;
    try {
      fs.writeFileSync(o.boundsPath, JSON.stringify(o.saveMaximized ? { ...w.getNormalBounds(), maximized: w.isMaximized() } : w.getNormalBounds()));
    } catch { /* non-fatal */ }
    if (o.onClose) o.onClose(e, w);
  });
  return w;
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
  const w = makeWindow('main', {
    bounds: b,
    minWidth: 380,
    minHeight: 520,
    title: 'Claude Dev Tool',
    titleBar: true,
    // The primary restores its saved state; a further folder window always opens maximized
    // (its cascaded bounds become the restore-down size).
    maximize: !primary || b.maximized,
    primary,
    // ?new=1 opens the folder window on its New session screen; ?session=<key> opens it on that session;
    // ?open=<file> opens that file in its editor (a conflicted file double-clicked in the GitHub window).
    query: project ? { project, ...(opts.newSession ? { new: '1' } : {}), ...(opts.session ? { session: opts.session } : {}), ...(opts.openFile ? { open: opts.openFile } : {}) } : null,
    boundsPath,
    saveMaximized: true,
    persistIf: (x) => x === win, // a folder window just closes
    onClose: (e, x) => {
      if (!quitting && (config.ui || {}).minimizeToTray && tray) {
        e.preventDefault();
        x.hide();
      }
    },
  });
  if (primary) win = w;
  // Claim the folder now: the page reports it only once loaded (window:setProject), and a second request
  // for the folder in that gap (a double-click, a picker choice) would otherwise open a duplicate window.
  if (project) winProject.set(w.webContents.id, String(project));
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
  w.on('focus', () => { w.flashFrame(false); updates.onFocus(); vscode.onFocus(); usage.onFocus(); mcpLive.onFocus(); });
  const wcId = w.webContents.id;
  w.on('closed', () => {
    winProject.delete(wcId);
    if (win === w) win = mainWindows()[0] || null; // another main window takes over as primary
  });
}

// The Agents view in its own window: the same page in "agents mode" (?view=agents&session=key). One
// window; opening again brings it up on the requested session.
const agentsBoundsPath = path.join(USER_DIR, 'agents-window.json');
// project: the folder of the window it was opened from; the Agents window switches to it.
function openAgentsWindow(key, project) {
  if (agentsWin && !agentsWin.isDestroyed()) {
    agentsWin.webContents.send('agents:show', project === undefined ? { key: key || null } : { key: key || null, project: project || null });
    if (agentsWin.isMinimized()) agentsWin.restore();
    if (onScreen(agentsWin.getBounds()).x == null) agentsWin.center();
    agentsWin.show();
    agentsWin.focus();
    return;
  }
  let b = { width: 1000, height: 720 };
  try { b = onScreen({ ...b, ...JSON.parse(fs.readFileSync(agentsBoundsPath, 'utf8')) }); } catch { /* first open */ }
  const w = makeWindow('agents', {
    bounds: b,
    minWidth: 480,
    minHeight: 360,
    title: 'Agents',
    query: { view: 'agents', session: key || '', project: project || '' },
    boundsPath: agentsBoundsPath,
  });
  agentsWin = w;
  w.on('closed', () => { if (agentsWin === w) agentsWin = null; });
}

// The GitHub view in its own window: the same page in "GitHub mode" (?view=github&project=folder), opened
// from the activity bar's GitHub icon. One window; opening again brings it to the front as it is.
const githubBoundsPath = path.join(USER_DIR, 'github-window.json');
// Main windows mark the activity bar's GitHub icon while the GitHub window is open.
const sendGithubOpen = (open) => { for (const w of mainWindows()) w.webContents.send('github:state', open); };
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
  const w = makeWindow('github', {
    bounds: b,
    minWidth: 640,
    minHeight: 420,
    title: 'GitHub',
    maximize: !!b.maximized,
    query: { view: 'github', project: project ? String(project) : '' },
    boundsPath: githubBoundsPath,
    saveMaximized: true,
  });
  githubWin = w;
  sendGithubOpen(true);
  w.on('closed', () => { if (githubWin === w) { githubWin = null; sendGithubOpen(false); } });
}

// Dev aid: CAS_SCREENSHOT=out.png [CAS_SCRIPT=js] [CAS_DELAY=ms] captures the window and quits. The run
// exits with code 1 when the page logged an error, its renderer or preload failed, the load failed or
// CAS_SCRIPT threw, so a script can tell a broken page from a good screenshot. The approvals bridge is
// not started in this mode (see whenReady below).
let casErrors = 0;
function devScreenshot(w) {
  const fail = (what) => { casErrors++; console.error(`[CAS error] ${what}`); };
  // The page's console too, so a headless run shows CSP refusals and worker errors.
  w.webContents.on('console-message', (ev, level, message) => {
    const d = ev && typeof ev === 'object' && 'message' in ev ? ev : { level, message };
    console.log(`[page:${d.level}] ${d.message}${d.sourceId ? ` (${String(d.sourceId).split(/[\/]/).pop()}:${d.lineNumber})` : ""}`);
    if (d.level === 'error' || d.level === 3) fail(`page console: ${d.message}`);
  });
  w.webContents.on('render-process-gone', (_e, d) => fail(`renderer gone: ${d && d.reason}`));
  w.webContents.on('preload-error', (_e, p, err) => fail(`preload ${p}: ${err && err.message}`));
  w.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => { if (isMain !== false) fail(`load failed ${code} ${desc} ${url}`); });
  w.webContents.once('did-finish-load', async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(Number(process.env.CAS_DELAY || 4000));
    if (process.env.CAS_SCRIPT) {
      try { console.log('CAS_SCRIPT:', await w.webContents.executeJavaScript(process.env.CAS_SCRIPT)); } catch (e) { fail(`CAS_SCRIPT failed: ${e.message}`); }
      await wait(Number(process.env.CAS_AFTER || 1500));
    }
    try {
      const img = await w.webContents.capturePage();
      fs.writeFileSync(process.env.CAS_SCREENSHOT, img.toPNG());
    } catch (e) { fail(`screenshot failed: ${e.message}`); }
    console.log(`CAS: ${casErrors} page error(s)`);
    // before-quit still stops every module first; only then is the exit code set.
    app.once('will-quit', () => { if (casErrors) app.exit(1); });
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

// One module failing to start is logged; the others still start. Catches a throw and a rejected promise.
function startSafe(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') r.catch((e) => console.error(`startup: ${name} failed:`, e));
  } catch (e) { console.error(`startup: ${name} failed:`, e); }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // A second launch brings the main window up. With only the Agents or GitHub window open there is no
  // main window, so a new one opens.
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) createWindow();
    else bringUp(win);
  });
  app.whenReady().then(() => {
    registerIpc();
    createWindow();
    // Dev aid: CAS_WINDOW=github [CAS_PROJECT=folder] also opens the GitHub window; CAS_SCREENSHOT captures it.
    if (process.env.CAS_WINDOW === 'github') openGithubWindow(process.env.CAS_PROJECT || null);
    // CAS_WINDOW=agents [CAS_SESSION=key] opens the Agents window (the 3D office) the same way.
    if (process.env.CAS_WINDOW === 'agents') openAgentsWindow(process.env.CAS_SESSION || null, process.env.CAS_PROJECT || undefined);
    createTray();
    // Claude processes a crashed or killed previous run left behind (main/orphans.js).
    startSafe('orphans', () => orphans.sweep(USER_DIR));
    startSafe('watcher', () => watcher.start());
    // A screenshot run never starts the bridge: it would take the next free port and a token of its own,
    // rewrite the hook in ~/.claude/settings.json, then exit, and the running app's prompts break.
    if (!process.env.CAS_SCREENSHOT) startSafe('bridge', () => bridge.start());
    startSafe('updates', () => updates.start());
    startSafe('selfUpdate', () => selfUpdate.start());
    startSafe('vscode', () => vscode.start());
    startSafe('usage', () => usage.start());
    startSafe('mcpLive', () => mcpLive.start());
    attachments.prune();
  });
  // Stops every registered module (main/lifecycle.js) in this order; one left out of the list still
  // stops, after these. A failing stop is logged and the rest go on.
  app.on('before-quit', () => {
    quitting = true;
    life.stopAll(['sendQueue', 'watcher', 'explorerWatchers', 'bridge', 'chats', 'flutter', 'terminals', 'mirror', 'updates', 'selfUpdate', 'vscode', 'usage', 'mcpLive']);
  });
  app.on('window-all-closed', () => app.quit());
}
