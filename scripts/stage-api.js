// window.stage: the only bridge between the page and the Rust side. scripts/stage-web.js wraps this file
// into renderer/stage-tauri.js, where stageHost (scripts/stage-tauri-runtime.js) supplies ipc and pathOf.
const { ipc, pathOf } = stageHost;

const call = (ch) => (...args) => ipc.invoke(ch, ...args);
const on = (ch) => (cb) => {
  const h = (_e, v) => cb(v);
  ipc.on(ch, h);
  return () => ipc.removeListener(ch, h);
};

// The channels src-tauri/src/ipc.rs forwards straight to a module method, by channel prefix: each name
// becomes window.stage.<namespace>.<name> calling '<prefix>:<name>'. test/ipc-tauri.test.js fails when
// the Rust side routes none of them.
const FORWARDED = {
  git: ['top', 'info', 'aheadBehind', 'diff', 'fileAt', 'log', 'commitFiles', 'branches', 'stashList', 'stashFiles',
    'commit', 'discard', 'ignore', 'markResolved', 'abort', 'checkout', 'createBranch', 'renameBranch',
    'deleteBranch', 'merge', 'stash', 'stashPop', 'stashDrop', 'undo', 'revert', 'init', 'cancel',
    'fetchMany', 'pullMany', 'cancelMany', 'resetTo', 'createTag', 'deleteTag', 'squash', 'reorder', 'cherryPick',
    'continueOp', 'undoRewrite', 'defaultBranch', 'compare', 'mergePreview', 'squashMerge', 'rebase', 'prPreview',
    'checkoutPR', 'settings', 'saveSettings', 'globalIdentity', 'setGlobalIdentity', 'avatars'],
  explorer: ['list', 'create', 'rename', 'trash', 'restore', 'read', 'stat', 'write', 'gitStatus', 'openVs', 'reveal', 'watch', 'unwatch'],
  search: ['find', 'cancel', 'replace', 'undo', 'suggest', 'suggestDirty'],
  github: ['accounts', 'repos', 'localMap', 'user', 'pulls', 'checks', 'orgs'],
  term: ['create', 'write', 'resize', 'kill'],
  flutter: ['detect', 'devices', 'track', 'cleanGet', 'run', 'input', 'stop', 'logs'],
  mirror: ['start', 'stop', 'running'],
};
const calls = (prefix) => Object.fromEntries(FORWARDED[prefix].map((name) => [name, call(`${prefix}:${name}`)]));

window.stage = {
  init: call('init'),
  onEvents(cb) {
    const h = (_e, evs) => cb(evs);
    ipc.on('stage:events', h);
    return () => ipc.removeListener('stage:events', h);
  },
  onZoom(cb) {
    const h = (_e, dir) => cb(dir);
    ipc.on('stage:zoom', h);
    return () => ipc.removeListener('stage:zoom', h);
  },
  zoomPage: call('page:zoom'),
  onFocusSession: on('stage:focus-session'),
  onKey: on('stage:key'),
  notifyPrefs: call('notify:prefs'),
  attention: call('window:attention'),
  copy: call('clipboard:write'),
  // The Save dialog, then the file written: saveAs({ name, bytes | text }) -> { ok, path } | { ok: false, cancelled }.
  saveAs: call('file:saveAs'),
  paste: call('clipboard:read'),
  onDownload: on('download:state'), // { id, url, name, state: 'progress' | 'done' | 'failed', pct, path, error } (src-tauri/src/downloads.rs)
  openVsSession: call('vscode:session'),
  openVsCode: call('vscode:open'),
  agents: {
    open: call('agents:open'),
    defined: call('agents:defined'),
    onShow: on('agents:show'),
  },
  // The GitHub window, and the repository menu's account / repository lists.
  github: {
    open: call('github:open'),
    ...calls('github'), // accounts, repos, localMap, user, pulls, checks, orgs
    publish: call('github:publish'), // streams push progress as git:progress, so ipc.rs routes it by hand
    onShow: on('github:show'),
    isOpen: call('github:isOpen'), // is the GitHub window open (the activity bar marks its icon)
    onState: on('github:state'),
    openFile: call('github:openFile'), // a conflicted file, opened in a main window's editor
  },
  onOpenFile: on('stage:open-file'), // main windows: open this file in the editor
  // The browser pane beside the chat (src-tauri/src/browser.rs): a window of its own laid over the pane.
  browser: {
    show: call('browser:show'), // { url, x, y, w, h } in physical pixels; url is used when the pane is first made
    hide: call('browser:hide'),
    go: call('browser:go'),
    history: call('browser:history'), // 'back' | 'forward' | 'reload'
    state: call('browser:state'),
    onNav: on('browser:nav'), // { url, loading }
  },
  folders: {
    pick: call('folders:pick'),
    validate: call('folders:validate'),
    known: call('folders:known'),
    exists: call('folders:exists'),
    hide: call('folders:hide'),
    unhide: call('folders:unhide'),
    open: call('folders:open'),
  },
  // A folder chosen in the title-bar picker opens in its own window.
  window: {
    openFolder: call('window:openFolder'),
    showSession: call('window:showSession'),
    setProject: call('window:setProject'),
    // The chat this window shows ({ session, sessionFolder, newIn }), reopened on the next launch.
    setSession: call('window:setSession'),
  },
  transcript: call('transcript'),
  chat: {
    runtime: call('chat:runtime'),
    lists: call('chat:lists'),
    send: call('chat:send'),
    // Messages waiting for another process's turn to end.
    queueAdd: call('chat:queueAdd'),
    queueCancel: call('chat:queueCancel'),
    queueSendNow: call('chat:queueSendNow'),
    queueList: call('chat:queueList'),
    onQueue: on('chat:queue'),
    options: call('chat:options'),
    interrupt: call('chat:interrupt'),
    // Takes back a steered message Claude has not read yet: { chatId, messageId } → { ok, cancelled }.
    unsend: call('chat:unsend'),
    reply: call('chat:reply'),
    state: call('chat:state'),
    control: call('chat:control'),
    reloadCommands: call('chat:reloadCommands'),
    onEvent: on('chat:event'),
    onPermission: on('chat:permission'),
    onPermissionDone: on('chat:permission-done'),
    onAutoAllowed: on('chat:auto-allowed'),
  },
  // Approvals bridge: prompts from VS Code and terminal sessions answered here.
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
  // Pasted / dropped files. the shim resolves a file's disk path
  // ('' for data with no file behind it, such as a screenshot on the clipboard).
  attach: {
    pathOf: (file) => { try { return pathOf(file) || ''; } catch { return ''; } },
    save: call('attach:save'),
    info: call('attach:info'),
    image: call('attach:image'),
    open: call('attach:open'),
  },
  // Plan usage for the title-bar meter.
  usage: {
    get: call('usage:get'),
    onUpdate: on('usage:update'),
  },
  // Live MCP servers of every Claude session on this computer, for the title-bar meter.
  mcpLive: {
    get: call('mcplive:get'),
    scan: call('mcplive:scan'),
    stop: call('mcplive:stop'),
    remote: call('mcplive:remote'),
    onUpdate: on('mcplive:update'),
  },
  // This app itself: background download from GitHub releases, restart to install.
  appUpdate: {
    status: call('app-update:status'),
    check: call('app-update:check'),
    restart: call('app-update:restart'),
    onStatus: on('app-update:status'),
  },
  // Codex chats (dt-codex): the same chat:event stream and permission cards as Claude chats.
  codex: {
    send: call('codex:send'),
    interrupt: call('codex:interrupt'),
    state: call('codex:state'),
    close: call('codex:close'),
    limits: call('codex:limits'),
    transcript: call('codex:transcript'),
    // Settings: let Claude and Codex chats call each other (ask_codex / ask_claude).
    setPeer: call('peer:set'),
    onRateLimit: on('codex:rate-limit'),
  },
  // The Claude and Codex command lines: where they are, the signed-in account, install, update, sign in, sign out.
  engines: {
    status: call('engines:status'),
    install: call('engines:install'),
    update: call('engines:update'),
    login: call('engines:login'),
    logout: call('engines:logout'),
    setEnabled: call('engines:setEnabled'),
    // Settings → Update … automatically: { claude: { autoUpdate }, codex: { autoUpdate } }.
    prefs: call('engines:prefs'),
    // What's new: the entry a version change left ({ claude?: { from, to, shown }, codex? }), marking one
    // shown, and the release notes of an engine's last change.
    news: call('engines:news'),
    newsShown: call('engines:newsShown'),
    notes: call('engines:notes'),
    onChanged: on('engines:changed'),
    onProgress: on('engines:progress'),
    onNews: on('engines:news'),
  },
  // VS Code itself: detect, check the update service, stage an update, restart VS Code.
  vscode: {
    status: call('vscode:status'),
    install: call('vscode:install'),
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
  // Explorer side view and the editor.
  explorer: {
    ...calls('explorer'),
    onChanged: on('explorer:changed'),
  },
  // The Search side view.
  search: calls('search'),
  // The GitHub tab.
  git: {
    ...calls('git'),
    // These stream progress to this window (git:progress), so ipc.rs routes them by hand.
    fetch: call('git:fetch'),
    pull: call('git:pull'),
    push: call('git:push'),
    clone: call('git:clone'),
    onProgress: on('git:progress'),
  },
  // Integrated terminal: shells on pseudo-terminals, owned by this window.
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
};
