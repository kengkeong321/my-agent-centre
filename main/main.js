// Claude Agent Stage — Electron main process: window, IPC, and the event hub that forwards
// what the transcript watcher sees to the page.
const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, nativeTheme, clipboard } = require('electron');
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
const { Attachments } = require('./attachments');
const { Notifier } = require('./notify');

// CAS_USER_DIR (dev aid) runs a second copy beside the installed one; the single-instance lock is per folder.
app.setPath('userData', process.env.CAS_USER_DIR || path.join(app.getPath('appData'), 'ClaudeAgentStage'));
const USER_DIR = app.getPath('userData');
// Same id as build.appId, so Windows groups and pins the window as this app.
const APP_ID = 'com.bantu2u.claude-agent-stage';
app.setAppUserModelId(APP_ID);
const ICON_PATH = path.join(__dirname, '..', 'build', 'icon.png');

let win = null;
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
    userDir: USER_DIR, version: app.getVersion(),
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
    if (ev.kind === 'agent') hub.agents.set(`${sk}|${ev.agentId}`, ev);
  }
  hub.pending.push(ev);
  if (!hub.timer) {
    hub.timer = setTimeout(() => {
      const batch = hub.pending;
      hub.pending = [];
      hub.timer = null;
      if (win && !win.isDestroyed()) win.webContents.send('stage:events', batch);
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
const attachments = new Attachments(USER_DIR);
const toPage = (ch) => (payload) => { if (win && !win.isDestroyed()) win.webContents.send(ch, payload); };
chats.on('chat', toPage('chat:event'));
chats.on('permission', toPage('chat:permission'));
chats.on('chat', (ev) => notifier.onChatEvent(ev));
chats.on('permission', (p) => notifier.onPermission(p));
chats.on('permission-done', toPage('chat:permission-done'));
flutter.on('output', toPage('flutter:output'));
flutter.on('state', toPage('flutter:state'));
mirror.on('state', toPage('mirror:state'));
updates.on('status', toPage('update:status'));
updates.on('progress', toPage('update:progress'));
updates.on('installed', toPage('update:installed'));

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

  ipcMain.handle('folders:pick', (_e, def) => folders.pick(win, def));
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

  ipcMain.handle('page:zoom', (_e, dir) => {
    if (!win) return;
    const wc = win.webContents;
    wc.setZoomLevel(dir === 'reset' ? 0 : Math.max(-3, Math.min(3, wc.getZoomLevel() + (dir === 'in' ? 0.5 : -0.5))));
  });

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

  // The sandboxed page has no clipboard module; Copy buttons go through here.
  ipcMain.handle('clipboard:write', (_e, text) => { clipboard.writeText(String(text || '')); return true; });

  // Taskbar flash while an approval waits and the window is in the background; focus clears it.
  ipcMain.handle('window:attention', (_e, on) => {
    if (win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(!!on);
  });
  // The Settings menu's notification switches; config.json "notify" holds the defaults.
  ipcMain.handle('notify:prefs', (_e, p) => { notifier.setPrefs(p); return true; });

  ipcMain.handle('flutter:detect', (_e, cwd) => flutter.detect(cwd));
  ipcMain.handle('flutter:devices', (_e, cwd) => flutter.devices(cwd));
  ipcMain.handle('flutter:cleanGet', (_e, cwd) => flutter.cleanGet(cwd));
  ipcMain.handle('flutter:run', (_e, { cwd, deviceId }) => flutter.launch(cwd, deviceId));
  ipcMain.handle('flutter:input', (_e, { cwd, key }) => flutter.input(cwd, key));
  ipcMain.handle('flutter:stop', (_e, cwd, channel) => flutter.stop(cwd, channel));
  ipcMain.handle('flutter:logs', (_e, { cwd, deviceId }) => flutter.logs(cwd, deviceId));
  ipcMain.handle('mirror:start', (_e, { deviceId, name }) => mirror.start(deviceId, name));
  ipcMain.handle('mirror:stop', (_e, deviceId) => mirror.stop(deviceId));
  ipcMain.handle('mirror:running', () => mirror.running());

  ipcMain.handle('update:status', () => updates.status(false));
  ipcMain.handle('update:check', () => updates.poll(true));
  ipcMain.handle('update:run', () => updates.upgrade());

  ipcMain.handle('attach:save', (_e, item) => {
    try { return attachments.save(item || {}); } catch (e) { return { ok: false, error: e.message }; }
  });
  ipcMain.handle('attach:info', (_e, p) => attachments.info(String(p || '')));
  ipcMain.handle('attach:open', (_e, p) => {
    const i = attachments.info(String(p || ''));
    if (i.ok) shell.showItemInFolder(i.path);
    return i;
  });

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

function loadBounds() {
  try { return JSON.parse(fs.readFileSync(boundsPath, 'utf8')); } catch { return { width: 1440, height: 900 }; }
}

function createWindow() {
  const b = loadBounds();
  win = new BrowserWindow({
    ...b,
    minWidth: 380,
    minHeight: 520,
    title: 'Claude Agent Stage',
    icon: fs.existsSync(ICON_PATH) ? ICON_PATH : undefined,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#14161b' : '#f6f7f9',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (b.maximized) win.maximize();
  // The portable exe runs from a temp folder that changes every build; point a taskbar pin at the
  // portable exe itself so it keeps working after a rebuild.
  const portableExe = process.env.PORTABLE_EXECUTABLE_FILE;
  if (process.platform === 'win32' && portableExe) {
    win.setAppDetails({
      appId: APP_ID,
      relaunchCommand: `"${portableExe}"`,
      relaunchDisplayName: 'Claude Agent Stage',
      appIconPath: portableExe,
      appIconIndex: 0,
    });
  }
  win.once('ready-to-show', () => win.show());
  if (process.env.CAS_SCREENSHOT) devScreenshot(win);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  // Ctrl +/−/0 go to the page instead of the default menu's whole-window zoom: the page zooms the
  // Agents view when it is showing and asks for the window zoom otherwise (page:zoom).
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt) return;
    const dir = { '=': 'in', '+': 'in', '-': 'out', '_': 'out', '0': 'reset' }[input.key];
    if (!dir) return;
    e.preventDefault();
    win.webContents.send('stage:zoom', dir);
  });

  win.on('close', (e) => {
    try {
      fs.writeFileSync(boundsPath, JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() }));
    } catch { /* non-fatal */ }
    if (!quitting && (config.ui || {}).minimizeToTray && tray) {
      e.preventDefault();
      win.hide();
    }
  });
  win.on('focus', () => { win.flashFrame(false); updates.onFocus(); });
  win.on('closed', () => { win = null; });
}

// Dev aid: CAS_SCREENSHOT=out.png [CAS_SCRIPT=js] [CAS_DELAY=ms] captures the window and quits.
function devScreenshot(w) {
  w.webContents.once('did-finish-load', async () => {
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    await wait(Number(process.env.CAS_DELAY || 4000));
    if (process.env.CAS_SCRIPT) {
      try { await w.webContents.executeJavaScript(process.env.CAS_SCRIPT); } catch (e) { console.error('CAS_SCRIPT failed:', e.message); }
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
  tray.setToolTip('Claude Agent Stage');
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
    createTray();
    watcher.start();
    updates.start();
    attachments.prune();
  });
  app.on('before-quit', () => {
    quitting = true;
    watcher.stop();
    chats.closeAll();
    flutter.stopAll();
    mirror.stopAll();
    updates.stop();
  });
  app.on('window-all-closed', () => app.quit());
}
