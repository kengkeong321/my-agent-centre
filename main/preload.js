// The only bridge between the page and the main process.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const call = (ch) => (...args) => ipcRenderer.invoke(ch, ...args);
const on = (ch) => (cb) => {
  const h = (_e, v) => cb(v);
  ipcRenderer.on(ch, h);
  return () => ipcRenderer.removeListener(ch, h);
};

// The channels main/ipc.js forwards straight to a module method, by channel prefix: each name becomes
// window.stage.<namespace>.<name> calling '<prefix>:<name>'. The sandboxed preload cannot require
// ipc.js, so its FORWARDED is repeated here; test/ipc.test.js fails when the two lists differ.
const FORWARDED = {
  git: ['top', 'info', 'aheadBehind', 'diff', 'fileAt', 'log', 'commitFiles', 'branches', 'stashList', 'stashFiles',
    'commit', 'discard', 'ignore', 'markResolved', 'abort', 'checkout', 'createBranch', 'renameBranch',
    'deleteBranch', 'merge', 'stash', 'stashPop', 'stashDrop', 'undo', 'revert', 'init', 'cancel',
    'fetchMany', 'pullMany', 'cancelMany', 'resetTo', 'createTag', 'deleteTag', 'squash', 'reorder', 'cherryPick',
    'continueOp', 'undoRewrite', 'defaultBranch', 'compare', 'mergePreview', 'squashMerge', 'rebase', 'prPreview',
    'checkoutPR', 'settings', 'saveSettings', 'globalIdentity', 'setGlobalIdentity', 'avatars'],
  explorer: ['list', 'create', 'rename', 'trash', 'read', 'stat', 'write', 'gitStatus', 'openVs', 'reveal', 'watch', 'unwatch'],
  search: ['find', 'cancel', 'replace', 'undo'],
  github: ['accounts', 'repos', 'localMap', 'user', 'pulls', 'checks', 'orgs'],
  term: ['create', 'write', 'resize', 'kill'],
  flutter: ['detect', 'devices', 'track', 'cleanGet', 'run', 'input', 'stop', 'logs'],
  mirror: ['start', 'stop', 'running'],
};
const calls = (prefix) => Object.fromEntries(FORWARDED[prefix].map((name) => [name, call(`${prefix}:${name}`)]));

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
    ...calls('github'), // accounts, repos, localMap, user, pulls, checks, orgs
    publish: call('github:publish'), // streams push progress as git:progress, so main.js registers it by hand
    onShow: on('github:show'),
    isOpen: call('github:isOpen'), // is the GitHub window open (the activity bar marks its icon)
    onState: on('github:state'),
    openFile: call('github:openFile'), // a conflicted file, opened in a main window's editor
  },
  onOpenFile: on('stage:open-file'), // main windows: open this file in the editor
  folders: {
    pick: call('folders:pick'),
    validate: call('folders:validate'),
    known: call('folders:known'),
    exists: call('folders:exists'),
    hide: call('folders:hide'),
    unhide: call('folders:unhide'),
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
    // Messages waiting for another process's turn to end (main/send-queue.js).
    queueAdd: call('chat:queueAdd'),
    queueCancel: call('chat:queueCancel'),
    queueSendNow: call('chat:queueSendNow'),
    queueList: call('chat:queueList'),
    onQueue: on('chat:queue'),
    options: call('chat:options'),
    interrupt: call('chat:interrupt'),
    reply: call('chat:reply'),
    state: call('chat:state'),
    control: call('chat:control'),
    reloadCommands: call('chat:reloadCommands'),
    onEvent: on('chat:event'),
    onPermission: on('chat:permission'),
    onPermissionDone: on('chat:permission-done'),
    onAutoAllowed: on('chat:auto-allowed'),
  },
  // Approvals bridge (main/bridge.js): prompts from VS Code and terminal sessions answered here.
  bridge: {
    status: call('bridge:status'),
    enable: call('bridge:enable'),
    onStatus: on('bridge:status'),
  },
  flutter: {
    ...calls('flutter'),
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
    image: call('attach:image'),
    open: call('attach:open'),
  },
  // Plan usage for the title-bar meter (main/usage.js).
  usage: {
    get: call('usage:get'),
    onUpdate: on('usage:update'),
  },
  // Live MCP servers of every Claude session on this computer, for the title-bar meter (main/mcp-live.js).
  mcpLive: {
    get: call('mcplive:get'),
    scan: call('mcplive:scan'),
    stop: call('mcplive:stop'),
    remote: call('mcplive:remote'),
    onUpdate: on('mcplive:update'),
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
    ...calls('mirror'),
    onState: on('mirror:state'),
  },
  // Explorer side view and the editor (main/explorer.js).
  explorer: {
    ...calls('explorer'),
    onChanged: on('explorer:changed'),
  },
  // The Search side view (main/search.js).
  search: calls('search'),
  // The GitHub tab (main/git.js).
  git: {
    ...calls('git'),
    // These stream progress to this window (git:progress), so main.js registers them by hand.
    fetch: call('git:fetch'),
    pull: call('git:pull'),
    push: call('git:push'),
    clone: call('git:clone'),
    onProgress: on('git:progress'),
  },
  // Integrated terminal (main/terminal.js): shells on pseudo-terminals, owned by this window.
  terminal: {
    ...calls('term'),
    focus: call('term:focus'),
    onData: on('term:data'),
    onExit: on('term:exit'),
  },
  config: {
    open: call('config:open'),
    reload: call('config:reload'),
  },
});
