// Claude Agent Stage — Electron main process: window, IPC, and the event hub that forwards
// what the transcript watcher sees to the page.
const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const { loadConfig } = require('./config');
const { makeClassifier } = require('./classify');
const { Watcher } = require('./watcher');
const { Folders } = require('./folders');

app.setPath('userData', path.join(app.getPath('appData'), 'ClaudeAgentStage'));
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
  ipcMain.handle('vscode:session', async (_e, { project, sessionId }) => {
    if (!/^[0-9a-f-]{36}$/i.test(String(sessionId || ''))) return { ok: false, error: 'Unknown session id.' };
    const v = folders.validate(project);
    if (!v.ok) return v;
    try {
      await shell.openExternal(`vscode://file/${encodeURI(v.path.replace(/\\/g, '/'))}`);
      await new Promise((r) => setTimeout(r, 1500));
      await shell.openExternal(`vscode://anthropic.claude-code/open?session=${encodeURIComponent(sessionId)}`);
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
  });
  app.on('before-quit', () => {
    quitting = true;
    watcher.stop();
  });
  app.on('window-all-closed', () => app.quit());
}
