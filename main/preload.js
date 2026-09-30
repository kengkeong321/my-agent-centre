// The only bridge between the page and the main process.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);
const on = (ch) => (cb) => {
  const h = (_e, v) => cb(v);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

contextBridge.exposeInMainWorld('stage', {
  init: call('init'),
  onEvents(cb) {
    const h = (_e, evs) => cb(evs);
    ipcRenderer.on('stage:events', h);
    return () => ipcRenderer.removeListener('stage:events', h);
  },
  onZoom(cb) {
    const h = (_e, dir) => cb(dir);
    ipcRenderer.on('stage:zoom', h);
    return () => ipcRenderer.removeListener('stage:zoom', h);
  },
  zoomPage: call('page:zoom'),
  onFocusSession: on('stage:focus-session'),
  notifyPrefs: call('notify:prefs'),
  attention: call('window:attention'),
  copy: call('clipboard:write'),
  openVsSession: call('vscode:session'),
  folders: {
    pick: call('folders:pick'),
    validate: call('folders:validate'),
    known: call('folders:known'),
    open: call('folders:open'),
  },
  transcript: call('transcript'),
  chat: {
    runtime: call('chat:runtime'),
    lists: call('chat:lists'),
    send: call('chat:send'),
    options: call('chat:options'),
    interrupt: call('chat:interrupt'),
    reply: call('chat:reply'),
    state: call('chat:state'),
    control: call('chat:control'),
    onEvent: on('chat:event'),
    onPermission: on('chat:permission'),
    onPermissionDone: on('chat:permission-done'),
  },
  flutter: {
    detect: call('flutter:detect'),
    devices: call('flutter:devices'),
    cleanGet: call('flutter:cleanGet'),
    run: call('flutter:run'),
    input: call('flutter:input'),
    stop: call('flutter:stop'),
    logs: call('flutter:logs'),
    onOutput: on('flutter:output'),
    onState: on('flutter:state'),
  },
  // Pasted / dropped files. File.path is gone in current Electron; webUtils gives a file's disk path
  // ('' for data with no file behind it, such as a screenshot on the clipboard).
  attach: {
    pathOf: (file) => { try { return webUtils.getPathForFile(file) || ''; } catch { return ''; } },
    save: call('attach:save'),
    info: call('attach:info'),
    open: call('attach:open'),
  },
  update: {
    status: call('update:status'),
    check: call('update:check'),
    run: call('update:run'),
    onStatus: on('update:status'),
    onProgress: on('update:progress'),
    onInstalled: on('update:installed'),
  },
  mirror: {
    start: call('mirror:start'),
    stop: call('mirror:stop'),
    running: call('mirror:running'),
    onState: on('mirror:state'),
  },
  config: {
    open: call('config:open'),
    reload: call('config:reload'),
  },
});
