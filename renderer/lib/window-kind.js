// Window kinds: what the page is, read once from its query string, and every per-kind fact the page
// branches on — body class, which panels exist, the fixed layout of a single-view window, whether it
// keeps its shell layout and folder filter, whether it reports its folder to main, and its title.
// Pure logic, so the same file serves the page (a classic <script> that sets window.WindowKind) and
// the tests (require, module.exports).
//
// main   — the primary window (no ?project, ?view): remembers its folder filter.
// folder — a further main window opened on one folder (?project=path, optionally &new=1 / &session=key).
// Either main kind reopened at launch carries &restore=1, its saved chat (&session=key&sessionFolder=path,
// or &newIn=path for a New session screen) and, for main, its saved folder filter (&filter=path).
// agents — the Agents window (?view=agents&session=key&project=folder): only the Agents panel.
// github — the GitHub window (?view=github&project=folder): only the GitHub view.
// agents and github are "solo": no title bar, activity bar, tabs, dock or saved shell state.
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory(require('./paths'));
  else root.WindowKind = factory(root.Paths);
})(typeof self !== 'undefined' ? self : this, function (Paths) {
  'use strict';

  const APP = 'Dev Tool';

  // The fixed layout of a single-view window: the one editor tab, nothing else open. A fresh object
  // every call, because the page mutates the layout it is given.
  const soloLayout = (tab, tabs) => ({
    side: 'explorer', sideOpen: false, dock: 'activity', docks: [], dockOpen: false, tab, tabs, file: null, preview: null,
  });

  // Main windows name their folder first ("bantupanduv2 — Dev Tool"), like VS Code, so the
  // taskbar and Alt+Tab tell several open windows apart.
  const mainTitle = ({ project } = {}) => (project ? `${Paths.base(project)} — ${APP}` : APP);

  // Per-kind facts.
  //   bodyClass      — class on <body> (hides the title bar and the shell chrome in styles.css)
  //   titleBar       — the page draws a title bar (.tb-title) that shows the title too
  //   panels         — the kind-dependent panels: agents / github shown, terminal available
  //   layout         — null: the shell layout is restored from storage; else () => the fixed layout
  //   persistsShell  — saves its shell layout (per folder) and swaps it on a folder change
  //   remembersFolder — starts on the folder filter saved with the open windows (?filter=, windows-state.json)
  //   reportsProject — tells main which folder it is on (window.stage.window.setProject)
  //   titleFollows   — the change that (re)sets the title: 'project', 'session' or 'repo'. Until it
  //                    first happens the window keeps the page's <title> ("Dev Tool").
  //   title(o)       — o = { project, sessionTitle, repo }; sessionTitle null/undefined = no session
  const KINDS = {
    main: {
      solo: false, bodyClass: null, titleBar: true,
      panels: { agents: false, github: false, terminal: true },
      layout: null, persistsShell: true, remembersFolder: true, reportsProject: true,
      titleFollows: 'project', title: mainTitle,
    },
    folder: {
      solo: false, bodyClass: null, titleBar: true,
      panels: { agents: false, github: false, terminal: true },
      layout: null, persistsShell: true, remembersFolder: false, reportsProject: true,
      titleFollows: 'project', title: mainTitle,
    },
    agents: {
      solo: true, bodyClass: 'agents-window', titleBar: false,
      panels: { agents: true, github: false, terminal: false },
      layout: () => soloLayout('agents', []), persistsShell: false, remembersFolder: false, reportsProject: false,
      titleFollows: 'session',
      title: ({ sessionTitle } = {}) => (sessionTitle == null ? 'Agents' : `Agents · ${sessionTitle || 'Untitled session'}`),
    },
    github: {
      solo: true, bodyClass: 'github-window', titleBar: false,
      panels: { agents: false, github: true, terminal: false },
      layout: () => soloLayout('github', ['github']), persistsShell: false, remembersFolder: false, reportsProject: false,
      titleFollows: 'repo',
      title: ({ repo } = {}) => (repo ? `GitHub · ${Paths.base(repo)}` : 'GitHub'),
    },
  };

  // The kind of the page at this query string ('?view=agents&session=k', '' ...), as one frozen object:
  // { id, solo, project, session, newSession, ...the per-kind facts above }.
  function fromSearch(search) {
    const q = new URLSearchParams(search || '');
    const view = q.get('view');
    const project = q.get('project') || null;
    const id = view === 'agents' ? 'agents' : view === 'github' ? 'github' : project ? 'folder' : 'main';
    const k = KINDS[id];
    return Object.freeze({
      ...k,
      id,
      panels: Object.freeze({ ...k.panels }),
      project,
      session: q.get('session') || null,
      newSession: q.get('new') === '1',
      open: q.get('open') || null, // a file to open in the editor (a conflicted file from the GitHub window)
      // Reopened at launch from the saved windows: the folder filter and the chat it showed.
      restore: q.get('restore') === '1',
      filter: q.get('filter') || null,
      sessionFolder: q.get('sessionFolder') || null,
      newIn: q.get('newIn') || null,
    });
  }

  // The query string a main or folder window reloads into (Ctrl+R): the reopen-at-launch form
  // (&restore=1) carrying the chat it shows now, so a reload lands where the user was instead of on the
  // chat the window opened with. view and project (the window's kind and folder) are kept; one-shot
  // opening asks (new, open) and the old chat are dropped. filter is the main window's folder filter.
  // chat = SessionModel.savedChat(...): { session, sessionFolder, newIn }.
  function reloadSearch(search, { filter = null, chat = {} } = {}) {
    const q = new URLSearchParams(search || '');
    const out = new URLSearchParams();
    for (const k of ['view', 'project']) if (q.get(k)) out.set(k, q.get(k));
    out.set('restore', '1');
    if (!out.get('project') && filter) out.set('filter', filter);
    for (const k of ['session', 'sessionFolder', 'newIn']) if (chat[k]) out.set(k, chat[k]);
    return `?${out}`;
  }

  return { fromSearch, reloadSearch, ids: Object.freeze(Object.keys(KINDS)) };
});
