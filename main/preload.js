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
  folders: {
    pick: call('folders:pick'),
    validate: call('folders:validate'),
    known: call('folders:known'),
    open: call('folders:open'),
  },
  chat: {
    start: call('chat:start'),
    send: call('chat:send'),
    interrupt: call('chat:interrupt'),
    close: call('chat:close'),
    answer: call('chat:answer'),
    history: call('chat:history'),
  },
  transcript: call('transcript'),
  config: {
    open: call('config:open'),
    reload: call('config:reload'),
  },
});
