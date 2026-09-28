// The only bridge between the page and the main process.
const { contextBridge, ipcRenderer } = require('electron');

const call = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);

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
  openVsSession: call('vscode:session'),
  folders: {
    pick: call('folders:pick'),
    validate: call('folders:validate'),
    known: call('folders:known'),
    open: call('folders:open'),
  },
  transcript: call('transcript'),
  config: {
    open: call('config:open'),
    reload: call('config:reload'),
  },
});
