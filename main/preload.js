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
  onKey: on('stage:key'),
  notifyPrefs: call('notify:prefs'),
  attention: call('window:attention'),
  copy: call('clipboard:write'),
  paste: call('clipboard:read'),
  openVsSession: call('vscode:session'),
  openVsCode: call('vscode:open'),
  agents: {
    open: call('agents:open'),
    defined: call('agents:defined'),
    onShow: on('agents:show'),
  },
  // The GitHub window, and the repository menu's account / repository lists (main/github-repos.js).
  github: {
    open: call('github:open'),
    accounts: call('github:accounts'),
    repos: call('github:repos'),
    localMap: call('github:localMap'),
    onShow: on('github:show'),
  },
  folders: {
    pick: call('folders:pick'),
    validate: call('folders:validate'),
    known: call('folders:known'),
    open: call('folders:open'),
  },
  // A folder chosen in the title-bar picker opens in its own window (main.js "Folder windows").
  window: {
    openFolder: call('window:openFolder'),
    showSession: call('window:showSession'),
    setProject: call('window:setProject'),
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
  // Approvals bridge (main/bridge.js): prompts from VS Code and terminal sessions answered here.
  bridge: {
    status: call('bridge:status'),
    enable: call('bridge:enable'),
    onStatus: on('bridge:status'),
  },
  flutter: {
    detect: call('flutter:detect'),
    devices: call('flutter:devices'),
    track: call('flutter:track'),
    cleanGet: call('flutter:cleanGet'),
    run: call('flutter:run'),
    input: call('flutter:input'),
    stop: call('flutter:stop'),
    logs: call('flutter:logs'),
    onOutput: on('flutter:output'),
    onState: on('flutter:state'),
    onDevicesChanged: on('flutter:devicesChanged'),
  },
  // Pasted / dropped files. File.path is gone in current Electron; webUtils gives a file's disk path
  // ('' for data with no file behind it, such as a screenshot on the clipboard).
  attach: {
    pathOf: (file) => { try { return webUtils.getPathForFile(file) || ''; } catch { return ''; } },
    save: call('attach:save'),
    info: call('attach:info'),
    open: call('attach:open'),
  },
  // Plan usage for the title-bar meter (main/usage.js).
  usage: {
    get: call('usage:get'),
    onUpdate: on('usage:update'),
  },
  update: {
    status: call('update:status'),
    check: call('update:check'),
    run: call('update:run'),
    onStatus: on('update:status'),
    onProgress: on('update:progress'),
    onInstalled: on('update:installed'),
  },
  // This app itself (main/selfupdate.js): background download from GitHub releases, restart to install.
  appUpdate: {
    status: call('app-update:status'),
    check: call('app-update:check'),
    restart: call('app-update:restart'),
    onStatus: on('app-update:status'),
  },
  // VS Code itself (main/vscode.js): detect, check the update service, stage an update, restart VS Code.
  vscode: {
    status: call('vscode:status'),
    check: call('vscode:check'),
    update: call('vscode:update'),
    restart: call('vscode:restart'),
    prefs: call('vscode:prefs'),
    onStatus: on('vscode:status'),
    onProgress: on('vscode:progress'),
    onInstalled: on('vscode:installed'),
  },
  mirror: {
    start: call('mirror:start'),
    stop: call('mirror:stop'),
    running: call('mirror:running'),
    onState: on('mirror:state'),
  },
  // Explorer side view and the editor (main/explorer.js).
  explorer: {
    list: call('explorer:list'),
    create: call('explorer:create'),
    rename: call('explorer:rename'),
    trash: call('explorer:trash'),
    read: call('explorer:read'),
    stat: call('explorer:stat'),
    write: call('explorer:write'),
    gitStatus: call('explorer:gitStatus'),
    watch: call('explorer:watch'),
    unwatch: call('explorer:unwatch'),
    openVs: call('explorer:openVs'),
    reveal: call('explorer:reveal'),
    onChanged: on('explorer:changed'),
  },
  // The GitHub tab (main/git.js).
  git: {
    top: call('git:top'),
    info: call('git:info'),
    aheadBehind: call('git:aheadBehind'),
    diff: call('git:diff'),
    log: call('git:log'),
    commitFiles: call('git:commitFiles'),
    branches: call('git:branches'),
    stashList: call('git:stashList'),
    stashFiles: call('git:stashFiles'),
    commit: call('git:commit'),
    discard: call('git:discard'),
    ignore: call('git:ignore'),
    markResolved: call('git:markResolved'),
    abort: call('git:abort'),
    checkout: call('git:checkout'),
    createBranch: call('git:createBranch'),
    renameBranch: call('git:renameBranch'),
    deleteBranch: call('git:deleteBranch'),
    merge: call('git:merge'),
    stash: call('git:stash'),
    stashPop: call('git:stashPop'),
    stashDrop: call('git:stashDrop'),
    undo: call('git:undo'),
    revert: call('git:revert'),
    init: call('git:init'),
    cancel: call('git:cancel'),
    avatars: call('git:avatars'),
    fetch: call('git:fetch'),
    fetchMany: call('git:fetchMany'),
    cancelMany: call('git:cancelMany'),
    pull: call('git:pull'),
    push: call('git:push'),
    clone: call('git:clone'),
    onProgress: on('git:progress'),
  },
  // Integrated terminal (main/terminal.js): shells on pseudo-terminals, owned by this window.
  terminal: {
    create: call('term:create'),
    write: call('term:write'),
    resize: call('term:resize'),
    kill: call('term:kill'),
    focus: call('term:focus'),
    onData: on('term:data'),
    onExit: on('term:exit'),
  },
  config: {
    open: call('config:open'),
    reload: call('config:reload'),
  },
});
