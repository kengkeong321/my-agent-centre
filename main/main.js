// Claude Agent Stage — Electron main process: window, IPC, and the event hub that merges
// the transcript watcher (watch-only sessions) and the chat manager (sessions started here).
const { app, BrowserWindow, ipcMain, shell, Tray, Menu, nativeImage, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const { loadConfig } = require('./config');
const { makeClassifier } = require('./classify');
const { Watcher } = require('./watcher');
const { ChatManager } = require('./chat');
const { Folders } = require('./folders');

app.setPath('userData', path.join(app.getPath('appData'), 'ClaudeAgentStage'));
const USER_DIR = app.getPath('userData');
const ICON_PATH = path.join(__dirname, '..', 'build', 'icon.png');
const CHAT_LOG_MAX = 1500;

let win = null;
let tray = null;
let quitting = false;
let cfgInfo;
let config;
let classify;
let claudePath = null;
let claudeError = null;

// ───── Config and Claude CLI discovery ────────────────────────────────────────────────────
function detectClaude() {
  claudeError = null;
  if (config.claudePath) {
    claudePath = config.claudePath;
    if (!fs.existsSync(claudePath)) claudeError = `claudePath in config.json does not exist: ${claudePath}`;
    return;
  }
  const candidates = [];
  try {
    candidates.push(...execFileSync('where', ['claude'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
  } catch { /* not on PATH */ }
  candidates.push(path.join(os.homedir(), '.local', 'bin', 'claude.exe'));
  // The SDK spawns the path directly, so a .cmd shim needs to become the npm package's cli.js.
  const npmCli = path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
  claudePath = candidates.find((c) => /\.exe$/i.test(c) && fs.existsSync(c))
    || (candidates.some((c) => /\.cmd$/i.test(c)) && fs.existsSync(npmCli) ? npmCli : null);
  if (!claudePath) claudeError = 'Claude Code CLI not found. Install Claude Code, or set "claudePath" in config.json.';
}

function applyConfig() {
  cfgInfo = loadConfig(USER_DIR);
  config = cfgInfo.config;
  classify = makeClassifier(config);
  detectClaude();
}

function publicConfig() {
  return {
    config, configPath: cfgInfo.path, configError: cfgInfo.error,
    claudePath, claudeError, userDir: USER_DIR, version: app.getVersion(),
  };
}
// ─────────────────────────────────────────────────────────

applyConfig();

const chat = new ChatManager({
  getConfig: () => config, getClassify: () => classify, getClaudePath: () => claudePath, userDir: USER_DIR,
});
const appSessionIds = chat.appSessionIds();
const watcher = new Watcher({ config, classify, isOwned: (id) => chat.ownsSession(id), appSessionIds });
const folders = new Folders(USER_DIR, () => config);

// ───── Event hub ────────────────────────────────────────────────────
// Keeps the latest state per agent and a log per chat tab so a reloaded window can rebuild itself.
const hub = { agents: new Map(), sessions: new Map(), chats: new Map(), pending: [], timer: null };

function onEvent(ev) {
  if (ev.kind === 'agent' || ev.kind === 'session') {
    const sk = `${ev.source}|${ev.sessionId}`;
    const prev = hub.sessions.get(sk) || {};
    hub.sessions.set(sk, {
      ...prev, kind: 'session', source: ev.source, sessionId: ev.sessionId, projectKey: ev.projectKey || prev.projectKey,
      project: ev.project || prev.project, title: ev.title || prev.title, tabId: ev.tabId || prev.tabId,
      realSessionId: ev.realSessionId || prev.realSessionId,
    });
    if (ev.kind === 'agent') hub.agents.set(`${sk}|${ev.agentId}`, ev);
  } else if (ev.kind === 'chat') {
    const log = hub.chats.get(ev.tabId) || [];
    log.push(ev);
    if (log.length > CHAT_LOG_MAX) log.splice(0, log.length - CHAT_LOG_MAX);
    hub.chats.set(ev.tabId, log);
    if (ev.type === 'init' && ev.sessionId) appSessionIds.add(ev.sessionId);
  } else if (ev.kind === 'tab-closed') {
    hub.chats.delete(ev.tabId);
    hub.sessions.delete(`app|${ev.tabId}`);
    for (const k of [...hub.agents.keys()]) if (k.startsWith(`app|${ev.tabId}|`)) hub.agents.delete(k);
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
chat.on('event', onEvent);

function snapshot() {
  return {
    sessions: [...hub.sessions.values()],
    agents: [...hub.agents.values()],
    chats: Object.fromEntries(hub.chats),
    tabs: [...chat.tabs.values()].map((t) => ({ tabId: t.tabId, cwd: t.cwd, title: t.title, sessionId: t.sessionId })),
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

  ipcMain.handle('chat:start', (_e, { cwd, resume, title }) => {
    const v = folders.validate(cwd);
    if (!v.ok) return v;
    folders.addRecent(v.path);
    return { ok: true, ...chat.start({ cwd: v.path, resume, title }) };
  });
  ipcMain.handle('chat:send', (_e, { tabId, text }) => chat.send(tabId, String(text || '')));
  ipcMain.handle('chat:interrupt', (_e, tabId) => chat.interrupt(tabId));
  ipcMain.handle('chat:close', (_e, tabId) => chat.close(tabId));
  ipcMain.handle('chat:answer', (_e, { tabId, reqId, decision, answers }) => chat.answer(tabId, reqId, decision, answers));
  ipcMain.handle('chat:history', () => chat.history());

  ipcMain.handle('transcript', (_e, { projectKey, sessionId }) => watcher.transcript(projectKey, sessionId));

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
  win.once('ready-to-show', () => win.show());
  if (process.env.CAS_SCREENSHOT) devScreenshot(win);
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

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
    chat.closeAll();
  });
  app.on('window-all-closed', () => app.quit());
}
