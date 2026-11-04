// The IPC forwarding seam: channels that only hand the page's arguments to one module method.
// FORWARDED lists them; forward() registers '<ns>:<name>' for each listed name and nothing else.
// main/preload.js keeps the same names in its own FORWARDED (a sandboxed preload cannot require this
// file); test/ipc.test.js holds the two lists equal. A new pass-through call is one entry in each.
//
// A group:
//   ns        — the channel prefix ('git' -> 'git:info')
//   target    — the key main.js binds an instance to in forward()'s targets
//   perSender — the target is a function of the calling webContents (one Explorer watcher per window)
//   safe      — a throw or rejection answers { ok: false, error } instead of rejecting the page's call
//   methods   — the allowlist: channel names, each calling the method of the same name, unless
//   as        — says otherwise for a name:
//     method: 'x'            calls x instead (git:undo -> undoLastCommit)
//     from: ['cwd', 'key']   the page sends one object; these keys become the arguments
//     sender: true           the calling webContents goes first (a shell belongs to its window)
const path = require('path');
const { fileURLToPath } = require('url');

const FORWARDED = [
  // The GitHub tab (main/git.js). fetch / pull / push / clone stream progress to the window that asked,
  // so main.js registers those by hand.
  {
    ns: 'git', target: 'git', safe: true,
    methods: ['top', 'info', 'aheadBehind', 'diff', 'fileAt', 'log', 'commitFiles', 'branches', 'stashList', 'stashFiles',
      'commit', 'discard', 'ignore', 'markResolved', 'abort', 'checkout', 'createBranch', 'renameBranch',
      'deleteBranch', 'merge', 'stash', 'stashPop', 'stashDrop', 'undo', 'revert', 'init', 'cancel',
      'fetchMany', 'pullMany', 'cancelMany', 'resetTo', 'createTag', 'deleteTag', 'squash', 'reorder', 'cherryPick',
      'continueOp', 'undoRewrite', 'defaultBranch', 'compare', 'mergePreview', 'squashMerge', 'rebase', 'prPreview',
      'checkoutPR', 'settings', 'saveSettings', 'globalIdentity', 'setGlobalIdentity'],
    as: { undo: { method: 'undoLastCommit' } },
  },
  // Commit authors' pictures for the same tab (main/avatars.js).
  { ns: 'git', target: 'avatars', safe: true, methods: ['avatars'], as: { avatars: { method: 'lookup' } } },
  // Explorer side view and the editor (main/explorer.js): the shared, stateless Explorer.
  {
    ns: 'explorer', target: 'explorer', safe: true,
    methods: ['list', 'create', 'rename', 'trash', 'read', 'stat', 'write', 'gitStatus', 'openVs', 'reveal'],
    as: {
      create: { from: ['root', 'parent', 'name', 'kind'] },
      rename: { from: ['root', 'from', 'name'] },
      trash: { from: ['root', 'path'] },
    },
  },
  // The file-tree watcher belongs to the window that asked.
  { ns: 'explorer', target: 'explorerFor', perSender: true, safe: true, methods: ['watch', 'unwatch'] },
  // The Search side view (main/search.js): one engine per window, so a new search cancels only its own.
  { ns: 'search', target: 'searchFor', perSender: true, safe: true, methods: ['find', 'cancel', 'replace', 'undo'] },
  // The repository menu's GitHub sections, the branch menu's pull requests, the CI checks and the Publish
  // dialog's organizations (main/github-repos.js). Publish itself streams push progress: main.js registers it.
  { ns: 'github', target: 'githubRepos', safe: true, methods: ['accounts', 'repos', 'localMap', 'user', 'pulls', 'checks', 'orgs'] },
  // Integrated terminal (main/terminal.js): shells belong to the window that asked for them.
  {
    ns: 'term', target: 'terminals', safe: true,
    methods: ['create', 'write', 'resize', 'kill'],
    as: { create: { sender: true } },
  },
  // Flutter panel (main/flutter.js). These never caught errors; a throw still rejects the page's call.
  {
    ns: 'flutter', target: 'flutter',
    methods: ['detect', 'devices', 'track', 'cleanGet', 'run', 'input', 'stop', 'logs'],
    as: {
      track: { method: 'trackWindow', sender: true },
      run: { method: 'launch', from: ['cwd', 'deviceId'] },
      input: { from: ['cwd', 'key'] },
      logs: { from: ['cwd', 'deviceId'] },
    },
  },
  // Screen mirroring (main/mirror.js).
  { ns: 'mirror', target: 'mirror', methods: ['start', 'stop', 'running'], as: { start: { from: ['deviceId', 'name', 'audio'] } } },
];

// Only this app's own page may call the main process: these channels read and write files and start shells.
// page: the path of renderer/index.html. Compared as a path, not as a URL string, so escaping and the case
// of a drive letter cannot refuse the real page; its query string does not count.
function trustedSender(e, page) {
  const f = e && e.senderFrame;
  if (!f || f.parent) return false;
  try { return path.resolve(fileURLToPath(f.url)).toLowerCase() === path.resolve(page).toLowerCase(); } catch { return false; }
}

// ipcMain with that check in front of every handler.
function guardIpc(ipc, page) {
  return {
    handle(ch, fn) {
      ipc.handle(ch, (e, ...args) => {
        if (!trustedSender(e, page)) throw new Error('Refused ' + ch + ': the caller is not this app\'s page.');
        return fn(e, ...args);
      });
    },
  };
}

// Every forwarded channel name, in registration order.
function channels(groups = FORWARDED) {
  return groups.flatMap((g) => g.methods.map((name) => `${g.ns}:${name}`));
}

// Registers each group's channels on ipcMain. targets: { [group.target]: instance, or for a perSender
// group a function (webContents) -> instance }. Returns the channels registered.
function forward(ipcMain, targets, groups = FORWARDED) {
  const done = [];
  for (const g of groups) {
    const bound = targets[g.target];
    if (!bound) throw new Error(`ipc: nothing bound to "${g.target}"`);
    for (const name of g.methods) {
      const spec = (g.as && g.as[name]) || {};
      const method = spec.method || name;
      if (!g.perSender && typeof bound[method] !== 'function') throw new Error(`ipc: ${g.target}.${method} is not a function`);
      const call = (e, args) => {
        const t = g.perSender ? bound(e.sender) : bound;
        const a = spec.from ? spec.from.map((k) => args[0][k]) : args;
        return t[method](...(spec.sender ? [e.sender, ...a] : a));
      };
      const ch = `${g.ns}:${name}`;
      ipcMain.handle(ch, g.safe
        ? async (e, ...args) => { try { return await call(e, args); } catch (err) { return { ok: false, error: err.message }; } }
        : (e, ...args) => call(e, args));
      done.push(ch);
    }
  }
  return done;
}

module.exports = { FORWARDED, channels, forward, guardIpc, trustedSender };
