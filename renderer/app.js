// Claude Dev Tool — renderer. Holds the session/agent model built from main-process events and
// renders the session list, the character stage, the live activity pane and the activity log.
(function () {
  'use strict';

  // ───── Helpers ────────────────────────────────────────────────────
  const $ = (s, r = document) => r.querySelector(s);
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'html') e.innerHTML = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return e;
  }
  const setText = (e, t) => { t = t == null ? '' : String(t); if (e.textContent !== t) e.textContent = t; };
  const setVar = (e, k, v) => { if (e.style.getPropertyValue(k) !== v) e.style.setProperty(k, v); };
  const toggle = (e, c, on) => { if (e.classList.contains(c) !== !!on) e.classList.toggle(c, !!on); };
  const store = {
    get(k, d) { try { const v = localStorage.getItem('cas.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('cas.' + k, JSON.stringify(v)); } catch { /* storage blocked */ } },
  };
  // Folder identity lives in lib/paths.js (window.Paths), shared with the main process and the tests.
  const normPath = Paths.norm;
  const baseName = Paths.base;
  // The window's title, as its kind builds it (lib/window-kind.js): the folder for a main window, the
  // selected session for Agents, the repository for GitHub. changed: 'project' | 'session' | 'repo', what
  // just changed; only the kind whose title follows that change sets it (K.titleFollows), so a window
  // keeps the page's <title> until then. Getters: the kind reads only what it needs.
  function showTitle(changed) {
    if (changed !== K.titleFollows) return;
    const t = K.title({
      project: S.project,
      get sessionTitle() { const s = S.selected && S.sessions.get(S.selected); return s ? sTitle(s) : null; },
      get repo() { return G.cur; },
    });
    document.title = t;
    if (!K.titleBar) return;
    const tb = document.querySelector('.tb-title');
    if (tb) { setText(tb, t); tb.title = S.project || ''; }
  }
  function fmtDur(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }
  function timeAgo(ts) {
    if (!ts) return '';
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 45) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    if (s < 86400) return `${Math.round(s / 3600)}h ago`;
    return `${Math.round(s / 86400)}d ago`;
  }
  // claude-opus-5-5[1m] → "Opus 5.5 (1M)", claude-haiku-4-5-20251001 → "Haiku 4.5".
  function prettyModel(id) {
    const one = /\[1m\]$/i.test(String(id));
    const m = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?/i.exec(String(id).replace(/\[1m\]$/i, ''));
    const name = m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : String(id);
    return one ? `${name} (1M)` : name;
  }
  // Compact age for the sessions list: now, 8m, 18h, 2d.
  function ago(ts) {
    if (!ts) return '';
    const s = Math.floor((Date.now() - ts) / 1000);
    if (s < 60) return 'now';
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    return `${Math.floor(s / 86400)}d`;
  }
  const fmtClock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  function hashColor(str) {
    let h = 0;
    for (const ch of String(str)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return `hsl(${h % 360} 55% 50%)`;
  }
  // Keyed reconcile: keeps existing nodes (and their running animations) and only reorders.
  function sync(container, items, keyOf, make, update) {
    const existing = new Map();
    for (const c of [...container.children]) {
      if (c.dataset && c.dataset.k) existing.set(c.dataset.k, c); else c.remove();
    }
    const keep = new Set();
    let prev = null;
    for (const it of items) {
      const k = keyOf(it);
      keep.add(k);
      let node = existing.get(k);
      if (!node) { node = make(it); node.dataset.k = k; }
      update(node, it);
      const want = prev ? prev.nextSibling : container.firstChild;
      if (node !== want) container.insertBefore(node, want);
      prev = node;
    }
    for (const [k, n] of existing) if (!keep.has(k)) n.remove();
  }
  // ─────────────────────────────────────────────────────────

  // ───── Model ────────────────────────────────────────────────────
  const SOURCES = [
    { id: 'vscode', label: 'VS Code' },
    { id: 'cli', label: 'CLI' },
    { id: 'sdk', label: 'SDK' },
  ];

  // The window kind (lib/window-kind.js): main, folder, agents or github, with every per-kind fact
  // (body class, panels, fixed layout, shell and folder persistence, title) described once there.
  const K = WindowKind.fromSearch(location.search);
  // Agents mode: this page runs in the separate Agents window (?view=agents&session=key) and shows
  // only the Agents panel. It never writes the shell state the main window relies on.
  // GitHub mode (gh): the separate GitHub window (?view=github&project=folder), showing only the GitHub
  // view. solo: either single-view window — no activity bar, tabs, dock or saved shell state.
  const A = { mode: K.id === 'agents', gh: K.id === 'github', solo: K.solo, key: K.session };
  // Set now, not in boot(): these windows have no title bar, and it must not show for a frame.
  if (K.bodyClass) document.body.classList.add(K.bodyClass);
  // Folder window: a further main window opened on one folder (?project=path) from the title-bar picker.
  // It starts on that folder and never saves its filter, so the primary window restores its own.
  const W = { project: K.project, newSession: K.newSession, session: K.session };

  const S = {
    info: null,
    cfg: null,
    sessions: new Map(),
    selected: null,
    // Agents / GitHub windows start on the folder they were opened for (?project=), never on the
    // primary window's saved filter: that is what kept the Agents window on one folder.
    project: W.project || (K.remembersFolder ? store.get('project', null) : null),
    // Sessions this app starts are 'sdk'; they are part of the history too (once added to an older saved filter).
    sources: new Set((() => { const v = store.get('sources', ['vscode', 'cli', 'sdk']); if (!store.get('sources.sdk', false)) { store.set('sources.sdk', true); if (!v.includes('sdk')) v.push('sdk'); store.set('sources', v); } return v; })()),
    search: '',
    // stick: the chat pane follows the newest item until the user scrolls up.
    activity: { key: null, view: null, timer: null, busy: false, again: false, open: new Set(), plans: [], sql: [], model: null, stick: true, work: null },
    chatExpand: !!store.get('chatExpand', false), // chat tool and thinking rows start open (title-row toggle)
    ui: null, // shell: which side view is open and which editor tab is active (see Shell)
    popup: null, // 'plan' | 'sql' while that page is open as a pop-up
    log: [],
    logFilter: '',
    logSelected: true, // the Activity panel starts on the selected session only (the checkbox is checked in index.html)
    known: [],
  };

  const pref = (k) => {
    const v = store.get(k, null);
    if (v != null) return v;
    const ui = (S.cfg && S.cfg.ui) || {};
    return { showFinished: ui.showFinished !== false }[k];
  };
  // Notification switches: config.json "notify" is the default, the Settings menu overrides per machine.
  const NOTIFY_KEYS = ['done', 'needsYou', 'sound'];
  const notifyPref = (k) => {
    const v = store.get(`notify.${k}`, null);
    if (v != null) return v;
    return ((S.cfg && S.cfg.notify) || {})[k] !== false;
  };
  const sendNotifyPrefs = () => window.stage.notifyPrefs(Object.fromEntries(NOTIFY_KEYS.map((k) => [k, notifyPref(k)])));
  // Same for VS Code's automatic update: config.json "vscode.autoUpdate" is the default, Settings overrides.
  const vsPref = () => {
    const v = store.get('vscode.autoUpdate', null);
    if (v != null) return v;
    return ((S.cfg && S.cfg.vscode) || {}).autoUpdate !== false;
  };
  const sendVsPrefs = () => window.stage.vscode.prefs({ autoUpdate: vsPref() });

  function stateDef(name) {
    const d = S.cfg.states[name];
    return d || { label: name, color: hashColor(name), prop: 'dots', anim: 'bob', eyes: 'open' };
  }
  // The session rules live in lib/session-model.js (window.SessionModel); the functions below with the
  // old names gather this page's state into its inputs. sm(now) is that input: config, the held asks,
  // the inactive marks (read from storage only when a rule needs them) and the time.
  const sm = (now) => ({ cfg: S.cfg, asks: C.asks, get marks() { return store.get('inactiveSessions', {}); }, now });
  const isActiveState = (name) => SessionModel.isActiveState(S.cfg, name);
  const agentInfo = (type) => (S.cfg.agents || {})[type] || {};
  const bodyColor = (type) => agentInfo(type).color || hashColor(type || 'agent');
  const badgeOf = (a) => agentInfo(a.agentType).badge || (a.id === 'main' ? 'Lead' : a.agentType || 'Agent');

  const sTitle = (s) => s.title || s.firstPrompt || 'Untitled session';
  // Merges a watcher event into S.sessions (dormant / replay, latest timestamp): SessionModel.upsertSession.
  function upsertSession(ev) { return SessionModel.upsertSession(S.sessions, ev); }

  function onAgent(ev) {
    const s = upsertSession(ev);
    let a = s.agents.get(ev.agentId);
    if (!a) { a = { id: ev.agentId, history: [], ts: 0 }; s.agents.set(ev.agentId, a); }
    if (ev.parentId !== undefined) a.parentId = ev.parentId;
    if (ev.agentType) a.agentType = ev.agentType;
    if (ev.label) a.label = ev.label;
    if (ev.ts < a.ts) return;
    if (ev.prompt) a.prompt = ev.prompt; // the lead's latest prompt; a subagent's task
    if (ev.msg) a.msg = { ...ev.msg, ts: ev.ts }; // the office shows it while it is fresh (renderSession)
    const changed = a.state !== ev.state;
    a.state = ev.state;
    a.detail = ev.detail || '';
    a.tool = ev.tool || null;
    a.ts = ev.ts;
    if (changed || !a.since) a.since = ev.ts;
    if (changed) {
      a.history.push({ state: ev.state, ts: ev.ts, detail: a.detail });
      const max = S.cfg.ui.historyDots || 16;
      if (a.history.length > max) a.history.splice(0, a.history.length - max);
    }
    if (!ev.replay) addLog(s, a, ev);
    if (s.key === S.activity.key && !ev.replay) scheduleActivityReload();
    dirty();
  }

  // What to draw: sessions fall back to "waiting" when the transcript goes quiet,
  // because a pending permission prompt in VS Code never reaches the transcript.
  // Thinking is exempt until staleMinutes: a long think or reply writes nothing until it finishes,
  // and a permission prompt only follows a tool call, never a think.
  // A held prompt makes an agent "needs you"; staleMinutes / idleSeconds turn quiet agents "waiting".
  function display(s, a, now) { return SessionModel.display(sm(now), s, a); }

  // A session marked inactive from its right-click menu draws as idle until newer activity arrives.
  // Only the drawing changes: composeMode still reads rawStatus, so a busy session is never sent to twice.
  function sessionStatus(s, now) { return SessionModel.sessionStatus(sm(now), s); }
  const isMarkedInactive = (s) => SessionModel.isMarkedInactive(store.get('inactiveSessions', {}), s);
  function markInactive(key, on) {
    const s = S.sessions.get(key);
    const marks = { ...store.get('inactiveSessions', {}) };
    delete marks[key];
    if (on && s) marks[key] = s.lastTs;
    store.set('inactiveSessions', Object.fromEntries(Object.entries(marks).slice(-300)));
    dirty();
  }

  // 'ask' | 'live' | 'idle', ignoring inactive marks.
  function rawStatus(s, now) { return SessionModel.rawStatus(sm(now), s); }

  // A window opened on one folder shows only that folder's sessions, its tabs included (the tab list is shared by every window).
  const inProject = (s) => SessionModel.inProject(S.project, s);
  const tabSession = (k) => { const s = S.sessions.get(k); return !!s && inProject(s); };

  // The sessions list for the source / folder / search filters: asking, then live, then idle, newest first.
  function visibleSessions(now) {
    return SessionModel.visibleSessions(sm(now), S.sessions, { sources: S.sources, project: S.project, search: S.search });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Render loop ────────────────────────────────────────────────────
  let raf = 0;
  function dirty() {
    if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); });
  }
  function render() {
    if (!S.cfg) return;
    const now = Date.now();
    const list = visibleSessions(now);
    renderSessionList(list, now);
    renderStage(list, now);
    renderOpenVs();
    renderTitleRow();
    updateComposer();
    updateWorkLine(now);
  }

  // Tab-strip "Open in VS Code": the active file tab, the selected VS Code session, else the current
  // folder, else VS Code itself. Always enabled.
  // Current-folder precedence here: project filter → selected session's folder → pending new-session
  // folder (C.newFor). Same effective order as openAgents; explorerRoot and pickNewCwd differ.
  const vsFolder = () => S.project || ((S.selected && S.sessions.get(S.selected)) || {}).project || C.newFor || null;
  function renderOpenVs() {
    const file = S.ui && editorTab() === 'editor' ? S.ui.file : null;
    const s = S.selected && S.sessions.get(S.selected);
    const sess = !!(s && s.source === 'vscode' && s.project);
    const b = $('#btnOpenVs');
    if (b.disabled) b.disabled = false;
    const dir = vsFolder();
    b.title = file ? `Open ${baseName(file)} in VS Code` : sess ? `Open this session in VS Code (${baseName(s.project)})` : dir ? `Open ${baseName(dir)} in VS Code` : 'Open VS Code';
  }

  function renderSessionList(list, now) {
    const box = $('#sessionList');
    if (!list.length) {
      box.replaceChildren(el('div', { class: 'empty', text: S.sessions.size ? 'No sessions match these filters.' : 'No Claude sessions yet.' }));
      return;
    }
    // The whole history is listed now; draw the newest part and grow on request.
    const limit = S.listLimit || 80;
    const all = list;
    if (list.length > limit) list = list.slice(0, limit);
    // One row per session: status dot, title, folder, age. Clicking opens it as a tab and closes the pop-up.
    sync(box, list, (it) => it.s.key, () => {
      const b = el('button', {
        class: 'session-item', onclick: () => openSessionRow(b.dataset.k),
        oncontextmenu: (e) => { e.preventDefault(); sessionMenu(e, b.dataset.k); },
      },
        el('span', { class: 'dot' }), el('span', { class: 'title' }), el('span', { class: 'appr', hidden: true, text: 'Approve' }),
        el('span', { class: 'folder' }), el('span', { class: 'age' }));
      return b;
    }, (node, it) => {
      const s = it.s;
      toggle(node, 'sel', S.selected === s.key);
      const dot = node.querySelector('.dot');
      toggle(dot, 'on', it.status === 'live');
      toggle(dot, 'ask', it.status === 'ask');
      setText(node.querySelector('.title'), sTitle(s));
      const appr = node.querySelector('.appr');
      const waiting = pendingFor(s.sessionId);
      if (appr.hidden !== !waiting) appr.hidden = !waiting;
      appr.title = waiting ? `${waiting} approval${waiting > 1 ? 's' : ''} waiting in this app` : '';
      setText(node.querySelector('.folder'), baseName(s.project));
      setText(node.querySelector('.age'), ago(s.lastTs));
      node.title = `${s.project || ''}${s.project ? ' · ' : ''}${(SOURCES.find((x) => x.id === s.source) || { label: s.source }).label} · ${timeAgo(s.lastTs)}`;
    });
    if (all.length > list.length) {
      box.append(el('button', {
        class: 'session-more', 'data-k': '__more',
        onclick: (e) => { e.stopPropagation(); S.listLimit = limit + 100; renderSessionList(all, Date.now()); },
      }, `Show ${Math.min(100, all.length - list.length)} more · ${all.length - list.length} older`));
    }
  }

  // A row from another folder than the one on screen (the window's folder, else the open session's or the
  // New session screen's) opens in that folder's window, like the New session screen's folder choice.
  async function openSessionRow(key) {
    closeMenus();
    const s = S.sessions.get(key);
    const cur = curSession();
    const here = S.project || (cur && cur.project) || C.newFor;
    if (!A.solo && s && s.project && here && normPath(s.project) !== normPath(here)) {
      const r = await window.stage.window.openFolder(s.project, { session: key });
      if (r && r.ok) return;
    }
    select(key);
    showChatTab();
  }

  // Stage: one session as a 3D office, or an overview tile per session. The plan and SQL
  // pages have their own panels; each draws only while it is on screen.
  function renderStage(list, now) {
    const stage = $('#stage');
    const s = curSession();
    $('#btnOverview').hidden = !s;
    // Only the newest plan gets a tab; closing it hides it until a newer plan arrives.
    const plan = visiblePlan();
    const sql = curSql();
    if (plan) alertPlan(plan);
    if (plan && shown('plan')) { markPlanSeen(plan); renderPlan($('#planView'), plan); }
    if (sql.length && shown('sql')) { markSqlSeen(s, sql.length); renderSql($('#sqlView'), sql); }
    renderShell();
    if (!shown('agents')) return;
    $('#stageTools').hidden = !s;
    toggle(stage, 'canvas', !!s);
    if (s && (stage.scrollTop || stage.scrollLeft)) stage.scrollTo(0, 0);
    if (!s) {
      $('#stageTitle').dataset.v = '';
      setText($('#stageTitle'), S.project ? `All sessions in ${baseName(S.project)}` : 'All sessions');
      renderOverview(stage, list, now);
      return;
    }
    renderStageTitle(s);
    renderSession(stage, s, now);
  }

  // ───── Shell: activity bar, side panel, editor tabs ────────────────────────────────────
  // A fixed VS Code-style shell. Explorer, Activity and Flutter are side views picked in the activity
  // bar (one at a time; its icon collapses the panel); Chat, Agents, Plan and SQL are tabs in the editor
  // area. Plan, SQL and Flutter only appear when the selected session has something for them.
  const curSession = () => (S.selected && S.sessions.get(S.selected)) || null;
  function visiblePlan() {
    const s = curSession();
    if (!s || S.activity.key !== s.key) return null;
    const p = S.activity.plans[S.activity.plans.length - 1];
    if (p) return p;
    // A plan this app's chat is waiting on, before the watcher has parsed its transcript line.
    const ask = planAsk();
    if (!ask || !ask.plan) return null;
    return { id: `ask:${ask.reqId}`, text: ask.plan, title: planTitleOf(ask.plan), ts: ask.ts || null, kind: 'plan', status: 'Awaiting approval' };
  }
  const planTitleOf = (text) => ((/^#\s+(.+)$/m.exec(text || '') || [])[1] || 'Plan').trim();
  // True while the session plans: its chat here is in plan mode, a plan of its is still being written or
  // awaits approval, or its main agent is planning. The office then holds a meeting (office.js).
  function sessionPlanning(s, now) {
    if (!s) return false;
    const c = liveChat({ key: s.key, sessionId: s.sessionId });
    if (c && c.mode === 'plan') return true;
    const p = visiblePlan();
    if (p && (p.status === 'Awaiting approval' || p.status === 'Draft') && !planAnswered(p)) return true;
    const main = s.agents.get('main');
    return !!main && display(s, main, now).state === 'planning';
  }
  const curSql = () => { const s = curSession(); return s && S.activity.key === s.key ? S.activity.sql : []; };

  const PANELS = {
    chat: { label: () => 'Claude Code', icon: 'claude', where: 'tab' },
    agents: { label: () => 'Agents', icon: 'agents', where: 'tab', visible: () => K.panels.agents }, // shown only in the Agents window
    // A file opened from the Explorer: one Monaco editor behind every file tab (see Editor).
    editor: { label: () => 'Editor', icon: 'doc', where: 'tab', visible: () => fileTabs().length > 0 },
    // Plan and SQL open as pop-ups from the buttons in the chat's title row.
    plan: { label: () => (visiblePlan() || {}).title || 'Plan', icon: 'doc', where: 'popup', visible: () => !!visiblePlan() },
    sql: { label: () => 'SQL written in this chat', icon: 'db', where: 'popup', visible: () => curSql().length > 0 },
    explorer: { label: () => 'Explorer', icon: 'files', where: 'side' },
    // Activity and Flutter open in the bottom panel under the editor; the Flutter icon is always there
    // and its panel says so when the selected folder is not a Flutter project.
    activity: { label: () => 'Activity', icon: 'pulse', where: 'dock' },
    flutter: { label: () => 'Flutter', icon: 'phone', where: 'dock' },
    // Shells in the bottom panel (see Terminal); the Agents window has none.
    terminal: { label: () => 'Terminal', icon: 'terminal', where: 'dock', visible: () => K.panels.terminal },
    // The GitHub view (see GitHub): shown only in the GitHub window, which its activity-bar icon opens.
    github: { label: () => 'GitHub', icon: 'github', where: 'tab', visible: () => K.panels.github },
  };

  // side: the view in the side panel. dock/docks: the bottom panel's shown tab and its open tabs in strip
  // order (dockOpen is never true with no tabs). tabs: open session and file tabs in strip order
  // ("file:<path>" entries are files); file: the active file; preview: the file opened by a single click,
  // replaced by the next single-click open.
  const DEFAULT_UI = { side: 'explorer', sideOpen: false, dock: 'activity', docks: [], dockOpen: false, tab: 'chat', tabs: [], file: null, preview: null };
  // Remembered per folder, as VS Code keeps each workspace's editors: 'shell:<folder>' for a window on a
  // folder, 'shell' for All projects. A folder with nothing saved yet starts from the All-projects layout,
  // keeping only the file tabs inside that folder. A saved choice that no longer exists falls back to the default.
  const shellKey = () => (S.project ? `shell:${normPath(S.project)}` : 'shell');
  function loadShell() {
    // Agents / GitHub windows have one fixed layout (lib/window-kind.js) and never read a saved one.
    if (K.layout) return K.layout();
    // The saved layout made valid (old GitHub tab dropped, file tabs kept per folder): SessionModel.shellFromSaved.
    return SessionModel.shellFromSaved(store.get(shellKey(), null), store.get('shell', null),
      { project: S.project, panels: PANELS, defaults: DEFAULT_UI, file: FILE, gh: GH });
  }
  const saveShell = () => { if (K.persistsShell && S.ui) store.set(shellKey(), S.ui); };
  const isVisible = (id) => !PANELS[id].visible || PANELS[id].visible();
  const panelEl = (id) => document.querySelector(`.dpanel[data-panel="${id}"]`);
  const idsWhere = (w) => Object.keys(PANELS).filter((id) => PANELS[id].where === w && isVisible(id));
  // The side view, bottom view and editor tab to draw: the saved one while it is available (Plan and the
  // Editor tab come and go).
  const sideView = () => (idsWhere('side').includes(S.ui.side) ? S.ui.side : DEFAULT_UI.side);
  // The bottom panel's open tabs, and the one on screen: the saved one while it is still a tab, else the first.
  const dockTabs = () => S.ui.docks.filter((id) => idsWhere('dock').includes(id));
  const dockView = () => (dockTabs().includes(S.ui.dock) ? S.ui.dock : dockTabs()[0] || DEFAULT_UI.dock);
  const editorTab = () => (idsWhere('tab').includes(S.ui.tab) ? S.ui.tab : DEFAULT_UI.tab);

  // On screen right now: the open side view, the open bottom view, or the active editor tab.
  function shown(id) {
    const p = PANELS[id];
    if (!p || !S.ui || !isVisible(id)) return false;
    if (p.where === 'popup') return S.popup === id;
    if (p.where === 'side') return S.ui.sideOpen && sideView() === id;
    if (p.where === 'dock') return S.ui.dockOpen && dockView() === id;
    return editorTab() === id;
  }

  function activate(id) {
    const p = PANELS[id];
    if (!p || !S.ui) return;
    if (p.where === 'popup') { openPagePopup(id); return; }
    if (p.where === 'side') { S.ui.side = id; S.ui.sideOpen = true; }
    else if (p.where === 'dock') { if (!S.ui.docks.includes(id)) S.ui.docks.push(id); S.ui.dock = id; S.ui.dockOpen = true; }
    else S.ui.tab = id;
    saveShell();
    renderShell();
    dirty();
  }
  // Agents window folder picker (the title row with the main picker is hidden there): the folder's
  // sessions show as tiles; "All folders" shows every session.
  function renderAgentsFolder() {
    const b = $('#btnAgentsFolder');
    if (!b) return;
    b.hidden = !A.mode;
    setText($('#agentsFolderLabel'), S.project ? baseName(S.project) : 'All folders');
    b.title = S.project || 'All folders';
  }
  async function openAgentsFolderMenu() {
    const b = $('#btnAgentsFolder');
    const r = b.getBoundingClientRect();
    const known = await window.stage.folders.known();
    const pick = (p) => { setProject(p); select(null); dirty(); };
    const count = new Map();
    for (const s of S.sessions.values()) if (s.project && S.sources.has(s.source)) count.set(normPath(s.project), (count.get(normPath(s.project)) || 0) + 1);
    const items = known.filter((k) => k.exists).map((k) => ({ k, n: count.get(normPath(k.path)) || 0 }))
      .sort((x, y) => (y.n > 0) - (x.n > 0) || x.k.name.localeCompare(y.k.name));
    ghMenu({ clientX: r.left, clientY: r.bottom + 4 }, [
      { label: `${S.project ? '' : '✓ '}All folders`, run: () => pick(null) },
      '-',
      ...items.map(({ k, n }) => ({ label: `${S.project && normPath(S.project) === normPath(k.path) ? '✓ ' : ''}${k.name}${n ? `  ·  ${n} session${n === 1 ? '' : 's'}` : ''}`, run: () => pick(k.path) })),
      '-',
      { label: 'Browse…', run: async () => { const v = await window.stage.folders.pick(S.project); if (v && v.ok) pick(v.path); } },
    ], 'agents-folder-menu');
  }
  // The Agents view lives in its own window (main/main.js openAgentsWindow), on the selected session.
  // It is sent this window's folder too, so it shows the folder the user is working in.
  // Current-folder precedence: project filter → explorerRoot(); since the filter is checked first this
  // is effectively project → selected session → C.newFor, the same order as vsFolder.
  function openAgents() { window.stage.agents.open({ key: S.selected, project: S.project || explorerRoot() || '' }); }
  // The × on a session tab: the session stays in the list; closing the active one moves to its neighbour.
  function closeSessionTab(key) {
    const i = S.ui.tabs.indexOf(key);
    if (i < 0) return;
    S.ui.tabs.splice(i, 1);
    saveShell();
    if (S.selected === key) {
      const near = S.ui.tabs.slice(0, i).reverse().concat(S.ui.tabs.slice(i));
      const next = near.find((k) => tabSession(k));
      select(next || null);
      return;
    }
    renderShell();
    dirty();
  }
  // The × on the Claude Code tab drops the pending New session (its draft is kept for that folder).
  // On screen, the nearest session tab takes over; a file tab in front stays in front.
  function closeNewTab() {
    C.newFor = null;
    if (S.selected) { renderShell(); renderPanel(); dirty(); return; }
    const next = S.ui.tabs.slice().reverse().find((k) => tabSession(k));
    if (!next) { renderShell(); renderPanel(); dirty(); return; }
    const front = editorTab();
    const file = S.ui.file;
    select(next);
    if (front === 'editor' && file) showFileTab(file);
  }

  function setSideOpen(open) {
    S.ui.sideOpen = !!open;
    saveShell();
    renderShell();
    dirty();
  }
  // Hides or shows the bottom panel; its tabs stay. Opening an empty panel starts it on the default view.
  function setDockOpen(open) {
    S.ui.dockOpen = !!open;
    if (S.ui.dockOpen && !dockTabs().length) S.ui.docks.push(dockView());
    saveShell();
    renderShell();
    dirty();
  }
  // The × on a bottom tab: closing the shown one moves to its neighbour; closing the last one hides the panel.
  function closeDockTab(id) {
    const i = S.ui.docks.indexOf(id);
    if (i < 0) return;
    const shownBefore = dockView() === id;
    S.ui.docks.splice(i, 1);
    if (id === 'terminal') termKillAll(); // closing the Terminal tab ends its shells; hiding the panel does not
    if (shownBefore) S.ui.dock = S.ui.docks.slice(0, i).reverse().concat(S.ui.docks.slice(i))[0] || DEFAULT_UI.dock;
    if (!dockTabs().length) S.ui.dockOpen = false;
    saveShell();
    renderShell();
    dirty();
  }
  // Activity bar click: the open view's icon collapses its panel (side or bottom), any other opens that view.
  function toggleView(id) {
    const p = PANELS[id];
    if (!p) return;
    if (id === GH) { openGithubWindow(); return; } // its own window; a second press brings it to the front
    if (p.where === 'dock') { if (S.ui.dockOpen && dockView() === id) setDockOpen(false); else activate(id); return; }
    if (S.ui.sideOpen && sideView() === id) setSideOpen(false); else activate(id);
  }

  // Where a panel lives: the side panel, the bottom panel, or the editor body.
  const HOMES = { side: '#sideBody', dock: '#dockBody', tab: '#editorBody' };
  function renderShell() {
    if (!S.ui) return;
    const side = sideView();
    const dock = dockView();
    const tab = editorTab();
    const current = { side, dock, tab };
    for (const id of Object.keys(PANELS)) {
      const w = PANELS[id].where;
      if (w === 'popup') continue; // lives in the pool, or in the open pop-up sheet
      const p = panelEl(id);
      const home = $(HOMES[w]);
      if (p.parentElement !== home) home.append(p);
      const on = id === current[w];
      if (p.hidden !== !on) p.hidden = !on;
    }
    toggle($('#shell'), 'side-open', S.ui.sideOpen);
    toggle($('#shell'), 'dock-open', S.ui.dockOpen);
    setText($('#sideTitle'), PANELS[side].label());
    renderDockTabs(dock);
    syncTerminal();
    renderActbar(side, dock);
    renderTabstrip(tab);
    renderTitleRow();
    syncExplorerRoot();
    renderExplorer();
    renderEditor();
    ghSync();
    flutterSync();
  }

  // The bottom panel's tab strip: one tab per open view, as in VS Code's panel. A tab's × closes that
  // view only; the × at the right end of the bar hides the whole panel. Middle-click closes a tab too.
  function renderDockTabs(act) {
    const bar = $('#dockTabs');
    const items = dockTabs().map((id) => ({ id, label: PANELS[id].label(), on: id === act }));
    const sig = JSON.stringify(items);
    if (bar.dataset.sig === sig) return;
    bar.dataset.sig = sig;
    bar.replaceChildren(...items.map((x) => el('button', {
      class: `dtab${x.on ? ' on' : ''}`, role: 'tab', 'aria-selected': String(x.on), 'data-id': x.id, title: x.label,
      onclick: () => activate(x.id),
      onauxclick: (e) => { if (e.button === 1) { e.preventDefault(); closeDockTab(x.id); } },
    },
    el('span', { class: 'lbl', text: x.label }),
    el('span', {
      class: 'x', role: 'button', tabindex: '0', title: `Close ${x.label}`, 'aria-label': `Close ${x.label}`,
      onclick: (e) => { e.stopPropagation(); closeDockTab(x.id); },
    }))));
  }

  function renderActbar(side, dock) {
    for (const b of $('#actbar').querySelectorAll('.act[data-view]')) {
      const id = b.dataset.view;
      // The GitHub icon is always there: it opens the GitHub window, so it is never "on" here.
      const vis = id === GH ? !A.solo : isVisible(id);
      if (b.hidden !== !vis) b.hidden = !vis;
      const w = PANELS[id].where;
      const on = id === GH ? false : w === 'tab' ? editorTab() === id : w === 'dock' ? S.ui.dockOpen && id === dock : S.ui.sideOpen && id === side;
      toggle(b, 'on', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }

  // VS Code-style tabs: one per opened session (closable), the untitled "Claude Code" tab after them while
  // nothing is selected, and the Agents tab when it is open. Plan and SQL are pop-ups, not tabs.
  // A session that finished while it was not on screen shows a green dot on its tab until it is viewed;
  // "viewed" is remembered per session as the last activity time seen.
  function markSeenDone(s) {
    const all = store.get('seenDone', {});
    if (all[s.key] === s.lastTs) return;
    all[s.key] = s.lastTs;
    const keys = Object.keys(all);
    if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete all[k];
    store.set('seenDone', all);
  }

  function renderTabstrip(act) {
    if (drag) return; // never rebuild the tab being dragged (it holds the pointer capture)
    const bar = $('#tabs');
    const now = Date.now();
    const cur = curSession();
    if (cur && act === 'chat') markSeenDone(cur);
    const seen = store.get('seenDone', {});
    const items = [];
    for (const key of S.ui.tabs) {
      if (key === GH) continue; // the GitHub window's only view; it has no tab strip
      if (isFileTab(key)) {
        const p = key.slice(FILE.length);
        const d = E.docs.get(exKey(p));
        const name = baseName(p);
        const git = X.root ? X.git.files[exRel(p)] || null : null;
        items.push({ id: key, label: name, kind: fileKind(name), file: true, path: p, dirty: !!(d && d.dirty), preview: S.ui.preview === p, git: git && git !== 'I' ? git : null, title: p, closable: true, on: act === 'editor' && S.ui.file === p });
        continue;
      }
      const s = S.sessions.get(key);
      if (!s || !inProject(s)) continue; // kept in the list; drawn again if the session reappears (or in its folder's window)
      const st = sessionStatus(s, now);
      const label = sTitle(s);
      const dot = st === 'ask' ? 'ask' : st === 'idle' && !s.dormant && s.lastTs > (seen[key] || 0) ? 'done' : '';
      items.push({ id: key, label, icon: 'claude', st, dot, ask: st === 'ask', title: s.project ? `${label} · ${s.project}` : label, closable: true, session: true, on: act === 'chat' && S.selected === key });
    }
    // After the open tabs, so a new session opens to the right; select() later appends its key in the same slot.
    // A pending New session keeps its tab while another one is selected; × drops it (closeNewTab).
    if (!S.selected || C.newFor) items.push({ id: 'chat', label: 'Claude Code', icon: 'claude', st: '', ask: false, title: C.newFor ? `New session in ${C.newFor}` : 'Claude Code', closable: !!C.newFor || items.length > 0, on: act === 'chat' && !S.selected });
    const sig = JSON.stringify(items);
    if (bar.dataset.sig === sig) return; // same tab count; width changes reach fitTabs through its ResizeObserver
    bar.dataset.sig = sig;
    // File tabs: italic while a preview, a dot in place of × while unsaved, the git colour on the name.
    // The × itself is drawn by CSS (.stab .x::before). Middle-click closes any tab, as in VS Code.
    const closeTab = (x) => (x.id === 'chat' ? closeNewTab() : x.file ? closeFileTab(x.path) : closeSessionTab(x.id));
    bar.replaceChildren(...items.map((x) => el('button', {
      class: `stab${x.on ? ' on' : ''}${x.ask ? ' asks' : ''}${x.file ? ' file' : ''}${x.preview ? ' preview' : ''}${x.git ? ` g-${x.git}` : ''}`,
      role: 'tab', 'aria-selected': String(x.on), 'data-id': x.id, title: x.title, 'data-session': x.session || x.file ? '1' : null,
      onclick: () => { if (x.file) showFileTab(x.path, true); else { if (x.id === 'chat') select(null); else select(x.id); showChatTab(); } },
      ondblclick: x.file ? () => pinTab(x.path) : null,
      onauxclick: x.closable ? (e) => { if (e.button === 1) { e.preventDefault(); closeTab(x); } } : null,
      onpointerdown: x.session || x.file ? (e) => onTabPointerDown(e, x.id) : null,
    }, // finished and not yet viewed → green dot, needs you → sky-blue dot, working → the coral sunburst
    x.file ? el('span', { class: 'ex-ic', 'data-kind': x.kind, 'data-glyph': GLYPH[x.kind] || '', 'aria-hidden': 'true' })
      : x.dot ? el('span', { class: `tdot ${x.dot}`, 'aria-hidden': 'true' })
        : el('span', { class: `ic ${x.icon}${x.st === 'live' ? ' st-live' : ''}`, 'aria-hidden': 'true' }),
    el('span', { class: 'lbl', text: x.label }),
    x.ask ? el('span', { class: 'flag ask', text: 'Needs approval' }) : null,
    x.closable ? el('span', {
      class: `x${x.dirty ? ' dirty' : ''}`, role: 'button', tabindex: '0', title: x.dirty ? 'Unsaved changes · close' : 'Close this tab', 'aria-label': `Close tab ${x.label}`,
      onclick: (e) => { e.stopPropagation(); closeTab(x); },
    }) : null)));
    fitTabs();
  }

  // Tabs shrink to share the strip (no horizontal scroll). The density comes from the strip width per
  // tab, never from the tabs' own widths, so toggling it cannot feed back into another resize.
  let tabsRo = null;
  function fitTabs() {
    const bar = $('#tabs');
    if (!tabsRo) { tabsRo = new ResizeObserver(() => fitTabs()); tabsRo.observe(bar); }
    const n = bar.children.length;
    const per = n ? bar.clientWidth / n : Infinity;
    const narrow = per < 130;
    const tiny = per < 70;
    if (bar.classList.contains('narrow') !== narrow) bar.classList.toggle('narrow', narrow);
    if (bar.classList.contains('tiny') !== tiny) bar.classList.toggle('tiny', tiny);
  }

  // ── Drag a session tab to another position: a copy follows the pointer, a marker shows the slot, and
  // the order lands in S.ui.tabs on release. Escape cancels.
  let drag = null;
  function onTabPointerDown(e, key) {
    if (e.button !== 0 || e.target.closest('.x')) return;
    const tab = e.currentTarget;
    const sx = e.clientX;
    const sy = e.clientY;
    const move = (ev) => {
      if (!drag) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
        const r = tab.getBoundingClientRect();
        beginDrag(tab, key, sx - r.left, sy - r.top);
      }
      dragMove(ev.clientX, ev.clientY);
    };
    const stop = (commit) => {
      tab.removeEventListener('pointermove', move);
      tab.removeEventListener('pointerup', up);
      tab.removeEventListener('pointercancel', cancel);
      if (drag) endDrag(commit);
    };
    const up = () => stop(true);
    const cancel = () => stop(false);
    try { tab.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    tab.addEventListener('pointermove', move);
    tab.addEventListener('pointerup', up);
    tab.addEventListener('pointercancel', cancel);
  }
  function beginDrag(tab, key, ox, oy) {
    closeCtx();
    const ghost = tab.cloneNode(true);
    ghost.className = 'stab drag-ghost';
    ghost.style.width = `${tab.offsetWidth}px`;
    const marker = el('div', { class: 'drop-marker', hidden: true });
    document.body.append(ghost, marker);
    tab.classList.add('drag-src');
    document.body.classList.add('tab-dragging');
    const slots = [...$('#tabs').querySelectorAll('.stab[data-session]')].map((t) => ({ id: t.dataset.id, r: t.getBoundingClientRect() }));
    drag = { key, tab, ghost, marker, ox, oy, slots, bar: $('#tabs').getBoundingClientRect(), index: null };
  }
  function dragMove(x, y) {
    const d = drag;
    d.ghost.style.transform = `translate3d(${x - d.ox}px, ${y - d.oy}px, 0)`;
    const others = d.slots.filter((s) => s.id !== d.key);
    const order = S.ui.tabs.filter((k) => k !== d.key);
    const before = others.find((s) => x < s.r.left + s.r.width / 2);
    let mark;
    if (before) { d.index = order.indexOf(before.id); mark = before.r.left - 2; }
    else if (others.length) { const last = others[others.length - 1]; d.index = order.indexOf(last.id) + 1; mark = last.r.right - 1; }
    else { d.index = 0; mark = d.bar.left + 4; }
    d.marker.hidden = false;
    d.marker.style.transform = `translate3d(${mark}px, ${d.bar.top + 5}px, 0)`;
    d.marker.style.height = `${d.bar.height - 10}px`;
  }
  function endDrag(commit) {
    const d = drag;
    drag = null;
    d.ghost.remove();
    d.marker.remove();
    d.tab.classList.remove('drag-src');
    document.body.classList.remove('tab-dragging');
    if (commit && d.index != null) {
      const order = S.ui.tabs.filter((k) => k !== d.key);
      order.splice(d.index, 0, d.key);
      S.ui.tabs = order;
      saveShell();
    }
    $('#tabs').dataset.sig = '';
    renderShell();
  }
  const cancelDrag = () => { if (drag) endDrag(false); };

  // The row above the chat: live dot, session title, "Live · VS Code · Opus 5.5 · folder", icon buttons.
  function renderTitleRow() {
    const row = $('#titlerow');
    const show = !!S.ui && editorTab() === 'chat';
    if (row.hidden !== !show) row.hidden = !show;
    if (!show) return;
    const s = curSession();
    const folder = s ? s.project : C.newFor;
    const of = $('#btnOpenFolder');
    if (of.hidden !== !folder) of.hidden = !folder;
    const rl = $('#btnReloadChat');
    if (rl.hidden !== !s) rl.hidden = !s;
    const ex = $('#btnExpandChat');
    if (ex.hidden !== !s) ex.hidden = !s;
    if (s && ex.classList.contains('on') !== S.chatExpand) {
      toggle(ex, 'on', S.chatExpand);
      ex.setAttribute('aria-pressed', String(S.chatExpand));
      ex.title = S.chatExpand ? 'Collapse all details' : 'Expand all details';
      ex.setAttribute('aria-label', ex.title);
    }
    // Plan and SQL buttons: shown when the session has them, with the NEW / Needs approval pill.
    const plan = visiblePlan();
    const pb = $('#btnPlan');
    if (pb.hidden !== !plan) pb.hidden = !plan;
    if (plan) {
      pb.title = `${plan.title} · ${plan.status}`;
      // Answered here: no pill, not even while the transcript still reads Awaiting approval.
      paintFlag(pb, planAnswered(plan) ? null : plan.status === 'Awaiting approval' ? 'ask' : planFlag(plan));
    }
    const sql = curSql();
    const sb = $('#btnSql');
    if (sb.hidden !== !sql.length) sb.hidden = !sql.length;
    if (sql.length) {
      setText(sb.querySelector('.lbl'), `SQL (${sql.length})`);
      const n = sql.length - sqlSeen(s);
      paintFlag(sb, n > 0 ? `${n} NEW` : null);
    }
  }
  function paintFlag(btn, f) {
    const pill = btn.querySelector('.flag');
    if (pill.hidden !== !f) pill.hidden = !f;
    if (f) { setText(pill, f === 'ask' ? 'Needs approval' : f); toggle(pill, 'ask', f === 'ask'); }
  }

  // Right-click on a session in the list: mark it inactive (or undo that).
  function sessionMenu(e, key) {
    const s = S.sessions.get(key);
    if (!s) return;
    closeCtx();
    const marked = isMarkedInactive(s);
    const m = el('div', { class: 'menu ctx', role: 'menu', style: `left:${e.clientX}px;top:${e.clientY}px` },
      el('div', { class: 'menu-section', text: sTitle(s) }),
      el('button', { class: 'menu-item', role: 'menuitem', onclick: () => { closeCtx(); markInactive(key, !marked); } }, marked ? 'Mark active' : 'Mark inactive'));
    document.body.append(m);
    const r = m.getBoundingClientRect();
    if (r.right > window.innerWidth) m.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`;
    if (r.bottom > window.innerHeight) m.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`;
    m.querySelector('.menu-item').focus();
  }
  function closeCtx() { for (const m of document.querySelectorAll('.menu.ctx')) m.remove(); }
  // ─────────────────────────────────────────────────────────

  // ───── Agents view: the 3D office ────────────────────────────────────────────────────
  // A session's agents sit at desks in a 3D office (renderer/office.js, the only code that loads
  // Three.js). It is imported the first time a session shows here, so the main windows never load it.
  // Drag turns the office, Shift+drag moves it; the wheel, Ctrl +/−/0 and the stage-head buttons zoom.
  const O = { host: null, view: null, loading: false, key: null, defs: [], defsFor: null };

  // The agent types defined in ~/.claude/agents and the folder's own .claude/agents, read once per folder.
  function loadDefs(project) {
    if (O.defsFor === project) return;
    O.defsFor = project;
    window.stage.agents.defined({ project })
      .then((names) => { if (O.defsFor === project) { O.defs = names || []; dirty(); } })
      .catch(() => {});
  }
  const isAgentsView = () => !!curSession() && shown('agents');

  function loadOffice() {
    if (O.loading) return;
    O.loading = true;
    import('./office.js')
      .then((m) => { O.view = m.mount(O.host); O.view.onRoster(() => paintPov()); O.view.onFollow(() => paintPov()); O.view.onGameOver(onChessResult); paintPov(); dirty(); })
      .catch((e) => O.host.replaceChildren(el('div', { class: 'empty', text: `The 3D office could not start: ${e.message}` })));
  }

  function onZoomKey(dir) {
    if (!isAgentsView() || !O.view) { window.stage.zoomPage(dir); return; }
    O.view.zoom(dir);
  }

  // ───── Chess record ─────
  // What each agent type did against you: { w, l, streak } by type, kept in localStorage. Three wins
  // in a row move its rank up a tier, three losses down (office-life.js rankFor).
  const chessRecord = () => store.get('chessRecord', {});
  function onChessResult(r) {
    if (!r || !r.type) return;
    const rec = chessRecord();
    const e = rec[r.type] || { w: 0, l: 0, streak: 0 };
    const before = O.view.state().ranks[r.agent];
    if (r.outcome === 'win') { e.l++; e.streak = e.streak < 0 ? e.streak - 1 : -1; } // your win is its loss
    else if (r.outcome === 'loss') { e.w++; e.streak = e.streak > 0 ? e.streak + 1 : 1; }
    else e.streak = 0;
    rec[r.type] = e;
    store.set('chessRecord', rec);
    dirty();
    render();
    const after = O.view.state().ranks[r.agent];
    const who = r.badge || r.type;
    const cap = (k) => k[0].toUpperCase() + k.slice(1);
    const line = r.outcome === 'win' ? 'You won' : r.outcome === 'loss' ? `${who} wins` : 'Draw';
    const moved = before && after && before.tier !== after.tier ? (after.rating > before.rating ? ` — ${who} is up to ${cap(after.tier)}` : ` — ${who} drops to ${cap(after.tier)}`) : '';
    O.view.chess.note(line + moved);
  }
  // "Club 1420 · W2 L1", for the challenge list.
  const rankText = (a) => (a.rank ? `${a.rank.name} ${a.rank.rating}${a.rank.wins || a.rank.losses ? `  ·  W${a.rank.wins} L${a.rank.losses}` : ''}` : '');
  function openChallengeMenu(r) {
    const st = O.view.state();
    const busy = st.game && st.game.human ? st.game.black : null;
    ghMenu({ clientX: r.left, clientY: r.bottom + 4 }, [
      { section: 'Play chess vs…' },
      ...O.view.roster().filter((a) => a.rank).map((a) => ({
        label: `${a.id === busy ? '✓ ' : ''}♟ ${a.badge || a.id}  ·  ${rankText(a)}${a.free || a.id === busy ? '' : '  ·  busy'}`,
        disabled: !a.free || a.id === busy,
        run: () => { if (O.view.chess.play(a.id)) paintPov(); else { setText($('#povLabel'), `${a.badge || a.id} is busy`); setTimeout(paintPov, 2500); } },
      })),
    ], 'pov-menu');
  }
  // ─────────────────────────────────────────────────────────

  // The POV pill: whose shoulder the camera looks over, or the free camera; the chess table too.
  function paintPov() {
    const b = $('#btnPov');
    if (!b || !O.view) return;
    const st = O.view.state();
    const who = st.follow ? (O.view.roster().find((a) => a.id === st.follow) || {}) : null;
    const label = who ? `${who.badge || who.name || who.id}` : st.focus === 'chess' ? 'Chess table' : 'Free camera';
    setText($('#povLabel'), label);
    b.title = who ? `Following ${who.name || who.badge}. Drag to look round it, Esc or Fit for the free camera` : 'Pick an agent to see the office from behind it';
  }
  function openPovMenu() {
    if (!O.view) return;
    const b = $('#btnPov');
    const r = b.getBoundingClientRect();
    const st = O.view.state();
    const tick = (on) => (on ? '✓ ' : '');
    const playing = O.view.chess.playing();
    ghMenu({ clientX: r.left, clientY: r.bottom + 4 }, [
      { label: `${tick(!st.follow && !st.focus)}Free camera`, run: () => { O.view.fit(); paintPov(); } },
      '-',
      ...O.view.roster().map((a) => ({ label: `${tick(st.follow === a.id)}${a.badge || a.id}${a.name && a.name !== a.badge ? `  ·  ${a.name}` : ''}${a.idle ? '  ·  idle' : ''}`, run: () => { O.view.follow(a.id); paintPov(); } })),
      '-',
      { label: `${tick(st.focus === 'chess')}Chess table`, run: () => { O.view.focus('chess'); paintPov(); } },
      { label: 'Play chess vs…', run: () => openChallengeMenu(r) },
      playing ? { label: 'Resign the chess game', run: () => { O.view.chess.resign(); paintPov(); } } : null,
    ], 'pov-menu');
  }

  function wireZoom() {
    $('#stageTools').replaceChildren(
      // stopPropagation: the document click handler closes every .menu.ctx, which would remove this menu
      // the moment it opens. A second press closes it, like the folder picker.
      el('button', { id: 'btnPov', class: 'btn sm pov', 'aria-haspopup': 'true', title: 'Pick an agent to see the office from behind it', onclick: (e) => { e.stopPropagation(); if (document.querySelector('.pov-menu')) closeCtx(); else openPovMenu(); } },
        el('span', { 'aria-hidden': 'true', text: '👁' }), ' ', el('span', { id: 'povLabel', text: 'Free camera' }), ' ', el('span', { class: 'chev', 'aria-hidden': 'true', text: '▾' })),
      el('div', { class: 'zoom', role: 'group', 'aria-label': 'Zoom' },
        el('button', { class: 'btn sm', title: 'Zoom out (Ctrl + −, or scroll down)', 'aria-label': 'Zoom out', onclick: () => onZoomKey('out') }, '−'),
        el('button', { class: 'btn sm', title: 'Zoom in (Ctrl + +, or scroll up)', 'aria-label': 'Zoom in', onclick: () => onZoomKey('in') }, '+'),
        el('button', { class: 'btn sm', title: 'Show the whole office (Ctrl + 0). Move with W A S D, turn with Q / E, Shift goes faster', onclick: () => onZoomKey('reset') }, 'Fit')));
    window.stage.onZoom(onZoomKey);
  }
  // ─────────────────────────────────────────────────────────

  function renderStageTitle(s) {
    const t = $('#stageTitle');
    const title = sTitle(s);
    if (t.dataset.v !== title + s.project) {
      t.dataset.v = title + s.project;
      t.replaceChildren(title, el('small', { text: s.project || '' }));
    }
  }

  // "Seen" is remembered per plan text, so an edited plan shows up again as UPDATED.
  const planSig = (p) => `${p.id}|${p.text.length}`;
  // A plan answered here (from the composer card or the pop-up) is remembered by its text, because its
  // id changes from `ask:<reqId>` to the tool_use id once the watcher parses the transcript.
  function planTextSig(text) {
    const t = String(text || '').trim();
    let h = 5381;
    for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0;
    return `txt:${h.toString(36)}:${t.length}`;
  }
  const planAnswered = (p) => !!(p && p.text) && store.get('seenPlans', []).includes(planTextSig(p.text));
  function markPlanAnswered(text) {
    if (!text) return;
    const k = planTextSig(text);
    const seen = store.get('seenPlans', []);
    if (seen.includes(k)) return;
    store.set('seenPlans', [...seen, k].slice(-300));
  }
  function planFlag(p) {
    const seen = store.get('seenPlans', []);
    if (seen.includes(planSig(p)) || planAnswered(p)) return null;
    return seen.some((x) => x.startsWith(`${p.id}|`)) ? 'UPDATED' : 'NEW';
  }
  function markPlanSeen(p) {
    const seen = store.get('seenPlans', []);
    if (seen.includes(planSig(p))) return;
    store.set('seenPlans', [...seen.filter((x) => !x.startsWith(`${p.id}|`)), planSig(p)].slice(-300));
  }
  // New plan while the window is in the background: flash the taskbar once per plan text.
  const alerted = new Set();
  function alertPlan(p) {
    const k = planSig(p);
    if (alerted.has(k) || !(planFlag(p) || p.status === 'Awaiting approval')) return;
    alerted.add(k);
    if (!document.hasFocus()) window.stage.attention(true);
  }

  const sqlSeen = (s) => (s && store.get('seenSql', {})[s.key]) || 0;
  function markSqlSeen(s, n) {
    const all = store.get('seenSql', {});
    if (all[s.key] === n) return;
    all[s.key] = n;
    const keys = Object.keys(all);
    if (keys.length > 300) for (const k of keys.slice(0, keys.length - 300)) delete all[k];
    store.set('seenSql', all);
  }

  // The plan approval this app is holding for the selected session, if any (a chat started here).
  function planAsk() {
    const s = S.selected && S.sessions.get(S.selected);
    if (!s) return null;
    for (const p of C.asks.values()) if (p.tool === 'ExitPlanMode' && p.sessionId === s.sessionId) return p;
    return null;
  }

  // ───── Approvals bridge ────────────────────────────────────────────────────
  // Prompts from VS Code and terminal sessions reach this app through a Claude Code hook
  // (main/bridge.js). They are ordinary asks with p.bridge set and p.host naming where they came from;
  // the host keeps showing its own prompt too, and the first answer wins. B.status mirrors the bridge.
  const B = { status: null };
  const HOST_LABEL = { vscode: 'VS Code', cli: 'the terminal', sdk: 'another app', other: 'another app' };
  const HOST_NAME = { vscode: 'VS Code', cli: 'terminal', sdk: 'SDK', other: 'other' };
  const sessionOf = (id) => (id ? [...S.sessions.values()].find((x) => x.sessionId === id) || null : null);

  function hostChip(p) {
    if (!p.bridge) return null;
    const from = HOST_LABEL[p.host] || 'another host';
    return el('span', {
      class: `src host${p.host === 'vscode' ? ' vscode' : ''}`, title: 'The host shows this prompt too; the first answer wins',
      text: p.agentId ? `${p.agentType || 'subagent'} · ${from}` : `from ${from}`,
    });
  }

  // Hands a bridge prompt back to its host: the card goes away here and the host keeps its own prompt.
  function releaseButton(p, done, size) {
    if (!p.bridge) return null;
    const vs = p.host === 'vscode';
    return el('button', {
      class: `btn${size ? ` ${size}` : ''} release`,
      title: vs ? 'Drop it here and answer in VS Code' : 'Drop it here and answer where the session runs',
      onclick: () => {
        done('release');
        const s = sessionOf(p.sessionId);
        if (vs && s && s.project) openInVsCode(s);
      },
    }, vs ? 'Answer in VS Code instead ↗' : 'Answer in the terminal instead');
  }

  async function setBridge(on) {
    const r = await window.stage.bridge.enable(!!on);
    store.set('bridge.asked', true);
    onBridgeStatus(r);
    if (!r.ok) showBanner(r.error || 'Could not change the approvals bridge.');
  }

  function onBridgeStatus(s) {
    B.status = s;
    if (!$('#settingsMenu').hidden) renderSettings();
    renderBridgeBanner();
    $('#planView').dataset.sig = '';
    dirty();
  }

  function renderBridgeInfo() {
    const b = B.status;
    const box = $('#bridgeInfo');
    if (!b) { setText(box, ''); return; }
    const hosts = (b.hosts || []).map((h) => HOST_NAME[h] || h).join(' and ');
    setText(box, b.error ? b.error
      : b.enabled ? `On — prompts from ${hosts} sessions show here as cards. Hook: ${b.settingsPath}`
        : b.running ? `Off — turning it on writes one PermissionRequest hook into ${b.settingsPath}` : 'Not running');
    toggle(box, 'warn', !!b.error);
  }

  // A one-time offer on first run; afterwards the Settings switch is the way in.
  function renderBridgeBanner() {
    const b = B.status;
    $('#bridgeBanner').hidden = !(b && b.running && !b.enabled && !store.get('bridge.asked', false) && !A.solo);
  }
  // ─────────────────────────────────────────────────────────

  // Approve / don't approve under the plan title, for a plan this app holds: its own chat's, or one
  // bridged from VS Code / a terminal. A plan waiting elsewhere without a bridge prompt (raised before
  // the bridge was on, or while the app was closed) gets a note that says where it is.
  function planActions(plan, ask) {
    if (plan.status !== 'Awaiting approval' && !ask) return null;
    const s = S.selected && S.sessions.get(S.selected);
    if (!ask) {
      const vs = !!(s && s.source === 'vscode' && s.project);
      const on = !!(B.status && B.status.enabled);
      const hint = el('div', { class: 'muted small', text: on
        ? 'It was raised while the bridge was off or this app was closed; the next one shows up here with buttons.'
        : 'Turn on the approvals bridge to answer plans from VS Code and terminal sessions on this page.' });
      const enable = on ? null : el('button', { class: 'btn sm primary', title: 'Prompts from VS Code and terminal sessions then show up here', onclick: () => setBridge(true) }, 'Enable approvals here');
      const open = vs ? el('button', { class: `btn sm${on ? ' primary' : ''}`, onclick: () => openInVsCode(s) }, on ? 'Open in VS Code to approve ↗' : 'Open in VS Code ↗') : null;
      return el('div', { class: 'plan-actions note' },
        el('div', {}, el('div', { text: `This plan is waiting for your approval in ${vs ? 'VS Code' : 'the terminal running this session'}.` }), hint),
        el('div', { class: 'row' }, enable, open));
    }
    let bar;
    const reply = (decision, message) => {
      bar.classList.add('sent');
      for (const b of bar.querySelectorAll('button, textarea')) b.disabled = true;
      answerPlan(ask, decision, message);
      // An answer ends the prompt, so the pop-up closes; "answer in VS Code instead" leaves it open.
      if (decision !== 'release') closePagePopup();
    };
    bar = el('div', { class: 'plan-actions' },
      el('div', { class: 'lbl' }, 'Claude is waiting for your decision on this plan ', hostChip(ask)),
      planButtons(ask, reply, ''),
      releaseButton(ask, reply, 'sm'));
    return bar;
  }

  // The four answers to a plan, shared by the plan page and the composer's plan card:
  // Approve & Auto (start working in Auto mode) · Not approve (Claude stops and waits) ·
  // Keep planning (Claude revises the plan) · Other (typed feedback, so Claude revises with it).
  const PLAN_STOP = 'The user did not approve this plan. Stop here and wait for the user\'s next message. Do not revise the plan and do not start working.';
  const PLAN_REVISE = 'The user wants you to keep planning. Revise the plan and present it again when it is ready.';
  function planButtons(ask, reply, size) {
    const sz = size ? ` ${size}` : '';
    const fb = el('textarea', { rows: 3, placeholder: 'What should change? Claude revises the plan with this.', hidden: true, 'aria-label': 'Plan feedback' });
    const send = el('button', {
      class: `btn${sz} primary`, hidden: true,
      onclick: () => {
        const text = fb.value.trim();
        if (!text) { fb.focus(); return; }
        reply('deny', `The user wants changes to the plan: ${text}\n\nRevise the plan and present it again.`);
      },
    }, 'Send to Claude');
    fb.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send.click(); } });
    return [
      el('div', { class: 'row plan-btns' },
        el('button', { class: `btn${sz} primary`, title: 'Approve the plan and start working in Auto mode (no permission prompts)', onclick: () => reply('plan-bypass') }, '⚡ Approve & Auto'),
        el('button', { class: `btn${sz} danger`, title: 'Don’t start — Claude stops and waits for your next message', onclick: () => reply('deny', PLAN_STOP) }, '✕ Not approve'),
        el('button', { class: `btn${sz}`, title: 'Don’t start — Claude revises the plan and presents it again', onclick: () => reply('deny', PLAN_REVISE) }, '↻ Keep planning'),
        el('button', { class: `btn${sz}`, title: 'Tell Claude what to change', onclick: () => { fb.hidden = false; send.hidden = false; fb.focus(); } }, '✎ Other…')),
      fb, send,
    ];
  }

  // Sends the answer; an approval also switches the chat's mode chip to the mode it starts in.
  function answerPlan(ask, decision, message) {
    window.stage.chat.reply({ reqId: ask.reqId, decision, message });
    if (decision !== 'release') { markPlanAnswered(ask.plan || (ask.view && ask.view.text)); dirty(); }
    const mode ={ 'plan-ask': 'default', 'plan-bypass': 'bypassPermissions', 'plan-edits': 'acceptEdits' }[decision];
    const c = C.chats.get(ask.chatId);
    if (mode && c) {
      c.mode = mode;
      if (C.ui && liveChat(chatTarget()) === c) { C.ui.mode.value = mode; paintMode(); }
    }
  }

  // A plan as a page: title block, the formatted plan, and an "On this page" outline from its headings.
  function renderPlan(stage, plan) {
    const ask = planAsk();
    const sig = `plan|${plan.id}|${plan.text.length}|${plan.status}|${ask ? ask.reqId : ''}`;
    if (stage.dataset.sig === sig) return;
    const keepTop = String(stage.dataset.sig || '').startsWith(`plan|${plan.id}|`) ? stage.scrollTop : 0;
    stage.dataset.sig = sig;
    const body = el('article', { class: 'md-body plan-body', html: Markdown.render(plan.text) });
    const first = body.firstElementChild;
    if (first && first.tagName === 'H3' && first.textContent.trim() === plan.title) first.remove();
    const heads = [...body.querySelectorAll('h3, h4, h5')];
    const toc = heads.length > 1 ? el('nav', { class: 'plan-toc', 'aria-label': 'On this page' },
      el('div', { class: 'toc-t', text: 'On this page' }),
      heads.map((h) => el('a', {
        class: `lv${h.tagName[1]}`, href: '#', text: h.textContent,
        onclick: (e) => { e.preventDefault(); h.scrollIntoView({ behavior: 'smooth', block: 'start' }); },
      }))) : null;
    const page = el('div', { class: 'plan-page' },
      el('header', { class: 'plan-head' },
        el('div', { class: 'plan-meta' },
          // A plan this app's chat is waiting on is awaiting approval, even while its file still reads as a draft.
          el('span', { class: `pill ${(ask ? 'Awaiting approval' : plan.status).toLowerCase().replace(/\s+/g, '-')}`, text: ask ? 'Awaiting approval' : plan.status }),
          plan.ts ? el('span', { text: new Date(plan.ts).toLocaleString() }) : null),
        el('h1', { text: plan.title }),
        plan.path ? el('div', { class: 'plan-path', text: plan.path }) : null,
        planActions(plan, ask)),
      body);
    stage.replaceChildren(el('div', { class: 'plan-wrap' }, page, toc));
    stage.scrollTop = keepTop;
  }

  // The SQL that appeared in the chat, newest first, ready to copy into MySQL Workbench. Nothing is run.
  const SQL_WORDS = /\b(SELECT|FROM|WHERE|INSERT|INTO|VALUES|UPDATE|SET|DELETE|CREATE|ALTER|DROP|TABLE|PROCEDURE|FUNCTION|TRIGGER|VIEW|INDEX|IF|NOT|EXISTS|NULL|BEGIN|END|DECLARE|CALL|JOIN|LEFT|RIGHT|INNER|ON|AND|OR|AS|ORDER|BY|GROUP|LIMIT|PRIMARY|KEY|UNIQUE|DEFAULT|DEFINER|SQL|SECURITY|INVOKER|DELIMITER|ADD|COLUMN|MODIFY|DUPLICATE|RETURN|RETURNS|THEN|ELSE|CASE|WHEN|IN|IS|LIKE|DISTINCT|UNION|ALL|INT|TINYINT|SMALLINT|BIGINT|VARCHAR|TEXT|DATETIME|DATE|DECIMAL|CHAR|BOOLEAN)\b/g;
  function sqlNode(text) {
    const pre = el('pre', { class: 'sql-code' });
    const re = /(--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`[^`]*`)/g;
    let last = 0;
    const words = (s) => {
      let i = 0;
      for (const m of s.matchAll(SQL_WORDS)) {
        if (m.index > i) pre.append(s.slice(i, m.index));
        pre.append(el('span', { class: 'kw', text: m[0] }));
        i = m.index + m[0].length;
      }
      if (i < s.length) pre.append(s.slice(i));
    };
    for (const m of text.matchAll(re)) {
      words(text.slice(last, m.index));
      pre.append(el('span', { class: m[1] ? 'cm' : 'str', text: m[0] }));
      last = m.index + m[0].length;
    }
    words(text.slice(last));
    return pre;
  }

  function renderSql(stage, list) {
    const sig = `sql|${S.activity.key}|${list.length}|${list.length ? list[list.length - 1].sql.length : 0}`;
    if (stage.dataset.sig === sig) return;
    const keepTop = String(stage.dataset.sig || '').startsWith(`sql|${S.activity.key}|`) ? stage.scrollTop : 0;
    stage.dataset.sig = sig;
    const copy = async (btn, text) => {
      await window.stage.copy(text);
      const was = btn.textContent;
      btn.textContent = 'Copied ✓';
      setTimeout(() => { btn.textContent = was; }, 1400);
    };
    const cards = [...list].reverse().map((e, i) => {
      const n = (e.sql.match(/;\s*$/gm) || []).length || 1;
      const b = el('button', { class: 'btn sm', onclick: () => copy(b, e.sql) }, 'Copy');
      return el('section', { class: 'sql-card' },
        el('header', {},
          el('span', { class: `pill${i === 0 ? ' approved' : ''}`, text: i === 0 ? 'Latest' : `#${list.length - i}` }),
          el('span', { class: 'who', text: e.agent }),
          e.ts ? el('span', { text: new Date(e.ts).toLocaleString() }) : null,
          el('span', { text: `${n} statement${n > 1 ? 's' : ''}` }),
          el('span', { class: 'grow' }), b),
        sqlNode(e.sql));
    });
    const all = el('button', { class: 'btn sm', onclick: () => copy(all, list.map((e) => e.sql).join('\n\n')) }, 'Copy all');
    const page = el('div', { class: 'plan-page sql-page' },
      el('header', { class: 'plan-head' },
        el('div', { class: 'plan-meta' }, el('span', { class: 'pill', text: `${list.length} block${list.length > 1 ? 's' : ''}` }), el('span', { class: 'grow' }), all),
        el('h1', { text: 'SQL in this chat' }),
        el('div', { class: 'plan-path', text: 'Every sql block Claude wrote in this session, newest first. Copy it into MySQL Workbench to run it — this app never runs SQL.' })),
      el('div', { class: 'sql-list' }, cards));
    stage.replaceChildren(el('div', { class: 'plan-wrap' }, page));
    stage.scrollTop = keepTop;
  }

  // An agent waiting on the user can be clicked: it shows its session in a Claude Dev Tool window.
  function agentAction(s, d) {
    if (d.state !== 'needs-you') return { hint: '', open: null };
    return { hint: 'Click to open this session', open: () => showSessionWindow(s) };
  }

  // This main window shows the session itself when it can (same folder, or "All projects"); otherwise
  // main.js brings up the window already on it, or opens one (window:showSession).
  async function showSessionWindow(s) {
    if (!A.solo && (!S.project || !s.project || normPath(s.project) === normPath(S.project))) {
      select(s.key);
      showChatTab();
      dirty();
      return;
    }
    const r = await window.stage.window.showSession({ key: s.key, project: s.project || '' });
    if (!r || !r.ok) showBanner(r && r.error ? r.error : 'Could not show that session.');
  }

  async function openInVsCode(s) {
    const r = await window.stage.openVsSession({ project: s.project, sessionId: s.sessionId });
    if (!r || !r.ok) showBanner(r && r.error ? r.error : 'Could not open VS Code.');
  }

  // One session as an office: every agent becomes plain data for office.js, once a second.
  // A message to a teammate stays on the office floor this long: the sender walks over and says it.
  const MSG_MS = 20000;
  function renderSession(stage, s, now) {
    if (!O.host) O.host = el('div', { class: 'office' });
    if (O.host.parentNode !== stage) { stage.dataset.sig = 'office'; stage.replaceChildren(O.host); }
    if (!O.view) { loadOffice(); return; }
    let agents = [...s.agents.values()];
    if (!pref('showFinished')) agents = agents.filter((a) => a.id === 'main' || !['done', 'error'].includes(display(s, a, now).state));
    const ids = new Set(agents.map((a) => a.id));
    const parentOf = (a) => (a.parentId && ids.has(a.parentId) && a.parentId !== a.id ? a.parentId : (a.id === 'main' || !ids.has('main') ? null : 'main'));
    const list = agents.map((a) => {
      const d = display(s, a, now);
      const def = stateDef(d.state);
      const asking = d.state === 'needs-you';
      return {
        id: a.id, parentId: parentOf(a), type: a.agentType, kind: d.state, badge: badgeOf(a), name: a.id === 'main' ? 'Main agent' : a.label || a.agentType || '',
        state: def.label || d.state, detail: d.detail, elapsed: fmtDur(now - (a.since || a.ts)),
        color: def.color, body: bodyColor(a.agentType), asking,
        active: isActiveState(d.state) && !asking, dim: ['done', 'error'].includes(d.state),
        prompt: a.prompt || '', msg: a.msg && now - a.msg.ts < MSG_MS ? a.msg : null,
        ...agentAction(s, d),
      };
    });
    // Every agent defined for this session's folder keeps a desk, idle until it runs.
    loadDefs(s.project || '');
    const idle = stateDef('waiting').color;
    // Explore is built in (no definition file) but keeps a desk too; its runs share it (office.js seat()).
    const types = O.defs.includes('Explore') ? O.defs : [...O.defs, 'Explore'];
    const defs = types.map((type) => ({ type, badge: badgeOf({ agentType: type }), body: bodyColor(type), color: idle }));
    O.host.dataset.empty = list.length || defs.length ? '' : '1';
    O.view.update(list, defs, { meeting: sessionPlanning(s, now), record: chessRecord() });
    if (O.key !== s.key) { O.key = s.key; O.view.fit(); }
  }

  function renderOverview(stage, list, now) {
    if (stage.dataset.sig !== 'overview') {
      stage.dataset.sig = 'overview';
      stage.replaceChildren(el('div', { class: 'tiles' }));
    }
    const tiles = stage.firstChild;
    if (!list.length) {
      tiles.replaceChildren(el('div', { class: 'empty', text: 'Nothing to show yet. Use Claude in VS Code or the CLI — its agents appear here.' }));
      return;
    }
    const shown = list.slice(0, 200);
    sync(tiles, shown, (x) => x.s.key, (x) => {
      const t = el('button', { class: 'tile', onclick: () => select(t.dataset.k) },
        el('div', { class: 'th' }, el('span', { class: 'live' }), el('span', { class: 'title' }), el('span', { class: 'src' })),
        el('div', { class: 'sub' }),
        el('div', { class: 'crew' }),
        el('div', { class: 'now' }, el('b'), el('span')));
      return t;
    }, (t, x) => {
      const s = x.s;
      const live = t.querySelector('.live');
      toggle(live, 'on', x.status === 'live');
      toggle(live, 'ask', x.status === 'ask');
      setText(t.querySelector('.title'), sTitle(s));
      const src = t.querySelector('.src');
      setText(src, (SOURCES.find((y) => y.id === s.source) || { label: s.source }).label);
      src.className = `src ${s.source}`;
      setText(t.querySelector('.sub'), `${s.project || ''} · ${timeAgo(s.lastTs)}`);
      const agents = [...s.agents.values()].sort((a, b) =>
        (a.id === 'main' ? -1 : b.id === 'main' ? 1 : 0)
        || (isActiveState(display(s, b, now).state) - isActiveState(display(s, a, now).state))
        || b.ts - a.ts);
      const crew = agents.slice(0, 7);
      const crewBox = t.querySelector('.crew');
      sync(crewBox, crew.concat(agents.length > 7 ? [{ more: agents.length - 7 }] : []),
        (a) => (a.more ? 'more' : a.id),
        (a) => (a.more ? el('span', { class: 'more' }) : el('div', { class: 'mini' }, el('i'), el('span'))),
        (n, a) => {
          if (a.more) { setText(n, `+${a.more}`); return; }
          const d = display(s, a, now);
          n.firstChild.style.background = stateDef(d.state).color;
          setText(n.lastChild, badgeOf(a));
          n.title = `${badgeOf(a)} · ${stateDef(d.state).label}${d.detail ? ' · ' + d.detail : ''}`;
        });
      const main = s.agents.get('main') || agents[0];
      if (main) {
        const d = display(s, main, now);
        const def = stateDef(d.state);
        setVar(t, '--accent', def.color);
        setText(t.querySelector('.now b'), def.label);
        setText(t.querySelector('.now span'), d.detail);
      }
    });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Selection + live activity pane ────────────────────────────────────────────────────
  // The right-hand pane follows the selected session: prompts, replies, and every tool call with its
  // input and result, subagents nested under the Agent call that started them. Watch-only.
  const RUNNING_MAX_MS = 15 * 60000; // an unanswered call older than this was interrupted, not running
  // The welcome screen: the wordmark, a Clawd GIF and a hint. The composer below it is live.
  const SUNBURST = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 1.5 13.3 8.8 19.4 4.6 15.2 10.7 22.5 12 15.2 13.3 19.4 19.4 13.3 15.2 12 22.5 10.7 15.2 4.6 19.4 8.8 13.3 1.5 12 8.8 10.7 4.6 4.6 10.7 8.8z"/></svg>';
  const ROBOT = '<svg viewBox="0 0 22 18" shape-rendering="crispEdges" aria-hidden="true">'
    + '<rect x="10" y="0" width="2" height="1"/><rect x="4" y="1" width="14" height="1"/><rect x="3" y="2" width="16" height="1"/>'
    + '<rect x="2" y="3" width="18" height="7"/><rect class="eye" x="6" y="4" width="3" height="3"/><rect class="eye" x="13" y="4" width="3" height="3"/>'
    + '<rect x="9" y="10" width="4" height="1"/><rect x="5" y="11" width="12" height="4"/><rect x="7" y="15" width="2" height="3"/><rect x="13" y="15" width="2" height="3"/></svg>';
  // The welcome screen and the New session panel show one of these Clawd GIFs (renderer/assets/clawd),
  // picked at random; a file that fails to load falls back to the pixel robot.
  const CLAWD_GIFS = ['celebrate', 'sleep', 'dizzy', 'heart', 'laptop'];
  const clawdGif = () => el('img', {
    class: 'clawd', alt: '',
    src: `assets/clawd/${CLAWD_GIFS[Math.floor(Math.random() * CLAWD_GIFS.length)]}.gif`,
    onerror: (e) => e.target.replaceWith(el('div', { class: 'robot', html: ROBOT })),
  });
  const wordmark = () => el('div', { class: 'wordmark', html: `${SUNBURST}<span>Claude Code</span>` });
  const emptyView = el('div', { class: 'welcome' }, wordmark(),
    el('div', { class: 'hero' },
      clawdGif(),
      el('div', { class: 'hint', text: 'Type / to see commands and skills.' })));

  function select(key) {
    let s = key && S.sessions.get(key);
    // The Agents window follows a session from another folder (its folder switches with it).
    if (s && A.mode && S.project && s.project && normPath(s.project) !== normPath(S.project)) { S.project = s.project; renderAgentsFolder(); }
    if (s && S.project && normPath(s.project) !== normPath(S.project)) s = null;
    const prev = S.selected;
    S.selected = s ? s.key : null;
    showTitle('session'); // the Agents window's title names the selected session
    if (S.selected !== prev) closePagePopup();
    if (s && S.ui && !S.ui.tabs.includes(s.key)) { S.ui.tabs.push(s.key); saveShell(); }
    if (S.logSelected && S.selected !== prev) rebuildLog();
    if (s && S.activity.key !== s.key) {
      S.activity.key = s.key;
      S.activity.open = new Map();
      S.activity.plans = [];
      S.activity.sql = [];
      S.activity.model = null;
      S.activity.stick = true;
      if (S.ui && S.ui.tab !== 'chat' && !A.solo) { S.ui.tab = 'chat'; saveShell(); }
      S.activity.view = el('div', { class: 'empty', text: 'Loading activity…' });
      loadActivity(s);
    } else if (!s) {
      S.activity.key = null;
      S.activity.view = null;
    }
    $('#stage').dataset.sig = '';
    renderPanel();
    dirty();
  }

  // The view slot is swapped on every transcript reload; the Flutter drawer and the composer sit in
  // their own slots so a reload never wipes a draft or steals focus from the text box.
  function renderPanel() {
    const body = $('#panelView');
    const view = (S.selected && S.activity.view) || (C.newFor && newSessionView()) || emptyView;
    if (body.firstChild !== view) body.replaceChildren(view);
    renderTitleRow();
    renderFlutter();
    renderComposer();
  }

  const isOpen = (id, dflt) => (S.activity.open.has(id) ? S.activity.open.get(id) : dflt);
  function remember(d, id) {
    d.addEventListener('toggle', () => S.activity.open.set(id, d.open));
  }

  // Edit/Write previews start with the file path; Edit lines carry a -/+ marker.
  function codeNode(it, text) {
    const pre = el('pre', { class: 'preview' });
    const lines = String(text || '').split('\n');
    const fileFirst = ['Edit', 'MultiEdit', 'Write'].includes(it.tool);
    lines.forEach((l, i) => {
      let cls = null;
      if (fileFirst && i === 0) cls = 'file';
      else if (it.tool !== 'Write' && l.startsWith('- ')) cls = 'del';
      else if (it.tool !== 'Write' && l.startsWith('+ ')) cls = 'add';
      pre.append(cls ? el('span', { class: cls, text: l }) : l, i < lines.length - 1 ? '\n' : '');
    });
    return pre;
  }

  // A tool's input, drawn for reading rather than as raw JSON (the shape comes from viewOf in interpret.js).
  function inputNode(it) {
    const v = it.view;
    if (!v) return null;
    if (v.type === 'code') return v.text ? codeNode(it, v.text) : null;
    if (v.type === 'md') {
      if (!v.text && !v.title) return null;
      return el('div', { class: 'io' }, v.title ? el('div', { class: 'io-title', text: v.title }) : null,
        v.text ? el('div', { class: 'md-body', html: Markdown.render(v.text) }) : null);
    }
    if (v.type === 'todos') {
      return el('ul', { class: 'io todos' }, v.items.map((t) =>
        el('li', { class: t.status }, el('span', { class: 'box', 'aria-hidden': 'true' }), el('span', { text: t.text }))));
    }
    if (v.type === 'questions') {
      return el('div', { class: 'io questions' }, v.items.map((q) => el('div', { class: 'q' },
        q.header ? el('span', { class: 'src', text: q.header }) : null,
        el('div', { class: 'qt', text: q.question }),
        el('ul', {}, q.options.map((o) => el('li', {}, el('b', { text: o.label }), o.description ? el('span', { text: o.description }) : null))))));
    }
    if (!v.items || !v.items.length) return null;
    return el('dl', { class: 'io fields' }, v.items.flatMap((f) => [
      el('dt', { text: f.key }),
      el('dd', { class: /\n/.test(f.value) || f.value.length > 120 ? 'block' : null, text: f.value }),
    ]));
  }

  function resultNode(it) {
    if (!it.result) return null;
    return el('div', { class: 'result' },
      el('div', { class: 'lbl', text: it.error ? 'ERROR' : it.resultMd ? 'REPLY' : 'OUT' }),
      it.resultMd ? el('div', { class: 'md-body', html: Markdown.render(it.result) }) : el('pre', { text: it.result }));
  }

  function toolRow(it, now) {
    const def = stateDef(it.state);
    const running = !it.done && it.ts && now - it.ts < RUNNING_MAX_MS;
    const status = it.error ? 'err' : it.done ? 'ok' : running ? 'run' : 'stale';
    const kids = it.children || [];
    const label = it.desc || it.text || '';
    const input = inputNode(it);
    const d = el('details', { class: `tool tl ${status}`, style: `--accent:${def.color}` },
      el('summary', { title: [{ ok: 'Finished', err: 'Failed', run: 'Running', stale: 'No result' }[status], it.ts ? fmtClock(it.ts) : null].filter(Boolean).join(' · ') },
        el('span', { class: 'nm', text: it.tool }),
        el('span', { class: 'dt', text: label, title: it.text && it.text !== label ? it.text : label })),
      input ? el('div', { class: 'io-block' }, el('div', { class: 'lbl', text: 'IN' }), input) : null,
      resultNode(it),
      kids.length ? el('div', { class: 'subs' }, kids.map((k, i) => itemNode(k, `${it.id}/${i}`, now, kids[i + 1]))) : null);
    // Running subagents stay open so their work is visible without clicking; errors open too.
    d.open = isOpen(it.id, S.chatExpand || (running && kids.length > 0) || it.error);
    remember(d, it.id);
    return d;
  }

  // next: the item that follows, so a thinking block can say how long it took.
  function itemNode(it, key, now, next) {
    if (it.role === 'user') return userBubble(it.text);
    if (it.role === 'assistant') return el('div', { class: 'msg assistant tl', html: Markdown.render(it.text) });
    if (it.role === 'error') return el('div', { class: 'msg error', text: it.text });
    // A slash command's printed output (/context, /cost, …): markdown when it looks like it, else as printed.
    if (it.role === 'command-output') {
      const md = /^#|\n\||\*\*|^\s*[-*] /m.test(it.text);
      return el('div', { class: `msg cmd-out tl${it.error ? ' error' : ''}` },
        md ? el('div', { class: 'md-body', html: Markdown.render(it.text) }) : el('pre', { text: it.text }));
    }
    if (it.role === 'thinking') {
      const dur = next && next.ts && it.ts && next.ts >= it.ts && next.ts - it.ts < 3600000 ? next.ts - it.ts : null;
      const label = dur != null ? `Thought for ${dur < 1000 ? '1s' : fmtDur(dur)}` : 'Thinking…';
      const d = el('details', { class: 'thinking tl' }, el('summary', { text: label }), el('pre', { text: it.text }));
      d.open = isOpen(`th:${key}`, S.chatExpand);
      remember(d, `th:${key}`);
      return d;
    }
    return toolRow(it, now);
  }

  // "✶ Finagling…" under the last message while the session works, like the VS Code extension. The star
  // and the shimmer are CSS; the verb is picked once per turn, when the session goes from idle to working.
  const VERBS = ['Accomplishing', 'Baking', 'Brewing', 'Calculating', 'Cerebrating', 'Churning', 'Clauding',
    'Coalescing', 'Cogitating', 'Computing', 'Concocting', 'Conjuring', 'Considering', 'Cooking', 'Crafting',
    'Crunching', 'Deliberating', 'Divining', 'Doodling', 'Effecting', 'Elucidating', 'Finagling', 'Forging',
    'Generating', 'Hatching', 'Herding', 'Honking', 'Hustling', 'Ideating', 'Inferring', 'Manifesting',
    'Marinating', 'Moseying', 'Mulling', 'Mustering', 'Musing', 'Noodling', 'Percolating', 'Pondering',
    'Processing', 'Puttering', 'Reticulating', 'Ruminating', 'Schlepping', 'Shucking', 'Simmering',
    'Smooshing', 'Spinning', 'Stewing', 'Synthesizing', 'Thinking', 'Tinkering', 'Transmuting', 'Unfurling',
    'Vibing', 'Wandering', 'Whirring', 'Wibbling', 'Working', 'Wrangling'];
  function workLine() {
    if (!S.activity.work) {
      S.activity.work = el('div', { class: 'work-line', role: 'status', hidden: true },
        el('span', { class: 'star', 'aria-hidden': 'true' }), el('span', { class: 'verb' }));
    }
    return S.activity.work;
  }
  function updateWorkLine(now) {
    const w = S.activity.work;
    if (!w) return;
    const t = chatTarget();
    const c = liveChat(t);
    const on = !!(t && t.s) && ((c && c.busy) || sessionStatus(t.s, now) === 'live') && !pendingFor(t.sessionId);
    if (on && w.hidden) setText(w.querySelector('.verb'), `${VERBS[Math.floor(Math.random() * VERBS.length)]}…`);
    if (w.hidden !== !on) w.hidden = !on;
  }

  async function loadActivity(s, keepScroll) {
    if (!s.projectKey) {
      S.activity.view = el('div', { class: 'empty', text: 'This session has no transcript file yet.' });
      renderPanel();
      return;
    }
    if (S.activity.busy) { S.activity.again = true; return; }
    S.activity.busy = true;
    let r;
    try { r = await window.stage.transcript({ projectKey: s.projectKey, sessionId: s.sessionId }); } finally { S.activity.busy = false; }
    if (S.activity.key !== s.key) return;
    if (S.activity.again) { S.activity.again = false; scheduleActivityReload(); }
    S.activity.plans = r.plans || [];
    S.activity.sql = r.sql || [];
    S.activity.model = r.model || null;
    dirty();

    const oldBox = S.activity.view && S.activity.view.querySelector('.messages');
    // Same session, new items: only what changed is redrawn (markdown for every message on every
    // update made long sessions slow to follow).
    if (keepScroll && oldBox && patchMessages(oldBox, s, r)) return;
    // Only a position the user scrolled to is restored; a box rebuilt while the window was in the
    // background never got scrolled, and its 0 would throw the chat back to the top.
    const oldTop = oldBox && oldBox._userTop != null ? oldBox._userTop : null;
    if (!keepScroll || oldTop == null) S.activity.stick = true;
    const now = Date.now();
    const box = el('div', { class: 'messages', 'aria-live': 'off' });
    if (r.error) box.append(el('div', { class: 'msg error', text: r.error }));
    if (r.truncated) box.append(el('div', { class: 'msg note', text: 'Showing the most recent part of this session.' }));
    box._nodes = r.items.map((it, i) => itemNode(it, String(i), now, r.items[i + 1]));
    box.append(...box._nodes);
    box._sigs = r.items.map((it, i) => itemSig(it, r.items[i + 1]));
    box._key = s.key;
    box._plain = !r.error && !r.truncated && r.items.length > 0; // only a plain list is patched in place
    if (!r.items.length && !r.error) box.append(el('div', { class: 'empty', text: 'Nothing in this session yet.' }));
    box.append(workLine());
    pruneStream(s.sessionId, r.items);
    placeStream(box, s.sessionId);

    // Items that arrived while the user reads further up turn the pill into "New messages".
    const count = r.items.length;
    if (!keepScroll) S.activity.unread = false;
    else if (!S.activity.stick && count > (S.activity.count || 0)) S.activity.unread = true;
    S.activity.count = count;
    const jump = el('button', { class: 'jump', hidden: true, onclick: () => { S.activity.stick = true; box._userTop = null; toBottom(); showJump(); } });
    const showJump = () => {
      if (S.activity.stick) S.activity.unread = false;
      jump.hidden = S.activity.stick;
      setText(jump, S.activity.unread ? '↓ New messages' : '↓ Jump to latest');
      toggle(jump, 'unread', !!S.activity.unread);
    };
    // The latest prompt that scrolled out of view above stays pinned as one line; clicking it goes back there.
    const pin = el('button', { class: 'pin', hidden: true, title: 'Scroll to this prompt' }, el('span', { class: 'pin-ic', text: '↑' }), el('span', { class: 'pin-t' }));
    const boxTopOf = (c) => c.getBoundingClientRect().top - box.getBoundingClientRect().top;
    const updatePin = () => {
      let cur = null;
      for (const c of box.querySelectorAll(':scope > .msg.user')) { if (boxTopOf(c) < 0) cur = c; else break; }
      const show = !!cur && boxTopOf(cur) + cur.offsetHeight < 0;
      if (pin.hidden !== !show) pin.hidden = !show;
      if (!show || pin._target === cur) return;
      pin._target = cur;
      const text = [...cur.childNodes].filter((n) => !(n.classList && n.classList.contains('att-row'))).map((n) => n.textContent).join(' ').replace(/\s+/g, ' ').trim();
      setText(pin.querySelector('.pin-t'), (text || 'Attached files').slice(0, 200));
    };
    pin.addEventListener('click', () => {
      const c = pin._target;
      if (!c) return;
      chatInput.at = Date.now();
      S.activity.stick = false;
      box.scrollTo({ top: boxTopOf(c) + box.scrollTop - 8, behavior: 'smooth' });
    });
    if (S.activity.view && S.activity.view._ro) S.activity.view._ro.disconnect();
    S.activity.view = el('div', { class: 'chat' }, box, pin, jump);
    renderPanel();
    // Follow the newest item while stuck; content that grows after the first frame (markdown,
    // opened details) is caught by the observer. Only the user scrolling up stops following —
    // programmatic scrolls, layout clamps and scroll events delivered late after the window was in
    // the background are ignored. Reaching the bottom again resumes it.
    const toBottom = () => { box.scrollTop = box.scrollHeight; };
    const touch = () => { chatInput.at = Date.now(); };
    box.addEventListener('wheel', touch, { passive: true });
    box.addEventListener('touchstart', touch, { passive: true });
    box.addEventListener('keydown', touch);
    box.addEventListener('pointerdown', () => { chatInput.held = true; touch(); });
    box.addEventListener('scroll', () => {
      if (box.scrollHeight - box.scrollTop - box.clientHeight < 40) {
        S.activity.stick = true;
        box._userTop = null;
      } else if (chatInput.held || Date.now() - chatInput.at < 300) {
        S.activity.stick = false;
        box._userTop = box.scrollTop;
      }
      showJump();
      updatePin();
    });
    const ro = new ResizeObserver(() => { if (S.activity.stick) toBottom(); updatePin(); });
    ro.observe(box);
    for (const c of box.children) ro.observe(c);
    S.activity.view._ro = ro;
    Object.assign(box, { _ro: ro, _showJump: showJump, _updatePin: updatePin, _toBottom: toBottom });
    requestAnimationFrame(() => {
      if (S.activity.stick) toBottom();
      else { box._userTop = oldTop; box.scrollTop = oldTop; }
      for (const sub of box.querySelectorAll('.subs')) sub.scrollTop = sub.scrollHeight;
      showJump();
      updatePin();
    });
  }

  // Last user input on the chat, so the scroll listener can tell a user scroll from any other.
  const chatInput = { at: 0, held: false };

  // Back from another window: rAF and ResizeObserver were paused, so pin the chat again.
  function repinChat() {
    const box = S.activity.stick && S.activity.view && S.activity.view.querySelector('.messages');
    if (box) requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
  }

  // Trailing 120 ms so a burst of events is one read, but never more than 400 ms behind the first
  // event: a steady stream of tool calls used to keep pushing the reload back.
  function scheduleActivityReload() {
    const a = S.activity;
    const now = Date.now();
    if (!a.timer) a.first = now;
    clearTimeout(a.timer);
    a.timer = setTimeout(() => {
      a.timer = null;
      const s = S.sessions.get(a.key);
      if (s) loadActivity(s, true);
    }, Math.max(0, Math.min(120, a.first + 400 - now)));
  }

  // What an item looks like on screen, cheaply: equal signatures mean the drawn node is still right.
  function itemSig(it, next) {
    if (it.role === 'tool') {
      const kids = it.children || [];
      return `t|${it.id}|${it.done ? 1 : 0}${it.error ? 1 : 0}|${(it.result || '').length}|${kids.length}|${kids.length ? itemSig(kids[kids.length - 1]) : ''}|${kids.filter((k) => k.done).length}`;
    }
    if (it.role === 'thinking') return `th|${it.ts || 0}|${(it.text || '').length}|${next && next.ts ? next.ts : 0}`;
    const t = String(it.text || '');
    return `${it.role}|${it.ts || 0}|${t.length}|${t.slice(-48)}`;
  }

  // Redraws the items from the first one that changed; false when the list must be rebuilt instead
  // (another session, a cut-off window that moved, or an empty / error state).
  function patchMessages(box, s, r) {
    if (box._key !== s.key || !box._plain || r.error || r.truncated || !r.items.length) return false;
    const sigs = r.items.map((it, i) => itemSig(it, r.items[i + 1]));
    const old = box._sigs || [];
    let k = 0;
    while (k < old.length && k < sigs.length && old[k] === sigs[k]) k++;
    if (k === 0 && old.length) return false;
    const now = Date.now();
    for (let i = k; i < box._nodes.length; i++) box._nodes[i].remove();
    box._nodes.length = k;
    const anchor = box._stream && box._stream.parentNode === box ? box._stream : workLine();
    for (let i = k; i < sigs.length; i++) {
      const n = itemNode(r.items[i], String(i), now, r.items[i + 1]);
      box.insertBefore(n, anchor);
      box._nodes.push(n);
      if (box._ro) box._ro.observe(n);
    }
    box._sigs = sigs;
    const count = r.items.length;
    if (!S.activity.stick && count > (S.activity.count || 0)) S.activity.unread = true;
    S.activity.count = count;
    pruneStream(s.sessionId, r.items);
    placeStream(box, s.sessionId);
    if (box._showJump) box._showJump();
    if (S.activity.stick && box._toBottom) requestAnimationFrame(box._toBottom);
    updateWorkLine(now);
    return true;
  }

  // ── Live reply: text and thinking stream in token by token from the SDK for chats this app runs
  // (main/claude.js, includePartialMessages). A streamed block shows under the last message until the
  // transcript has the finished block, then the transcript's copy replaces it.
  const ST = new Map(); // sessionId -> [{ id, final, at, blocks: Map(index -> { kind, text }) }]
  function streamMsg(sessionId, messageId) {
    let list = ST.get(sessionId);
    if (!list) { list = []; ST.set(sessionId, list); }
    let m = list.find((x) => x.id === messageId);
    if (!m) { m = { id: messageId, final: false, at: 0, blocks: new Map() }; list.push(m); }
    return m;
  }
  function onStreamEvent(ev) {
    if (!ev.sessionId) return;
    if (ev.type === 'delta') {
      if (ev.kind !== 'text' && ev.kind !== 'thinking') return;
      const m = streamMsg(ev.sessionId, ev.messageId);
      let b = m.blocks.get(ev.index);
      if (!b) { b = { kind: ev.kind, text: '' }; m.blocks.set(ev.index, b); }
      b.text += ev.text || '';
    } else if (ev.type === 'stream-start') {
      streamMsg(ev.sessionId, ev.messageId);
    } else {
      const m = streamMsg(ev.sessionId, ev.messageId);
      if (!m.final) { m.final = true; m.at = Date.now(); }
      const t = chatTarget();
      if (t && t.sessionId === ev.sessionId) scheduleActivityReload();
    }
    paintStreamSoon(ev.sessionId);
  }
  // Blocks the transcript now has are dropped; a finished message still left after a while goes too.
  function pruneStream(sessionId, items) {
    const list = ST.get(sessionId);
    if (!list) return;
    const tail = items.slice(-40);
    const has = (b) => {
      const t = b.text.trim();
      if (!t) return false;
      if (b.kind === 'text') return tail.some((x) => (x.role === 'assistant' || x.role === 'command-output') && String(x.text).trim() === t);
      const head = t.slice(0, 200);
      return tail.some((x) => x.role === 'thinking' && String(x.text).startsWith(head));
    };
    const now = Date.now();
    for (const m of list) for (const [i, b] of m.blocks) if (has(b)) m.blocks.delete(i);
    const keep = list.filter((m) => !(m.final && (!m.blocks.size || now - m.at > 15000)));
    if (keep.length) ST.set(sessionId, keep); else ST.delete(sessionId);
  }
  // The stream's container sits just above the "working" line of the chat it belongs to.
  function placeStream(box, sessionId) {
    if (!box._stream) box._stream = el('div', { class: 'stream' });
    const w = workLine();
    if (box._stream.parentNode !== box || box._stream.nextSibling !== w) box.insertBefore(box._stream, w.parentNode === box ? w : null);
    box._streamFor = sessionId;
    paintStream(box);
  }
  const paintTimers = new Map();
  function paintStreamSoon(sessionId) {
    if (paintTimers.has(sessionId)) return;
    paintTimers.set(sessionId, setTimeout(() => {
      paintTimers.delete(sessionId);
      const box = S.activity.view && S.activity.view.querySelector('.messages');
      const t = chatTarget();
      if (box && box._nodes && t && t.sessionId === sessionId) placeStream(box, sessionId);
    }, 60));
  }
  function paintStream(box) {
    const c = box._stream;
    const list = ST.get(box._streamFor) || [];
    const want = [];
    for (const m of list) for (const [i, b] of [...m.blocks].sort((x, y) => x[0] - y[0])) if (b.text.trim()) want.push({ k: `${m.id}|${i}`, b });
    const have = new Map([...c.children].map((n) => [n.dataset.k, n]));
    for (const [k, n] of have) if (!want.some((w) => w.k === k)) n.remove();
    for (const { k, b } of want) {
      let n = have.get(k);
      if (!n) {
        n = b.kind === 'thinking'
          ? el('details', { class: 'thinking tl live', 'data-k': k, open: !!S.chatExpand }, el('summary', { text: 'Thinking…' }), el('pre'))
          : el('div', { class: 'msg assistant tl live', 'data-k': k });
        c.append(n);
        if (box._ro) box._ro.observe(n);
      }
      if (n._len === b.text.length) continue;
      n._len = b.text.length;
      if (b.kind === 'thinking') n.querySelector('pre').textContent = b.text;
      else n.innerHTML = Markdown.render(b.text);
    }
    if (S.activity.stick && box._toBottom) box._toBottom();
  }
  // ─────────────────────────────────────────────────────────

  // ───── Activity log ────────────────────────────────────────────────────
  function logPasses(r) {
    if (S.logFilter && r.state !== S.logFilter) return false;
    if (S.logSelected && S.selected && r.key !== S.selected) return false;
    return S.sources.has(r.source);
  }
  function logRow(r) {
    const def = stateDef(r.state);
    return el('div', { class: 'log-row', style: `--accent:${def.color}`, onclick: () => select(r.key) },
      el('span', { class: 'time', text: fmtClock(r.ts) }),
      el('span', { class: `src src-c ${r.source}`, text: (SOURCES.find((x) => x.id === r.source) || { label: r.source }).label }),
      el('span', { text: r.title, title: r.title }),
      el('span', { class: 'ag', text: r.agent }),
      el('span', { class: 'st', text: def.label }),
      el('span', { class: 'dt', text: r.detail, title: r.detail }));
  }
  function addLog(s, a, ev) {
    const r = { ts: ev.ts, key: s.key, source: s.source, title: s.title || baseName(s.project) || 'Session', agent: badgeOf(a), state: ev.state, detail: ev.detail || '' };
    S.log.push(r);
    const limit = S.cfg.ui.logLimit || 400;
    if (S.log.length > limit) S.log.splice(0, S.log.length - limit);
    if (!logPasses(r)) return;
    const box = $('#log');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    box.append(logRow(r));
    while (box.children.length > limit) box.firstChild.remove();
    if (atBottom) box.scrollTop = box.scrollHeight;
  }
  function rebuildLog() {
    const box = $('#log');
    box.replaceChildren(...S.log.filter(logPasses).map(logRow));
    box.scrollTop = box.scrollHeight;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Chat composer ────────────────────────────────────────────────────
  // Permission modes as the menu shows them: id is what the SDK takes, short is the pill text.
  const MODES = [
    { id: 'default', label: 'Manual', short: 'Manual', icon: 'hand', desc: 'Claude asks for approval before each edit and command' },
    { id: 'acceptEdits', label: 'Edit automatically', short: 'Edit auto', icon: 'code', desc: 'Claude edits files without asking; commands still ask' },
    { id: 'plan', label: 'Plan', short: 'Plan', icon: 'plan', desc: 'Claude explores the code and presents a plan before editing' },
    { id: 'bypassPermissions', label: 'Auto', short: '⚡ Auto', icon: 'bolt', desc: 'Claude will approve actions that pass a safety check and pause for anything risky' },
  ];
  // Every new session starts in Auto; a mode picked in one chat stays in that chat.
  const NEW_CHAT_MODE = 'bypassPermissions';
  const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  // chats: chatId -> { chatId, sessionId, busy, mode } for chats this app runs; asks: reqId -> permission
  // request waiting on the user; lists: folder -> { models, commands }; newFor: folder of a session
  // being started; selectWhenSeen: session to select once the watcher reports it; pendingMode:
  // { key, mode } picked on a target that has no live chat yet, so the next render keeps it.
  const C = {
    runtime: null, runtimeAt: 0, lists: new Map(), chats: new Map(), asks: new Map(), drafts: new Map(), files: new Map(),
    newFor: null, newChat: null, newView: null, selectWhenSeen: null, slash: null, ui: null, pendingMode: null,
  };
  const pendingModeFor = (t) => (C.pendingMode && t && C.pendingMode.key === t.key ? C.pendingMode.mode : null);

  function chatTarget() {
    const s = S.selected && S.sessions.get(S.selected);
    if (s) return { key: s.key, sessionId: s.sessionId, cwd: s.project, s };
    if (C.newFor) return { key: `new|${C.newFor}`, sessionId: null, cwd: C.newFor };
    return null;
  }

  // How many prompts this app holds for a session, chat and bridged alike.
  function pendingFor(sessionId) { return SessionModel.pendingFor(C.asks, sessionId); }

  // The oldest prompt held for one agent of a session (p.agentId is set on subagent prompts).
  function heldFor(sessionId, agentId) { return SessionModel.heldFor(C.asks, sessionId, agentId); }

  function liveChat(t) {
    if (!t) return null;
    if (!t.sessionId) return (C.newChat && C.chats.get(C.newChat)) || null;
    for (const c of C.chats.values()) if (c.sessionId === t.sessionId) return c;
    return null;
  }

  function ensureSdkSource() {
    if (S.sources.has('sdk')) return;
    S.sources.add('sdk');
    store.set('sources', [...S.sources]);
    renderSources();
    dirty();
  }

  // The folder a new session starts in: the project filter, the selected session's folder, or one the
  // user picks. Null when the picker is cancelled.
  // Current-folder precedence: project filter → selected session → folder picker. C.newFor is not
  // consulted: this is what sets it (startNewIn).
  async function pickNewCwd() {
    const cur = curSession();
    const cwd = S.project || (cur && cur.project) || null;
    if (cwd) return cwd;
    const r = await window.stage.folders.pick(null);
    if (!r) return null;
    if (!r.ok) { showBanner(r.error); return null; }
    return r.path;
  }

  async function newSession() {
    const cwd = await pickNewCwd();
    if (cwd) startNewIn(cwd);
  }

  function startNewIn(cwd) {
    C.newFor = cwd;
    C.newChat = null;
    if (C.newView) C.newView._sent.replaceChildren(); // the previous new session's first message
    C.pendingMode = null; // a fresh session opens in NEW_CHAT_MODE
    if (S.project && normPath(S.project) !== normPath(cwd)) setProject(cwd);
    select(null);
    showChatTab(); // a file tab may be in front
    if (C.ui) C.ui.ta.focus();
  }

  // A different folder opens in its own window, on its New session screen; the same folder stays here.
  async function openNewIn(p) {
    if (normPath(p) === normPath(C.newFor)) { startNewIn(p); return; }
    const r = await window.stage.window.openFolder(p, { newSession: true });
    if (!r || !r.ok) showBanner((r && r.error) || 'That folder does not exist.');
  }

  // Folders that watched sessions ran in, most recently active first, without the one already shown.
  function recentFolders() { return SessionModel.recentFolders(S.sessions, C.newFor); }

  function chooseRecent(p) {
    openNewIn(p); // window:openFolder validates the folder
  }

  const RECENT_SHOWN = 5;
  const recentRow = (f, after) => el('button', {
    class: 'menu-item', title: f.path,
    onclick: () => { if (after) after(); chooseRecent(f.path); },
  }, el('span', { class: 'grow' }, el('span', { text: f.name }), el('span', { class: 'sub', text: f.path })),
  el('span', { class: 'tag', text: timeAgo(f.ts) }));

  // The quick list under the buttons: the newest few folders, and More… for the rest. Rebuilt in place
  // only when the folder order changes, so the hint and focus are untouched.
  function renderRecentList(box) {
    const list = recentFolders();
    const sig = list.map((f) => f.path).join('|');
    if (box._sig === sig) return;
    box._sig = sig;
    if (!list.length) { box.replaceChildren(); return; }
    box.replaceChildren(el('div', { class: 'small muted label', text: 'Recent folders' }),
      ...list.slice(0, RECENT_SHOWN).map((f) => recentRow(f)),
      ...(list.length > RECENT_SHOWN ? [el('button', { class: 'btn sm more', onclick: openRecentFolders }, `More (${list.length - RECENT_SHOWN})…`)] : []));
  }

  // Every recent folder in a modal; a row starts the new session there. Escape or a click outside closes.
  function openRecentFolders() {
    const close = () => ov.remove();
    const sheet = el('div', { class: 'sheet confirm recent-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Recent folders' },
      el('header', {}, el('b', { text: 'Recent folders' })),
      el('div', { class: 'list' }, ...recentFolders().map((f) => recentRow(f, close))),
      el('div', { class: 'row' }, el('button', { class: 'btn', onclick: close }, 'Close')));
    const ov = el('div', { class: 'overlay confirm', onclick: (e) => { if (e.target === ov) close(); } }, sheet);
    ov._cancel = close;
    document.body.append(ov);
    const first = sheet.querySelector('.menu-item');
    if (first) first.focus();
  }

  function newSessionView() {
    if (C.newView && C.newView._for === C.newFor) { renderRecentList(C.newView._recent); return C.newView; }
    const v = el('div', { class: 'welcome new-session' }, wordmark(), el('div', { class: 'hero' },
      clawdGif(),
      el('b', { text: 'New session' }),
      el('div', { class: 'path', text: C.newFor }),
      el('div', { class: 'row' },
        el('button', {
          class: 'btn sm',
          onclick: async () => {
            const r = await window.stage.folders.pick(C.newFor);
            if (r && r.ok) openNewIn(r.path); else if (r) showBanner(r.error);
          },
        }, 'Change folder…'),
        el('button', { class: 'btn sm', onclick: () => { C.newFor = null; renderPanel(); } }, 'Cancel')),
      el('div', { class: 'recent' }),
      el('div', { class: 'small muted hint', text: 'Type the first message below. / lists commands and skills.' })),
    el('div', { class: 'sent-first' }));
    v._for = C.newFor;
    v._hint = v.querySelector('.hint');
    v._sent = v.querySelector('.sent-first');
    v._recent = v.querySelector('.recent');
    renderRecentList(v._recent);
    C.newView = v;
    return v;
  }

  // How sending behaves for a target: 'app' — this app runs the chat, or the session is idle, so the
  // message goes through the SDK; 'vscode' — VS Code is busy in it, so the message is handed to VS Code;
  // 'locked' — a terminal is busy in it and nothing can reach that process.
  function composeMode(t) { return SessionModel.composeMode(sm(Date.now()), t, !!(t && t.s && liveChat(t))); }

  function composerUi() {
    if (C.ui) return C.ui;
    const u = {};
    u.asks = el('div', { class: 'asks' });
    u.other = el('button', { class: 'ask-elsewhere', hidden: true });
    u.work = el('div', { class: 'working', hidden: true },
      el('span', { class: 'spin', 'aria-hidden': 'true' }), el('span', { text: 'Claude is working…' }),
      el('span', { class: 'grow' }),
      el('button', { class: 'link', title: 'Stop (Esc)', onclick: () => stopChat() }, 'Stop'));
    u.note = el('div', { class: 'note', hidden: true });
    u.flash = el('div', { class: 'flash', hidden: true, role: 'alert' });
    u.menu = el('div', { class: 'slash-menu', hidden: true, role: 'listbox' });
    u.ta = el('textarea', { rows: 1, placeholder: 'Message Claude…', 'aria-label': 'Message Claude' });
    // Model, effort and mode live in three hidden <select>s — everything that reads or sets a choice goes
    // through select.value — and the two pills show them and open a menu that sets them.
    u.model = el('select', { hidden: true, 'aria-label': 'Model', title: 'Model' });
    u.effort = el('select', { hidden: true, 'aria-label': 'Effort', title: 'Effort' });
    u.mode = el('select', { hidden: true, 'aria-label': 'Permission mode', title: 'Permission mode' },
      MODES.map((m) => el('option', { value: m.id, text: m.label })));
    u.modelPill = el('button', { class: 'cpill model', title: 'Model and effort', 'aria-haspopup': 'true', onclick: (e) => { e.stopPropagation(); toggleMenu('model', openModelMenu); } }, 'Model');
    u.modePill = el('button', { class: 'cpill mode', title: 'Permission mode', 'aria-haspopup': 'true', onclick: (e) => { e.stopPropagation(); toggleMenu('mode', openModeMenu); } }, 'Ask');
    u.slash = el('button', {
      class: 'slash', title: 'Commands and skills', 'aria-label': 'Commands and skills',
      onclick: () => { u.ta.value = '/'; if (u.key) C.drafts.set(u.key, '/'); autosize(); u.ta.focus(); updateSlash(); updateComposer(); },
    }, '/');
    u.send = el('button', { class: 'send', onclick: () => onSendButton() });
    u.status = el('span', { class: 'cstatus', 'aria-live': 'polite' });
    u.runtime = el('span', { class: 'runtime' });
    u.files = el('div', { class: 'att-strip', hidden: true });
    u.picker = el('input', { type: 'file', multiple: true, hidden: true });
    u.attach = el('button', { class: 'plus', title: 'Attach files — or paste / drop them here', 'aria-label': 'Attach files', onclick: () => u.picker.click() }, '+');
    // "● 3 agents" sits in the bar left of the model pill and opens the Agents tab.
    u.agents = el('button', { class: 'agents-pill', title: 'Open the Agents window', onclick: () => openAgents() },
      el('span', { class: 'dot' }), el('span', { class: 'n', text: '0 agents' }));
    // The bar: + / [spinner while working] [⏱ last activity] [● agents] [model] … [mode] [send]
    u.busy = el('span', { class: 'spin busy', hidden: true, title: 'Claude is working — Esc stops it' });
    u.clock = el('span', { class: 'clock-pill', hidden: true },
      el('span', { class: 'ic-clock', 'aria-hidden': 'true', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>' }),
      el('span', { class: 'n' }));
    u.mic = el('span', { class: 'mic', 'aria-hidden': 'true', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6"/></svg>' });
    u.card = el('div', { class: 'card' }, u.menu, u.files, el('div', { class: 'ta-row' }, u.ta, u.mic),
      el('div', { class: 'bar' }, u.attach, u.slash, u.busy, u.clock, u.agents, u.modelPill, el('span', { class: 'grow' }), u.modePill, u.send),
      u.model, u.effort, u.mode, u.picker);
    u.root = el('div', { class: 'composer' }, u.asks, u.other, u.note, u.flash, u.card,
      el('div', { class: 'foot' }, u.status, u.runtime));

    u.ta.addEventListener('input', () => {
      autosize();
      if (u.key) C.drafts.set(u.key, u.ta.value);
      updateSlash();
      updateComposer();
    });
    u.ta.addEventListener('keydown', (e) => {
      if (C.slash) {
        const n = C.slash.hits.length;
        if (e.key === 'ArrowDown') { e.preventDefault(); C.slash.i = (C.slash.i + 1) % n; renderSlash(); return; }
        if (e.key === 'ArrowUp') { e.preventDefault(); C.slash.i = (C.slash.i - 1 + n) % n; renderSlash(); return; }
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickSlash(C.slash.i); return; }
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSlash(); return; }
      }
      if (e.key === 'Tab' && e.shiftKey && !C.slash) { e.preventDefault(); cycleMode(); return; }
      if (e.key === 'Escape' && liveChat(chatTarget()) && liveChat(chatTarget()).busy) { e.preventDefault(); e.stopPropagation(); stopChat(); return; }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendPrompt(); }
    });
    u.ta.addEventListener('blur', () => setTimeout(closeSlash, 150));
    // Files in: the 📎 picker, a paste that carries files (plain text pastes as usual), or a drop
    // anywhere on the chat panel.
    u.picker.addEventListener('change', () => { addFiles([...u.picker.files]); u.picker.value = ''; });
    u.ta.addEventListener('paste', (e) => {
      const files = [...((e.clipboardData && e.clipboardData.files) || [])];
      if (!files.length) return;
      e.preventDefault();
      addFiles(files);
    });
    const panel = $('#panelBody');
    const hasFiles = (e) => !!e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    panel.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; u.card.classList.add('dropping'); });
    panel.addEventListener('dragleave', (e) => { if (!panel.contains(e.relatedTarget)) u.card.classList.remove('dropping'); });
    panel.addEventListener('drop', (e) => {
      u.card.classList.remove('dropping');
      if (!hasFiles(e) || !e.dataTransfer.files.length) return;
      e.preventDefault();
      addFiles([...e.dataTransfer.files]);
    });
    u.model.addEventListener('change', () => { store.set('chatModel', u.model.value); fillEffort(); applyOptions(); });
    u.effort.addEventListener('change', () => { store.set('chatEffort', u.effort.value); applyOptions(); paintPills(); });
    // A pick on a target with no live chat yet is held in C.pendingMode, so the next render keeps it.
    const holdMode = () => {
      const t = chatTarget();
      if (!liveChat(t)) C.pendingMode = t ? { key: t.key, mode: u.mode.value } : null;
    };
    u.mode.addEventListener('change', () => {
      if (u.mode.value === 'bypassPermissions' && !store.get('bypassOk', false)) {
        // eslint-disable-next-line no-alert
        if (!window.confirm('Auto mode: Claude will edit files and run commands without asking you first.\n\nUse it?')) {
          const t = chatTarget();
          u.mode.value = (liveChat(t) || {}).mode || pendingModeFor(t) || 'default';
          if (u.mode.value === 'bypassPermissions') u.mode.value = 'default';
          holdMode();
          paintMode();
          return;
        }
        store.set('bypassOk', true);
      }
      holdMode();
      paintMode();
      applyOptions();
    });
    C.ui = u;
    return u;
  }

  const capital = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
  const EFFORT_LABEL = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
  const effortName = (l) => EFFORT_LABEL[l] || capital(l);
  // The pills mirror the hidden selects: "Fable 5.1 Extra high" (the effort in effect, muted), and the mode's short name.
  function paintPills() {
    const u = C.ui;
    if (!u) return;
    const opt = u.model.options[u.model.selectedIndex];
    const level = u.effort.disabled ? '' : u.effort.value || u.effortDefault || '';
    u.modelPill.replaceChildren(...[el('span', { class: 'nm', text: opt ? opt.text : 'Model' }), level ? el('span', { class: 'eff', text: effortName(level) }) : null].filter(Boolean));
    u.modelPill.title = [u.model.title, u.effort.disabled ? null : u.effort.title].filter(Boolean).join('\n');
    const mode = MODES.find((m) => m.id === u.mode.value) || MODES[0];
    setText(u.modePill, mode.short);
    for (const m of MODES) { toggle(u.modePill, `m-${m.id}`, mode.id === m.id); toggle(u.root, `m-${m.id}`, mode.id === m.id); }
    u.modePill.title = `${mode.label} — ${mode.desc}\nShift+Tab switches`;
  }
  function paintMode() { paintPills(); }

  // The agents pill: the selected session's agent count, green while any is working.
  function paintAgentsPill() {
    const u = C.ui;
    const s = curSession();
    const n = s ? s.agents.size : 0;
    setText(u.agents.querySelector('.n'), `${n} agent${n === 1 ? '' : 's'}`);
    const status = s ? sessionStatus(s, Date.now()) : 'idle';
    const dot = u.agents.querySelector('.dot');
    toggle(dot, 'on', status === 'live');
    toggle(dot, 'ask', status === 'ask');
    if (u.clock.hidden !== !s) u.clock.hidden = !s;
    if (s) { setText(u.clock.querySelector('.n'), ago(s.lastTs)); u.clock.title = `Last activity ${timeAgo(s.lastTs)}`; }
  }

  // Shift+Tab in the text box steps through the modes in menu order.
  const CYCLE = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
  function cycleMode() {
    const u = C.ui;
    const next = CYCLE[(CYCLE.indexOf(u.mode.value) + 1) % CYCLE.length];
    u.mode.value = next;
    u.mode.dispatchEvent(new Event('change'));
    setStatus(`Mode: ${(MODES.find((m) => m.id === next) || MODES[0]).label}`);
  }

  // A pill click toggles its menu: open when closed, closed when it is the one showing.
  function toggleMenu(key, open) {
    const showing = !!document.querySelector(`.menu.ctx.pop[data-for="${key}"]`);
    closeCtx();
    if (!showing) open();
  }
  // A menu that opens upward from a composer control. closeCtx() — Escape, an outside click, a pick — removes it.
  // width 'anchor': as wide as the anchor and flush on top of it (the model list over the composer card);
  // align 'right': the menu's right edge on the anchor's right edge (a pill at the right of the bar).
  function popoverAbove(anchor, kids, opts = {}) {
    closeCtx();
    const m = el('div', { class: `menu ctx pop${opts.cls ? ` ${opts.cls}` : ''}${opts.width === 'anchor' ? ' pop-flush' : ''}`, role: 'menu' }, ...kids);
    if (opts.key) m.dataset.for = opts.key;
    document.body.append(m);
    const r = anchor.getBoundingClientRect();
    if (opts.width === 'anchor') m.style.width = `${Math.round(r.width)}px`;
    const mr = m.getBoundingClientRect();
    const left = opts.width === 'anchor' ? r.left : opts.align === 'right' ? r.right - mr.width : r.left;
    m.style.left = `${Math.max(4, Math.min(left, window.innerWidth - mr.width - 4))}px`;
    m.style.top = `${Math.max(4, r.top - mr.height - (opts.width === 'anchor' ? 0 : 6))}px`;
    return m;
  }
  const ICONS = {
    hand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V6a1.5 1.5 0 0 1 3 0v6M11 11V4.5a1.5 1.5 0 0 1 3 0V11M14 11V6a1.5 1.5 0 0 1 3 0v6.5M17 12a1.5 1.5 0 0 1 3 0v3a6 6 0 0 1-6 6h-1.6a6 6 0 0 1-4.8-2.4l-3-4a1.5 1.5 0 0 1 2.4-1.8L8 15"/></svg>',
    code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m8 7-5 5 5 5M16 7l5 5-5 5M14 4l-4 16"/></svg>',
    plan: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 3h6v3H9zM9 11h6M9 15h4"/></svg>',
    bolt: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2 4 14h7l-1 8 9-12h-7z"/></svg>',
    warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 2.5 20h19zM12 9v5M12 17h.01"/></svg>',
  };
  function popHead(title, hint) {
    return el('div', { class: 'pop-head' }, el('span', { text: title }),
      hint ? el('span', { class: 'keys', html: '<kbd>⇧</kbd> + <kbd>tab</kbd> to switch' }) : null);
  }
  function popItem({ icon, title, sub, on, onclick }) {
    return el('button', { class: `pop-item${on ? ' on' : ''}`, role: 'menuitemradio', 'aria-checked': String(!!on), onclick },
      icon ? el('span', { class: 'pi-icon', html: ICONS[icon] || '' }) : null,
      el('span', { class: 'pi-text' }, el('span', { class: 'pi-title', text: title }), sub ? el('span', { class: 'pi-sub', text: sub }) : null),
      el('span', { class: 'pi-check', text: '✓' }));
  }
  const pick = (sel, value) => () => { closeCtx(); sel.value = value; sel.dispatchEvent(new Event('change')); };

  // "Effort (High)" with one dot per level the model supports; the effective level — chosen, else the
  // default fillEffort worked out — is the big dot. Picking a dot keeps the menu open.
  function effortRow() {
    const u = C.ui;
    const row = el('div', { class: 'pop-row effort' });
    const paint = () => {
      const levels = [...u.effort.options].map((o) => o.value).filter(Boolean);
      const cur = u.effort.value || u.effortDefault || '';
      row.replaceChildren(
        el('span', { text: 'Effort' }),
        el('span', { class: 'pi-sub', text: levels.length ? `(${cur ? effortName(cur) : 'Default'})` : 'No effort setting' }),
        el('span', { class: 'grow' }),
        el('span', { class: 'eff-dots' }, levels.map((l) => el('button', {
          class: `eff-dot${l === cur ? ' on' : ''}`, title: effortName(l), 'aria-label': `Effort ${effortName(l)}`,
          // The repaint detaches this dot before the click reaches the document, which would read it as an outside click.
          onclick: (e) => { e.stopPropagation(); u.effort.value = l; u.effort.dispatchEvent(new Event('change')); paint(); },
        }))));
      toggle(row, 'off', !levels.length);
    };
    paint();
    return row;
  }
  // Ultracode (dynamic multi-agent workflows) for chats this app runs: a session flag the SDK applies.
  function ultracodeRow() {
    const sw = el('button', { class: 'switch', role: 'switch', 'aria-label': 'Ultracode' });
    const paint = () => sw.setAttribute('aria-checked', String(!!store.get('chatUltracode', false)));
    sw.addEventListener('click', (e) => { e.stopPropagation(); store.set('chatUltracode', !store.get('chatUltracode', false)); paint(); applyOptions(); });
    paint();
    return el('div', { class: 'pop-row' }, el('span', { text: 'Ultracode' }), el('span', { class: 'grow' }), sw);
  }
  const popFoot = () => el('div', { class: 'pop-foot' }, effortRow(), ultracodeRow());

  function openModelMenu() {
    const u = C.ui;
    const t = listsTarget();
    const L = listsFor(t);
    const def = modelLabel(L, defaultModelId(L, liveChat(t)));
    const rows = L.loading
      ? [el('div', { class: 'pop-item muted' }, el('span', { class: 'pi-text' }, el('span', { class: 'pi-title', text: 'Loading models…' })))]
      : [popItem({ title: 'Default (recommended)', sub: def || 'The CLI default', on: u.model.value === '', onclick: pick(u.model, '') }),
        ...L.models.filter((m) => m.value !== 'default').map((m) => popItem({
          title: m.displayName || m.value, sub: m.description || '', on: u.model.value === m.value, onclick: pick(u.model, m.value),
        }))];
    popoverAbove(u.card, [popHead('Select a model'), el('div', { class: 'pop-list no-icon' }, rows), popFoot()], { width: 'anchor', cls: 'models', key: 'model' });
  }
  function openModeMenu() {
    const u = C.ui;
    popoverAbove(u.modePill, [popHead('Modes', true),
      el('div', { class: 'pop-list' }, MODES.map((m) => popItem({ icon: m.icon, title: m.label, sub: m.desc, on: u.mode.value === m.id, onclick: pick(u.mode, m.id) }))),
      popFoot()], { align: 'right', key: 'mode' });
  }

  function autosize() {
    const ta = C.ui.ta;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(ta.scrollHeight, 220)}px`;
  }

  // Errors go to a dismissible banner above the text box; everything else is a quiet line underneath.
  function setStatus(text, err) {
    const u = C.ui;
    if (!u) return;
    if (err) {
      u.flash.replaceChildren(el('span', { text }), el('button', { class: 'link', 'aria-label': 'Dismiss', onclick: () => { u.flash.hidden = true; } }, '✕'));
      u.flash.hidden = false;
      setText(u.status, '');
      return;
    }
    u.flash.hidden = true;
    setText(u.status, text || '');
    u.status.title = text || '';
  }

  // The composer is always there. With nothing selected it starts a session on send (sendPrompt), and
  // until then its draft and files are kept under the 'none' key.
  function renderComposer() {
    const slot = $('#composerSlot');
    const t = chatTarget();
    const u = composerUi();
    if (slot.firstChild !== u.root) slot.replaceChildren(u.root);
    const key = t ? t.key : 'none';
    if (u.key !== key) {
      u.key = key;
      u.ta.value = C.drafts.get(key) || '';
      renderFiles();
      autosize();
      closeSlash();
      setStatus('');
      requestAnimationFrame(() => u.ta.focus());
    }
    ensureRuntime();
    // With nothing selected the pickers show the project filter's folder, so the model pill still reads right.
    const lt = listsTarget();
    if (lt) ensureLists(lt.cwd);
    fillPickers(lt);
    renderAsks(t);
    updateComposer();
  }

  // Cheap per-tick part: send mode, busy bar and the send button. Called from render() as well.
  function updateComposer() {
    const u = C.ui;
    const t = chatTarget();
    if (!u || !u.root.isConnected) return;
    const c = liveChat(t);
    const busy = !!(c && c.busy);
    const noCwd = !!(t && !t.cwd);
    const mode = !t ? 'app' : noCwd ? 'locked' : composeMode(t);
    const empty = !u.ta.value.trim() && !(C.files.get(u.key) || []).length;
    // A held prompt (bridged from the host) is what the session is waiting on, not the user's message.
    const held = !!(t && !noCwd && mode !== 'app' && pendingFor(t.sessionId));
    u.work.hidden = !busy;
    u.note.hidden = mode === 'app';
    toggle(u.note, 'warn', mode === 'locked' && !held);
    if (held) setText(u.note, 'Claude is waiting for your answer above.');
    else if (mode === 'vscode') setText(u.note, 'VS Code is working in this session — sending opens it there with your message.');
    else if (noCwd) setText(u.note, 'This session has no folder, so it can’t be continued here.');
    else if (mode === 'locked') setText(u.note, `${t.s.source === 'cli' ? 'A terminal' : 'Another app'} is working in this session — reply here once it's idle.`);
    u.ta.placeholder = mode === 'vscode' ? 'Message for VS Code…' : 'Ctrl+L to focus or unfocus Claude';
    if (u.busy.hidden !== !busy) u.busy.hidden = !busy;
    let icon = '↑';
    let label = 'Send (Enter)';
    if (busy && empty) { icon = '■'; label = 'Stop (Esc)'; }
    else if (busy) label = 'Queue — runs after the current turn (Enter)';
    else if (mode === 'vscode') label = 'Send to VS Code (Enter)';
    setText(u.send, icon);
    u.send.title = label;
    u.send.setAttribute('aria-label', label);
    toggle(u.send, 'stop', busy && empty);
    u.send.disabled = mode === 'locked' || (!busy && empty) || !!u.sending;
    toggle(u.root, 'busy', busy);
    paintMode();
    paintAgentsPill();
    if (t && !t.sessionId && C.newView && C.newView._hint) {
      setText(C.newView._hint, C.newChat
        ? 'Claude is working on your first message — the session opens here once its transcript appears.'
        : 'Type the first message below. / lists commands and skills.');
    }
  }

  // ── Attachments: chips above the text box, kept per session like drafts. A file on disk is used
  // where it is; clipboard data with no file (a screenshot) is saved by the main process first.
  const MAX_FILES = 20;
  const fmtBytes = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n || 0} B`);
  const attIcon = (t) => (/^image\//.test(t) ? '🖼' : /^video\//.test(t) ? '🎞' : t === 'application/pdf' ? '📄' : /^audio\//.test(t) ? '🎵' : '📎');
  const typeFromName = (p) => {
    const ext = String(p).split('.').pop().toLowerCase();
    return /^(png|jpe?g|gif|webp|bmp|svg)$/.test(ext) ? 'image/x' : /^(mp4|mov|webm|mkv|avi)$/.test(ext) ? 'video/x' : ext === 'pdf' ? 'application/pdf' : /^(mp3|wav|m4a)$/.test(ext) ? 'audio/x' : '';
  };

  async function addFiles(files) {
    const u = C.ui;
    if (!u || !u.key || !files.length) return;
    const list = C.files.get(u.key) || [];
    C.files.set(u.key, list);
    for (const f of files) {
      if (list.length >= MAX_FILES) { setStatus(`Up to ${MAX_FILES} files per message.`, true); break; }
      const onDisk = window.stage.attach.pathOf(f);
      const item = onDisk
        ? await window.stage.attach.info(onDisk)
        : await window.stage.attach.save({ name: f.name, type: f.type, bytes: new Uint8Array(await f.arrayBuffer()) });
      if (!item || !item.ok) { setStatus((item && item.error) || `Could not attach ${f.name || 'that item'}.`, true); continue; }
      if (f.type) item.type = f.type;
      if (list.some((a) => a.path === item.path)) continue;
      item.thumb = /^image\//.test(item.type) ? URL.createObjectURL(f) : null;
      list.push(item);
    }
    renderFiles();
    updateComposer();
    u.ta.focus();
  }

  function renderFiles() {
    const u = C.ui;
    if (!u) return;
    const list = (u.key && C.files.get(u.key)) || [];
    u.files.hidden = !list.length;
    u.files.replaceChildren(...list.map((a, i) => el('div', { class: 'att', title: a.path },
      a.thumb ? el('img', { src: a.thumb, alt: '' }) : el('span', { class: 'att-ic', 'aria-hidden': 'true', text: attIcon(a.type) }),
      el('span', { class: 'att-nm', text: a.name }),
      el('span', { class: 'att-sz', text: fmtBytes(a.size) }),
      el('button', {
        class: 'att-x', 'aria-label': `Remove ${a.name}`, title: 'Remove',
        onclick: () => { if (a.thumb) URL.revokeObjectURL(a.thumb); list.splice(i, 1); renderFiles(); updateComposer(); },
      }, '✕'))));
  }

  // A sent message ends with "Attached files:" and one "- path (type, size)" line per file (see
  // messageContent in main/claude.js); the bubble shows those as chips that open the file's folder.
  function userBubble(text) {
    const m = /\n\nAttached files:\n((?:- .+(?:\n|$))+)$/.exec(text);
    if (!m) return el('div', { class: 'msg user', text });
    const files = m[1].trim().split('\n').map((l) => {
      const x = /^- (.+?)(?: \(([^,)]*)(?:, ([^)]*))?\))?$/.exec(l.trim()) || [];
      const p = x[1] || l.slice(2);
      return { path: p, name: p.split(/[\\/]/).pop(), type: x[2] || typeFromName(p), size: x[3] || '' };
    });
    const body = text.slice(0, m.index);
    return el('div', { class: 'msg user' },
      el('div', { class: 'att-row' }, files.map((f) => el('button', {
        class: 'att sent', title: `${f.path}\nClick to show it in its folder`,
        onclick: () => window.stage.attach.open(f.path).then((r) => { if (!r.ok) showBanner(r.error); }),
      }, el('span', { class: 'att-ic', 'aria-hidden': 'true', text: attIcon(f.type) }), el('span', { class: 'att-nm', text: f.name }),
      f.size ? el('span', { class: 'att-sz', text: f.size }) : null))),
      body && body !== 'See the attached files.' ? el('div', { text: body }) : null);
  }

  function onSendButton() {
    const c = liveChat(chatTarget());
    if (c && c.busy && !C.ui.ta.value.trim()) stopChat(); else sendPrompt();
  }

  function ensureRuntime() {
    if (Date.now() - C.runtimeAt < 60000) { renderRuntime(); return; }
    C.runtimeAt = Date.now();
    window.stage.chat.runtime().then((r) => { C.runtime = r; renderRuntime(); });
  }

  function renderRuntime() {
    const u = C.ui;
    const r = C.runtime;
    if (!u || !r) return;
    setText(u.runtime, r.ok ? `Claude ${r.version || ''} · ${r.from}` : r.error);
    u.runtime.title = r.ok ? r.path : '';
    toggle(u.runtime, 'err', !r.ok);
    if (U.status && U.status.available) {
      u.runtime.append(' ', el('button', { class: 'link upd', title: `Upgrade to ${U.status.latest}`, onclick: () => openUpdates() }, `⬆ ${U.status.latest}`));
    }
  }

  // ───── Updates: Claude extension and VS Code ────────────────────────────────────────────────────
  // Two watchers in the main process. main/updates.js compares the Marketplace's newest Claude extension
  // with the newest installed one and upgrades through VS Code's CLI. main/vscode.js asks VS Code's update
  // service about VS Code itself, downloads and installs a new one beside the running copy (by itself when
  // Settings allow it) and restarts VS Code only when asked. Either lights the dot in the activity bar;
  // both show as cards in the Updates pop-up.
  const U = { status: null, log: null };
  const V = { status: null, card: null };
  const AU = { status: null, card: null }; // this app itself (main/selfupdate.js)
  const KIND_LABEL = { user: 'user setup', system: 'system setup', archive: 'zip' };

  function renderUpdateBadge() {
    const u = U.status || {};
    const v = V.status || {};
    const a = AU.status || {};
    const b = $('#btnUpdate');
    const lines = [
      a.ready ? `Claude Dev Tool ${a.ready} downloaded · restart to install` : null,
      u.available ? `Claude ${u.latest} available · installed ${u.installed}` : null,
      v.staged ? `VS Code ${v.staged.version || 'update'} downloaded · restart VS Code to finish`
        : v.available ? `VS Code ${v.latest.version} available · installed ${v.version}` : null,
    ].filter(Boolean);
    const show = lines.length > 0;
    if (b.hidden !== !show) b.hidden = !show;
    if (show) {
      b.title = `${lines.join('\n')}\nClick to open Updates`;
      b.setAttribute('aria-label', lines.join('. '));
    }
  }

  function onUpdateStatus(s) {
    U.status = s;
    renderUpdateBadge();
    const info = $('#updateInfo');
    if (info && s) {
      setText(info, s.available ? `${s.latest} available · installed ${s.installed}`
        : s.error && !s.latest ? `Couldn't check: ${s.error}`
          : s.installed ? `Up to date · ${s.installed}` : 'The Claude extension is not installed in VS Code');
    }
    renderRuntime();
  }

  function onUpdateProgress(text) {
    if (!U.log) return;
    U.log.append(String(text));
    U.log.scrollTop = U.log.scrollHeight;
  }

  function onUpdateInstalled({ to }) {
    showBanner(`Claude updated to ${to} — new chats use it.`);
    setTimeout(() => { if ($('#banner').textContent.startsWith('Claude updated')) showBanner(''); }, 8000);
    C.runtimeAt = 0;
    ensureRuntime();
  }

  function vsInfoText(s) {
    if (!s || !s.found) return 'VS Code was not found';
    if (s.phase === 'downloading') return s.pct == null ? 'Downloading…' : `Downloading ${s.pct}%`;
    if (s.phase === 'installing') return s.pct == null ? 'Installing…' : `Installing ${s.pct}%`;
    if (s.phase === 'restarting') return 'Restarting VS Code…';
    if (s.staged) return `${s.staged.version || 'Update'} downloaded · restart VS Code to finish`;
    if (s.available) return `${s.latest.version} available · installed ${s.version}`;
    if (s.error && !s.latest) return `Couldn't check: ${s.error}`;
    return s.version ? `Up to date · ${s.version}` : 'VS Code was found but its version could not be read';
  }

  function onVsStatus(s) {
    V.status = s;
    renderUpdateBadge();
    const info = $('#vscodeInfo');
    if (info) setText(info, vsInfoText(s));
    if (V.card && V.card.isConnected) renderVsCard(V.card, s);
    const menu = $('#settingsMenu');
    if (menu && !menu.hidden && S.info) renderSettings();
  }

  function onVsProgress({ phase, pct }) {
    if (!V.status) return;
    V.status = { ...V.status, phase, pct };
    const info = $('#vscodeInfo');
    if (info) setText(info, vsInfoText(V.status));
    if (V.card && V.card.isConnected) renderVsCard(V.card, V.status);
  }

  function onVsInstalled({ to }) {
    showBanner(`VS Code updated to ${to}.`);
    setTimeout(() => { if ($('#banner').textContent.startsWith('VS Code updated')) showBanner(''); }, 8000);
  }

  function appInfoText(s) {
    if (!s) return '';
    if (!s.enabled) return `${s.current} · updates only in the installed app`;
    if (s.state === 'checking') return 'Checking…';
    if (s.state === 'downloading') return `Downloading ${s.latest || ''} ${s.percent == null ? '' : `${s.percent}%`}`.replace(/\s+/g, ' ').trim();
    if (s.ready) return `${s.ready} ready · restart to install`;
    if (s.error) return `Couldn't check: ${s.error}`;
    return `Up to date · ${s.current}`;
  }

  function onAppUpdateStatus(s) {
    const wasReady = AU.status && AU.status.ready;
    AU.status = s;
    renderUpdateBadge();
    const info = $('#appUpdateInfo');
    if (info) setText(info, appInfoText(s));
    if (AU.card && AU.card.isConnected) renderAppCard(AU.card, s);
    if (s && s.ready && s.ready !== wasReady) showBanner(`Claude Dev Tool ${s.ready} is ready. Open Updates (the dot in the activity bar) to restart, or it installs when you quit.`);
  }

  // The Claude Dev Tool card of the Updates pop-up.
  function renderAppCard(card, s) {
    const kids = [el('h4', { text: 'Claude Dev Tool' })];
    if (!s || !s.enabled) {
      kids.push(el('p', { class: 'upd-q', text: `Version ${s ? s.current : '?'}.` }),
        el('div', { class: 'muted small', text: 'Updates install only in the installed app, not in a dev run or the portable exe.' }));
    } else if (s.ready) {
      const go = el('button', { class: 'btn primary', onclick: async () => {
        go.disabled = true;
        const r = await window.stage.appUpdate.restart();
        if (!r.ok) { go.disabled = false; card.append(el('div', { class: 'pop-err', text: r.error })); }
      } }, 'Restart to update');
      kids.push(el('p', { class: 'upd-q', text: `Version ${s.ready} is downloaded (running ${s.current}).` }),
        el('ul', { class: 'upd-notes' },
          el('li', { text: 'Restart closes the app, installs silently, and opens the new version.' }),
          el('li', { text: 'Chats and terminals running in this app end when it closes.' }),
          el('li', { text: 'Later: it installs the next time you quit.' })),
        el('div', { class: 'upd-acts' }, go, el('button', { class: 'btn', onclick: closePopup }, 'Later')));
    } else if (s.state === 'downloading') {
      kids.push(el('p', { class: 'upd-q', text: `Downloading version ${s.latest || ''}…` }),
        el('div', { class: 'ubar' }, el('div', { class: 'track' }, el('i', { style: `width:${s.percent || 0}%` }))),
        el('div', { class: 'muted small', text: `${s.percent || 0}%` }));
    } else if (s.error) {
      kids.push(el('p', { class: 'upd-q', text: `Version ${s.current}` }), el('div', { class: 'pop-err', text: `Couldn't check for updates: ${s.error}` }));
    } else {
      kids.push(el('p', { class: 'upd-q', text: s.state === 'checking' ? 'Checking for updates…' : `Version ${s.current} is up to date.` }));
    }
    card.replaceChildren(...kids);
  }

  // The VS Code card of the Updates pop-up, rebuilt from the latest status on every change.
  function renderVsCard(card, s) {
    const kids = [el('h4', { text: 'VS Code' })];
    const act = (label, fn) => el('button', { class: 'btn primary', onclick: () => runVs(card, fn) }, label);
    const page = () => el('button', { class: 'btn', onclick: () => window.open(s.downloadPage) }, 'Open download page');
    const notes = (...items) => el('ul', { class: 'upd-notes' }, ...items.map((t) => el('li', { text: t })));
    const latest = s && s.latest ? s.latest.version : '';
    if (!s || !s.found) {
      kids.push(el('p', { class: 'upd-q', text: 'VS Code was not found on this computer.' }));
    } else if (s.phase !== 'idle') {
      if (s.phase === 'restarting') {
        kids.push(el('p', { class: 'upd-q', text: 'Restarting VS Code…' }),
          el('div', { class: 'muted small', text: 'Closing VS Code and waiting for the setup to switch versions.' }));
      } else {
        kids.push(el('p', { class: 'upd-q', text: `${s.phase === 'downloading' ? 'Downloading' : 'Installing'} VS Code ${latest}…` }),
          el('div', { class: 'ubar' }, el('div', { class: 'track' }, el('i', { style: `width:${s.pct || 0}%` }))),
          el('div', { class: 'muted small', text: s.pct == null ? (s.phase === 'installing' ? 'The setup is running.' : 'Starting the download.') : `${s.pct}%` }));
      }
    } else if (s.staged) {
      kids.push(el('p', { class: 'upd-q', text: `VS Code ${s.staged.version || ''} is installed beside ${s.version}. Restart VS Code to switch to it.`.replace(/\s+/g, ' ') }),
        notes('Open windows and unsaved work come back (hot exit).', 'If VS Code asks about unsaved files, finish there and try again.'),
        el('div', { class: 'upd-acts' }, act(s.running ? 'Restart VS Code to finish' : 'Finish update', () => window.stage.vscode.restart())));
    } else if (s.available && s.kind === 'user') {
      kids.push(el('p', { class: 'upd-q', text: `Update VS Code from ${s.version} to ${latest}?` }),
        notes('Downloads about 240 MB into VS Code’s own update cache.',
          'VS Code keeps running; the new version installs beside it and takes over when you restart VS Code.',
          'If VS Code is not running, the switch happens right away.'),
        s.latest.published ? el('div', { class: 'muted small', text: `Published ${new Date(s.latest.published).toLocaleString()}` }) : null,
        el('div', { class: 'upd-acts' }, act('Update VS Code', () => window.stage.vscode.update()), el('button', { class: 'btn', onclick: closePopup }, 'Later')));
    } else if (s.available && s.kind === 'system') {
      kids.push(el('p', { class: 'upd-q', text: `VS Code ${latest} is available (installed ${s.version}, system-wide setup).` }));
      if (s.running) {
        kids.push(el('div', { class: 'pop-note', text: 'A system-wide install cannot update while VS Code is running. Close VS Code, then click Update VS Code; Windows asks for permission.' }),
          el('div', { class: 'upd-acts' }, page()));
      } else {
        kids.push(notes('Windows asks for permission (administrator rights) before the setup runs.'),
          el('div', { class: 'upd-acts' }, act('Update VS Code', () => window.stage.vscode.update()), page()));
      }
    } else if (s.available) {
      kids.push(el('p', { class: 'upd-q', text: `VS Code ${latest} is available (installed ${s.version}).` }),
        el('div', { class: 'pop-note', text: 'This VS Code was installed from a zip, so there is no setup to run. Download the new version and unpack it over the old one.' }),
        el('div', { class: 'upd-acts' }, page()));
    } else if (s.error && !s.latest) {
      kids.push(el('p', { class: 'upd-q', text: `VS Code ${s.version || ''}`.trim() }), el('div', { class: 'pop-err', text: `Couldn't check for updates: ${s.error}` }));
    } else {
      kids.push(el('p', { class: 'upd-q', text: `VS Code ${s.version} is up to date.` }));
    }
    if (s && s.failure && s.phase === 'idle') kids.push(el('div', { class: 'pop-err', text: s.failure }));
    card.replaceChildren(...kids.filter(Boolean));
  }

  async function runVs(card, fn) {
    for (const b of card.querySelectorAll('button')) b.disabled = true;
    const r = await fn();
    const s = await window.stage.vscode.status();
    onVsStatus(s);
    if (!r.ok && r.error && r.error !== s.failure && V.card && V.card.isConnected) V.card.append(el('div', { class: 'pop-err', text: r.error }));
  }

  function openUpdates() {
    closePopup();
    AU.card = el('section', { class: 'upd-card' });
    renderAppCard(AU.card, AU.status);
    V.card = el('section', { class: 'upd-card' });
    renderVsCard(V.card, V.status);
    const ext = el('section', { class: 'upd-card' }, el('h4', { text: 'Claude extension' }), extCardBody());
    const sheet = el('div', { class: 'sheet pop upd', role: 'dialog', 'aria-label': 'Updates' },
      el('header', {}, el('b', { text: 'Updates' }), el('span', { class: 'grow' }), el('button', { class: 'btn sm', onclick: closePopup }, 'Close')),
      el('div', { class: 'pop-body upd-cards' }, AU.card, ext, V.card));
    const ov = el('div', { class: 'overlay popup', onclick: (e) => { if (e.target === ov && !U.log) closePopup(); } }, sheet);
    document.body.append(ov);
    const first = sheet.querySelector('.btn.primary:not([disabled])');
    if (first) first.focus();
  }

  // The Claude extension card: the upgrade question with a live log of VS Code's CLI, or the state.
  function extCardBody() {
    const s = U.status || {};
    const body = el('div', { class: 'pop-body' });
    if (!s.available) {
      body.append(el('p', { class: 'upd-q', text: s.installed ? `Claude extension ${s.installed} is up to date.` : 'The Claude extension is not installed in VS Code.' }));
      if (s.error && !s.latest) body.append(el('div', { class: 'pop-err', text: `Couldn't check: ${s.error}` }));
      return body;
    }
    const log = el('pre', { class: 'upd-log', hidden: true });
    const go = el('button', { class: 'btn primary', disabled: !s.canUpgrade, onclick: () => run() }, 'Upgrade');
    const later = el('button', { class: 'btn', onclick: closePopup }, 'Later');
    const run = async () => {
      go.disabled = true;
      later.disabled = true;
      setText(go, 'Upgrading…');
      go.prepend(el('span', { class: 'spin' }), ' ');
      log.hidden = false;
      log.textContent = '';
      U.log = log;
      const r = await window.stage.update.run();
      U.log = null;
      later.disabled = false;
      setText(later, 'Close');
      for (const n of body.querySelectorAll('.upd-ok, .pop-err')) n.remove();
      if (r.ok) {
        go.hidden = true;
        body.prepend(el('div', { class: 'upd-ok', text: `✓ Updated to ${r.to}${r.from && r.from !== r.to ? ` (was ${r.from})` : ''}` }));
        C.runtimeAt = 0;
        ensureRuntime();
        onUpdateStatus(await window.stage.update.status());
      } else {
        go.disabled = false;
        setText(go, 'Try again');
        body.prepend(el('div', { class: 'pop-err', text: r.error }));
      }
    };
    body.append(...[
      el('p', { class: 'upd-q', text: `Upgrade the Claude VS Code extension from ${s.installed || '?'} to ${s.latest || '?'}?` }),
      el('ul', { class: 'upd-notes' },
        el('li', { text: 'New chats in this app use the new version straight away.' }),
        el('li', { text: 'Chats already running keep their version until they end.' }),
        el('li', { text: 'Open VS Code windows pick it up after “Developer: Reload Window”.' })),
      s.published ? el('div', { class: 'muted small', text: `Published ${new Date(s.published).toLocaleString()}` }) : null,
      s.canUpgrade ? null : el('div', { class: 'pop-err', text: 'The VS Code command line (code) was not found. In VS Code run “Shell Command: Install \'code\' command in PATH”, then try again.' }),
      log,
      el('div', { class: 'upd-acts' }, go, later),
    ].filter(Boolean));
    return body;
  }
  // ─────────────────────────────────────────────────────────

  function ensureLists(cwd) {
    const k = normPath(cwd);
    const have = C.lists.get(k);
    if (have && !(have.error && Date.now() - have.at > 30000)) return;
    C.lists.set(k, { loading: true, models: [], commands: [], at: Date.now() });
    window.stage.chat.lists(cwd).then((r) => {
      C.lists.set(k, { models: r.models || [], commands: r.commands || [], defaults: r.defaults || {}, error: r.ok ? null : r.error, at: Date.now() });
      if (!r.ok) setStatus(`Could not load models and commands: ${r.error}`, true);
      const t = listsTarget();
      if (t && normPath(t.cwd) === k) fillPickers(t);
    });
  }

  const listsFor = (t) => (t && C.lists.get(normPath(t.cwd))) || { models: [], commands: [] };
  // A chat's or a folder's command list changed (new skill, plugin, MCP prompt, Claude update): main/claude.js.
  function onCommandsEvent(ev) {
    const cwd = ev.cwd || (C.chats.get(ev.chatId) || {}).cwd;
    if (!cwd || !Array.isArray(ev.commands)) return;
    const k = normPath(cwd);
    const have = C.lists.get(k) || { models: [], defaults: {} };
    C.lists.set(k, { ...have, loading: false, commands: ev.commands, error: null, at: Date.now() });
    if (C.slash) updateSlash();
  }
  // "Reload commands" in the / menu: Claude re-reads skills and plugins; the menu shows the new list.
  async function reloadCommands() {
    const t = listsTarget();
    if (!t || !t.cwd) return;
    setStatus('Reloading commands and skills…');
    const r = await window.stage.chat.reloadCommands(t.cwd);
    const k = normPath(t.cwd);
    if (r && r.ok) {
      C.lists.set(k, { models: r.models || [], commands: r.commands || [], defaults: r.defaults || {}, error: null, at: Date.now() });
      setStatus(`${(r.commands || []).length} commands and skills loaded.`);
      fillPickers(t);
    } else setStatus(`Could not reload commands: ${(r && r.error) || 'unknown error'}`, true);
  }
  // The folder whose models and commands the pickers show: the chat target's, else the project filter's,
  // else the newest session's, else the home folder — so the model list is there before anything is selected.
  function listsTarget() {
    const t = chatTarget();
    if (t && t.cwd) return t;
    const first = visibleSessions(Date.now()).find((x) => x.s.project);
    const cwd = S.project || (first && first.s.project) || (S.info && S.info.home) || null;
    return cwd ? { cwd } : null;
  }

  // What "Default" stands for, so the chip can name it: the model a running chat reported, else the
  // settings model (user → project → local), else the CLI's own default row.
  function defaultModelId(L, c) {
    if (c && c.initModel && !c.model) return c.initModel;
    if (L.defaults && L.defaults.model) return L.defaults.model;
    const row = L.models.find((m) => m.value === 'default');
    return row ? row.resolvedModel || null : null;
  }

  // An alias or id ('opus[1m]', 'claude-opus-5-5') → its row in the models list.
  function modelRow(L, id) {
    if (!id) return null;
    const base = String(id).replace(/\[1m\]$/i, '');
    return L.models.find((m) => m.value === base) || L.models.find((m) => m.resolvedModel === base) || null;
  }

  function modelLabel(L, id) {
    if (!id) return null;
    const row = modelRow(L, id);
    let name = !row ? prettyModel(id)
      : row.value === 'default' ? (row.description || '').split('·')[0].trim() || row.displayName
        : row.displayName;
    if (/\[1m\]$/i.test(id) && !/1M/.test(name)) name += ' (1M)';
    return name;
  }

  function fillPickers(t) {
    const u = C.ui;
    const L = listsFor(t);
    const c = liveChat(t);
    const sig = `${L.loading ? 'L' : ''}|${L.models.map((m) => m.value).join('|')}`;
    if (u.modelSig !== sig) {
      u.modelSig = sig;
      const rows = L.models.filter((m) => m.value !== 'default');
      u.model.replaceChildren(el('option', { value: '' }),
        ...rows.map((m) => el('option', { value: m.value, text: m.displayName || m.value, title: m.description || '' })));
    }
    const def = modelLabel(L, defaultModelId(L, c));
    setText(u.model.options[0], L.loading ? 'Loading models…' : def ? `Default · ${def}` : 'Default model');
    const want = (c && c.model) || store.get('chatModel', '');
    u.model.value = [...u.model.options].some((o) => o.value === want) ? want : '';
    u.model.title = u.model.value ? 'Model' : `Model — default is ${def || 'the CLI default'}`;
    const mode = (c && c.mode) || pendingModeFor(chatTarget()) || NEW_CHAT_MODE;
    u.mode.value = MODES.some((m) => m.id === mode) ? mode : 'default';
    fillEffort();
  }

  // Effort levels of the chosen model, and what "Default" means for it: the settings' per-model
  // effort (modelSettings.<id>.effortLevel), else the settings' effortLevel, else the model's own default.
  function fillEffort() {
    const u = C.ui;
    const t = listsTarget();
    const L = listsFor(t);
    const id = u.model.value || defaultModelId(L, liveChat(t));
    const m = modelRow(L, id) || L.models.find((x) => x.value === 'default');
    const levels = m && m.supportsEffort === false ? [] : (m && m.supportedEffortLevels) || EFFORTS;
    const d = L.defaults || {};
    const resolved = (m && m.resolvedModel) || String(id || '').replace(/\[1m\]$/i, '');
    const per = d.modelSettings && d.modelSettings[resolved] && d.modelSettings[resolved].effortLevel;
    const eff = [per, d.effortLevel].find((x) => x && levels.includes(x));
    u.effortDefault = eff || '';
    const sig = levels.join('|');
    if (u.effortSig !== sig) {
      u.effortSig = sig;
      u.effort.replaceChildren(el('option', { value: '' }), ...levels.map((l) => el('option', { value: l, text: effortName(l) })));
    }
    setText(u.effort.options[0], levels.length ? `Default · ${eff || 'model default'}` : 'No effort setting');
    const want = store.get('chatEffort', '');
    u.effort.value = levels.includes(want) ? want : '';
    u.effort.disabled = !levels.length;
    u.effort.title = levels.length ? `Effort — default for ${modelLabel(L, id) || 'this model'} is ${eff || 'the model default'}` : 'This model has no effort levels';
    paintPills();
  }

  const chatOpts = () => ({ model: C.ui.model.value || null, effort: C.ui.effort.value || null, mode: C.ui.mode.value, ultracode: !!store.get('chatUltracode', false) });

  function applyOptions() {
    const c = liveChat(chatTarget());
    if (!c) return;
    const o = chatOpts();
    c.model = o.model;
    c.mode = o.mode;
    window.stage.chat.options({ chatId: c.chatId, ...o });
  }

  async function sendPrompt() {
    const u = C.ui;
    let t = chatTarget();
    if (!t) {
      // Nothing selected: choose the folder, then move the draft into the new session's composer.
      const draft = u.ta.value;
      const att = C.files.get(u.key) || [];
      if ((!draft.trim() && !att.length) || u.sending) return;
      u.sending = true;
      updateComposer();
      const cwd = await pickNewCwd();
      u.sending = false;
      if (!cwd) { updateComposer(); return; }
      const key = `new|${cwd}`;
      C.drafts.set(key, draft);
      if (att.length) C.files.set(key, att);
      C.drafts.delete(u.key);
      C.files.delete(u.key);
      startNewIn(cwd);
      t = chatTarget();
      if (!t) return;
    }
    const text = u.ta.value.trim();
    const files = C.files.get(t.key) || [];
    if ((!text && !files.length) || u.sending) return;
    if (!t.cwd) { setStatus('This session has no folder, so it can’t be continued here.', true); return; }
    closeSlash();
    // /usage, /mcp, … open a pop-up instead of chatting; /model opens the model picker.
    const cmd = /^\/([a-z-]+)(?:\s|$)/i.exec(text);
    const name = cmd && cmd[1].toLowerCase();
    if (!files.length && name === 'reload-commands') {
      u.ta.value = '';
      autosize();
      C.drafts.delete(t.key);
      reloadCommands();
      return;
    }
    // Commands that only work in Claude's own terminal UI: say so instead of sending them into nothing.
    if (!files.length && name && TERMINAL_ONLY.has(name) && !listsFor(t).commands.some((x) => x.name === name)) {
      setStatus(`/${name} only works in Claude's terminal. Open a Terminal tab here and run: claude, then /${name}. Your draft is kept.`, true);
      return;
    }
    if (!files.length && (name === 'model' || (name && POPUP_CMDS[name]))) {
      u.ta.value = '';
      autosize();
      C.drafts.delete(t.key);
      updateComposer();
      if (name === 'model') openModelMenu(); else openPopup(name);
      return;
    }
    const mode = composeMode(t);
    if (mode === 'locked') {
      setStatus(`${u.note.textContent} Your draft is kept.`, true);
      return;
    }
    const c = liveChat(t);
    u.sending = true;
    updateComposer();
    let r;
    if (mode === 'vscode') {
      setStatus('Opening VS Code…');
      // VS Code's input only takes text, so attachments travel as their paths.
      const paths = files.length ? `\n\nAttached files:\n${files.map((a) => `- ${a.path}`).join('\n')}` : '';
      r = await window.stage.openVsSession({ project: t.s.project, sessionId: t.sessionId, prompt: `${text || 'See the attached files.'}${paths}` });
      if (r && r.ok) r.handedOff = true;
    } else {
      setStatus(c ? '' : 'Starting Claude…');
      const attachments = files.map(({ path, name: n, type, size }) => ({ path, name: n, type, size }));
      r = await window.stage.chat.send({ chatId: c && c.chatId, sessionId: t.sessionId, cwd: t.cwd, prompt: text, attachments, ...chatOpts() });
    }
    u.sending = false;
    if (!r || !r.ok) { setStatus((r && r.error) || 'Could not send.', true); updateComposer(); return; }
    if (u.key === t.key) { u.ta.value = ''; autosize(); }
    C.drafts.delete(t.key);
    C.files.delete(t.key);
    renderFiles();
    if (r.handedOff) {
      setStatus('Sent to VS Code — if it is still in the input box there, press Enter.');
      updateComposer();
      return;
    }
    if (!C.chats.has(r.chatId)) C.chats.set(r.chatId, { chatId: r.chatId, sessionId: t.sessionId, busy: true, ...chatOpts() });
    if (!t.sessionId) {
      C.newChat = r.chatId;
      // Shown at once: the transcript, and so the real message, takes a few seconds to appear.
      const shown = files.length ? `${text}\n\nAttached files:\n${files.map((a) => `- ${a.path}`).join('\n')}` : text;
      if (C.newView && C.newView._for === t.cwd) C.newView._sent.replaceChildren(userBubble(shown));
    }
    if (r.runtime) { C.runtime = { ok: true, ...r.runtime }; renderRuntime(); }
    S.activity.stick = true;
    updateComposer();
  }

  function stopChat() {
    const c = liveChat(chatTarget());
    if (!c) return;
    setStatus('Stopping…');
    window.stage.chat.interrupt({ chatId: c.chatId });
  }

  function onChatEvent(ev) {
    // Stream and command-list events skip the per-chat bookkeeping below (it ran for every token).
    if (ev.type === 'delta' || ev.type === 'stream-start' || ev.type === 'stream-end' || ev.type === 'assistant') { onStreamEvent(ev); return; }
    if (ev.type === 'commands') { onCommandsEvent(ev); return; }
    if (!ev.chatId) return;
    let c = C.chats.get(ev.chatId);
    if (!c && ev.type !== 'closed') { c = { chatId: ev.chatId, sessionId: ev.sessionId, busy: false }; C.chats.set(ev.chatId, c); }
    const mine = () => { const x = liveChat(chatTarget()); return x && x.chatId === ev.chatId; };
    if (ev.type === 'init') {
      // A new session, or a resume that came back under a new id: select it once the watcher sees it.
      if (ev.sessionId && ev.sessionId !== c.sessionId) { C.selectWhenSeen = ev.sessionId; ensureSdkSource(); }
      c.sessionId = ev.sessionId;
      if (ev.mode) c.mode = ev.mode;
      if (ev.model) c.initModel = ev.model;
      if (mine()) { setStatus(''); fillPickers(chatTarget()); }
      trySelectNew();
    } else if (ev.type === 'busy' || ev.type === 'idle') {
      c.busy = ev.type === 'busy';
    } else if (ev.type === 'result') {
      c.busy = false;
      if (mine()) setStatus(ev.error || '', !!ev.error);
      if (ev.text && ev.sessionId) {
        const m = streamMsg(ev.sessionId, `cmd-${Date.now()}`);
        m.blocks.set(0, { kind: 'text', text: ev.text });
        m.final = true;
        m.at = Date.now();
        paintStreamSoon(ev.sessionId);
      }
    } else if (ev.type === 'error') {
      if (mine()) setStatus(ev.error, true);
    } else if (ev.type === 'closed') {
      const was = c;
      C.chats.delete(ev.chatId);
      if (C.newChat === ev.chatId) C.newChat = null;
      for (const [id, p] of C.asks) if (p.chatId === ev.chatId) C.asks.delete(id);
      if (was && was.busy) setStatus('Claude stopped.', true);
    }
    const t = chatTarget();
    if (t && ev.sessionId && t.sessionId === ev.sessionId) scheduleActivityReload();
    renderAsks(t);
    updateComposer();
  }

  function trySelectNew() {
    const id = C.selectWhenSeen;
    if (!id) return;
    for (const s of S.sessions.values()) {
      if (s.sessionId !== id) continue;
      C.selectWhenSeen = null;
      if (C.ui && C.ui.key && C.ui.key.startsWith('new|') && C.ui.ta.value) C.drafts.set(s.key, C.ui.ta.value);
      const waiting = !S.selected; // still on the New session screen
      C.newFor = null;
      C.newChat = null;
      if (waiting) { select(s.key); return; }
      // The user moved to another session meanwhile: the new one becomes a tab, without pulling them back.
      if (S.ui && !S.ui.tabs.includes(s.key)) { S.ui.tabs.push(s.key); saveShell(); }
      renderShell();
      renderPanel();
      dirty();
      return;
    }
  }

  // ── Permission cards: shown above the text box for the session they belong to.
  function renderAsks(t) {
    const u = C.ui;
    if (!u) return;
    const c = liveChat(t);
    const mine = [];
    const other = [];
    // A chat's own prompts, and bridge prompts for the selected session.
    const isMine = (p) => (c && p.chatId === c.chatId) || !!(t && t.sessionId && p.sessionId === t.sessionId);
    for (const p of C.asks.values()) (isMine(p) ? mine : other).push(p);
    const nodes = mine.map(askCard);
    if (nodes.length !== u.asks.children.length || nodes.some((n, i) => u.asks.children[i] !== n)) u.asks.replaceChildren(...nodes);
    u.other.hidden = !other.length;
    if (other.length) {
      const s = sessionOf(other[0].sessionId);
      const where = (s && (s.title || baseName(s.project))) || (other[0].cwd && baseName(other[0].cwd)) || 'another session';
      setText(u.other, `${other.length} approval${other.length > 1 ? 's' : ''} waiting in ${where} →`);
      u.other.onclick = () => {
        const x = sessionOf(other[0].sessionId);
        if (x) select(x.key);
      };
    }
  }

  function askCard(p) {
    if (p._node) return p._node;
    let card;
    const done = (decision, extra) => {
      card.classList.add('sent');
      for (const b of card.querySelectorAll('button, input')) b.disabled = true;
      window.stage.chat.reply({ reqId: p.reqId, decision, ...extra });
    };
    let body;
    let buttons;
    let collapsible = false;
    if (p.tool === 'AskUserQuestion' && Array.isArray(p.questions)) {
      collapsible = true;
      const picks = p.questions.map(() => new Set());
      const others = [];
      body = el('div', { class: 'qs' }, p.questions.map((q, qi) => {
        const opts = el('div', { class: 'qopts' });
        for (const o of q.options || []) {
          const b = el('button', {
            class: 'btn sm', title: o.description || '',
            onclick: () => {
              if (!q.multiSelect && !picks[qi].has(o.label)) { picks[qi].clear(); for (const x of opts.children) x.classList.remove('on'); }
              if (picks[qi].has(o.label)) picks[qi].delete(o.label); else picks[qi].add(o.label);
              toggle(b, 'on', picks[qi].has(o.label));
            },
          }, o.label);
          opts.append(b);
        }
        others[qi] = el('input', { type: 'text', placeholder: 'Or type your own answer…' });
        return el('div', { class: 'q' }, q.header ? el('span', { class: 'src', text: q.header }) : null,
          el('div', { class: 'qt', text: q.question }), opts, others[qi]);
      }));
      buttons = [
        el('button', {
          class: 'btn primary sm',
          onclick: () => {
            const answers = {};
            p.questions.forEach((q, i) => {
              const v = [...picks[i], others[i].value.trim()].filter(Boolean).join(', ');
              if (v) answers[q.question] = v;
            });
            done('allow', { answers });
          },
        }, 'Submit answers'),
        el('button', { class: 'btn sm', onclick: () => done('deny', { message: 'The user skipped these questions.' }) }, 'Skip'),
        releaseButton(p, done, 'sm'),
      ];
    } else if (p.tool === 'ExitPlanMode') {
      // Title and answers only; the title opens the plan page pop-up with the full plan.
      body = null;
      const planDone = (decision, message) => { card.classList.add('sent'); for (const b of card.querySelectorAll('button, textarea')) b.disabled = true; answerPlan(p, decision, message); };
      buttons = planButtons(p, planDone, 'sm');
      const title = planTitleOf(p.plan || (p.view && p.view.text));
      card = el('div', { class: 'ask-card tool plan', style: '--accent:var(--ask, var(--warn))' },
        el('div', { class: 'ask-title' },
          el('span', { class: 'nm', text: 'Plan' }),
          hostChip(p),
          el('button', { class: 'plan-open', title: 'Read the full plan', onclick: () => openPagePopup('plan') }, title),
          el('span', { class: 'plan-hint', text: 'Click to read the full plan ↗' })),
        p.description ? el('div', { class: 'small muted', text: p.description }) : null,
        el('div', { class: 'ask-actions' }, buttons, releaseButton(p, planDone, 'sm')));
      p._node = card;
      return card;
    } else {
      body = inputNode({ tool: p.tool, view: p.view });
      buttons = [
        el('button', { class: 'btn primary sm', onclick: () => done('allow') }, 'Allow'),
        // A bridge prompt without permission suggestions has nothing to remember.
        p.bridge && !p.canAlways ? null : el('button', { class: 'btn sm', onclick: () => done('always') }, 'Allow for this session'),
        el('button', { class: 'btn sm danger', onclick: () => done('deny') }, 'Deny'),
        releaseButton(p, done, 'sm'),
      ];
    }
    // .tool gives the card the same input previews (diffs, plan markdown) as the transcript rows.
    // A question card folds to its title row: a click on the header hides the questions and the answers.
    let toggleBtn = null;
    let count = null;
    if (collapsible) {
      const n = p.questions.length;
      toggleBtn = el('button', { class: 'ask-toggle', title: 'Collapse', 'aria-label': 'Collapse questions', 'aria-expanded': 'true' },
        el('span', { class: 'ex-chev', 'aria-hidden': 'true' }));
      count = el('span', { class: 'ask-count', text: `${n} question${n === 1 ? '' : 's'}` });
    }
    const head = el('div', { class: 'ask-title' }, toggleBtn, el('span', { class: 'nm', text: p.tool }), hostChip(p), el('span', { text: p.title }), count);
    card = el('div', { class: `ask-card tool${collapsible ? ' collapsible' : ''}`, style: '--accent:var(--ask, var(--warn))' },
      head,
      p.description ? el('div', { class: 'small muted', text: p.description }) : null,
      body,
      el('div', { class: 'ask-actions' }, buttons));
    if (collapsible) {
      head.addEventListener('click', () => {
        const shut = card.classList.toggle('collapsed');
        toggleBtn.setAttribute('aria-expanded', String(!shut));
        toggleBtn.title = shut ? 'Expand' : 'Collapse';
        toggleBtn.setAttribute('aria-label', shut ? 'Expand questions' : 'Collapse questions');
      });
    }
    p._node = card;
    return card;
  }

  function onPermission(p) {
    C.asks.set(p.reqId, p);
    const s = sessionOf(p.sessionId);
    const from = p.bridge ? ` (from ${HOST_LABEL[p.host] || 'another host'})` : '';
    if (s) addLog(s, { id: p.agentId || 'main', agentType: p.agentType || 'main' }, { ts: Date.now(), state: 'needs-you', detail: `${p.tool} — answer in the chat panel${from}` });
    // Only the window that owns the prompt's folder flashes; main decides between a folder window and
    // an "All projects" one. The Agents and GitHub windows never flash.
    if (!document.hasFocus() && !A.mode && !A.gh && askMine(p)) window.stage.attention(true, { project: askProject(p) });
    renderAsks(chatTarget());
    updateComposer();
    dirty();
  }
  const askProject = (p) => { const s = sessionOf(p.sessionId); return (s && s.project) || p.cwd || null; };
  const askMine = (p) => { const project = askProject(p); return !project || inProject({ project }); };

  function onPermissionDone({ reqId }) {
    if (!C.asks.delete(reqId)) return;
    if (![...C.asks.values()].some(askMine)) window.stage.attention(false);
    renderAsks(chatTarget());
    updateComposer();
    dirty();
  }

  // ── / menu: commands and skills of the session's folder, filtered as you type.
  function updateSlash() {
    const u = C.ui;
    const m = /^\/(\S*)$/.exec(u.ta.value);
    if (!m) { closeSlash(); return; }
    const lt = chatTarget() || listsTarget();
    if (!C.slash && lt && lt.cwd) {
      const have = C.lists.get(normPath(lt.cwd));
      if (have && !have.loading && Date.now() - have.at > 300000) {
        have.loading = true;
        window.stage.chat.lists(lt.cwd).then((r) => { if (r && r.ok) onCommandsEvent({ cwd: lt.cwd, commands: r.commands || [] }); else have.loading = false; });
      }
    }
    const q = m[1].toLowerCase();
    // Pop-up commands are listed too (headless Claude doesn't report them), tagged "opens panel".
    const known = listsFor(chatTarget()).commands.filter((c) => !POPUP_CMDS[c.name] && c.name !== 'model');
    const panels = [...Object.entries(POPUP_CMDS).map(([n, d]) => ({ name: n, description: d.desc, popup: true })),
      { name: 'model', description: 'Pick the model for this chat', popup: true },
      { name: 'reload-commands', description: 'Re-read commands, skills and plugins (after installing one or a Claude update)', local: 'reload' }];
    const hits = [...panels, ...known]
      .filter((c) => c.name.toLowerCase().includes(q) || (c.aliases || []).some((a) => a.toLowerCase().startsWith(q)))
      .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name));
    if (!hits.length) { closeSlash(); return; }
    C.slash = { hits, i: 0 };
    renderSlash();
  }

  function renderSlash() {
    const u = C.ui;
    const { hits, i } = C.slash;
    u.menu.replaceChildren(...hits.map((c, k) => el('button', {
      class: `slash-item${k === i ? ' on' : ''}`, role: 'option',
      onmousedown: (e) => { e.preventDefault(); pickSlash(k); },
    }, el('span', { class: 'nm', text: `/${c.name}` }),
    c.popup ? el('span', { class: 'hint tag', text: 'opens panel' }) : c.local ? el('span', { class: 'hint tag', text: 'app' }) : c.argumentHint ? el('span', { class: 'hint', text: c.argumentHint }) : null,
    el('span', { class: 'desc', text: c.description || '' }))));
    u.menu.hidden = false;
    const on = u.menu.children[i];
    if (on) on.scrollIntoView({ block: 'nearest' });
  }

  function pickSlash(k) {
    const c = C.slash && C.slash.hits[k];
    closeSlash();
    if (!c) return;
    const u = C.ui;
    if (c.local === 'reload') { u.ta.value = ''; autosize(); reloadCommands(); return; }
    if (c.popup) { u.ta.value = `/${c.name}`; sendPrompt(); return; }
    u.ta.value = `/${c.name} `;
    if (u.key) C.drafts.set(u.key, u.ta.value);
    autosize();
    u.ta.focus();
  }

  function closeSlash() {
    C.slash = null;
    if (C.ui) C.ui.menu.hidden = true;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Pop-up commands ────────────────────────────────────────────────────
  // Commands that open a dialog in VS Code (/usage, /mcp, /context, …) open a pop-up here too, filled
  // from the CLI's control calls: the session's live chat when this app runs one, otherwise a probe CLI
  // for the folder (see Chats.control in main/claude.js).
  const TERMINAL_ONLY = new Set(['config', 'settings', 'login', 'logout', 'resume', 'continue', 'plugin', 'plugins', 'doctor', 'ide', 'terminal-setup', 'vim', 'theme', 'exit', 'quit', 'upgrade', 'install-github-app', 'bug', 'feedback', 'release-notes', 'privacy-settings', 'output-style', 'statusline', 'keybindings', 'rewind', 'export', 'tasks', 'bashes', 'remote-control', 'teleport', 'desktop', 'mobile']);
  const POPUP_CMDS = {
    usage: { kind: 'usage', title: 'Usage', desc: 'Plan limits and this session’s cost' },
    cost: { kind: 'usage', title: 'Usage', desc: 'Plan limits and this session’s cost' },
    mcp: { kind: 'mcp', title: 'MCP servers', desc: 'Connected servers — reconnect or toggle' },
    context: { kind: 'context', title: 'Context', desc: 'What fills the context window' },
    status: { kind: 'status', title: 'Status', desc: 'Version, account, model and settings' },
    skills: { kind: 'skills', title: 'Skills', desc: 'Skills this session can use' },
    memory: { kind: 'memory', title: 'Memory', desc: 'CLAUDE.md files and auto-memory' },
    hooks: { kind: 'hooks', title: 'Hooks', desc: 'Configured hooks' },
    permissions: { kind: 'permissions', title: 'Permissions', desc: 'Allow / deny rules' },
    agents: { kind: 'agents', title: 'Agents', desc: 'Subagents this session can use' },
  };
  const fmtNum = (n) => (n == null ? '—' : Number(n).toLocaleString());
  const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n || 0));

  function closePopup() { for (const o of document.querySelectorAll('.overlay.popup')) o.remove(); }

  // The plan page and the SQL list open as pop-ups over the app. The panel element moves into the sheet
  // and back to the pool on close, so renderPlan / renderSql keep drawing into the same node.
  function openPagePopup(id) {
    closePagePopup();
    closePopup();
    const panel = panelEl(id);
    if (!panel) return;
    panel.hidden = false;
    const title = id === 'plan' ? (visiblePlan() || {}).title || 'Plan' : 'SQL written in this chat';
    const sheet = el('div', { class: 'sheet pop page-pop', role: 'dialog', 'aria-label': title },
      el('header', {}, el('b', { text: title }), el('span', { class: 'grow' }), el('button', { class: 'btn sm', onclick: () => closePagePopup() }, 'Close')),
      panel);
    const ov = el('div', { class: 'overlay page', onclick: (e) => { if (e.target === ov) closePagePopup(); } }, sheet);
    S.popup = id;
    document.body.append(ov);
    dirty();
  }
  function closePagePopup() {
    if (!S.popup) return;
    const panel = panelEl(S.popup);
    const ov = $('.overlay.page');
    S.popup = null;
    if (panel) { panel.hidden = true; $('#panelPool').append(panel); }
    if (ov) ov.remove();
    dirty();
  }

  function openPopup(name) {
    const def = POPUP_CMDS[name] || POPUP_CMDS[Object.keys(POPUP_CMDS).find((k) => POPUP_CMDS[k].kind === name)];
    if (!def) return;
    closePopup();
    const t = chatTarget() || {};
    const body = el('div', { class: 'pop-body' });
    const load = async () => {
      body.replaceChildren(el('div', { class: 'muted small pop-loading' }, el('span', { class: 'spin' }), ' Asking Claude…'));
      const c = liveChat(t);
      const r = await window.stage.chat.control({ chatId: c && c.chatId, sessionId: t.sessionId, cwd: t.cwd, kind: def.kind });
      if (!body.isConnected) return;
      if (!r.ok) { body.replaceChildren(el('div', { class: 'pop-err', text: r.error })); return; }
      let view;
      try { view = (POPUP_VIEWS[def.kind] || jsonTree)(r.data, { live: r.live, t, reload: load }); } catch (e) { view = [el('div', { class: 'pop-err', text: `Could not show this: ${e.message}` }), jsonTree(r.data)]; }
      body.replaceChildren(...[].concat(view).filter(Boolean));
    };
    const sheet = el('div', { class: 'sheet pop', role: 'dialog', 'aria-label': def.title },
      el('header', {},
        el('div', {}, el('b', { text: def.title }), el('span', { class: 'muted small', text: `  /${name}${t.cwd ? ` · ${baseName(t.cwd)}` : ''}` })),
        el('span', { class: 'grow' }),
        el('button', { class: 'btn sm', onclick: () => load() }, '↻ Refresh'),
        el('button', { class: 'btn sm', onclick: closePopup }, 'Close')),
      body);
    const ov = el('div', { class: 'overlay popup', onclick: (e) => { if (e.target === ov) closePopup(); } }, sheet);
    document.body.append(ov);
    load();
  }

  // Readable fallback for any shape: nested key/value rows.
  function jsonTree(v, depth = 0) {
    if (v == null || typeof v !== 'object') return el('span', { class: `jv ${v == null ? 'null' : typeof v}`, text: v == null ? '—' : String(v) });
    const entries = Array.isArray(v) ? v.map((x, i) => [i, x]) : Object.entries(v);
    if (!entries.length) return el('span', { class: 'jv null', text: Array.isArray(v) ? 'none' : '—' });
    return el('dl', { class: `jtree${depth ? '' : ' root'}` }, entries.flatMap(([k, x]) => [
      el('dt', { text: Array.isArray(v) ? `#${Number(k) + 1}` : String(k).replace(/_/g, ' ') }),
      el('dd', {}, jsonTree(x, depth + 1)),
    ]));
  }

  function bar(label, pct, sub) {
    const p = Math.max(0, Math.min(100, Number(pct) || 0));
    return el('div', { class: `ubar${p >= 90 ? ' hot' : p >= 70 ? ' warm' : ''}` },
      el('div', { class: 'row' }, el('b', { text: label }), el('span', { class: 'grow' }), el('span', { text: `${Math.round(p)}% used` })),
      el('div', { class: 'track' }, el('i', { style: `width:${p}%` })),
      sub ? el('div', { class: 'muted small', text: sub }) : null);
  }

  function searchList(items, render) {
    const q = el('input', { type: 'search', placeholder: `Search ${items.length}…`, 'aria-label': 'Search' });
    const list = el('div', { class: 'plist' });
    const draw = () => {
      const s = q.value.trim().toLowerCase();
      list.replaceChildren(...items.filter((x) => !s || JSON.stringify(x).toLowerCase().includes(s)).map(render));
    };
    q.addEventListener('input', draw);
    draw();
    setTimeout(() => q.focus(), 0);
    return [q, list];
  }

  // Reset time as /usage shows it; the title-bar meter uses the same text.
  const fmtReset = (iso) => (iso ? new Date(iso).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '');
  const LIMIT_NAMES = { five_hour: 'Current session (5-hour window)', seven_day: 'This week — all models', seven_day_opus: 'This week — Opus', seven_day_sonnet: 'This week — Sonnet' };
  const CTX_COLORS = { inactive: '#868e96', permission: '#9775fa', claude: '#e8590c', warning: '#fab005', success: '#40c057', error: '#fa5252', suggestion: '#4dabf7', purple_FOR_SUBAGENTS_ONLY: '#be4bdb', promptBorder: 'var(--surface-3)' };
  const openDir = (p) => window.stage.folders.open(String(p).replace(/[\\/][^\\/]*\.[^\\/]*$/, ''));

  const POPUP_VIEWS = {
    usage(d) {
      const out = [];
      const s = d.session || {};
      out.push(el('div', { class: 'pgrid' },
        el('div', {}, el('span', { class: 'muted small', text: 'This session' }), el('b', { text: `$${Number(s.total_cost_usd || 0).toFixed(2)}` })),
        el('div', {}, el('span', { class: 'muted small', text: 'API time' }), el('b', { text: fmtDur(s.total_api_duration_ms || 0) })),
        el('div', {}, el('span', { class: 'muted small', text: 'Lines' }), el('b', { text: `+${fmtNum(s.total_lines_added)} / −${fmtNum(s.total_lines_removed)}` })),
        el('div', {}, el('span', { class: 'muted small', text: 'Plan' }), el('b', { text: d.subscription_type || '—' }))));
      // Known windows always show; any other (internal) window only once something has been used.
      const limits = Object.entries(d.rate_limits || {}).filter(([k, v]) => v && v.utilization != null && (LIMIT_NAMES[k] || v.utilization > 0));
      if (limits.length) {
        out.push(el('h4', { text: 'Plan limits' }));
        for (const [k, v] of limits) {
          const when = v.resets_at ? `Resets ${fmtReset(v.resets_at)}` : '';
          out.push(bar(LIMIT_NAMES[k] || k.replace(/_/g, ' '), v.utilization, [when, v.locked_reason].filter(Boolean).join(' · ')));
        }
      } else if (d.rate_limits_available === false) {
        out.push(el('div', { class: 'muted small', text: 'Plan limits are not available for this account.' }));
      }
      const models = Object.entries(s.model_usage || {});
      if (models.length) out.push(el('h4', { text: 'Models used this session' }), jsonTree(s.model_usage));
      return out;
    },
    mcp(list, ctx) {
      const out = [];
      if (!ctx.live) out.push(el('div', { class: 'pop-note', text: 'No chat is running for this session in the app, so this is your configuration. Servers connect when a chat starts; Reconnect / Disable appear then.' }));
      if (!list.length) out.push(el('div', { class: 'muted', text: 'No MCP servers configured.' }));
      for (const m of list) {
        const cfg = m.config || {};
        const act = (kind, arg) => async () => {
          const r = await window.stage.chat.control({ chatId: (liveChat(ctx.t) || {}).chatId, sessionId: ctx.t.sessionId, cwd: ctx.t.cwd, kind, arg });
          if (!r.ok) showBanner(r.error);
          ctx.reload();
        };
        out.push(el('div', { class: 'prow' },
          el('div', { class: 'grow' },
            el('div', {}, el('b', { text: m.name }), ' ', el('span', { class: `pill st-${m.status}`, text: m.status })),
            el('div', { class: 'muted small mono', text: [cfg.type, cfg.url || [cfg.command, ...(cfg.args || [])].filter(Boolean).join(' ')].filter(Boolean).join(' · ') }),
            el('div', { class: 'muted small', text: `${m.scope || m.source || ''}${m.error ? ` · ${m.error}` : ''}` })),
          ctx.live ? el('div', { class: 'acts' },
            el('button', { class: 'btn sm', onclick: act('mcpReconnect', m.name) }, 'Reconnect'),
            el('button', { class: 'btn sm', onclick: act('mcpToggle', { name: m.name, enabled: m.status === 'disabled' }) }, m.status === 'disabled' ? 'Enable' : 'Disable')) : null));
      }
      return out;
    },
    context(d, ctx) {
      const cats = (d.categories || []).filter((c) => c.tokens > 0 && c.kind !== 'deferred');
      const max = d.maxTokens || cats.reduce((a, c) => a + c.tokens, 0) || 1;
      const color = (c) => (c.kind === 'free' ? 'var(--surface-3)' : CTX_COLORS[c.color] || hashColor(c.name));
      return [
        !ctx.live && !ctx.t.sessionId ? el('div', { class: 'pop-note', text: 'No chat is running here — these are the numbers a fresh chat in this folder starts with.' }) : null,
        el('div', { class: 'pgrid' },
          el('div', {}, el('span', { class: 'muted small', text: 'Used' }), el('b', { text: `${fmtTok(d.totalTokens)} / ${fmtTok(d.maxTokens)} (${Math.round(d.percentage || 0)}%)` })),
          el('div', {}, el('span', { class: 'muted small', text: 'Model' }), el('b', { text: d.model ? prettyModel(d.model) : '—' })),
          el('div', {}, el('span', { class: 'muted small', text: 'Auto-compact' }), el('b', { text: d.isAutoCompactEnabled ? `on at ${fmtTok(d.autoCompactThreshold)}` : 'off' }))),
        el('div', { class: 'cbar' }, cats.map((c) => el('i', { style: `width:${(c.tokens / max) * 100}%;background:${color(c)}`, title: `${c.name}: ${fmtNum(c.tokens)}` }))),
        el('div', { class: 'clegend' }, (d.categories || []).filter((c) => c.tokens > 0).map((c) => el('div', {},
          el('i', { style: `background:${color(c)}` }), el('span', { text: c.name }), el('span', { class: 'grow' }),
          el('span', { class: 'mono', text: `${fmtTok(c.tokens)} · ${((c.tokens / max) * 100).toFixed(1)}%` })))),
      ];
    },
    status(d) {
      const out = [];
      for (const sec of (d.status && d.status.sections) || []) {
        out.push(el('h4', { text: sec.title }), el('dl', { class: 'jtree root' }, (sec.rows || []).flatMap((r) => [el('dt', { text: r.label }), el('dd', { text: String(r.value) })])));
      }
      if (!out.length) out.push(jsonTree(d.status));
      if (d.account) out.push(el('h4', { text: 'Account' }), jsonTree(d.account));
      return out;
    },
    skills(d) {
      const items = d.skills || [];
      return searchList(items, (s) => el('div', { class: 'prow' }, el('div', { class: 'grow' },
        el('b', { class: 'mono', text: `/${s.name}` }), el('div', { class: 'muted small clamp', text: s.description || '' }))));
    },
    agents(list) {
      return searchList(list || [], (a) => el('div', { class: 'prow' }, el('div', { class: 'grow' },
        el('div', {}, el('b', { text: a.name }), a.model ? el('span', { class: 'pill', text: a.model }) : null),
        el('div', { class: 'muted small clamp', text: a.description || '' }))));
    },
    memory(d) {
      const out = [el('h4', { text: 'Instruction files' })];
      for (const f of d.files || []) {
        out.push(el('div', { class: 'prow' },
          el('div', { class: 'grow' }, el('b', { text: f.label || f.kind }), el('span', { class: `pill${f.exists ? ' approved' : ''}`, text: f.exists ? 'exists' : 'not created' }),
            el('div', { class: 'muted small mono', text: f.path }), f.description ? el('div', { class: 'muted small', text: f.description }) : null),
          f.exists ? el('button', { class: 'btn sm', onclick: () => openDir(f.path) }, 'Open folder') : null));
      }
      for (const f of d.folders || []) {
        out.push(el('div', { class: 'prow' }, el('div', { class: 'grow' }, el('b', { text: f.label }), el('div', { class: 'muted small mono', text: f.path })),
          el('button', { class: 'btn sm', onclick: () => window.stage.folders.open(f.path) }, 'Open')));
      }
      if (d.auto_memory) out.push(el('div', { class: 'muted small', text: `Auto-memory: ${d.auto_memory.status}` }));
      if ((d.memories || []).length) out.push(el('h4', { text: 'Memories' }), jsonTree(d.memories));
      return out;
    },
    hooks(d) {
      const hooks = d.hooks || [];
      return [
        hooks.length ? jsonTree(hooks) : el('div', { class: 'muted', text: 'No hooks are configured.' }),
        el('details', {}, el('summary', { text: `Hook events (${(d.eventCatalog || []).length})` }),
          el('dl', { class: 'jtree root' }, (d.eventCatalog || []).flatMap((e) => [el('dt', { text: e.name }), el('dd', { text: e.summary || '' })]))),
      ];
    },
    permissions(d) {
      const st = d.state || d;
      const rules = st.rules || [];
      return [
        rules.length ? el('div', { class: 'plist' }, rules.map((r) => el('div', { class: 'prow' },
          el('span', { class: `pill ${r.behavior === 'allow' ? 'approved' : r.behavior === 'deny' ? 'not-approved' : 'awaiting-approval'}`, text: r.behavior }),
          el('div', { class: 'grow' }, el('div', { class: 'mono', text: r.rule }), el('div', { class: 'muted small', text: r.source }))))) : el('div', { class: 'muted', text: 'No permission rules.' }),
        (st.workspaceDirectories || []).length ? [el('h4', { text: 'Workspace folders' }), ...st.workspaceDirectories.map((w) => el('div', { class: 'mono small', text: `${w.path}  (${w.source})` }))] : null,
      ].flat();
    },
  };
  // ─────────────────────────────────────────────────────────

  // ───── Flutter tab ────────────────────────────────────────────────────
  // Shown for sessions whose folder has a pubspec.yaml. Two outputs per folder — the run output
  // (clean / pub get / run) and the device log stream (flutter logs) — each with its own buffer.
  // Mirror opens the selected Android device in a scrcpy window.
  const F = {
    on: false, detect: new Map(), detectAt: new Map(), known: null, knownAt: 0, knownLoading: false, logs: new Map(), running: new Map(), logsOn: new Set(), exit: new Map(), runOn: new Map(),
    mirrors: new Set(), devices: null, loadingDevices: false, view: store.get('flutterView', 'run'), ui: null,
    // Live device detection (flutterSync): on while the panel is on screen for a Flutter folder.
    live: false, poll: null, devTimer: null, devicesStale: false,
  };
  const FLUTTER_LOG_MAX = 200000;
  const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
  const logKey = (k, channel) => `${k}|${channel || 'run'}`;

  // The folder the tools act on: the one picked in the bar's folder menu for this window's folder,
  // else the open folder itself (the session's, the new chat's, or the window's project).
  const flutterPickKey = (base) => `flutter.cwd:${normPath(base || '')}`;
  function flutterCwd() {
    const base = explorerRoot();
    const picked = store.get(flutterPickKey(base), '');
    return { base, cwd: picked || base || null };
  }
  // pubspec.yaml check per folder; a "no" is asked again after a few seconds, so a folder that
  // becomes a Flutter project (flutter create, git checkout) is picked up without a restart.
  function flutterDetect(cwd) {
    const k = normPath(cwd);
    const at = F.detectAt.get(k) || 0;
    if (F.detect.has(k) && (F.detect.get(k) || Date.now() - at < 5000)) return;
    F.detectAt.set(k, Date.now());
    if (!F.detect.has(k)) F.detect.set(k, false);
    window.stage.flutter.detect(cwd).then((r) => {
      const was = F.detect.get(k);
      F.detect.set(k, !!r.ok);
      if (r.running) F.running.set(k, r.running);
      if (r.logs) F.logsOn.add(k);
      if (!!r.ok !== was) renderFlutter();
    });
  }
  // Flutter folders for the folder menu: known folders (recent, config, with sessions) that have a pubspec.yaml.
  async function flutterKnown(force) {
    if (F.knownLoading || (F.known && !force && Date.now() - F.knownAt < 60000)) return;
    F.knownLoading = true;
    try {
      const all = await window.stage.folders.known();
      const checks = await Promise.all(all.filter((f) => f.exists).map(async (f) => ((await window.stage.flutter.detect(f.path)).ok ? f : null)));
      F.known = checks.filter(Boolean).map((f) => ({ path: f.path, name: f.name || baseName(f.path) }));
      F.knownAt = Date.now();
    } catch { F.known = F.known || []; }
    F.knownLoading = false;
    if (F.ui) flutterFolderOptions(F.ui, true);
  }
  function flutterFolderOptions(u, force) {
    const { base, cwd } = flutterCwd();
    const list = [];
    const seen = new Set();
    const add = (p, label) => { const k = normPath(p); if (!p || seen.has(k)) return; seen.add(k); list.push({ p, label }); };
    if (base) add(base, `${baseName(base)} (this folder)`);
    if (cwd) add(cwd, baseName(cwd));
    for (const f of F.known || []) add(f.path, f.name);
    const sig = JSON.stringify([list, normPath(cwd)]);
    if (!force && u.folder.dataset.sig === sig) return;
    u.folder.dataset.sig = sig;
    u.folder.replaceChildren(...list.map((x) => el('option', { value: x.p, text: x.label, title: x.p })),
      el('option', { value: '__browse__', text: 'Browse…' }));
    u.folder.value = cwd || '';
  }
  async function flutterPickFolder(v) {
    const { base } = flutterCwd();
    let p = v;
    if (v === '__browse__') {
      const r = await window.stage.folders.pick(F.ui && F.ui.cwd);
      if (!r || !r.ok) { flutterFolderOptions(F.ui, true); return; }
      p = r.path;
    }
    if (base) store.set(flutterPickKey(base), normPath(p) === normPath(base) ? '' : p);
    flutterFolderOptions(F.ui, true);
    renderFlutter();
  }

  function renderFlutter() {
    const { cwd } = flutterCwd();
    const k = cwd ? normPath(cwd) : null;
    if (k) flutterDetect(cwd);
    const ok = !!(k && F.detect.get(k));
    // The bar stays for any folder: a folder without pubspec.yaml says it cannot run and keeps the
    // device list, Mirror and Logs. Only a window with no folder at all shows the empty state.
    F.on = !!k;
    $('#flutterBar').hidden = !k;
    $('#flutterLog').hidden = !k;
    $('#flutterEmpty').hidden = !!k;
    flutterSync();
    if (!k) return;
    const u = flutterUi();
    u.ok = ok;
    if (u.k !== k) {
      u.k = k;
      u.cwd = cwd;
      showLog();
    }
    flutterFolderOptions(u);
    flutterKnown(false);
    setText(u.proj, ok ? '' : `${baseName(cwd)} is not a Flutter project — cannot run`);
    u.proj.hidden = ok;
    u.proj.title = ok ? cwd : `${cwd}\nNo pubspec.yaml here. Pick a Flutter folder in the menu to run; Mirror and Logs still work.`;
    if (!F.devices && !F.loadingDevices) loadDevices();
    updateFlutter();
  }

  // The log view shows one channel; switching redraws it from that channel's buffer.
  function showLog() {
    const u = F.ui;
    u.log.textContent = F.logs.get(logKey(u.k, F.view)) || '';
    u.log.dataset.empty = F.view === 'logs' ? 'Device logs appear here. Pick a device and press Logs.' : 'Flutter output appears here. Pick a device, then Clean + pub get or Run.';
    u.log.scrollTop = u.log.scrollHeight;
    for (const b of u.views.children) toggle(b, 'on', b.dataset.v === F.view);
  }

  function setView(v) {
    F.view = v;
    store.set('flutterView', v);
    showLog();
  }

  function flutterUi() {
    if (F.ui) return F.ui;
    const u = { log: $('#flutterLog') };
    const act = async (fn, view) => {
      activate('flutter');
      if (view) setView(view);
      const r = await fn();
      if (r && !r.ok && r.error) appendLog(u.cwd, `${r.error}\n`, view || 'run');
    };
    const btn = (cls, label, title, onclick) => el('button', { class: `btn sm ${cls}`, title, 'aria-label': title, onclick }, label);
    const device = () => (F.devices || []).find((d) => d.id === u.device.value) || null;
    u.proj = el('span', { class: 'fl-proj fl-warn', hidden: true });
    u.folder = el('select', { class: 'fl-folder', 'aria-label': 'Flutter folder', title: 'Folder to run', onchange: () => flutterPickFolder(u.folder.value) });
    u.folder.addEventListener('mousedown', () => flutterKnown(false));
    u.device = el('select', { 'aria-label': 'Flutter device', title: 'Device for run, logs and mirror', onchange: () => { store.set('flutterDevice', u.device.value); updateFlutter(); } });
    u.refresh = btn('', '↻', 'Refresh the device list', () => loadDevices());
    u.mirror = btn('', '📱 Mirror', 'Show this phone’s screen in a window', async () => {
      const d = device();
      if (!d) return;
      if (F.mirrors.has(d.id)) { window.stage.mirror.stop(d.id); return; }
      const r = await window.stage.mirror.start({ deviceId: d.id, name: d.name });
      if (!r.ok) { setView('run'); appendLog(u.cwd, `\n${r.error}\n`, 'run'); activate('flutter'); }
    });
    u.clean = btn('', 'Clean + pub get', 'flutter clean, then flutter pub get', () => act(() => window.stage.flutter.cleanGet(u.cwd), 'run'));
    u.run = btn('primary', '▶ Run', 'flutter run on the selected device', () => {
      const d = device();
      F.runOn.set(u.k, d ? d.name : u.device.value);
      act(() => window.stage.flutter.run({ cwd: u.cwd, deviceId: u.device.value }), 'run');
    });
    u.reload = btn('', '⚡ Hot reload', 'Hot reload (r)', () => window.stage.flutter.input({ cwd: u.cwd, key: 'r' }));
    u.restart = btn('', '↻ Hot restart', 'Hot restart (R)', () => window.stage.flutter.input({ cwd: u.cwd, key: 'R' }));
    u.stop = btn('danger', '■ Stop', 'Stop flutter', () => window.stage.flutter.stop(u.cwd));
    u.logsBtn = btn('', '📜 Logs', 'Stream the device’s logs (flutter logs)', () => {
      if (F.logsOn.has(u.k)) { window.stage.flutter.stop(u.cwd, 'logs'); return; }
      act(() => window.stage.flutter.logs({ cwd: u.cwd, deviceId: u.device.value }), 'logs');
    });
    u.views = el('div', { class: 'seg fl-views', role: 'tablist', 'aria-label': 'Flutter output' },
      el('button', { 'data-v': 'run', onclick: () => setView('run') }, 'Run output'),
      el('button', { 'data-v': 'logs', onclick: () => setView('logs') }, 'Device logs'));
    u.pill = el('span', { class: 'pill', 'aria-live': 'polite' });
    u.clear = btn('', 'Clear', 'Clear this output', () => { F.logs.set(logKey(u.k, F.view), ''); u.log.textContent = ''; });
    $('#flutterBar').replaceChildren(u.folder, u.proj, u.device, u.refresh, u.mirror, el('span', { class: 'sep' }), u.clean, u.run,
      u.reload, u.restart, u.stop, u.logsBtn, u.pill, el('span', { class: 'grow' }), u.views, u.clear);
    u.device.addEventListener('change', updateFlutter);
    F.ui = u;
    return u;
  }

  function updateFlutter() {
    const u = F.ui;
    if (!u) return;
    const running = F.running.get(u.k) || null;
    const code = F.exit.get(u.k);
    const d = (F.devices || []).find((x) => x.id === u.device.value) || null;
    const android = !!(d && /^android/i.test(d.platform));
    const logsOn = F.logsOn.has(u.k);
    u.device.disabled = !!running || !F.devices;
    u.refresh.disabled = !!running || F.loadingDevices;
    // A folder without pubspec.yaml keeps the bar but cannot clean or run; devices, Mirror and Logs still work.
    u.clean.disabled = !!running || !u.ok;
    u.run.disabled = !!running || !u.device.value || !u.ok;
    u.run.title = u.ok ? 'flutter run on the selected device' : 'This folder is not a Flutter project (no pubspec.yaml), so it cannot run.';
    u.clean.title = u.ok ? 'flutter clean, then flutter pub get' : 'This folder is not a Flutter project (no pubspec.yaml).';
    u.folder.disabled = !!running;
    u.run.hidden = running === 'run';
    u.reload.hidden = running !== 'run';
    u.restart.hidden = running !== 'run';
    u.stop.hidden = !running;
    u.logsBtn.disabled = !u.device.value && !logsOn;
    setText(u.logsBtn, logsOn ? '■ Stop logs' : '📜 Logs');
    toggle(u.logsBtn, 'danger', logsOn);
    const mirroring = !!(d && F.mirrors.has(d.id));
    u.mirror.disabled = !android && !mirroring;
    setText(u.mirror, mirroring ? '■ Stop mirror' : '📱 Mirror');
    toggle(u.mirror, 'danger', mirroring);
    u.mirror.title = android || mirroring ? (mirroring ? 'Close the mirror window' : 'Show this phone’s screen in a window (scrcpy)') : 'Mirroring works for Android devices only';
    let pill = u.ok ? 'Idle' : 'Cannot run here';
    let cls = '';
    if (running === 'run') { pill = `Running on ${F.runOn.get(u.k) || 'device'}`; cls = 'run'; }
    else if (running === 'clean') { pill = 'Cleaning…'; cls = 'run'; }
    else if (code) { pill = `Failed (exit ${code})`; cls = 'err'; }
    if (logsOn) pill += ' · logs on';
    setText(u.pill, pill);
    u.pill.className = `pill ${cls}`;
  }

  // ↻ clears the list and shows "Loading devices…". The live refresh ({ quiet: true }) keeps the list on
  // screen until the new one arrives, keeps the old one if flutter devices fails, and waits while a
  // run or clean has the device menu locked.
  function loadDevices({ quiet = false } = {}) {
    const u = F.ui;
    if (!u) return;
    if (F.loadingDevices || (quiet && F.running.get(u.k))) { F.devicesStale = true; return; }
    F.loadingDevices = true;
    F.devicesStale = false;
    const keep = u.device.value;
    if (!quiet) {
      F.devices = null;
      u.device.replaceChildren(el('option', { value: '', text: 'Loading devices…' }));
    }
    updateFlutter();
    window.stage.flutter.devices(u.cwd).then((r) => {
      F.loadingDevices = false;
      if (quiet && !r.ok && F.devices) { updateFlutter(); devicesAgain(); return; }
      F.devices = r.devices || [];
      if (!r.ok) appendLog(u.cwd, `${r.error}\n`, 'run');
      const want = store.get('flutterDevice', '');
      u.device.replaceChildren(...(F.devices.length
        ? F.devices.map((d) => el('option', { value: d.id, text: `${d.name}${d.platform ? ` · ${d.platform}` : ''}` }))
        : [el('option', { value: '', text: 'No devices found' })]));
      // The device on screen stays picked while it is still connected; else the saved one; else the first.
      const pick = [keep, want].find((id) => id && F.devices.some((d) => d.id === id));
      if (pick) u.device.value = pick;
      updateFlutter();
      devicesAgain();
    });
  }

  // A change that arrived while a read was in flight gets one more read.
  function devicesAgain() { if (F.devicesStale && F.live) devicesSoon(0); }

  // adb reports a device a moment before flutter can list it, and unplug / replug comes in bursts.
  function devicesSoon(ms = 800) {
    clearTimeout(F.devTimer);
    F.devTimer = setTimeout(() => { if (F.live) loadDevices({ quiet: true }); }, ms);
  }

  // Called from renderShell and renderFlutter: while the Flutter panel is on screen, main runs
  // `adb track-devices` and says when devices change (flutter:devicesChanged). Without the SDK's adb,
  // the list is re-read every 15 s while the window has focus.
  function flutterSync() {
    const on = !!F.on && shown('flutter');
    if (on === F.live) return;
    F.live = on;
    clearInterval(F.poll);
    F.poll = null;
    clearTimeout(F.devTimer);
    window.stage.flutter.track(on).then((r) => {
      if (!on || !F.live || !r || r.ok || F.poll) return;
      F.poll = setInterval(() => { if (F.live && document.hasFocus()) loadDevices({ quiet: true }); }, 15000);
    });
    // Catch up on anything plugged in while the panel was hidden. The first load is renderFlutter's.
    if (on && F.devices) devicesSoon();
  }

  function appendLog(cwd, text, channel = 'run') {
    const k = normPath(cwd);
    const lk = logKey(k, channel);
    text = String(text).replace(ANSI, '');
    let all = (F.logs.get(lk) || '') + text;
    const cut = all.length > FLUTTER_LOG_MAX;
    if (cut) all = all.slice(all.length - FLUTTER_LOG_MAX);
    F.logs.set(lk, all);
    const u = F.ui;
    if (!u || u.k !== k || F.view !== channel) return;
    const atBottom = u.log.scrollHeight - u.log.scrollTop - u.log.clientHeight < 40;
    if (cut) u.log.textContent = all; else u.log.append(text);
    if (atBottom) u.log.scrollTop = u.log.scrollHeight;
  }

  function onFlutterState({ cwd, channel, running, code }) {
    const k = normPath(cwd);
    if (channel === 'logs') {
      if (running) F.logsOn.add(k); else { F.logsOn.delete(k); appendLog(cwd, '\n[device logs stopped]\n', 'logs'); }
      updateFlutter();
      return;
    }
    if (running) { F.running.set(k, running); F.exit.delete(k); } else F.running.delete(k);
    if (!running) {
      if (code) F.exit.set(k, code);
      appendLog(cwd, code ? `\n[stopped · exit code ${code}]\n` : '\n[done]\n', 'run');
      if (code && F.ui && F.ui.k === k) { setView('run'); activate('flutter'); }
    }
    updateFlutter();
    if (!running) devicesAgain(); // a device change seen during the run
  }

  function onMirrorState({ deviceId, running, error }) {
    if (running) F.mirrors.add(deviceId); else F.mirrors.delete(deviceId);
    if (error && F.ui) { appendLog(F.ui.cwd, `\n[mirror] ${error}\n`, 'run'); setView('run'); activate('flutter'); }
    updateFlutter();
  }
  // ─────────────────────────────────────────────────────────

  // ───── Explorer: the session's folder as a file tree ────────────────────────────────────
  // The Explorer side view shows the selected session's folder (or the folder a new chat starts in,
  // or the open project folder when it has no session)
  // the way VS Code does: folders first, listed when expanded, git status letters and colours, a
  // context menu, inline New File / New Folder / Rename, Delete to the Recycle Bin, and live refresh
  // from the watcher in main/explorer.js. Nodes are keyed by normPath so a path from the watcher, from
  // git and from a listing all meet.
  const X = {
    raw: null, // the folder as the session names it
    root: null, // the same folder as the main process canonicalised it
    nodes: new Map(), // normPath -> { path, name, entries: [...] | null, loading, error }
    expanded: new Set(), // normPath of open folders, remembered per root
    selected: null, // normPath of the highlighted row
    git: { files: {}, dirs: {}, repo: null, busy: false, again: false, timer: null },
    edit: null, // { kind: 'create', parent, parentPath, dir } | { kind: 'rename', key, path, name }
    error: null, // why the root could not be listed
    lost: null, // why live refresh is off
    ver: 0, // bumps on every change the tree must redraw for
  };
  const exKey = (p) => normPath(p); // the explorer's map key is the shared folder-identity key
  const exParent = Paths.parent;
  // Relative to the root, posix, lower-case: the shape git status uses. '' for the root, null outside it.
  const exRel = (p) => { const k = exKey(p); const r = exKey(X.root); return k === r ? '' : Paths.isUnder(p, X.root) ? k.slice(r.length + 1).replace(/\\/g, '/') : null; };
  const exRelDisplay = (p) => (Paths.isUnder(p, X.root) ? String(p).slice(X.root.length + 1) : String(p));
  const GIT_LABEL = { M: 'Modified', U: 'Untracked', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Conflict', I: 'Ignored' };

  // File-type icons: a kind per extension, drawn by CSS (.ex-ic[data-kind]) as a small coloured glyph.
  const GLYPH = { js: 'JS', ts: 'TS', html: '<>', css: '#', json: '{}', md: 'M', dart: '◆', cs: 'C#', sql: 'SQL', yaml: '!', xml: '<>', git: '◆', ps1: '>_', sh: '$', py: 'Py', java: 'J', kt: 'Kt', go: 'Go', rs: 'Rs', php: 'php', pdf: 'PDF', zip: 'Z', bin: '01', lock: 'L', env: '=', txt: 'TXT' };
  const KIND_OF = {
    js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', tsx: 'ts', html: 'html', htm: 'html', cshtml: 'html', razor: 'html', vue: 'html', css: 'css', scss: 'css', less: 'css',
    json: 'json', jsonc: 'json', jsonl: 'json', arb: 'json', md: 'md', markdown: 'md', dart: 'dart', cs: 'cs', sql: 'sql', yml: 'yaml', yaml: 'yaml',
    xml: 'xml', csproj: 'xml', props: 'xml', targets: 'xml', xaml: 'xml', plist: 'xml', svg: 'img', png: 'img', jpg: 'img', jpeg: 'img', gif: 'img', webp: 'img', bmp: 'img', ico: 'img', avif: 'img',
    ps1: 'ps1', psm1: 'ps1', bat: 'ps1', cmd: 'ps1', sh: 'sh', bash: 'sh', zsh: 'sh', py: 'py', java: 'java', kt: 'kt', kts: 'kt', gradle: 'kt', go: 'go', rs: 'rs', php: 'php', pdf: 'pdf',
    zip: 'zip', gz: 'zip', tar: 'zip', '7z': 'zip', rar: 'zip', jar: 'zip', apk: 'zip', exe: 'bin', dll: 'bin', so: 'bin', dylib: 'bin', bin: 'bin', asar: 'bin', pdb: 'bin', lock: 'lock',
    txt: 'txt', log: 'txt', ini: 'env', toml: 'env', conf: 'env', cfg: 'env', properties: 'env',
  };
  function fileKind(name) {
    const n = String(name).toLowerCase();
    if (n === '.gitignore' || n === '.gitattributes' || n === '.gitmodules') return 'git';
    if (n === '.env' || n.startsWith('.env.')) return 'env';
    const ext = n.includes('.') ? n.slice(n.lastIndexOf('.') + 1) : '';
    return KIND_OF[ext] || 'file';
  }

  // Current-folder precedence: selected session → pending new-session folder → project filter. The
  // session wins so the explorer shows the folder of the conversation in front of the user, which on
  // an "All projects" window changes with the selection. vsFolder / pickNewCwd put the filter first.
  const explorerRoot = () => { const s = curSession(); return (s && s.project) || C.newFor || S.project || null; };

  // Called from renderShell on every render: cheap unless the folder changed.
  function syncExplorerRoot() {
    if (A.mode) return;
    const raw = explorerRoot();
    if (normPath(raw) === normPath(X.raw)) return;
    X.raw = raw;
    X.root = null;
    X.nodes.clear();
    X.expanded = new Set();
    X.selected = null;
    X.edit = null;
    X.error = null;
    X.lost = null;
    X.git = { ...X.git, files: {}, dirs: {}, repo: null };
    X.ver++;
    if (!raw) { window.stage.explorer.unwatch(); return; }
    loadRoot(raw);
  }

  async function loadRoot(raw) {
    const w = await window.stage.explorer.watch(raw);
    if (normPath(raw) !== normPath(X.raw)) return; // the folder changed while we waited
    if (!w.ok) { X.error = w.error; X.ver++; dirty(); return; }
    X.root = w.path;
    X.lost = w.lost || null;
    X.expanded = new Set(store.get(`explorer.open.${exKey(X.root)}`, []));
    X.nodes.set(exKey(X.root), { path: X.root, name: baseName(X.root), entries: null, loading: false });
    X.ver++;
    await loadDir(X.root);
    scheduleGit(0);
  }

  const saveExpanded = () => { if (X.root) store.set(`explorer.open.${exKey(X.root)}`, [...X.expanded].slice(-400)); };
  function dropNode(k) {
    for (const key of [...X.nodes.keys()]) if (key === k || key.startsWith(`${k}\\`)) { X.nodes.delete(key); X.expanded.delete(key); }
  }

  // Lists one folder (again). Child nodes are kept while they still exist; remembered expansions
  // below load as their folders appear.
  async function loadDir(p) {
    const k = exKey(p);
    let n = X.nodes.get(k);
    if (!n) { n = { path: p, name: baseName(p), entries: null, loading: false }; X.nodes.set(k, n); }
    if (n.loading) { n.again = true; return; }
    n.loading = true;
    const root = X.root;
    const r = await window.stage.explorer.list(root, p);
    n.loading = false;
    if (root !== X.root || X.nodes.get(k) !== n) return;
    if (!r.ok) {
      if (r.missing && k !== exKey(X.root)) dropNode(k); else n.error = r.error;
      X.ver++;
      dirty();
      return;
    }
    const keep = new Set();
    n.entries = r.entries.map((e) => { const ek = exKey(e.path); keep.add(ek); return { ...e, key: ek, rel: exRel(e.path) }; });
    n.error = null;
    for (const ck of [...X.nodes.keys()]) if (ck.startsWith(`${k}\\`) && ck.indexOf('\\', k.length + 1) < 0 && !keep.has(ck)) dropNode(ck);
    for (const e of n.entries) {
      if (!e.dir) continue;
      if (!X.nodes.has(e.key)) X.nodes.set(e.key, { path: e.path, name: e.name, entries: null, loading: false });
      if (X.expanded.has(e.key) && !X.nodes.get(e.key).entries) loadDir(e.path);
    }
    if (n.again) { n.again = false; loadDir(p); }
    X.ver++;
    dirty();
  }

  function exToggle(p, open) {
    const k = exKey(p);
    const want = open == null ? !X.expanded.has(k) : !!open;
    if (want) { X.expanded.add(k); const n = X.nodes.get(k); if (!n || !n.entries) loadDir(p); } else X.expanded.delete(k);
    saveExpanded();
    X.ver++;
    dirty();
  }

  // The rows on screen: a depth-first walk of the expanded folders, plus the inline New File / New
  // Folder input where it is being typed. Everything under an ignored folder is ignored too.
  function exRows() {
    const rows = [];
    const root = X.root && X.nodes.get(exKey(X.root));
    if (!root) return rows;
    const walk = (n, depth, inherit) => {
      if (X.edit && X.edit.kind === 'create' && X.edit.parent === exKey(n.path)) rows.push({ key: '\0new', edit: true, depth, dir: X.edit.dir });
      if (!n.entries) return;
      for (const e of n.entries) {
        const own = e.dir ? X.git.dirs[e.rel] : X.git.files[e.rel];
        const git = inherit === 'I' ? 'I' : own || null;
        const open = e.dir && X.expanded.has(e.key);
        rows.push({ key: e.key, path: e.path, name: e.name, dir: e.dir, depth, open, git });
        if (open) { const c = X.nodes.get(e.key); if (c) walk(c, depth + 1, git === 'I' ? 'I' : null); }
      }
    };
    walk(root, 0, null);
    return rows;
  }

  function renderExplorer() {
    if (A.mode) return;
    const panel = panelEl('explorer');
    if (!panel || panel.hidden) return;
    const tree = $('#exTree');
    const sig = `${X.ver}|${X.selected}|${X.root}|${X.raw}`;
    if (tree.dataset.sig === sig) return;
    tree.dataset.sig = sig;
    const has = !!X.raw;
    const empty = $('#exEmpty');
    if (empty.hidden !== has) empty.hidden = has;
    if (tree.hidden !== !has) tree.hidden = !has;
    const head = $('#exRoot');
    setText(head, has ? baseName(X.raw).toUpperCase() : 'No folder open');
    head.title = X.raw || '';
    const note = panel.querySelector('.ex-note');
    if (note) { const t = X.lost ? `Live refresh is off (${X.lost}). Use Refresh.` : ''; setText(note, t); if (note.hidden !== !t) note.hidden = !t; }
    if (!has) { tree.replaceChildren(); return; }
    if (X.error) { tree.replaceChildren(el('div', { class: 'ex-empty', text: X.error })); return; }
    sync(tree, exRows(), (r) => r.key, makeExRow, updateExRow);
    if (X.edit && !X.edit.focused) {
      const inp = tree.querySelector('.ex-input');
      if (inp) {
        X.edit.focused = true;
        inp.focus();
        if (X.edit.kind === 'rename') { const dot = X.edit.name.lastIndexOf('.'); inp.setSelectionRange(0, dot > 0 ? dot : X.edit.name.length); }
      }
    }
  }

  function makeExRow(r) {
    if (r.edit) {
      return el('div', { class: 'ex-row editing', role: 'treeitem' },
        el('span', { class: 'ex-chev' }), el('span', { class: 'ex-ic' }), el('span', { class: 'ex-name' }, exInput('')));
    }
    const row = el('div', { class: 'ex-row', role: 'treeitem', tabindex: '-1' },
      el('span', { class: 'ex-chev', onclick: (e) => { e.stopPropagation(); if (row._r.dir) exToggle(row._r.path); } }),
      el('span', { class: 'ex-ic' }), el('span', { class: 'ex-name' }), el('span', { class: 'ex-badge' }));
    row.addEventListener('click', () => exClick(row._r));
    row.addEventListener('dblclick', () => { if (!row._r.dir) openFile(row._r.path, { pin: true, focus: true }); });
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); X.selected = row._r.key; X.ver++; renderExplorer(); exMenu(e, row._r); });
    return row;
  }
  function updateExRow(row, r) {
    row._r = r;
    setVar(row, '--depth', String(r.depth));
    const ic = row.querySelector('.ex-ic');
    const kind = r.dir ? (r.open ? 'folder-open' : 'folder') : fileKind(r.name || '');
    if (ic.dataset.kind !== kind) { ic.dataset.kind = kind; ic.dataset.glyph = GLYPH[kind] || ''; }
    if (r.edit) return;
    toggle(row, 'dir', r.dir);
    toggle(row, 'open', r.open);
    toggle(row, 'sel', X.selected === r.key);
    const editing = !!(X.edit && X.edit.kind === 'rename' && X.edit.key === r.key);
    toggle(row, 'editing', editing);
    for (const g of ['M', 'U', 'A', 'D', 'R', 'C', 'I']) toggle(row, `g-${g}`, r.git === g);
    row.setAttribute('aria-level', String(r.depth + 1));
    if (r.dir) row.setAttribute('aria-expanded', String(r.open)); else row.removeAttribute('aria-expanded');
    row.setAttribute('aria-selected', String(X.selected === r.key));
    const name = row.querySelector('.ex-name');
    if (editing) { if (!name.querySelector('input')) name.replaceChildren(exInput(X.edit.name)); } else setText(name, r.name);
    setText(row.querySelector('.ex-badge'), r.git && r.git !== 'I' ? (r.dir ? '•' : r.git) : '');
    const title = r.git ? `${r.path} · ${GIT_LABEL[r.git]}` : r.path;
    if (row.title !== title) row.title = title;
  }

  // Single click: a folder opens or closes, a file opens as a preview (focus stays in the tree).
  function exClick(r) {
    X.selected = r.key;
    X.ver++;
    if (r.dir) exToggle(r.path); else { openFile(r.path, { pin: false }); dirty(); }
  }
  function exScrollTo(key) { const n = [...$('#exTree').children].find((c) => c.dataset.k === key); if (n) n.scrollIntoView({ block: 'nearest' }); }

  // Keyboard on the tree: arrows move and open/close, Enter opens, Space previews, F2 renames,
  // Delete moves to the Recycle Bin.
  function exKeydown(e) {
    if (X.edit || e.ctrlKey || e.altKey || e.metaKey) return;
    const rows = [...$('#exTree').querySelectorAll('.ex-row')].map((n) => n._r).filter((r) => r && !r.edit);
    if (!rows.length) return;
    const i = rows.findIndex((r) => r.key === X.selected);
    const cur = i >= 0 ? rows[i] : null;
    const go = (j) => { const r = rows[Math.max(0, Math.min(rows.length - 1, j))]; X.selected = r.key; X.ver++; renderExplorer(); exScrollTo(r.key); };
    switch (e.key) {
      case 'ArrowDown': go(i + 1); break;
      case 'ArrowUp': go(i <= 0 ? 0 : i - 1); break;
      case 'Home': go(0); break;
      case 'End': go(rows.length - 1); break;
      case 'ArrowRight': if (cur && cur.dir) { if (!cur.open) exToggle(cur.path, true); else go(i + 1); } break;
      case 'ArrowLeft':
        if (cur && cur.dir && cur.open) exToggle(cur.path, false);
        else if (cur) { const pk = exKey(exParent(cur.path)); const j = rows.findIndex((r) => r.key === pk); if (j >= 0) go(j); }
        break;
      case 'Enter': if (cur) { if (cur.dir) exToggle(cur.path); else openFile(cur.path, { pin: true, focus: true }); } break;
      case ' ': if (cur && !cur.dir) openFile(cur.path, { pin: false }); break;
      case 'F2': if (cur) exBeginRename(cur); break;
      case 'Delete': if (cur) exDelete(cur); break;
      default: return;
    }
    e.preventDefault();
  }

  // Shows a file in the tree: expands the folders above it, selects it and scrolls to it.
  async function exReveal(p) {
    if (!X.root || !p) return;
    const rel = exRel(p);
    if (!rel) return;
    const parts = String(p).slice(X.root.length + 1).split(/[\\/]/).filter(Boolean);
    let cur = X.root;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = `${cur}\\${parts[i]}`;
      const k = exKey(cur);
      X.expanded.add(k);
      const n = X.nodes.get(k);
      if (!n || !n.entries) await loadDir(cur);
    }
    saveExpanded();
    X.selected = exKey(p);
    X.ver++;
    renderExplorer();
    exScrollTo(exKey(p));
  }
  async function exRevealDir(dirPath) {
    if (!X.root) return;
    activate('explorer');
    if (exKey(dirPath) !== exKey(X.root)) { await exReveal(dirPath); exToggle(dirPath, true); }
  }

  // The folder a header button acts on: the selected folder, the selected file's folder, or the root.
  function exSelDir() {
    const n = X.selected && X.nodes.get(X.selected);
    if (n) return n.path;
    if (X.selected) for (const node of X.nodes.values()) if (node.entries && node.entries.some((x) => x.key === X.selected)) return node.path;
    return X.root;
  }
  function exEntry(p) {
    const k = exKey(p);
    for (const node of X.nodes.values()) if (node.entries) { const e = node.entries.find((x) => x.key === k); if (e) return e; }
    return null;
  }
  function exRefresh() {
    if (!X.root) return;
    X.lost = null;
    for (const [k, n] of X.nodes) if (n.entries && (k === exKey(X.root) || X.expanded.has(k))) loadDir(n.path);
    scheduleGit(0);
    window.stage.explorer.watch(X.root).then((w) => { if (w.ok && w.lost) { X.lost = w.lost; X.ver++; dirty(); } });
  }

  // ── Inline New File / New Folder / Rename: an input in the row; Enter commits, Escape cancels, an
  // error from the main process shows under the input and keeps it open.
  function exInput(value) {
    const inp = el('input', {
      class: 'ex-input', type: 'text', value, spellcheck: 'false', 'aria-label': X.edit && X.edit.kind === 'rename' ? 'New name' : 'Name',
      onkeydown: (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); exCommitEdit(inp); } else if (e.key === 'Escape') { e.preventDefault(); exCancelEdit(); }
      },
      onblur: () => { setTimeout(() => { if (X.edit && !X.edit.done && !X.edit.busy && document.activeElement !== inp) { if (inp.value.trim()) exCommitEdit(inp); else exCancelEdit(); } }, 0); },
      oninput: () => exShowErr(inp, null),
    });
    return inp;
  }
  function exShowErr(inp, msg) {
    const row = inp.closest('.ex-row');
    if (!row) return;
    let e = row.querySelector('.ex-err');
    if (!msg) { if (e) e.remove(); return; }
    if (!e) { e = el('div', { class: 'ex-err', role: 'alert' }); row.append(e); }
    setText(e, msg);
  }
  function exBeginCreate(parentPath, dir) {
    if (!X.root) return;
    const pk = exKey(parentPath);
    if (pk !== exKey(X.root) && !X.expanded.has(pk)) exToggle(parentPath, true);
    X.edit = { kind: 'create', parent: pk, parentPath, dir: !!dir, focused: false };
    X.ver++;
    dirty();
  }
  function exBeginRename(r) {
    X.edit = { kind: 'rename', key: r.key, path: r.path, name: r.name, dir: r.dir, focused: false };
    X.selected = r.key;
    X.ver++;
    dirty();
  }
  const exBeginRenameAt = (p) => { const e = exEntry(p); if (e) exBeginRename(e); };
  function exCancelEdit() {
    if (!X.edit) return;
    X.edit = null;
    X.ver++;
    dirty();
    $('#exTree').focus();
  }
  async function exCommitEdit(inp) {
    const ed = X.edit;
    if (!ed || ed.busy) return;
    const name = inp.value.trim();
    if (!name || (ed.kind === 'rename' && name === ed.name)) { exCancelEdit(); return; }
    ed.busy = true;
    const r = ed.kind === 'create'
      ? await window.stage.explorer.create({ root: X.root, parent: ed.parentPath, name, kind: ed.dir ? 'dir' : 'file' })
      : await window.stage.explorer.rename({ root: X.root, from: ed.path, name });
    ed.busy = false;
    if (X.edit !== ed) return;
    if (!r.ok) { exShowErr(inp, r.error); inp.focus(); return; }
    ed.done = true;
    X.edit = null;
    if (ed.kind === 'rename') retargetDocs(ed.path, r.path);
    await loadDir(ed.kind === 'create' ? ed.parentPath : exParent(ed.path));
    X.selected = exKey(r.path);
    X.ver++;
    if (ed.kind === 'create' && !ed.dir) openFile(r.path, { pin: true, focus: true }); else $('#exTree').focus();
    scheduleGit(150);
    dirty();
  }

  async function exDelete(r) {
    const ok = await confirmSheet({
      title: `Delete ${r.name}?`,
      text: r.dir ? 'The folder and everything in it move to the Recycle Bin.' : 'The file moves to the Recycle Bin.',
      buttons: [{ label: 'Move to Recycle Bin', value: true, cls: 'primary' }, { label: 'Cancel', value: false }],
    });
    if (!ok) return;
    const res = await window.stage.explorer.trash({ root: X.root, path: r.path });
    if (!res.ok) { showBanner(res.error); return; }
    // Open tabs on the deleted path close; one with unsaved changes stays and says the file is gone.
    for (const d of [...E.docs.values()]) {
      if (d.key !== r.key && !d.key.startsWith(`${r.key}\\`)) continue;
      if (d.dirty) { d.missing = true; } else closeFileTab(d.path, { force: true });
    }
    if (X.selected === r.key) X.selected = null;
    await loadDir(exParent(r.path));
    scheduleGit(150);
    X.ver++;
    dirty();
    $('#exTree').focus();
  }

  // Right-click menu, the same items as VS Code's Explorer. r is a row, or null for the root.
  function exMenu(e, r) {
    closeCtx();
    const node = r || { path: X.root, name: baseName(X.root), dir: true, root: true, key: exKey(X.root) };
    const item = (label, fn, key) => el('button', { class: 'menu-item', role: 'menuitem', onclick: () => { closeCtx(); fn(); } },
      el('span', { class: 'lbl', text: label }), key ? el('span', { class: 'key', text: key }) : null);
    const parent = node.dir ? node.path : exParent(node.path);
    const items = [
      item('New File…', () => exBeginCreate(parent, false)), item('New Folder…', () => exBeginCreate(parent, true)), el('hr'),
      item('Open in VS Code', () => openVsPath(node.path)), item('Reveal in File Explorer', () => window.stage.explorer.reveal(node.path)), el('hr'),
      item('Copy Path', () => window.stage.copy(node.path)), item('Copy Relative Path', () => window.stage.copy(node.root ? '.' : exRelDisplay(node.path))),
    ];
    if (!node.root) items.push(el('hr'), item('Rename…', () => exBeginRename(node), 'F2'), item('Delete', () => exDelete(node), 'Delete'));
    const m = el('div', { class: 'menu ctx', role: 'menu', style: `left:${e.clientX}px;top:${e.clientY}px` }, ...items);
    document.body.append(m);
    const b = m.getBoundingClientRect();
    if (b.right > window.innerWidth) m.style.left = `${Math.max(4, window.innerWidth - b.width - 4)}px`;
    if (b.bottom > window.innerHeight) m.style.top = `${Math.max(4, window.innerHeight - b.height - 4)}px`;
    m.querySelector('.menu-item').focus();
  }
  const exMenuAt = (p) => { const row = [...$('#exTree').children].find((c) => c.dataset.k === exKey(p)); const b = row ? row.getBoundingClientRect() : { left: 60, bottom: 80 }; exMenu({ clientX: b.left + 40, clientY: b.bottom }, p ? exEntry(p) : null); };

  // ── Git badges: one status call per root change, after every edit here, and after disk changes
  // (debounced). A folder carries the strongest letter of its children; ignored entries grey out.
  function scheduleGit(ms = 400) {
    if (!X.root) return;
    clearTimeout(X.git.timer);
    X.git.timer = setTimeout(refreshGit, ms);
  }
  async function refreshGit() {
    if (!X.root) return;
    if (X.git.busy) { X.git.again = true; return; }
    X.git.busy = true;
    const root = X.root;
    const r = await window.stage.explorer.gitStatus(root);
    X.git.busy = false;
    if (root !== X.root) return;
    if (r.ok) {
      X.git.files = r.files || {};
      X.git.dirs = r.dirs || {};
      X.git.repo = r.repo || null;
      X.ver++;
      $('#tabs').dataset.sig = '';
      dirty();
    }
    if (X.git.again) { X.git.again = false; scheduleGit(300); }
  }

  // ── Live refresh: the watcher names what changed; only open folders are listed again, open files
  // are checked against the disk, and git runs once the burst is over.
  function onExplorerChanged(ev) {
    if (G.live) ghSchedule(600); // the GitHub tab re-reads its status too
    if (!X.root || normPath(ev.root) !== exKey(X.root)) return;
    if (ev.lost) { X.lost = ev.lost; X.ver++; dirty(); return; }
    const rootK = exKey(X.root);
    const stale = new Set();
    if (ev.all) { stale.add(rootK); for (const k of X.expanded) stale.add(k); }
    else for (const p of ev.paths) { const pk = exKey(exParent(p)); if (pk === rootK || X.expanded.has(pk)) stale.add(pk); }
    for (const k of stale) { const n = X.nodes.get(k); if (n && n.entries) loadDir(n.path); }
    if (ev.all) for (const d of E.docs.values()) checkDocOnDisk(d);
    else for (const p of ev.paths) { const d = E.docs.get(exKey(p)); if (d) checkDocOnDisk(d); }
    if (ev.git || ev.all || ev.paths.length) scheduleGit(400);
  }

  function wireExplorer() {
    const tree = $('#exTree');
    tree.before(el('div', { class: 'ex-note', hidden: true }));
    $('#exNewFile').addEventListener('click', () => exBeginCreate(exSelDir(), false));
    $('#exNewFolder').addEventListener('click', () => exBeginCreate(exSelDir(), true));
    $('#exRefresh').addEventListener('click', exRefresh);
    $('#exCollapse').addEventListener('click', () => { X.expanded = new Set(); saveExpanded(); X.ver++; dirty(); });
    $('#exPick').addEventListener('click', (e) => { e.stopPropagation(); showChatTab(); openSessionsMenu(); });
    tree.addEventListener('keydown', exKeydown);
    tree.addEventListener('contextmenu', (e) => { if (e.target === tree) { e.preventDefault(); exMenu(e, null); } });
    tree.addEventListener('click', (e) => { if (e.target === tree && X.selected) { X.selected = null; X.ver++; dirty(); } });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Editor: file tabs with Monaco ────────────────────────────────────
  // Files open as tabs beside the session tabs ("file:<path>" entries in S.ui.tabs; S.ui.file is the
  // active one, S.ui.preview the single-click preview). One Monaco editor (the editor VS Code is built
  // on) shows the active file's model; models live in E.docs until the tab closes. Monaco loads from
  // node_modules on the first file open. The page is file://, which cannot start web workers, so
  // Monaco runs its language services on the main thread; the heavy TypeScript checks are off.
  const FILE = 'file:';
  const isFileTab = (k) => typeof k === 'string' && k.startsWith(FILE);
  const fileTabs = () => (S.ui ? S.ui.tabs.filter(isFileTab) : []);
  const E = { monaco: null, loading: null, editor: null, docs: new Map(), focusNext: false };
  const MONACO_BASE = new URL('../node_modules/monaco-editor/min/', location.href).href;
  const LANG_EXT = {
    '.jsonc': 'json', '.jsonl': 'json', '.arb': 'json', '.webmanifest': 'json', '.yml': 'yaml', '.gradle': 'kotlin', '.kts': 'kotlin', '.nuspec': 'xml', '.plist': 'xml',
    '.sln': 'ini', '.toml': 'ini', '.env': 'ini', '.properties': 'ini', '.gitignore': 'ini', '.gitattributes': 'ini', '.editorconfig': 'ini', '.lock': 'yaml', '.txt': 'plaintext', '.log': 'plaintext',
  };
  function langFor(p) {
    const name = baseName(p).toLowerCase();
    const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
    if (name === 'dockerfile') return 'dockerfile';
    for (const l of E.monaco.languages.getLanguages()) {
      if ((l.filenames || []).includes(name)) return l.id;
      if (ext && (l.extensions || []).includes(ext)) return l.id;
    }
    return LANG_EXT[ext] || LANG_EXT[name] || 'plaintext';
  }

  function ensureMonaco() {
    if (E.monaco) return Promise.resolve(E.monaco);
    if (E.loading) return E.loading;
    E.loading = new Promise((resolve, reject) => {
      // A blob worker that pulls Monaco's worker code from the app folder; when the file: page may not
      // do that, Monaco logs "Could not create web worker(s)" and runs the services on the main thread.
      window.MonacoEnvironment = {
        getWorkerUrl: () => URL.createObjectURL(new Blob([
          `self.MonacoEnvironment={baseUrl:${JSON.stringify(MONACO_BASE)}};importScripts(${JSON.stringify(`${MONACO_BASE}vs/base/worker/workerMain.js`)});`,
        ], { type: 'text/javascript' })),
      };
      const fail = (e) => { E.loading = null; reject(e instanceof Error ? e : new Error(String((e && e.message) || e))); };
      ensureAmd().then((req) => {
        req(['vs/editor/editor.main'], () => { E.monaco = window.monaco; setupMonaco(E.monaco); resolve(E.monaco); }, fail);
      }, fail);
    });
    return E.loading;
  }
  // Monaco's AMD loader, which the terminal's xterm.js also loads through: once the loader is on the
  // page, a UMD script added with a plain <script> tag would register as an anonymous AMD module.
  let amdLoading = null;
  function ensureAmd() {
    if (amdLoading) return amdLoading;
    amdLoading = new Promise((resolve, reject) => {
      const s = el('script', { src: `${MONACO_BASE}vs/loader.js` });
      s.onerror = () => { amdLoading = null; reject(new Error('monaco-editor is not installed (run npm install)')); };
      s.onload = () => {
        window.require.config({ paths: { vs: `${MONACO_BASE}vs`, ...XTERM_PATHS } });
        resolve(window.require);
      };
      document.head.append(s);
    });
    return amdLoading;
  }
  function setupMonaco(m) {
    m.editor.defineTheme('cas', {
      base: 'vs-dark', inherit: true, rules: [],
      colors: {
        'editor.background': '#1f1f1f', 'editor.lineHighlightBackground': '#2a2d2e', 'editorLineNumber.foreground': '#6e6e6e', 'editorLineNumber.activeForeground': '#cccccc',
        'editor.selectionBackground': '#264f78', 'editorGutter.background': '#1f1f1f', 'minimap.background': '#1f1f1f', 'editorWidget.background': '#202020', 'editorWidget.border': '#2b2b2b',
        'input.background': '#313131', 'focusBorder': '#d97757', 'editorIndentGuide.background1': '#404040', 'editorIndentGuide.activeBackground1': '#707070', 'scrollbarSlider.background': '#79797966',
      },
    });
    // The TypeScript service's checks are the heavy part, and without web workers they would run on the
    // UI thread; colouring and editing do not need them.
    const ts = m.languages.typescript;
    if (ts) for (const d of [ts.javascriptDefaults, ts.typescriptDefaults]) d.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true, noSuggestionDiagnostics: true });
  }
  function ensureEditor() {
    if (E.editor) return E.editor;
    const m = E.monaco;
    E.editor = m.editor.create($('#edHost'), {
      model: null, theme: 'cas', automaticLayout: true, fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace', fontSize: 13, fontLigatures: true,
      minimap: { enabled: true }, renderWhitespace: 'selection', scrollBeyondLastLine: false, smoothScrolling: true, cursorBlinking: 'smooth',
      bracketPairColorization: { enabled: true }, padding: { top: 6 }, mouseWheelZoom: true, roundedSelection: false,
    });
    // The app's shortcuts, bound again inside Monaco (which owns the keys while it has focus).
    E.editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => { if (S.ui.file) saveDoc(S.ui.file); });
    E.editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyL, () => { if (C.ui) { showChatTab(); C.ui.ta.focus(); } });
    E.editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyB, () => setSideOpen(!S.ui.sideOpen));
    E.editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyJ, () => setDockOpen(!S.ui.dockOpen));
    E.editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.Backquote, () => termToggle());
    E.editor.addCommand(m.KeyMod.CtrlCmd | m.KeyMod.Shift | m.KeyCode.KeyE, () => { activate('explorer'); $('#exTree').focus(); });
    return E.editor;
  }

  // ── Tabs
  function openFile(p, opts = {}) {
    if (!S.ui || A.solo || !p) return;
    const id = FILE + p;
    const pin = !!opts.pin;
    const exists = S.ui.tabs.includes(id);
    if (!exists) {
      const prev = S.ui.preview;
      const pdoc = prev ? E.docs.get(exKey(prev)) : null;
      // A single-click open takes over the preview tab unless that one has unsaved changes.
      const slot = !pin && prev && prev !== p && S.ui.tabs.includes(FILE + prev) && !(pdoc && pdoc.dirty) ? S.ui.tabs.indexOf(FILE + prev) : -1;
      if (slot >= 0) { disposeDoc(prev); S.ui.tabs[slot] = id; }
      else { // to the right of the active tab, as in VS Code
        const after = editorTab() === 'editor' && S.ui.file ? S.ui.tabs.indexOf(FILE + S.ui.file) : S.selected ? S.ui.tabs.indexOf(S.selected) : -1;
        S.ui.tabs.splice(after >= 0 ? after + 1 : S.ui.tabs.length, 0, id);
      }
    }
    if (pin) { if (S.ui.preview === p) S.ui.preview = null; } else if (!exists) S.ui.preview = p;
    showFileTab(p, opts.focus);
  }
  function showFileTab(p, focus) {
    S.ui.file = p;
    S.ui.tab = 'editor';
    E.focusNext = !!focus;
    saveShell();
    $('#tabs').dataset.sig = '';
    renderShell();
    dirty();
    if (shown('explorer')) exReveal(p);
    loadDoc(p);
  }
  function pinTab(p) {
    if (S.ui.preview !== p) return;
    S.ui.preview = null;
    saveShell();
    $('#tabs').dataset.sig = '';
    renderShell();
  }
  function showChatTab() {
    if (!S.ui || S.ui.tab === 'chat') return;
    S.ui.tab = 'chat';
    saveShell();
    renderShell();
    dirty();
  }
  // Closing a file with unsaved changes asks first. The neighbour tab (left first) takes over.
  async function closeFileTab(p, opts = {}) {
    const id = FILE + p;
    if (!S.ui.tabs.includes(id)) return true;
    const d = E.docs.get(exKey(p));
    if (d && d.dirty && !opts.force) {
      const r = await confirmSheet({
        title: `Save changes to ${baseName(p)}?`, text: 'Your changes will be lost if you don\'t save them.',
        buttons: [{ label: 'Save', value: 'save', cls: 'primary' }, { label: 'Don\'t Save', value: 'drop' }, { label: 'Cancel', value: null }],
      });
      if (!r) return false;
      if (r === 'save' && !(await saveDoc(p))) return false;
    }
    const j = S.ui.tabs.indexOf(id);
    if (j < 0) return true;
    const wasActive = editorTab() === 'editor' && S.ui.file === p;
    S.ui.tabs.splice(j, 1);
    if (S.ui.preview === p) S.ui.preview = null;
    disposeDoc(p);
    if (S.ui.file === p) {
      const next = S.ui.tabs.slice(0, j).reverse().concat(S.ui.tabs.slice(j)).find((k) => isFileTab(k) || tabSession(k));
      S.ui.file = null;
      if (wasActive) {
        if (next && isFileTab(next)) { S.ui.file = next.slice(FILE.length); S.ui.tab = 'editor'; loadDoc(S.ui.file); }
        else { S.ui.tab = 'chat'; if (next && S.selected !== next) select(next); }
      } else { const f = fileTabs()[0]; S.ui.file = f ? f.slice(FILE.length) : null; }
    }
    saveShell();
    $('#tabs').dataset.sig = '';
    renderShell();
    dirty();
    return true;
  }
  function closeActiveTab() {
    closeCtx();
    closeMenus();
    if (editorTab() === 'editor' && S.ui.file) { closeFileTab(S.ui.file); return; }
    if (S.selected && S.ui.tabs.includes(S.selected)) closeSessionTab(S.selected);
  }
  // The tab strip as drawn: S.ui.tabs, then the untitled Claude Code tab when nothing is selected.
  function tabOrder() {
    const o = [];
    for (const k of S.ui.tabs) if (isFileTab(k) || tabSession(k)) o.push(k);
    if (!S.selected) o.push('chat');
    return o;
  }
  function activateTab(id) {
    if (id === 'chat') { select(null); showChatTab(); } else if (isFileTab(id)) showFileTab(id.slice(FILE.length), true); else { select(id); showChatTab(); }
  }
  // Shortcuts the main process forwards (before the default menu sees them): Ctrl+W closes the active
  // tab, Ctrl+T starts a new session, Ctrl+1…9 pick a tab by position (9 = the last one).
  function keyCommand(cmd) {
    if (A.solo || !S.ui) return;
    if (cmd === 'close-tab') { closeActiveTab(); return; }
    if (cmd === 'new-session') { newSession(); return; }
    const m = /^tab:([1-9])$/.exec(String(cmd));
    if (!m) return;
    const order = tabOrder();
    const n = Number(m[1]);
    const id = n === 9 ? order[order.length - 1] : order[n - 1];
    if (id) activateTab(id);
  }
  function openVsPath(p) { window.stage.explorer.openVs(p).then((r) => { if (!r.ok) showBanner(r.error); }); }

  // ── Documents
  async function loadDoc(p) {
    const k = exKey(p);
    let d = E.docs.get(k);
    if (d) return d;
    d = { path: p, key: k, loading: true, kind: null, model: null, view: null, saved: 0, mtimeMs: 0, size: 0, bom: false, eol: '\n', dirty: false, conflict: false, missing: false, error: null, saveError: null, dataUrl: null, sub: null, saving: false };
    E.docs.set(k, d);
    const r = await window.stage.explorer.read(p);
    if (E.docs.get(k) !== d) return d; // closed meanwhile
    if (!r.ok) { d.kind = 'error'; d.error = r.error; d.missing = !!r.missing; }
    else {
      d.mtimeMs = r.mtimeMs;
      d.size = r.size;
      if (r.image) { d.kind = 'image'; d.dataUrl = r.dataUrl; } else if (r.binary) d.kind = 'binary'; else if (r.tooLarge) d.kind = 'large';
      else {
        d.kind = 'text';
        d.bom = !!r.bom;
        d.eol = r.eol;
        try { await ensureMonaco(); } catch (e) { d.kind = 'error'; d.error = `The editor could not load: ${e.message}`; }
        if (E.docs.get(k) !== d) return d;
        if (d.kind === 'text') makeModel(d, r.text);
      }
    }
    d.loading = false; // only now: a text doc is "loaded" once Monaco and its model exist
    $('#tabs').dataset.sig = '';
    renderShell();
    dirty();
    return d;
  }
  function makeModel(d, text) {
    const m = E.monaco;
    const uri = m.Uri.file(d.path);
    const old = m.editor.getModel(uri);
    if (old) old.dispose();
    d.model = m.editor.createModel(text, langFor(d.path), uri);
    d.model.setEOL(d.eol === '\r\n' ? m.editor.EndOfLineSequence.CRLF : m.editor.EndOfLineSequence.LF);
    d.saved = d.model.getAlternativeVersionId();
    d.dirty = false;
    d.sub = d.model.onDidChangeContent(() => {
      const was = d.dirty;
      d.dirty = d.model.getAlternativeVersionId() !== d.saved;
      if (d.dirty && S.ui.preview === d.path) { S.ui.preview = null; saveShell(); }
      if (was !== d.dirty) { $('#tabs').dataset.sig = ''; renderShell(); }
    });
  }
  function disposeDoc(p) {
    const k = exKey(p);
    const d = E.docs.get(k);
    if (!d) return;
    E.docs.delete(k);
    if (d.sub) d.sub.dispose();
    if (d.model) { if (E.editor && E.editor.getModel() === d.model) E.editor.setModel(null); d.model.dispose(); }
  }
  // Writes the model back with the file's own BOM and line endings. The main process refuses when the
  // file changed on disk meanwhile; the notice then offers Reload or Overwrite.
  async function saveDoc(p, opts = {}) {
    const d = E.docs.get(exKey(p));
    if (!d || d.kind !== 'text' || !d.model || d.saving) return false;
    d.saving = true;
    const ver = d.model.getAlternativeVersionId();
    const r = await window.stage.explorer.write({ path: d.path, text: d.model.getValue(), mtimeMs: d.missing ? null : d.mtimeMs, bom: d.bom, force: !!opts.force });
    d.saving = false;
    if (!r.ok) {
      if (r.conflict) d.conflict = true; else d.saveError = `Could not save: ${r.error}`;
      renderShell();
      return false;
    }
    d.mtimeMs = r.mtimeMs;
    d.size = r.size;
    d.saved = ver;
    d.dirty = d.model.getAlternativeVersionId() !== ver;
    d.conflict = false;
    d.missing = false;
    d.saveError = null;
    if (S.ui.preview === p) S.ui.preview = null;
    saveShell();
    $('#tabs').dataset.sig = '';
    renderShell();
    dirty();
    scheduleGit(150);
    return true;
  }
  async function reloadDoc(d) {
    const r = await window.stage.explorer.read(d.path);
    if (E.docs.get(d.key) !== d) return;
    if (!r.ok) { d.missing = !!r.missing; renderShell(); return; }
    if (d.kind === 'text' && d.model && typeof r.text === 'string') {
      const m = E.monaco;
      d.model.pushEditOperations([], [{ range: d.model.getFullModelRange(), text: r.text }], () => null);
      d.model.setEOL(r.eol === '\r\n' ? m.editor.EndOfLineSequence.CRLF : m.editor.EndOfLineSequence.LF);
      d.eol = r.eol;
      d.bom = !!r.bom;
      d.saved = d.model.getAlternativeVersionId();
      d.dirty = false;
    } else if (d.kind !== 'text') { d.dataUrl = r.dataUrl || null; $('#edView').dataset.sig = ''; }
    d.mtimeMs = r.mtimeMs;
    d.size = r.size;
    d.conflict = false;
    d.missing = false;
    $('#tabs').dataset.sig = '';
    renderShell();
    dirty();
  }
  // After a disk change: a clean file reloads quietly, an edited one gets the conflict notice.
  async function checkDocOnDisk(d) {
    if (d.loading) return;
    const r = await window.stage.explorer.stat(d.path);
    if (E.docs.get(d.key) !== d) return;
    if (!r.ok) { if (r.missing && !d.missing) { d.missing = true; renderShell(); } return; }
    if (Math.abs(r.mtimeMs - d.mtimeMs) < 1 && r.size === d.size) { if (d.missing) { d.missing = false; renderShell(); } return; }
    if (d.kind !== 'text' || !d.dirty) reloadDoc(d); else { d.conflict = true; renderShell(); }
  }
  // A rename in the tree moves the open tabs with it. A model's URI is fixed, so the text moves to a
  // new model and the unsaved state comes along.
  function retargetDocs(from, to) {
    const fk = exKey(from);
    for (const d of [...E.docs.values()]) {
      if (d.key !== fk && !d.key.startsWith(`${fk}\\`)) continue;
      const np = to + d.path.slice(from.length);
      const i = S.ui.tabs.indexOf(FILE + d.path);
      if (i >= 0) S.ui.tabs[i] = FILE + np;
      if (S.ui.file === d.path) S.ui.file = np;
      if (S.ui.preview === d.path) S.ui.preview = np;
      E.docs.delete(d.key);
      d.path = np;
      d.key = exKey(np);
      E.docs.set(d.key, d);
      if (d.model) {
        const text = d.model.getValue();
        const showing = E.editor && E.editor.getModel() === d.model;
        const view = showing ? E.editor.saveViewState() : d.view;
        const wasDirty = d.dirty;
        if (d.sub) d.sub.dispose();
        if (showing) E.editor.setModel(null);
        d.model.dispose();
        makeModel(d, text);
        d.view = view;
        if (wasDirty) { d.saved = -1; d.dirty = true; }
      }
    }
    saveShell();
    $('#tabs').dataset.sig = '';
    renderShell();
  }

  // ── Drawing the editor panel: breadcrumbs, a notice bar, Monaco or an image / binary view.
  function renderEditor() {
    if (A.mode) return;
    const panel = panelEl('editor');
    if (!panel || panel.hidden) return;
    const p = S.ui.file;
    const host = $('#edHost');
    const view = $('#edView');
    const notice = $('#edNotice');
    const d = p ? E.docs.get(exKey(p)) : null;
    renderCrumbs(p, d);
    if (!p) { host.hidden = true; view.hidden = true; notice.hidden = true; return; }
    if (!d || d.loading) {
      if (!d) loadDoc(p);
      notice.hidden = true;
      showView(view, host, `loading|${p}`, el('div', { class: 'muted', text: 'Opening…' }));
      return;
    }
    renderNotice(notice, d);
    if (d.kind !== 'text') { showView(view, host, `${d.kind}|${d.path}|${d.mtimeMs}|${d.error || ''}`, viewFor(d)); return; }
    if (!E.monaco || !d.model) { showView(view, host, `loading|${p}`, el('div', { class: 'muted', text: 'Opening…' })); return; }
    view.hidden = true;
    host.hidden = false;
    const ed = ensureEditor();
    if (ed.getModel() !== d.model) {
      for (const o of E.docs.values()) if (o.model && o.model === ed.getModel()) o.view = ed.saveViewState();
      ed.setModel(d.model);
      if (d.view) ed.restoreViewState(d.view);
    }
    if (E.focusNext) { E.focusNext = false; ed.focus(); }
  }
  function showView(view, host, sig, node) {
    host.hidden = true;
    view.hidden = false;
    if (view.dataset.sig !== sig) { view.dataset.sig = sig; view.replaceChildren(node); }
  }
  function viewFor(d) {
    const name = baseName(d.path);
    const open = el('button', { class: 'btn sm', onclick: () => openVsPath(d.path) }, 'Open in VS Code');
    const reveal = el('button', { class: 'btn sm', onclick: () => window.stage.explorer.reveal(d.path) }, 'Reveal in File Explorer');
    if (d.kind === 'image') return el('div', { class: 'ed-img' }, el('img', { src: d.dataUrl, alt: name }), el('div', { class: 'small muted', text: `${name} · ${fmtBytes(d.size)}` }));
    const why = d.kind === 'binary' ? 'This file is binary, so it cannot be edited here.'
      : d.kind === 'large' ? `This file is ${fmtBytes(d.size)}, larger than the editor opens here.`
        : d.error || 'This file could not be opened.';
    return el('div', { class: 'ed-msg' }, el('b', { text: name }), el('p', { class: 'muted', text: why }), el('div', { class: 'row' }, open, reveal));
  }
  function renderNotice(box, d) {
    const kind = d.conflict ? 'conflict' : d.missing ? 'missing' : d.saveError ? 'error' : null;
    const sig = kind ? `${kind}|${d.path}|${d.saveError || ''}` : '';
    if (box.dataset.sig === sig) { if (box.hidden !== !kind) box.hidden = !kind; return; }
    box.dataset.sig = sig;
    box.hidden = !kind;
    if (!kind) return;
    toggle(box, 'danger', kind === 'error');
    const btn = (label, fn, cls) => el('button', { class: `btn sm${cls ? ` ${cls}` : ''}`, onclick: fn }, label);
    if (kind === 'conflict') box.replaceChildren(el('span', { class: 'grow', text: 'This file changed on disk since you opened it.' }), btn('Reload from disk', () => reloadDoc(d)), btn('Overwrite', () => saveDoc(d.path, { force: true }), 'primary'));
    else if (kind === 'missing') box.replaceChildren(el('span', { class: 'grow', text: 'This file was deleted or moved on disk.' }), btn('Save anyway', () => saveDoc(d.path, { force: true }), 'primary'), btn('Close', () => closeFileTab(d.path, { force: true })));
    else box.replaceChildren(el('span', { class: 'grow', text: d.saveError }), btn('Dismiss', () => { d.saveError = null; renderShell(); }));
  }
  // Breadcrumbs from the root; a segment reveals that folder (or file) in the tree.
  function renderCrumbs(p, d) {
    const box = $('#edCrumbs');
    const meta = d && d.kind === 'text' ? `${d.eol === '\r\n' ? 'CRLF' : 'LF'} · UTF-8${d.bom ? ' with BOM' : ''} · ${fmtBytes(d.size)}` : d && d.size ? fmtBytes(d.size) : '';
    const sig = `${p || ''}|${X.root || ''}|${meta}`;
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    if (!p) { box.replaceChildren(); return; }
    const underRoot = Paths.isUnder(p, X.root);
    const parts = (underRoot ? String(p).slice(X.root.length + 1) : String(p)).split(/[\\/]/).filter(Boolean);
    const nodes = [];
    let cur = underRoot ? X.root : null;
    if (underRoot) nodes.push(el('button', { class: 'crumb', title: X.root, onclick: () => exRevealDir(X.root) }, baseName(X.root)));
    parts.forEach((seg, i) => {
      cur = cur == null ? seg : `${cur}\\${seg}`;
      const target = cur;
      const last = i === parts.length - 1;
      if (nodes.length) nodes.push(el('span', { class: 'sep', text: '›' }));
      const kind = last ? fileKind(seg) : null;
      nodes.push(el('button', { class: 'crumb', title: target, disabled: !underRoot, onclick: underRoot ? () => (last ? exReveal(target).then(() => activate('explorer')) : exRevealDir(target)) : null },
        kind ? el('span', { class: 'ex-ic', 'data-kind': kind, 'data-glyph': GLYPH[kind] || '', 'aria-hidden': 'true' }) : null, seg));
    });
    nodes.push(el('span', { class: 'meta', text: meta }));
    box.replaceChildren(...nodes);
  }

  // A small modal with a question and buttons; resolves with the chosen value, null on Escape or a
  // click outside.
  function confirmSheet({ title, text, buttons }) {
    return new Promise((resolve) => {
      let done = false;
      const sheet = el('div', { class: 'sheet confirm', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        el('header', {}, el('b', { text: title })), el('p', { text }),
        el('div', { class: 'row' }, ...buttons.map((b) => el('button', { class: `btn${b.cls ? ` ${b.cls}` : ''}`, onclick: () => finish(b.value) }, b.label))));
      const ov = el('div', { class: 'overlay confirm', onclick: (e) => { if (e.target === ov) finish(null); } }, sheet);
      const finish = (v) => { if (done) return; done = true; ov.remove(); resolve(v == null ? null : v); };
      ov._cancel = () => finish(null);
      document.body.append(ov);
      const first = sheet.querySelector('.btn.primary') || sheet.querySelector('.btn');
      if (first) first.focus();
    });
  }
  // ─────────────────────────────────────────────────────────

  // ───── GitHub: a GitHub Desktop-style tab ────────────────────────────────────
  // One fixed tab ("github" in S.ui.tabs), opened from its activity-bar icon. It shows one repository
  // at a time: the one picked in the toolbar's repository menu (remembered), or until then the
  // Explorer folder's repository. Toolbar: repository, branch, and one Fetch / Pull / Push / Publish
  // button. Left: Changes (tick the files to commit, then the commit box) or History. Right: Monaco's
  // diff editor. All git runs in the main process (main/git.js); every write re-reads the status.
  const GH = 'github';
  const G = {
    repo: store.get('gh.repo', null), // picked in the repository menu; null follows the Explorer
    repos: store.get('gh.repos', []), // the repository menu's list, most recent first
    cur: null, // the repository on screen
    info: null, infoError: null, live: false, seq: 0, timer: null, poll: null, wired: false,
    busy: null, progress: '', msg: null, msgTimer: null,
    view: store.get('gh.view', 'changes') === 'history' ? 'history' : 'changes',
    unchecked: new Set(), // changed files left out of the next commit (everything else goes in)
    sel: null, // the Changes list's selection: { kind: 'file', path } | { kind: 'stash' }
    log: null, // { commits, unpushed: Set, more, loading }
    commit: null, // the History selection: { sha, files, message, file }
    stash: null, // the newest stash on screen: { ref, files, message, file }
    undo: null, // sha of the commit made here last, offered for Undo while it is HEAD and unpushed
    de: null, models: null, diffKey: null,
    split: store.get('gh.split', true), ws: store.get('gh.ws', false),
    av: new Map(), avWant: new Set(), avTimer: null, avOn: store.get('gh.avatars', true), // profile pictures by email
  };
  const GH_ST = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Conflicted' };

  // ── Profile pictures: looked up by commit email in the main process (main/avatars.js), which hands back
  // data: URLs. Until one arrives (or when there is none) a coloured circle shows the initials. Pictures
  // are filled into every matching circle in place, so lists are not rebuilt and keep their scroll.
  const GH_AV_COLORS = ['#d97757', '#4daafc', '#3fb950', '#d29922', '#bc8cff', '#f778ba', '#39c5cf', '#e3b341'];
  const ghLogin = (email) => { const m = /^(?:\d+\+)?([a-z0-9][a-z0-9-]{0,38})@users\.noreply\.github\.com$/i.exec(String(email || '').trim()); return m ? m[1] : null; };
  const ghAvHas = (e) => { const v = G.av.get(e); return typeof v === 'string' && v.startsWith('data:'); };
  function ghAv(email, name, size) {
    const e = String(email || '').trim().toLowerCase();
    const span = el('span', {
      class: 'gh-av', 'data-email': e, 'data-name': name || '', 'aria-hidden': 'true',
      title: name ? `${name}${e ? ` <${e}>` : ''}` : e, style: `width:${size}px;height:${size}px;font-size:${Math.max(9, Math.round(size * 0.42))}px`,
    });
    ghAvFill(span);
    ghAvNeed(e);
    return span;
  }
  function ghAvFill(span) {
    const e = span.dataset.email;
    if (G.avOn && ghAvHas(e)) {
      const v = G.av.get(e);
      const img = span.querySelector('img');
      if (img && img.getAttribute('src') === v) return;
      span.style.background = '';
      span.replaceChildren(el('img', { src: v, alt: '' }));
      return;
    }
    const n = String(span.dataset.name || e || '?').trim();
    const parts = n.replace(/@.*$/, '').split(/[\s._+-]+/).filter(Boolean);
    const ini = parts.length ? (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() : '?';
    let h = 0;
    for (const ch of e || n) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    span.style.background = GH_AV_COLORS[h % GH_AV_COLORS.length];
    if (span.textContent !== ini || span.firstElementChild) span.replaceChildren(ini);
  }
  function ghAvNeed(e) {
    if (!G.avOn || !e || !e.includes('@') || G.av.has(e)) return;
    G.av.set(e, 'pending');
    G.avWant.add(e);
    clearTimeout(G.avTimer);
    G.avTimer = setTimeout(ghAvFetch, 60);
  }
  async function ghAvFetch() {
    const list = [...G.avWant];
    G.avWant.clear();
    if (!list.length || !G.avOn) { for (const e of list) G.av.delete(e); return; }
    let r = null;
    try { r = await window.stage.git.avatars(list); } catch { /* answered below as no picture */ }
    const map = r && r.ok ? r.map || {} : {};
    for (const e of list) G.av.set(e, map[e] || null);
    ghAvPaint();
  }
  const ghAvPaint = () => { for (const s of document.querySelectorAll('.gh-av[data-email]')) ghAvFill(s); };
  // The ⋯ menu's switch: off shows initials only and asks GitHub for nothing.
  function ghAvToggle() {
    G.avOn = !G.avOn;
    store.set('gh.avatars', G.avOn);
    if (G.avOn) {
      for (const [k, v] of [...G.av]) if (v !== 'pending' && !ghAvHas(k)) G.av.delete(k); // try the misses again
      for (const s of document.querySelectorAll('.gh-av[data-email]')) ghAvNeed(s.dataset.email);
    }
    ghAvPaint();
    ghSay(G.avOn ? 'Profile pictures on.' : 'Profile pictures off: nothing is sent to GitHub.');
  }
  // Who commits here (the repository's git user.name / user.email): toolbar and commit box.
  function ghRenderMe() {
    const i = G.info;
    const has = !!(i && (i.userEmail || i.userName));
    const login = has ? ghLogin(i.userEmail) : null;
    const sig = JSON.stringify([has, i && i.userEmail, i && i.userName]);
    const me = $('#ghMe');
    const small = $('#ghMeSmall');
    if (me.dataset.sig === sig) return;
    me.dataset.sig = sig;
    me.hidden = !has;
    small.hidden = !has;
    if (!has) { me.replaceChildren(); small.replaceChildren(); return; }
    const who = `${i.userName || '(no user.name)'} <${i.userEmail || 'no user.email'}>`;
    me.title = `Committing as ${who}`;
    me.dataset.login = login || '';
    me.replaceChildren(ghAv(i.userEmail, i.userName, 26));
    small.title = `Committing as ${who}`;
    small.replaceChildren(ghAv(i.userEmail, i.userName, 22));
  }
  const GH_STATE = { merge: 'Merge', rebase: 'Rebase', 'cherry-pick': 'Cherry-pick', revert: 'Revert' };
  const ghAbs = (rel) => `${G.cur}\\${String(rel).replace(/\//g, '\\')}`;
  const ghDirOf = (p) => { const s = String(p || ''); const i = s.lastIndexOf('\\'); return i > 0 ? s.slice(0, i) : s; };
  const ghIncluded = () => (G.info ? G.info.files.filter((f) => !G.unchecked.has(f.path)) : []);
  // The commit box's text is kept per repository (and across restarts) until it is committed.
  function ghSaveDraft() {
    if (!G.cur) return;
    const all = store.get('gh.draft', {});
    const v = { s: $('#ghSummary').value, d: $('#ghDesc').value };
    if (v.s || v.d) all[normPath(G.cur)] = v; else delete all[normPath(G.cur)];
    store.set('gh.draft', all);
  }
  function ghLoadDraft() {
    const v = (G.cur && store.get('gh.draft', {})[normPath(G.cur)]) || {};
    $('#ghSummary').value = v.s || '';
    $('#ghDesc').value = v.d || '';
  }

  // ── The window
  // The activity bar's GitHub icon: the GitHub view in its own window (main/main.js openGithubWindow),
  // starting on this window's Explorer folder. A second press brings the open window to the front.
  function openGithubWindow() {
    if (A.solo) return;
    window.stage.github.open({ project: explorerRoot() || '' });
  }
  // Called from renderShell: in the GitHub window, starts reading and polling once the view is up.
  function ghSync() {
    const on = A.gh && !!S.ui && editorTab() === 'github';
    if (on === G.live) return;
    G.live = on;
    clearInterval(G.poll);
    G.poll = null;
    if (!on) return;
    ghWire();
    ghRefresh();
    G.poll = setInterval(() => { if (G.live && !G.busy && document.hasFocus()) ghRefresh(); }, 10000);
  }
  function ghSchedule(ms = 400) {
    clearTimeout(G.timer);
    G.timer = setTimeout(() => { if (G.live) ghRefresh(); }, ms);
  }

  // ── Reading
  // The repository to show when none was picked: the Explorer folder's.
  async function ghAutoRepo() {
    if (X.git.repo) return X.git.repo;
    const root = explorerRoot();
    if (!root) return null;
    const t = await window.stage.git.top(root);
    return t.ok ? t.repo : null;
  }
  function ghReset(repo) {
    G.cur = repo || null;
    showTitle('repo'); // the GitHub window's title names the repository
    G.info = null;
    G.infoError = null;
    G.unchecked.clear();
    G.sel = null;
    G.log = null;
    G.commit = null;
    G.stash = null;
    G.undo = null;
    G.diffKey = null;
    $('#ghAmend').checked = false;
    ghLoadDraft();
    $('#tabs').dataset.sig = '';
  }
  // Re-reads the status (and the history's first page when log is set) and redraws.
  async function ghRefresh(opts = {}) {
    const seq = ++G.seq;
    const repo = G.repo || await ghAutoRepo();
    if (seq !== G.seq) return;
    if (normPath(repo) !== normPath(G.cur) || (!repo && G.cur)) { ghReset(repo); renderTabstrip(editorTab()); }
    if (!repo) { ghRender(); ghShowSelection(); return; }
    const r = await window.stage.git.info(repo);
    if (seq !== G.seq) return;
    if (!r.ok) { G.info = null; G.infoError = r.error; ghRender(); return; }
    const wasState = G.info && G.info.state;
    G.info = r;
    G.infoError = null;
    const paths = new Set(r.files.map((f) => f.path));
    for (const p of G.unchecked) if (!paths.has(p)) G.unchecked.delete(p);
    if (G.sel && G.sel.kind === 'file' && !paths.has(G.sel.path)) G.sel = null;
    if (G.sel && G.sel.kind === 'stash' && !r.stash) { G.sel = null; G.stash = null; }
    if (!G.sel && r.files.length) G.sel = { kind: 'file', path: r.files[0].path };
    // A merge that stopped on conflicts brings its message for the commit box, as git would.
    if (r.state && !wasState && r.mergeMsg && !$('#ghSummary').value.trim()) {
      const [first, ...rest] = r.mergeMsg.split('\n');
      $('#ghSummary').value = first;
      $('#ghDesc').value = rest.join('\n').trim();
      ghSaveDraft();
    }
    if (opts.log) { G.log = null; G.stash = G.sel && G.sel.kind === 'stash' ? null : G.stash; }
    ghRender();
    if (G.view === 'history' && !G.log) ghLoadLog();
    else ghShowSelection();
  }

  async function ghLoadLog() {
    if (!G.cur) return;
    if (!G.log) G.log = { commits: [], unpushed: new Set(), more: true, loading: false };
    const L = G.log;
    if (L.loading || !L.more) return;
    L.loading = true;
    const first = !L.commits.length;
    const r = await window.stage.git.log(G.cur, { skip: L.commits.length, limit: 100 });
    if (G.log !== L) return;
    L.loading = false;
    if (!r.ok) { L.more = false; ghSay(r.error, true); ghRenderHistory(); return; }
    if (first) L.unpushed = new Set(r.unpushed);
    L.commits.push(...r.commits);
    L.more = r.more;
    if (first) {
      const keep = G.commit && L.commits.find((c) => c.sha === G.commit.sha);
      if (keep) { G.commit.files = null; ghSelectCommit(G.commit.sha, G.commit.file); }
      else if (L.commits.length) ghSelectCommit(L.commits[0].sha);
      else { G.commit = null; ghRenderRight(); ghShowSelection(); }
    }
    ghRenderHistory();
  }

  async function ghSelectCommit(sha, file) {
    G.commit = { sha, files: null, message: '', file: file || null };
    ghRenderHistory();
    ghRenderRight();
    ghShowSelection();
    const r = await window.stage.git.commitFiles(G.cur, sha);
    if (!G.commit || G.commit.sha !== sha) return;
    if (!r.ok) { ghSay(r.error, true); return; }
    G.commit.files = r.files;
    G.commit.message = r.message;
    if (!r.files.find((f) => f.path === G.commit.file)) G.commit.file = r.files[0] ? r.files[0].path : null;
    ghRenderRight();
    ghShowSelection();
  }

  async function ghLoadStash() {
    const st = { ref: 'stash@{0}', files: null, file: null, message: '', count: 0 };
    G.stash = st;
    ghRenderRight();
    const [l, f] = await Promise.all([window.stage.git.stashList(G.cur), window.stage.git.stashFiles(G.cur, st.ref)]);
    if (G.stash !== st) return;
    if (!f.ok) { ghSay(f.error, true); return; }
    st.files = f.files;
    st.file = f.files[0] ? f.files[0].path : null;
    st.message = l.ok && l.list[0] ? l.list[0].message : '';
    st.count = l.ok ? l.list.length : 0;
    ghRenderRight();
    ghShowSelection();
  }

  // ── Selection and the diff
  function ghSelect(sel) {
    G.sel = sel;
    if (sel.kind !== 'stash') G.stash = null;
    ghRenderFiles();
    ghRenderRight();
    ghShowSelection();
  }
  function ghSetView(v) {
    G.view = v === 'history' ? 'history' : 'changes';
    store.set('gh.view', G.view);
    ghRender();
    if (G.view === 'history' && !G.log) ghLoadLog(); else ghShowSelection();
  }

  // Shows what the selection points at: a changed file, the stash's file, or the commit's file.
  function ghShowSelection() {
    if (!G.cur) { setText($('#ghDiffPath'), ''); ghDiffMsg(''); return; }
    if (G.view === 'history') {
      const c = G.commit;
      if (!c) { setText($('#ghDiffPath'), ''); ghDiffMsg(G.log && !G.log.loading ? 'No commits yet.' : ''); return; }
      if (!c.files) { ghDiffMsg('Loading…'); return; }
      const f = c.files.find((x) => x.path === c.file);
      if (!f) { setText($('#ghDiffPath'), ''); ghDiffMsg('No files changed in this commit.'); return; }
      ghDiff({ mode: 'commit', sha: c.sha, path: f.path, oldPath: f.oldPath, status: f.status });
      return;
    }
    const s = G.sel;
    if (s && s.kind === 'stash') {
      if (!G.stash) { ghLoadStash(); ghDiffMsg('Loading…'); return; }
      const f = G.stash.files && G.stash.files.find((x) => x.path === G.stash.file);
      if (!f) { ghDiffMsg(G.stash.files ? 'The stash has no files.' : 'Loading…'); return; }
      ghDiff({ mode: 'stash', sha: G.stash.ref, path: f.path, oldPath: f.oldPath, status: f.status });
      return;
    }
    const f = s && G.info && G.info.files.find((x) => x.path === s.path);
    if (!f) { setText($('#ghDiffPath'), ''); ghNoChanges(); return; }
    ghDiff({ path: f.path, oldPath: f.oldPath, status: f.status, untracked: f.untracked });
  }
  // The right side with nothing changed, as GitHub Desktop has it: the next useful step.
  function ghNoChanges() {
    const i = G.info;
    if (!i) { ghDiffMsg(G.infoError || ''); return; }
    const acts = [];
    if (i.remote && i.branch && !i.upstream && i.oid) acts.push({ label: `Publish ${i.branch}`, primary: true, run: () => ghNet('push') });
    else if (i.ahead) acts.push({ label: `Push ${i.ahead} commit${i.ahead === 1 ? '' : 's'} to ${i.remote}`, primary: true, run: () => ghNet('push') });
    else if (i.behind) acts.push({ label: `Pull ${i.behind} commit${i.behind === 1 ? '' : 's'} from ${i.remote}`, primary: true, run: () => ghNet('pull') });
    acts.push({ label: 'Show in Explorer', run: () => window.stage.folders.open(G.cur) });
    if (!A.gh) acts.push({ label: 'Open in terminal', run: () => termOpen(null, G.cur) }); // the GitHub window has no terminal
    ghDiffMsg('No local changes', acts, 'There are no uncommitted changes in this repository.');
  }
  function ghDiffMsg(text, actions, sub) {
    G.diffKey = null;
    const host = $('#ghDiffHost');
    if (!host.hidden) host.hidden = true;
    const m = $('#ghDiffMsg');
    m.hidden = false;
    m.replaceChildren(
      text ? el('p', { class: 'gh-dm-t', text }) : null,
      sub ? el('p', { class: 'muted small', text: sub }) : null,
      actions && actions.length ? el('div', { class: 'row' }, ...actions.map((a) => el('button', { class: `btn sm${a.primary ? ' primary' : ''}`, disabled: !!G.busy, onclick: a.run }, a.label))) : null);
  }
  function ghDiffEditor(m) {
    if (G.de) return G.de;
    G.de = m.editor.createDiffEditor($('#ghDiffHost'), {
      theme: 'cas', readOnly: true, originalEditable: false, automaticLayout: true, renderSideBySide: G.split, ignoreTrimWhitespace: G.ws,
      useInlineViewWhenSpaceIsLimited: false, fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace', fontSize: 13,
      minimap: { enabled: false }, scrollBeyondLastLine: false, renderOverviewRuler: true, renderMarginRevertIcon: false,
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 5, revealLineCount: 20 },
    });
    return G.de;
  }
  async function ghDiff(req) {
    const key = JSON.stringify([G.cur, req]);
    G.diffKey = key;
    setText($('#ghDiffPath'), req.oldPath && req.oldPath !== req.path ? `${req.oldPath} → ${req.path}` : req.path);
    const r = await window.stage.git.diff(G.cur, req);
    if (G.diffKey !== key) return;
    if (!r.ok) { ghDiffMsg(r.error); return; }
    if (r.binary) { ghDiffMsg('Binary file', null, 'The changes in a binary file are not shown.'); return; }
    if (r.tooLarge) { ghDiffMsg('File too large', null, 'Files over 2 MB are not shown.'); return; }
    let m;
    try { m = await ensureMonaco(); } catch (e) { ghDiffMsg(`Could not load the diff view: ${e.message}`); return; }
    if (G.diffKey !== key) return;
    const de = ghDiffEditor(m);
    const lang = langFor(req.path);
    const cur = G.models;
    if (cur && cur.path === req.path && cur.lang === lang) {
      if (cur.ra !== r.original) { cur.a.setValue(r.original); cur.ra = r.original; }
      if (cur.rb !== r.modified) { cur.b.setValue(r.modified); cur.rb = r.modified; }
      cur.key = key;
    } else {
      const a = m.editor.createModel(r.original, lang);
      const b = m.editor.createModel(r.modified, lang);
      de.setModel({ original: a, modified: b });
      if (cur) { cur.a.dispose(); cur.b.dispose(); }
      G.models = { a, b, ra: r.original, rb: r.modified, path: req.path, lang, key };
    }
    $('#ghDiffMsg').hidden = true;
    $('#ghDiffHost').hidden = false;
  }

  // ── Drawing
  function ghRender() {
    ghRenderBar();
    ghRenderStrips();
    const has = !!G.cur && !G.infoError;
    $('#ghMain').hidden = !has;
    $('#ghEmpty').hidden = has;
    if (!has) {
      $('#ghEmptyText').replaceChildren(el('b', { text: G.cur ? baseName(G.cur) : 'No repository' }), G.infoError ? el('span', { class: 'gh-err-inline', text: ` — ${G.infoError}` }) : null);
      return;
    }
    for (const b of document.querySelectorAll('.gh-vtab')) { const on = b.dataset.ghView === G.view; toggle(b, 'on', on); b.setAttribute('aria-selected', String(on)); }
    const n = G.info ? G.info.files.length : 0;
    setText($('#ghChangesCount'), n ? String(n) : '');
    $('#ghChanges').hidden = G.view !== 'changes';
    $('#ghHistory').hidden = G.view !== 'history';
    ghRenderFiles();
    ghRenderCommitBox();
    if (G.view === 'history') ghRenderHistory();
    ghRenderRight();
  }

  function ghSyncState() {
    const i = G.info;
    const remote = (i && i.remote) || 'origin';
    if (G.busy === 'fetch' || G.busy === 'pull' || G.busy === 'push') {
      return { label: `${{ fetch: 'Fetching', pull: 'Pulling', push: 'Pushing' }[G.busy]} ${remote}…`, sub: 'Click to cancel', cancel: true };
    }
    if (!i) return { label: 'Fetch origin', sub: '', disabled: true };
    const sub = i.lastFetched ? `Last fetched ${timeAgo(i.lastFetched)}` : 'Never fetched';
    if (!i.remote) return { label: 'No remote', sub: 'Nothing to sync with', disabled: true, title: 'This repository has no remote. Add one in a terminal: git remote add origin <url>' };
    if (i.detached) return { label: `Fetch ${remote}`, sub, action: 'fetch' };
    if (!i.upstream) return { label: 'Publish branch', sub: `Push ${i.branch} to ${remote}`, action: 'push', disabled: !i.oid, title: i.oid ? '' : 'Make a commit first.' };
    if (i.behind) return { label: `Pull ${remote}`, sub, action: 'pull', ahead: i.ahead, behind: i.behind };
    if (i.ahead) return { label: `Push ${remote}`, sub, action: 'push', ahead: i.ahead };
    return { label: `Fetch ${remote}`, sub, action: 'fetch' };
  }
  function ghRenderBar() {
    const i = G.info;
    setText($('#ghRepoName'), G.cur ? baseName(G.cur) : 'No repository');
    $('#ghRepoBtn').title = G.cur || 'Choose a repository';
    setText($('#ghBranchName'), !i ? '—' : i.detached ? `Detached at ${String(i.oid || '').slice(0, 7)}` : i.branch || '—');
    $('#ghBranchBtn').disabled = !i;
    $('#ghBranchBtn').title = i && i.upstream ? `${i.branch} → ${i.upstream}` : '';
    const s = ghSyncState();
    setText($('#ghSyncLabel'), s.label);
    setText($('#ghSyncSub'), s.sub);
    const btn = $('#ghSyncBtn');
    btn.disabled = !!s.disabled || (!!G.busy && !s.cancel);
    btn.title = s.title || '';
    toggle(btn, 'busy', !!s.cancel);
    const counts = $('#ghSyncCounts');
    const parts = [];
    if (s.behind) parts.push(`↓ ${s.behind}`);
    if (s.ahead) parts.push(`↑ ${s.ahead}`);
    setText(counts, parts.join(' '));
    counts.hidden = !parts.length;
    const pa = $('#ghPullAllBtn');
    const pulling = G.busy === 'pull-all';
    setText($('#ghPullAllLabel'), pulling ? 'Pulling all…' : 'Pull all');
    setText($('#ghPullAllSub'), pulling ? 'Click to cancel' : 'Every repository');
    pa.disabled = !!G.busy && !pulling;
    toggle(pa, 'busy', pulling);
    $('#ghMore').disabled = !G.cur;
    ghRenderMe();
  }
  function ghRenderStrips() {
    const p = $('#ghProgress');
    p.hidden = !G.busy;
    if (G.busy) setText($('#ghProgressText'), G.progress || `${{ commit: 'Committing', checkout: 'Switching branch', fetch: 'Fetching', pull: 'Pulling', 'pull-all': 'Pulling all repositories', push: 'Pushing', clone: 'Cloning', merge: 'Merging', stash: 'Stashing', discard: 'Discarding changes', revert: 'Reverting', undo: 'Undoing' }[G.busy] || 'Working'}…`);
    const m = $('#ghMsg');
    m.hidden = !G.msg;
    if (G.msg) {
      const sig = JSON.stringify(G.msg);
      if (m.dataset.sig !== sig) {
        m.dataset.sig = sig;
        toggle(m, 'err', !!G.msg.err);
        toggle(m, 'ok', !G.msg.err);
        m.replaceChildren(el('span', { class: 'grow gh-msg-text', text: G.msg.text }), el('button', { class: 'icon-sm', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: () => ghSay(null), text: '×' }));
      }
    }
    const c = $('#ghConflict');
    const i = G.info;
    const st = i && i.state;
    c.hidden = !st;
    if (st) {
      const sig = JSON.stringify([st, i.conflicted, !!G.busy]);
      if (c.dataset.sig !== sig) {
        c.dataset.sig = sig;
        const what = GH_STATE[st] || 'Operation';
        const text = i.conflicted
          ? `${what} in progress: ${i.conflicted} conflicted file${i.conflicted === 1 ? '' : 's'}. Open each one, fix the conflict markers, then right-click it and choose Mark as resolved.`
          : `${what} in progress. Every conflict is resolved: commit to finish.`;
        c.replaceChildren(el('span', { class: 'grow', text }), el('button', { class: 'btn sm', disabled: !!G.busy, onclick: ghAbort }, `Abort ${what.toLowerCase()}`));
      }
    }
  }
  // A message under the toolbar: errors stay until dismissed, other notes go after a few seconds.
  function ghSay(text, err) {
    clearTimeout(G.msgTimer);
    G.msg = text ? { text: String(text), err: !!err } : null;
    if (G.msg && !err) G.msgTimer = setTimeout(() => { G.msg = null; ghRenderStrips(); }, 5000);
    ghRenderStrips();
  }

  // One row in a file list: the changed files (with a tick box), a commit's or a stash's files.
  function ghFileRow(f, o) {
    const name = baseName(f.path);
    const dir = f.path.slice(0, f.path.length - name.length);
    const merging = !!(G.info && G.info.state === 'merge');
    return el('div', {
      class: `gh-file${o.selected ? ' sel' : ''}${f.conflicted ? ' conflict' : ''}`, role: 'option', 'aria-selected': String(!!o.selected), 'data-path': f.path,
      title: `${f.oldPath ? `${f.oldPath} → ${f.path}` : f.path} · ${GH_ST[f.status] || f.status}`,
      onclick: (e) => { if (!e.target.closest('input')) o.onSelect(); },
      oncontextmenu: o.menu ? (e) => { e.preventDefault(); e.stopPropagation(); o.onSelect(); o.menu(e); } : null,
    },
    o.checkbox ? el('input', {
      type: 'checkbox', checked: !G.unchecked.has(f.path), disabled: merging || !!G.busy, 'aria-label': `Include ${f.path} in the commit`,
      onchange: (e) => { if (e.target.checked) G.unchecked.delete(f.path); else G.unchecked.add(f.path); ghRenderFiles(); ghRenderCommitBox(); },
    }) : null,
    el('span', { class: 'gh-path' },
      f.oldPath ? el('span', { class: 'gh-dir', text: `${f.oldPath} → ` }) : null,
      el('span', { class: 'gh-dir', text: dir }), el('span', { class: 'gh-name', text: name })),
    el('span', { class: `gh-st s-${f.status}`, 'aria-label': GH_ST[f.status] || f.status, text: f.status }));
  }
  function ghRenderFiles() {
    const box = $('#ghFiles');
    const i = G.info;
    const files = i ? i.files : [];
    const merging = !!(i && i.state === 'merge');
    setText($('#ghCount'), files.length === 1 ? '1 changed file' : `${files.length} changed files`);
    const all = $('#ghAll');
    const n = files.filter((f) => !G.unchecked.has(f.path)).length;
    all.checked = files.length > 0 && n === files.length;
    all.indeterminate = n > 0 && n < files.length;
    all.disabled = !files.length || merging || !!G.busy;
    const sig = JSON.stringify([files.map((f) => [f.path, f.oldPath, f.status, f.conflicted]), [...G.unchecked], G.sel, i && i.stash, merging, !!G.busy]);
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    const rows = files.map((f) => ghFileRow(f, {
      checkbox: true, selected: !!(G.sel && G.sel.kind === 'file' && G.sel.path === f.path),
      onSelect: () => ghSelect({ kind: 'file', path: f.path }), menu: (e) => ghFileMenu(e, f),
    }));
    if (i && i.stash) {
      const on = !!(G.sel && G.sel.kind === 'stash');
      rows.push(el('div', {
        class: `gh-file gh-stashrow${on ? ' sel' : ''}`, role: 'option', 'aria-selected': String(on), title: 'Changes you stashed', onclick: () => ghSelect({ kind: 'stash' }),
      }, el('span', { class: 'gh-path' }, el('span', { class: 'gh-name', text: 'Stashed changes' })), el('span', { class: 'gh-st', text: i.stash > 1 ? String(i.stash) : '' })));
    }
    if (!rows.length) rows.push(el('div', { class: 'gh-none', text: i ? 'No local changes' : '' }));
    box.replaceChildren(...rows);
    const s = box.querySelector('.gh-file.sel');
    if (s) s.scrollIntoView({ block: 'nearest' });
  }
  function ghRenderCommitBox() {
    const i = G.info;
    const merging = !!(i && i.state === 'merge');
    const n = ghIncluded().length;
    const amend = $('#ghAmend').checked;
    const summary = $('#ghSummary').value.trim();
    const btn = $('#ghCommit');
    const branch = i ? i.branch || 'HEAD' : '';
    const label = merging ? ['Commit merge'] : amend ? ['Amend last commit'] : [`Commit ${n ? `${n} file${n === 1 ? '' : 's'} ` : ''}to `, el('b', { text: branch })];
    const sig = JSON.stringify([merging, amend, n, branch]);
    if (btn.dataset.sig !== sig) { btn.dataset.sig = sig; btn.replaceChildren(...label); }
    btn.disabled = !i || !!G.busy || !summary || (merging ? i.conflicted > 0 : !n && !amend);
    btn.title = !summary ? 'Enter a summary first' : merging && i.conflicted ? 'Resolve every conflict first' : !n && !amend ? 'Tick at least one file' : 'Ctrl+Enter';
    $('#ghAmend').disabled = !i || !i.oid || merging || !!G.busy;
    $('#ghSummary').disabled = !i;
    $('#ghDesc').disabled = !i;
    const u = $('#ghUndo');
    const show = !!(G.undo && i && !i.state && i.oid === G.undo.sha && (!i.upstream || i.ahead > 0));
    u.hidden = !show;
    if (show) {
      const sig2 = JSON.stringify([G.undo, !!G.busy]);
      if (u.dataset.sig !== sig2) {
        u.dataset.sig = sig2;
        u.replaceChildren(el('span', { class: 'grow', text: `Committed: ${G.undo.summary}` }), el('button', { class: 'btn sm', disabled: !!G.busy, onclick: ghUndo }, 'Undo'));
      }
    }
  }
  function ghRenderHistory() {
    const box = $('#ghCommits');
    const L = G.log;
    const sig = JSON.stringify([L ? L.commits.length : -1, L && L.more, L && L.loading, L ? [...L.unpushed].length : 0, G.commit && G.commit.sha, L && L.commits[0] && L.commits[0].sha]);
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    if (!L) { box.replaceChildren(el('div', { class: 'gh-none', text: 'Loading…' })); return; }
    const rows = L.commits.map((c, idx) => {
      const on = !!(G.commit && G.commit.sha === c.sha);
      const refs = c.refs.map((r) => r.replace(/^HEAD -> /, '').replace(/^tag: /, '🏷 ')).filter((r) => r && r !== 'HEAD');
      return el('div', {
        class: `gh-crow${on ? ' sel' : ''}`, role: 'option', 'aria-selected': String(on), 'data-sha': c.sha, title: `${c.summary}\n${c.author} · ${new Date(c.date).toLocaleString()}`,
        onclick: () => ghSelectCommit(c.sha),
        oncontextmenu: (e) => { e.preventDefault(); e.stopPropagation(); if (!on) ghSelectCommit(c.sha); ghCommitMenu(e, c, idx); },
      },
      ghAv(c.email, c.author, 22),
      el('div', { class: 'gh-c-body' },
        el('div', { class: 'gh-c-sum' }, el('span', { class: 'grow gh-c-text', text: c.summary || '(no message)' }), L.unpushed.has(c.sha) ? el('span', { class: 'gh-up', title: 'Not pushed yet', text: '↑' }) : null),
        el('div', { class: 'gh-c-meta' }, el('span', { class: 'gh-c-who', text: `${c.author} · ${timeAgo(c.date)}` }), ...refs.slice(0, 3).map((r) => el('span', { class: 'gh-ref', text: r })))));
    });
    if (L.loading) rows.push(el('div', { class: 'gh-none', text: 'Loading…' }));
    else if (!L.commits.length) rows.push(el('div', { class: 'gh-none', text: 'No commits yet.' }));
    box.replaceChildren(...rows);
  }
  // The right side's header (the commit or the stash) and its file list.
  function ghRenderRight() {
    const info = $('#ghInfo');
    const cf = $('#ghCFiles');
    let head = null;
    let files = null;
    let cur = null;
    let pick = null;
    let menu = null;
    let sig = null;
    if (G.view === 'history' && G.commit) {
      const c = G.commit;
      const lc = G.log && G.log.commits.find((x) => x.sha === c.sha);
      const text = c.message || (lc ? lc.summary : '');
      const nl = text.indexOf('\n');
      const sum = nl < 0 ? text : text.slice(0, nl);
      const body = nl < 0 ? '' : text.slice(nl + 1).trim();
      sig = JSON.stringify(['c', c.sha, text, c.files && c.files.map((f) => f.path), c.file, !!lc]);
      head = [el('div', { class: 'gh-i-top' },
        lc ? ghAv(lc.email, lc.author, 32) : null,
        el('div', { class: 'gh-i-main' },
          el('div', { class: 'gh-i-sum', text: sum }),
          body ? el('pre', { class: 'gh-i-body', text: body }) : null,
          el('div', { class: 'gh-i-meta' },
            lc ? el('span', { text: `${lc.author} <${lc.email}> · ${new Date(lc.date).toLocaleString()}` }) : null,
            el('button', { class: 'gh-sha', title: 'Copy the full SHA', onclick: () => { window.stage.copy(c.sha); ghSay('SHA copied.'); } }, c.sha.slice(0, 7)),
            c.files ? el('span', { text: `${c.files.length} changed file${c.files.length === 1 ? '' : 's'}` }) : null)))];
      files = c.files || [];
      cur = c.file;
      pick = (f) => { c.file = f.path; ghRenderRight(); ghShowSelection(); };
      menu = (f) => (e) => ghPathMenu(e, f);
    } else if (G.view === 'changes' && G.sel && G.sel.kind === 'stash' && G.stash) {
      const s = G.stash;
      sig = JSON.stringify(['s', s.ref, s.message, s.files && s.files.map((f) => f.path), s.file, !!G.busy, s.count]);
      head = [
        el('div', { class: 'gh-i-sum', text: 'Stashed changes' }),
        el('div', { class: 'gh-i-meta' }, el('span', { text: s.message || '' }), s.count > 1 ? el('span', { text: `${s.count} stashes · showing the newest` }) : null),
        el('div', { class: 'gh-i-acts' },
          el('button', { class: 'btn sm primary', disabled: !!G.busy, onclick: ghStashRestore }, 'Restore'),
          el('button', { class: 'btn sm', disabled: !!G.busy, onclick: ghStashDiscard }, 'Discard')),
      ];
      files = s.files || [];
      cur = s.file;
      pick = (f) => { s.file = f.path; ghRenderRight(); ghShowSelection(); };
      menu = (f) => (e) => ghPathMenu(e, f);
    }
    if (info.hidden !== !head) info.hidden = !head;
    if (cf.hidden !== !files) cf.hidden = !files;
    if (!head) { info.dataset.sig = ''; return; }
    if (info.dataset.sig === sig) return;
    info.dataset.sig = sig;
    info.replaceChildren(...head);
    cf.replaceChildren(...files.map((f) => ghFileRow(f, { selected: f.path === cur, onSelect: () => pick(f), menu: menu(f) })));
  }

  // ── Menus and small sheets
  function ghMenu(e, items, cls) {
    closeCtx();
    closeMenus();
    const m = el('div', { class: `menu ctx gh-m${cls ? ` ${cls}` : ''}`, role: 'menu', style: `left:${e.clientX}px;top:${e.clientY}px` },
      ...items.filter(Boolean).map((it) => (it === '-' ? el('hr')
        : it.section ? el('div', { class: 'menu-section', text: it.section })
          : el('button', { class: `menu-item${it.danger ? ' danger' : ''}`, role: 'menuitem', disabled: !!it.disabled, onclick: () => { closeCtx(); it.run(); } }, el('span', { class: 'lbl', text: it.label })))));
    document.body.append(m);
    ghClamp(m);
    const f = m.querySelector('.menu-item:not([disabled])');
    if (f) f.focus();
    return m;
  }
  function ghClamp(m) {
    const r = m.getBoundingClientRect();
    if (r.right > window.innerWidth) m.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`;
    if (r.bottom > window.innerHeight) m.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`;
  }
  // A drop-down under a toolbar button: a filter box, a list, and a footer.
  // dock: an element the drop-down covers exactly instead (GitHub Desktop's repository list over the sidebar).
  function ghDrop(btn, { title, placeholder, headExtra, foot, dock }) {
    closeCtx();
    closeMenus();
    const r = btn.getBoundingClientRect();
    const d = dock && dock.getBoundingClientRect();
    const docked = d && d.width > 0 && d.height > 0;
    const filter = el('input', { type: 'search', class: 'gh-drop-filter', placeholder: placeholder || 'Filter', 'aria-label': placeholder || 'Filter', spellcheck: 'false' });
    const list = el('div', { class: 'gh-drop-list' }, el('div', { class: 'gh-none', text: 'Loading…' }));
    const style = docked
      ? `left:${Math.round(d.left)}px;top:${Math.round(d.top)}px;width:${Math.round(d.width)}px;height:${Math.round(d.height)}px`
      : `left:${Math.round(r.left)}px;top:${Math.round(r.bottom + 4)}px`;
    const m = el('div', { class: `menu ctx gh-m gh-drop${docked ? ' gh-docked' : ''}`, 'data-for': btn.id, role: 'dialog', 'aria-label': title || 'Menu', style },
      title ? el('div', { class: 'menu-section', text: title }) : null,
      el('div', { class: 'gh-drop-head' }, filter, headExtra || null), list, foot ? el('div', { class: 'gh-drop-foot' }, ...foot) : null);
    document.body.append(m);
    if (docked) window.addEventListener('resize', () => m.remove(), { once: true }); // the sidebar it covers moved
    else ghClamp(m);
    filter.focus();
    filter.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); const first = list.querySelector('.menu-item:not([disabled])'); if (first) first.click(); }
      if (e.key === 'ArrowDown') { e.preventDefault(); const first = list.querySelector('.menu-item:not([disabled])'); if (first) first.focus(); }
    });
    list.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const items = [...list.querySelectorAll('.menu-item:not([disabled])')];
      const k = items.indexOf(document.activeElement);
      const n = e.key === 'ArrowDown' ? Math.min(items.length - 1, k + 1) : k - 1;
      if (n < 0) filter.focus(); else items[n].focus();
    });
    return { m, filter, list };
  }
  // A one-line text question; resolves with the text, or null on Cancel / Escape.
  function ghAsk({ title, text, value = '', placeholder = '', ok = 'OK', check }) {
    return new Promise((resolve) => {
      let done = false;
      const input = el('input', { type: 'text', class: 'gh-ask', value, placeholder, spellcheck: 'false', 'aria-label': title });
      const err = el('div', { class: 'form-error' });
      const go = el('button', { class: 'btn primary', onclick: () => { const v = input.value.trim(); const bad = !v ? 'Enter a value.' : check ? check(v) : null; if (bad) { err.textContent = bad; return; } finish(v); } }, ok);
      const sheet = el('div', { class: 'sheet confirm gh-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        el('header', {}, el('b', { text: title })), text ? el('p', { text }) : null, input, err,
        el('div', { class: 'row' }, go, el('button', { class: 'btn', onclick: () => finish(null) }, 'Cancel')));
      const ov = el('div', { class: 'overlay confirm', onclick: (e) => { if (e.target === ov) finish(null); } }, sheet);
      const finish = (v) => { if (done) return; done = true; ov.remove(); resolve(v); };
      ov._cancel = () => finish(null);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go.click(); } });
      document.body.append(ov);
      input.focus();
      input.select();
    });
  }

  // Right-click on a changed file.
  function ghFileMenu(e, f) {
    const abs = ghAbs(f.path);
    const name = baseName(f.path);
    const ext = name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.')) : '';
    const n = ghIncluded().length;
    ghMenu(e, [
      f.conflicted ? { label: 'Mark as resolved', disabled: !!G.busy, run: () => ghOp('resolve', () => window.stage.git.markResolved(G.cur, [f.path])) } : null,
      f.conflicted ? '-' : null,
      { label: 'Discard changes…', danger: true, disabled: !!G.busy, run: () => ghDiscard([f]) },
      n > 1 ? { label: `Discard ${n} ticked changes…`, danger: true, disabled: !!G.busy, run: () => ghDiscard(ghIncluded()) } : null,
      '-',
      { label: 'Ignore file (add to .gitignore)', disabled: !f.untracked || !!G.busy, run: () => ghIgnore(f.path) },
      ext ? { label: `Ignore all ${ext} files (add to .gitignore)`, disabled: !f.untracked || !!G.busy, run: () => ghIgnore(`*${ext}`) } : null,
      ...ghFolderIgnoreItems(f.path),
      '-',
      { label: 'Copy file path', run: () => window.stage.copy(abs) },
      { label: 'Copy relative file path', run: () => window.stage.copy(f.path) },
      { label: 'Show in Explorer', disabled: f.status === 'D', run: () => window.stage.explorer.reveal(abs) },
      A.gh ? null : { label: 'Open in editor', disabled: f.status === 'D', run: () => openFile(abs, { pin: true, focus: true }) },
    ]);
  }
  // "Ignore folder" items, one per parent folder of a repo-relative path, deepest first.
  // Patterns are anchored to the repo root (/a/b/) and git's special characters are escaped.
  function ghFolderIgnoreItems(rel) {
    const parts = String(rel || '').split('/').slice(0, -1);
    if (!parts.length) return [];
    const esc = (s) => s.replace(/[\\*?[\]]/g, '\\$&').replace(/^[#!]/, '\\$&').replace(/ $/, '\\ ');
    const items = [];
    for (let i = parts.length; i >= 1; i--) {
      const folder = parts.slice(0, i).join('/');
      items.push({ label: `Ignore folder ${folder}/ (add to .gitignore)`, disabled: !!G.busy, run: () => ghIgnore(`/${parts.slice(0, i).map(esc).join('/')}/`) });
    }
    return [{ section: 'Ignore folder' }, ...items];
  }
  // Right-click on a file of a commit or the stash.
  function ghPathMenu(e, f) {
    const abs = ghAbs(f.path);
    ghMenu(e, [
      { label: 'Copy file path', run: () => window.stage.copy(abs) },
      { label: 'Copy relative file path', run: () => window.stage.copy(f.path) },
      { label: 'Show in Explorer', run: () => window.stage.explorer.reveal(abs) },
      A.gh ? null : { label: 'Open in editor', run: () => openFile(abs, { pin: true, focus: true }) },
      ...(f.path.includes('/') ? ['-', ...ghFolderIgnoreItems(f.path)] : []),
    ]);
  }
  // Right-click on a commit in History.
  function ghCommitMenu(e, c, idx) {
    const L = G.log;
    const canUndo = idx === 0 && L && L.unpushed.has(c.sha) && !(G.info && G.info.state);
    ghMenu(e, [
      { label: 'Undo commit…', disabled: !canUndo || !!G.busy, run: ghUndo },
      { label: 'Revert changes in commit', disabled: !!G.busy, run: () => ghRevert(c) },
      { label: 'Create branch from commit…', disabled: !!G.busy, run: () => ghNewBranch(c.sha) },
      '-',
      { label: 'Copy SHA', run: () => window.stage.copy(c.sha) },
      { label: 'Copy summary', run: () => window.stage.copy(c.summary) },
      G.info && G.info.webUrl ? { label: 'View on GitHub', run: () => window.open(`${G.info.webUrl}/commit/${c.sha}`) } : null,
    ]);
  }
  // The ⋯ beside the changed-file count.
  function ghChangesMenu(e) {
    const i = G.info;
    const n = i ? i.files.length : 0;
    ghMenu(e, [
      { label: 'Stash all changes', disabled: !n || !!G.busy || !!(i && i.state), run: () => ghOp('stash', () => window.stage.git.stash(G.cur)) },
      { label: 'Discard all changes…', danger: true, disabled: !n || !!G.busy, run: () => ghDiscard(i.files) },
      '-',
      { label: 'Include all', disabled: !n, run: () => { G.unchecked.clear(); ghRender(); } },
      { label: 'Exclude all', disabled: !n, run: () => { for (const f of i.files) G.unchecked.add(f.path); ghRender(); } },
    ]);
  }
  // The ⋯ at the right end of the toolbar.
  function ghMoreMenu(e) {
    const i = G.info;
    ghMenu(e, [
      i && i.webUrl ? { label: 'View on GitHub', run: () => window.open(i.webUrl) } : null,
      i && i.webUrl && i.branch && i.upstream ? { label: 'View branch on GitHub', run: () => window.open(`${i.webUrl}/tree/${i.branch.split('/').map(encodeURIComponent).join('/')}`) } : null,
      i && i.webUrl && i.branch && i.upstream ? { label: 'Create pull request on GitHub', run: () => window.open(`${i.webUrl}/pull/new/${i.branch.split('/').map(encodeURIComponent).join('/')}`) } : null,
      i && i.webUrl ? '-' : null,
      { label: 'Show in Explorer', run: () => window.stage.folders.open(G.cur) },
      A.gh ? null : { label: 'Open in terminal', run: () => termOpen(null, G.cur) },
      { label: 'Copy repository path', run: () => window.stage.copy(G.cur) },
      '-',
      { label: i && i.remote ? `Fetch ${i.remote}` : 'Fetch', disabled: !i || !i.remote || !!G.busy, run: () => ghNet('fetch') },
      { label: 'Refresh', run: () => ghRefresh({ log: true }) },
      '-',
      { label: `${G.avOn ? '✓ ' : ''}Show profile pictures`, run: ghAvToggle },
    ], 'gh-more');
  }

  // ── Repository menu
  // Commits to pull / push per repository, from each one's last fetch: normPath → { behind, ahead }.
  const GAB = {};
  function ghAbLoad(paths) {
    const list = [...new Set(paths.filter(Boolean))];
    if (!list.length) return Promise.resolve();
    return window.stage.git.aheadBehind(list).then((r) => { if (r && r.ok) for (const [p, v] of Object.entries(r.map)) GAB[normPath(p)] = v; }).catch(() => {});
  }
  // The ↓ / ↑ pill on a repository row, or null when it is in step with its upstream.
  function ghAb(p) {
    const cur = G.info && normPath(p) === normPath(G.cur);
    const v = cur ? G.info : GAB[normPath(p)];
    if (!v || (!v.behind && !v.ahead)) return null;
    const t = [v.behind ? `↓ ${v.behind}` : '', v.ahead ? `↑ ${v.ahead}` : ''].filter(Boolean).join(' ');
    const tip = [v.behind ? `${v.behind} commit${v.behind === 1 ? '' : 's'} to pull` : '', v.ahead ? `${v.ahead} commit${v.ahead === 1 ? '' : 's'} to push` : ''].filter(Boolean).join(', ');
    return el('span', { class: 'gh-counts', title: tip, text: t });
  }
  // Whether a local clone is a private GitHub repository, when the account's list is loaded.
  function ghPrivate(p) {
    if (!GR.data) return false;
    const n = normPath(p);
    for (const g of GR.data.groups) for (const r of g.repos) { const l = GR.local[r.fullName.toLowerCase()]; if (l && normPath(l) === n) return !!r.private; }
    return false;
  }
  async function ghRepoMenu() {
    if (!G.wired) ghWire();
    const add = el('button', {
      class: 'btn sm', 'aria-haspopup': 'true',
      onclick: (e) => {
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        ghMenu({ clientX: r.left, clientY: r.bottom + 2 }, [
          { label: 'Clone repository…', run: () => ghClone() },
          { label: 'Create new repository…', run: () => ghCreateRepo() },
          { label: 'Add existing repository…', run: () => ghAddRepo() },
        ]);
      },
    }, 'Add ▾');
    const { list, filter } = ghDrop($('#ghRepoBtn'), { placeholder: 'Filter', headExtra: add, dock: $('#ghLeft') });
    const auto = await ghAutoRepo();
    if (!list.isConnected) return;
    const draw = () => {
      if (!list.isConnected) return;
      const q = filter.value.trim().toLowerCase();
      const seen = new Set();
      const rows = [];
      const row = (p, tag, removable) => el('button', {
        class: `menu-item gh-repo${normPath(p) === normPath(G.cur) ? ' active' : ''}`, role: 'menuitem', title: p,
        onclick: () => { closeCtx(); ghSetRepo(p, tag === 'explorer'); },
      },
      el('span', { class: `ic ${ghPrivate(p) ? 'lock' : 'repo'}` }),
      el('span', { class: 'grow', text: baseName(p) }),
      tag === 'explorer' ? el('span', { class: 'tag', text: 'Explorer folder' }) : null,
      ghAb(p),
      removable ? el('span', { class: 'gh-x', role: 'button', title: 'Remove from this list', 'aria-label': `Remove ${baseName(p)} from this list`, onclick: (e) => { e.stopPropagation(); ghForget(p); draw(); }, text: '×' }) : null);
      const match = (p) => !q || p.toLowerCase().includes(q);
      if (auto && match(auto)) { rows.push(el('div', { class: 'menu-section', text: 'Explorer folder' }), row(auto, 'explorer', false)); seen.add(normPath(auto)); }
      const rest = G.repos.filter((p) => !seen.has(normPath(p)) && match(p));
      if (rest.length) rows.push(el('div', { class: 'menu-section', text: 'Recent' }), ...rest.map((p) => row(p, null, true)));
      const remote = ghRemoteRows(q, draw);
      if (!rows.length && !remote.some((r) => r.classList.contains('gh-repo'))) rows.push(el('div', { class: 'gh-none', text: q ? 'No repositories match.' : 'No repositories yet. Add one, clone one, or create one.' }));
      list.replaceChildren(...rows, ...remote);
    };
    filter.addEventListener('input', draw);
    draw();
    ghAbLoad([auto, ...G.repos]).then(draw);
    ghRemoteLoad(false, [auto, ...G.repos]).then(() => { draw(); return ghAbLoad(Object.values(GR.local)); }).then(draw);
  }

  // ── All of the GitHub account's repositories (main/github-repos.js), below Recent in the repository menu.
  // The token stays in the main process; here are only names, URLs and which ones are cloned on this PC.
  const GR = { accounts: null, login: store.get('gh.account', null), data: null, local: {}, loading: false, error: null };
  // Loads Git Credential Manager's accounts (once), then the chosen account's repositories and the local
  // clones that match them. paths: local repositories the menu already knows.
  function ghRemoteLoad(force, paths) {
    if (!GR.loading) GR.promise = ghRemoteFetch(force, paths); // a menu opened meanwhile waits for the same load
    return GR.promise;
  }
  async function ghRemoteFetch(force, paths) {
    GR.loading = true;
    GR.error = null;
    try {
      if (!GR.accounts || force) {
        const a = await window.stage.github.accounts();
        GR.accounts = (a && a.accounts) || [];
        if (!GR.login || !GR.accounts.some((x) => x.toLowerCase() === String(GR.login).toLowerCase())) GR.login = (a && a.current) || null;
      }
      if (!GR.login) { GR.data = null; GR.error = 'No GitHub account is signed in to Git Credential Manager on this PC. Push or fetch once with git to sign in.'; return; }
      const [r, m] = await Promise.all([
        window.stage.github.repos({ login: GR.login, force: !!force }),
        window.stage.github.localMap({ paths: [...new Set([G.cur, ...(paths || []), ...G.repos].filter(Boolean))], cloneDir: store.get('gh.cloneDir', null) }),
      ]);
      if (m && m.ok) GR.local = m.map || {};
      if (r && r.ok) GR.data = r; else { GR.data = null; GR.error = (r && r.error) || 'Could not load GitHub repositories.'; }
    } catch (e) { GR.error = e.message; } finally { GR.loading = false; }
  }
  // The toolbar profile picture's menu: the GitHub profile and the Git Credential Manager account switch.
  async function ghMeMenu() {
    if (!GR.accounts) {
      try { const a = await window.stage.github.accounts(); GR.accounts = (a && a.accounts) || []; if (!GR.login) GR.login = (a && a.current) || null; } catch { GR.accounts = []; }
    }
    const me = $('#ghMe');
    const l = me.dataset.login;
    const r = me.getBoundingClientRect();
    const cur = String(GR.login || '').toLowerCase();
    ghMenu({ clientX: r.left, clientY: r.bottom + 2 }, [
      { section: me.title },
      l ? { label: `View github.com/${l}`, run: () => window.open(`https://github.com/${encodeURIComponent(l)}`) } : null,
      GR.accounts.length ? '-' : null,
      GR.accounts.length ? { section: 'Switch account' } : null,
      ...GR.accounts.map((a) => ({
        label: `${a.toLowerCase() === cur ? '✓ ' : ''}${a}`,
        run: () => { GR.login = a; GR.data = null; store.set('gh.account', a); ghRemoteLoad(true); },
      })),
    ], 'gh-more gh-me-menu');
  }
  // The account bar and one section per owner, filtered by q. redraw: the menu's draw, after a reload.
  function ghRemoteRows(q, redraw) {
    const reload = (force) => { ghRemoteLoad(force).then(redraw); redraw(); };
    const out = [];
    const acct = el('div', { class: 'gh-acct' },
      el('span', { class: 'grow' }, GR.login ? el('span', {}, 'GitHub: ', el('b', { text: GR.login })) : el('span', { text: 'GitHub' })),
      el('button', { class: 'btn sm', title: 'Load the list again from GitHub', disabled: GR.loading, onclick: (e) => { e.stopPropagation(); reload(true); } }, 'Refresh'));
    out.push(acct);
    if (GR.loading && !GR.data) { out.push(el('div', { class: 'gh-remote-msg', text: 'Loading GitHub repositories…' })); return out; }
    if (GR.error) out.push(el('div', { class: 'gh-remote-msg', text: GR.error }));
    if (!GR.data) return out;
    for (const g of GR.data.groups) {
      // Only repositories already cloned on this PC; "Clone repository…" in the footer clones new ones.
      const repos = g.repos.filter((r) => GR.local[r.fullName.toLowerCase()] && (!q || r.fullName.toLowerCase().includes(q)));
      if (!repos.length) continue;
      out.push(el('div', { class: 'menu-section', text: g.owner }));
      for (const r of repos) {
        const local = GR.local[r.fullName.toLowerCase()];
        out.push(el('button', {
          class: `menu-item gh-repo${normPath(local) === normPath(G.cur) ? ' active' : ''}`, role: 'menuitem',
          title: `${r.fullName}\n${local}`,
          onclick: () => { closeCtx(); ghSetRepo(local); },
        },
        el('span', { class: `ic ${r.private ? 'lock' : 'repo'}`, 'aria-label': r.private ? 'Private' : 'Public' }),
        el('span', { class: 'grow', text: r.name }), ghAb(local)));
      }
    }
    return out;
  }
  // follow: the Explorer folder's repository was chosen, so the tab follows the Explorer again.
  function ghSetRepo(p, follow) {
    ghPin(follow ? null : p);
    ghSay(null);
    ghRefresh();
  }
  // Pins a repository (null: follow the Explorer folder) and moves it to the front of Recent.
  function ghPin(p) {
    G.repo = p || null;
    store.set('gh.repo', G.repo);
    if (G.repo) { G.repos = [G.repo, ...G.repos.filter((x) => normPath(x) !== normPath(G.repo))].slice(0, 30); store.set('gh.repos', G.repos); }
  }
  // The GitHub icon was pressed in a folder window: show that folder's repository. A folder that is
  // not in a git repository leaves the current one on screen.
  async function ghOpenFor(p) {
    if (!p) return;
    const t = await window.stage.git.top(p);
    if (!t || !t.ok) return;
    if (G.repo && normPath(G.repo) === normPath(t.repo)) return;
    if (G.live) ghSetRepo(t.repo);
    else ghPin(t.repo); // ghSync's first refresh reads it
  }
  function ghForget(p) {
    G.repos = G.repos.filter((x) => normPath(x) !== normPath(p));
    store.set('gh.repos', G.repos);
    if (G.repo && normPath(G.repo) === normPath(p)) { G.repo = null; store.set('gh.repo', null); ghRefresh(); }
  }
  async function ghAddRepo() {
    const r = await window.stage.folders.pick(G.cur || explorerRoot());
    if (!r) return;
    if (!r.ok) { ghSay(r.error, true); return; }
    const t = await window.stage.git.top(r.path);
    if (t.ok) { ghSetRepo(t.repo); return; }
    if (!t.notRepo) { ghSay(t.error, true); return; }
    const v = await confirmSheet({
      title: 'Not a git repository', text: `${r.path} is not a git repository. Create one there?`,
      buttons: [{ label: 'Create repository', value: 'init', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (v) ghInitAt(r.path);
  }
  async function ghCreateRepo() {
    const r = await window.stage.folders.pick(G.cur ? ghDirOf(G.cur) : explorerRoot());
    if (!r) return;
    if (!r.ok) { ghSay(r.error, true); return; }
    ghInitAt(r.path);
  }
  async function ghInitAt(dir) {
    const r = await window.stage.git.init(dir);
    if (!r.ok) { ghSay(r.error, true); return; }
    ghSetRepo(r.repo);
    ghSay(r.existed ? `${baseName(r.repo)} is already a repository.` : `Created a repository in ${r.repo}.`);
  }
  // Clone by URL into a chosen folder. prefill { url, name }: a GitHub repository picked in the repository menu.
  function ghCloneSheet(prefill) {
    return new Promise((resolve) => {
      let done = false;
      let parent = store.get('gh.cloneDir', null) || (G.cur ? ghDirOf(G.cur) : '');
      let named = false;
      const url = el('input', { type: 'text', class: 'gh-ask', placeholder: 'https://github.com/owner/repo.git or git@github.com:owner/repo.git', spellcheck: 'false', 'aria-label': 'Repository URL' });
      const name = el('input', { type: 'text', class: 'gh-ask', placeholder: 'Folder name', spellcheck: 'false', 'aria-label': 'Folder name' });
      const where = el('span', { class: 'gh-clone-where grow', text: parent || 'No folder chosen' });
      const err = el('div', { class: 'form-error' });
      const guess = () => { if (!named) name.value = url.value.trim().replace(/[\\/]+$/, '').replace(/\.git$/, '').split(/[\\/:]/).pop() || ''; };
      url.addEventListener('input', guess);
      name.addEventListener('input', () => { named = !!name.value; });
      const choose = el('button', { class: 'btn sm', onclick: async () => { const r = await window.stage.folders.pick(parent || undefined); if (r && r.ok) { parent = r.path; where.textContent = parent; } } }, 'Choose…');
      const go = el('button', {
        class: 'btn primary', onclick: () => {
          const u = url.value.trim();
          if (!u) { err.textContent = 'Enter the repository URL.'; return; }
          if (!parent) { err.textContent = 'Choose the folder to clone into.'; return; }
          if (!name.value.trim()) { err.textContent = 'Enter a folder name.'; return; }
          store.set('gh.cloneDir', parent);
          finish({ url: u, parent, name: name.value.trim() });
        },
      }, 'Clone');
      const sheet = el('div', { class: 'sheet confirm gh-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Clone a repository' },
        el('header', {}, el('b', { text: 'Clone a repository' })),
        el('label', { class: 'gh-field' }, el('span', { class: 'small muted', text: 'Repository URL' }), url),
        el('div', { class: 'gh-field' }, el('span', { class: 'small muted', text: 'Clone into' }), el('div', { class: 'gh-clone-row' }, where, choose)),
        el('label', { class: 'gh-field' }, el('span', { class: 'small muted', text: 'Folder name' }), name),
        err, el('div', { class: 'row' }, go, el('button', { class: 'btn', onclick: () => finish(null) }, 'Cancel')));
      const ov = el('div', { class: 'overlay confirm', onclick: (e) => { if (e.target === ov) finish(null); } }, sheet);
      const finish = (v) => { if (done) return; done = true; ov.remove(); resolve(v); };
      ov._cancel = () => finish(null);
      for (const i of [url, name]) i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go.click(); } });
      if (prefill && prefill.url) { url.value = prefill.url; if (prefill.name) { name.value = prefill.name; named = true; } else guess(); }
      document.body.append(ov);
      if (prefill && prefill.url) go.focus(); else url.focus();
    });
  }
  async function ghClone(prefill) {
    const v = await ghCloneSheet(prefill);
    if (!v) return;
    const r = await ghOp('clone', () => window.stage.git.clone(v), { any: true });
    if (r && r.ok) { ghSetRepo(r.repo); ghSay(`Cloned into ${r.repo}.`); }
  }

  // ── Branch menu
  async function ghBranchMenu(mode = 'switch') {
    if (!G.cur || !G.info) return;
    const i = G.info;
    const merge = mode === 'merge';
    const { list, filter } = ghDrop($('#ghBranchBtn'), {
      title: merge ? `Merge into ${i.branch}` : null,
      placeholder: 'Filter branches',
      headExtra: merge ? null : el('button', { class: 'btn sm', onclick: () => { closeCtx(); ghNewBranch(); } }, 'New branch'),
      foot: merge || !i.branch ? null : [el('button', { class: 'btn sm grow', onclick: (e) => { e.stopPropagation(); ghBranchMenu('merge'); } }, `Choose a branch to merge into ${i.branch}…`)],
    });
    const r = await window.stage.git.branches(G.cur);
    if (!list.isConnected) return;
    if (!r.ok) { list.replaceChildren(el('div', { class: 'gh-none', text: r.error })); return; }
    const locals = new Set(r.local.map((b) => b.name));
    const draw = () => {
      const q = filter.value.trim().toLowerCase();
      const match = (n) => !q || n.toLowerCase().includes(q);
      const row = (b, remote) => el('button', {
        class: `menu-item gh-br${b.current ? ' active' : ''}`, role: 'menuitem', disabled: merge && b.current,
        title: remote ? `${b.name} (on ${b.remote})` : b.upstream ? `${b.name} → ${b.upstream}${b.gone ? ' (gone)' : ''}` : b.name,
        onclick: () => { closeCtx(); if (merge) ghMerge(b.name); else if (!b.current) ghCheckout(b.name, remote); },
        oncontextmenu: remote || merge ? null : (e) => { e.preventDefault(); e.stopPropagation(); ghBranchCtx(e, b); },
      },
      el('span', { class: 'gh-br-ic', text: b.current ? '✓' : '' }),
      el('span', { class: 'lbl', text: b.name }),
      b.ahead || b.behind ? el('span', { class: 'gh-ab', text: `${b.behind ? `↓${b.behind}` : ''}${b.ahead ? `↑${b.ahead}` : ''}` }) : null,
      el('span', { class: 'sub', text: b.date ? ago(b.date) : '' }));
      const rows = [];
      const cur = r.local.find((b) => b.current);
      const recent = r.recent.map((n) => r.local.find((b) => b.name === n)).filter((b) => b && !b.current && match(b.name));
      const rs = new Set(recent.map((b) => b.name));
      const other = r.local.filter((b) => !b.current && !rs.has(b.name) && match(b.name));
      const remote = r.remote.filter((b) => !locals.has(b.branch) && match(b.name));
      if (!merge && cur && match(cur.name)) rows.push(el('div', { class: 'menu-section', text: 'Current branch' }), row(cur, false));
      if (recent.length) rows.push(el('div', { class: 'menu-section', text: 'Recent branches' }), ...recent.map((b) => row(b, false)));
      if (other.length) rows.push(el('div', { class: 'menu-section', text: merge ? 'Branches' : 'Other branches' }), ...other.map((b) => row(b, false)));
      if (remote.length) rows.push(el('div', { class: 'menu-section', text: 'Remote branches' }), ...remote.map((b) => row(b, true)));
      if (!rows.length) rows.push(el('div', { class: 'gh-none', text: q ? 'No branches match.' : 'No other branches.' }));
      list.replaceChildren(...rows);
    };
    filter.addEventListener('input', draw);
    draw();
  }
  function ghBranchCtx(e, b) {
    const i = G.info;
    ghMenu(e, [
      { label: 'Rename…', disabled: !!G.busy, run: () => ghRenameBranch(b) },
      { label: 'Delete…', danger: true, disabled: b.current || !!G.busy, run: () => ghDeleteBranch(b) },
      '-',
      { label: `Merge into ${i && i.branch ? i.branch : 'current branch'}`, disabled: b.current || !!G.busy || !(i && i.branch), run: () => ghMerge(b.name) },
      { label: 'Create branch from here…', disabled: !!G.busy, run: () => ghNewBranch(b.name) },
      { label: 'Copy branch name', run: () => window.stage.copy(b.name) },
    ]);
  }

  // ── Writes
  // Runs one write: marks the tab busy, shows git's error, and re-reads the status afterwards.
  // opts.log also reloads History; opts.quiet(r) keeps an expected failure for the caller to handle.
  async function ghOp(name, fn, opts = {}) {
    if (G.busy || (!G.cur && !opts.any)) return null;
    G.busy = name;
    G.progress = '';
    ghSay(null);
    ghRender();
    let r;
    try { r = await fn(); } catch (e) { r = { ok: false, error: e.message }; }
    G.busy = null;
    G.progress = '';
    if (r && !r.ok && r.error !== 'Canceled.' && !(opts.quiet && opts.quiet(r))) ghSay(r.error, true);
    if (r && r.error === 'Canceled.') ghSay('Canceled.');
    $('#ghFiles').dataset.sig = '';
    await ghRefresh({ log: opts.log !== false });
    if (shown('explorer')) scheduleGit(200);
    return r;
  }
  async function ghCommit() {
    const i = G.info;
    if (!i || G.busy) return;
    const merging = i.state === 'merge';
    const amend = $('#ghAmend').checked;
    const files = merging ? i.files : ghIncluded();
    const paths = files.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
    if (amend && i.upstream && !i.ahead) {
      const v = await confirmSheet({
        title: 'Amend a pushed commit?', text: 'The last commit is already on the remote. Amending it rewrites history: pushing afterwards needs a force push, which this tab does not do.',
        buttons: [{ label: 'Amend anyway', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
      });
      if (!v) return;
    }
    const summary = $('#ghSummary').value;
    const r = await ghOp('commit', () => window.stage.git.commit(G.cur, { summary, description: $('#ghDesc').value, amend, paths }));
    if (r && r.ok) {
      $('#ghSummary').value = '';
      $('#ghDesc').value = '';
      $('#ghAmend').checked = false;
      ghSaveDraft();
      G.unchecked.clear();
      G.undo = { sha: r.sha, summary: summary.trim() };
      ghRender();
    }
  }
  async function ghAmendToggle() {
    const on = $('#ghAmend').checked;
    if (on && !$('#ghSummary').value.trim() && G.cur) { // start from the last commit's message, as GitHub Desktop does
      const r = await window.stage.git.log(G.cur, { limit: 1 });
      const c = r.ok && r.commits[0];
      if (c && $('#ghAmend').checked && !$('#ghSummary').value.trim()) { $('#ghSummary').value = c.summary; $('#ghDesc').value = c.body || ''; ghSaveDraft(); }
    }
    ghRenderCommitBox();
  }
  async function ghDiscard(files) {
    if (!files.length) return;
    const one = files.length === 1;
    const v = await confirmSheet({
      title: one ? 'Discard changes?' : `Discard ${files.length} changes?`,
      text: `${one ? `Your changes to ${files[0].path} will be lost.` : 'Your changes to these files will be lost.'} New files go to the Recycle Bin.`,
      buttons: [{ label: 'Discard changes', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    ghOp('discard', () => window.stage.git.discard(G.cur, files.map((f) => ({ path: f.path, oldPath: f.oldPath, status: f.status, untracked: f.untracked }))), { log: false });
  }
  const ghIgnore = (pattern) => ghOp('ignore', () => window.stage.git.ignore(G.cur, pattern), { log: false });
  async function ghAbort() {
    const what = (GH_STATE[G.info && G.info.state] || 'operation').toLowerCase();
    const v = await confirmSheet({
      title: `Abort the ${what}?`, text: `Everything goes back to how it was before the ${what} started. Conflict fixes made so far are lost.`,
      buttons: [{ label: `Abort ${what}`, value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    await ghOp('abort', () => window.stage.git.abort(G.cur));
    $('#ghSummary').value = '';
    $('#ghDesc').value = '';
    ghSaveDraft();
    ghRenderCommitBox();
  }
  // Fetch / pull / push (push publishes a branch with no upstream). The button cancels while one runs.
  async function ghNet(op) {
    if (op === 'fetch') { await ghFetchAll(); return; }
    const r = await ghOp(op, () => window.stage.git[op](G.cur), { quiet: (x) => x.rejected || x.conflict });
    if (!r) return;
    if (r.rejected) ghSay('The push was rejected: the remote has commits you do not have yet. Pull first, then push.', true);
    else if (r.conflict) ghSetView('changes');
    else if (r.ok && r.published) ghSay(`Published ${G.info && G.info.branch ? G.info.branch : 'the branch'}.`);
  }
  // Every local repository the repository menu lists: the Explorer folder's, Recent, and the GitHub account's clones.
  async function ghKnownRepos() {
    const paths = [await ghAutoRepo(), ...G.repos];
    await ghRemoteLoad(false, paths);
    return [...new Set([...paths, ...Object.values(GR.local)].filter(Boolean))];
  }
  // Fetch fetches the open repository and, alongside it, every other repository the menu lists,
  // so the menu's ↓ / ↑ pills are current. The button shows the open repository's progress and
  // cancels all of them.
  async function ghFetchAll() {
    let others = [];
    let many = null;
    G.fetchCanceled = false;
    const r = await ghOp('fetch', async () => {
      const repo = G.cur;
      const rest = ghKnownRepos().then((list) => {
        others = list;
        return G.fetchCanceled ? null : window.stage.git.fetchMany(list, { exclude: repo });
      }).catch(() => null);
      const [cur, m] = await Promise.all([window.stage.git.fetch(repo), rest]);
      many = m;
      return cur;
    });
    if (!r || !many || !many.ok) return;
    await ghAbLoad(others);
    if (!r.ok || many.canceled) return;
    if (many.failed.length) {
      const names = many.failed.map((f) => baseName(f.repo)).join(', ');
      ghSay(`Could not fetch ${names}: ${many.failed[0].error}`, true);
    } else if (many.fetched.length) ghSay(`Fetched ${many.fetched.length + 1} repositories.`);
  }
  // Pull all: fast-forwards every repository the menu lists that is behind its remote. Repositories
  // with uncommitted changes, a merge in progress, no upstream or diverged history are skipped
  // (main/git.js pullMany), so nothing here can start a merge or lose work.
  async function ghPullAll() {
    if (G.busy === 'pull-all') { G.pullAllCanceled = true; window.stage.git.cancelMany(); return; }
    if (G.busy) return;
    G.pullAllCanceled = false;
    let list = [];
    const r = await ghOp('pull-all', async () => {
      list = await ghKnownRepos();
      if (G.pullAllCanceled) return { ok: false, error: 'Canceled.' };
      G.progress = `Pulling ${list.length} repositories…`;
      setText($('#ghProgressText'), G.progress);
      return window.stage.git.pullMany(list);
    }, { any: true });
    if (!r || !r.ok) return;
    await ghAbLoad(list);
    if (r.canceled) { ghSay('Canceled.'); return; }
    const names = (xs) => xs.map((x) => baseName(x.repo)).join(', ');
    const notable = r.skipped.filter((s) => s.reason !== 'up to date' && s.reason !== 'no upstream' && s.reason !== 'not a repository');
    const parts = [r.pulled.length ? `Pulled ${r.pulled.length} (${r.pulled.map((p) => `${baseName(p.repo)} ↓ ${p.commits}`).join(', ')})` : 'Nothing to pull'];
    if (notable.length) parts.push(`skipped ${notable.map((s) => `${baseName(s.repo)}: ${s.reason}`).join(', ')}`);
    if (r.failed.length) parts.push(`failed ${names(r.failed)}: ${r.failed[0].error}`);
    ghSay(`${parts.join('; ')}.`, !!r.failed.length);
  }
  function ghSyncClick() {
    if (G.busy === 'fetch') { G.fetchCanceled = true; window.stage.git.cancel(G.cur); window.stage.git.cancelMany(); return; }
    if (G.busy === 'pull' || G.busy === 'push') { window.stage.git.cancel(G.cur); return; }
    const s = ghSyncState();
    if (s.action) ghNet(s.action);
  }
  async function ghCheckout(name, remote) {
    const r = await ghOp('checkout', () => window.stage.git.checkout(G.cur, name, { remote }), { quiet: (x) => x.dirty });
    if (!r || r.ok || !r.dirty) return;
    const v = await confirmSheet({
      title: 'Switch branch?', text: `Your changes would be overwritten by switching to ${name}. Stash them first? You get them back from Stashed changes in the Changes list.`,
      buttons: [{ label: 'Stash and switch', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    await ghOp('checkout', async () => {
      const s = await window.stage.git.stash(G.cur);
      if (!s.ok) return s;
      return window.stage.git.checkout(G.cur, name, { remote });
    });
  }
  async function ghNewBranch(from) {
    const name = await ghAsk({
      title: from ? `New branch from ${/^[0-9a-f]{40}$/i.test(from) ? from.slice(0, 7) : from}` : `New branch from ${G.info && G.info.branch ? G.info.branch : 'here'}`,
      placeholder: 'feature/my-change', ok: 'Create branch',
    });
    if (!name) return;
    ghOp('branch', () => window.stage.git.createBranch(G.cur, name.replace(/\s+/g, '-'), { from: from || null }));
  }
  async function ghRenameBranch(b) {
    const name = await ghAsk({ title: `Rename ${b.name}`, value: b.name, ok: 'Rename' });
    if (!name || name === b.name) return;
    ghOp('branch', () => window.stage.git.renameBranch(G.cur, b.name, name.replace(/\s+/g, '-')));
  }
  async function ghDeleteBranch(b) {
    const v = await confirmSheet({
      title: `Delete ${b.name}?`, text: 'The branch is deleted on this computer only; a copy on the remote stays.',
      buttons: [{ label: 'Delete', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    const r = await ghOp('branch', () => window.stage.git.deleteBranch(G.cur, b.name), { quiet: (x) => x.unmerged });
    if (!r || r.ok || !r.unmerged) return;
    const f = await confirmSheet({
      title: `${b.name} is not merged`, text: 'Its commits are on no other branch. Deleting it anyway loses them.',
      buttons: [{ label: 'Delete anyway', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (f) ghOp('branch', () => window.stage.git.deleteBranch(G.cur, b.name, { force: true }));
  }
  async function ghMerge(name) {
    const r = await ghOp('merge', () => window.stage.git.merge(G.cur, name), { quiet: (x) => x.conflict });
    if (!r) return;
    if (r.conflict) ghSetView('changes');
    else if (r.ok) ghSay(r.upToDate ? `Already up to date with ${name}.` : `Merged ${name} into ${G.info && G.info.branch ? G.info.branch : 'the current branch'}.`);
  }
  async function ghUndo() {
    const v = await confirmSheet({
      title: 'Undo the last commit?', text: 'Its changes stay in your working files and its message goes back into the commit box.',
      buttons: [{ label: 'Undo commit', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    const r = await ghOp('undo', () => window.stage.git.undo(G.cur));
    if (r && r.ok) {
      G.undo = null;
      $('#ghSummary').value = r.summary || '';
      $('#ghDesc').value = r.description || '';
      ghSaveDraft();
      ghSetView('changes');
      ghRenderCommitBox();
    }
  }
  async function ghRevert(c) {
    const r = await ghOp('revert', () => window.stage.git.revert(G.cur, c.sha), { quiet: (x) => x.conflict });
    if (r && r.conflict) ghSetView('changes');
  }
  async function ghStashRestore() {
    const ref = G.stash ? G.stash.ref : 'stash@{0}';
    const r = await ghOp('stash', () => window.stage.git.stashPop(G.cur, ref), { log: false, quiet: (x) => x.conflict });
    if (r && r.conflict) ghSay('Restoring the stash hit conflicts. Resolve them; the stash is kept until you discard it.', true);
    if (r && r.ok) { G.sel = null; G.stash = null; ghRefresh(); }
  }
  async function ghStashDiscard() {
    const v = await confirmSheet({
      title: 'Discard the stash?', text: 'The stashed changes are deleted for good.',
      buttons: [{ label: 'Discard stash', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    const ref = G.stash ? G.stash.ref : 'stash@{0}';
    const r = await ghOp('stash', () => window.stage.git.stashDrop(G.cur, ref), { log: false });
    if (r && r.ok) { G.sel = null; G.stash = null; ghRefresh(); }
  }

  // ── Keyboard in the file lists
  function ghListKeys(e, box, onMove) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return false;
    const rows = [...box.querySelectorAll('.gh-file[data-path], .gh-crow, .gh-stashrow')];
    if (!rows.length) return false;
    const i = rows.findIndex((r) => r.classList.contains('sel'));
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1);
    e.preventDefault();
    if (j !== i) onMove(rows[j]);
    return true;
  }

  function ghWire() {
    if (G.wired) return;
    G.wired = true;
    const stop = (fn) => (e) => { e.stopPropagation(); fn(e); };
    $('#ghRepoBtn').addEventListener('click', stop(() => { if (document.querySelector('.gh-drop[data-for="ghRepoBtn"]')) closeCtx(); else ghRepoMenu(); }));
    $('#ghBranchBtn').addEventListener('click', stop(() => ghBranchMenu()));
    $('#ghSyncBtn').addEventListener('click', ghSyncClick);
    $('#ghPullAllBtn').addEventListener('click', ghPullAll);
    $('#ghMore').addEventListener('click', stop(() => { const r = $('#ghMore').getBoundingClientRect(); ghMoreMenu({ clientX: r.right - 230, clientY: r.bottom + 4 }); }));
    $('#ghChangesMore').addEventListener('click', stop(() => { const r = $('#ghChangesMore').getBoundingClientRect(); ghChangesMenu({ clientX: r.left, clientY: r.bottom + 4 }); }));
    for (const b of document.querySelectorAll('.gh-vtab')) b.addEventListener('click', () => ghSetView(b.dataset.ghView));
    $('#ghAll').addEventListener('change', (e) => {
      if (!G.info) return;
      if (e.target.checked) G.unchecked.clear(); else for (const f of G.info.files) G.unchecked.add(f.path);
      ghRenderFiles();
      ghRenderCommitBox();
    });
    for (const id of ['#ghSummary', '#ghDesc']) $(id).addEventListener('input', () => { ghSaveDraft(); ghRenderCommitBox(); });
    $('#ghAmend').addEventListener('change', ghAmendToggle);
    $('#ghCommit').addEventListener('click', ghCommit);
    for (const id of ['#ghSummary', '#ghDesc']) $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); if (!$('#ghCommit').disabled) ghCommit(); } });
    $('#ghFiles').addEventListener('keydown', (e) => {
      if (e.key === ' ' && G.sel && G.sel.kind === 'file' && !(G.info && G.info.state === 'merge')) {
        e.preventDefault();
        const p = G.sel.path;
        if (G.unchecked.has(p)) G.unchecked.delete(p); else G.unchecked.add(p);
        ghRenderFiles();
        ghRenderCommitBox();
        return;
      }
      ghListKeys(e, $('#ghFiles'), (row) => ghSelect(row.classList.contains('gh-stashrow') ? { kind: 'stash' } : { kind: 'file', path: row.dataset.path }));
    });
    $('#ghCommits').addEventListener('keydown', (e) => ghListKeys(e, $('#ghCommits'), (row) => { ghSelectCommit(row.dataset.sha); row.scrollIntoView({ block: 'nearest' }); }));
    $('#ghCFiles').addEventListener('keydown', (e) => ghListKeys(e, $('#ghCFiles'), (row) => { const t = G.view === 'history' ? G.commit : G.stash; if (t) { t.file = row.dataset.path; ghRenderRight(); ghShowSelection(); } }));
    $('#ghCommits').addEventListener('scroll', () => {
      const b = $('#ghCommits');
      if (G.log && G.log.more && !G.log.loading && b.scrollTop + b.clientHeight > b.scrollHeight - 300) ghLoadLog();
    });
    const seg = () => { toggle($('#ghSplit'), 'on', G.split); toggle($('#ghUnified'), 'on', !G.split); $('#ghWs').checked = G.ws; };
    seg();
    const setSplit = (v) => { G.split = v; store.set('gh.split', v); seg(); if (G.de) G.de.updateOptions({ renderSideBySide: v }); };
    $('#ghSplit').addEventListener('click', () => setSplit(true));
    $('#ghUnified').addEventListener('click', () => setSplit(false));
    $('#ghWs').addEventListener('change', (e) => { G.ws = e.target.checked; store.set('gh.ws', G.ws); if (G.de) G.de.updateOptions({ ignoreTrimWhitespace: G.ws }); });
    $('#ghMe').addEventListener('click', stop(() => { if (document.querySelector('.gh-me-menu')) closeCtx(); else ghMeMenu(); }));
    $('#ghEmptyAdd').addEventListener('click', ghAddRepo);
    $('#ghEmptyClone').addEventListener('click', () => ghClone());
    $('#ghEmptyInit').addEventListener('click', ghCreateRepo);
    window.stage.git.onProgress((p) => {
      if (!G.busy || !p || !p.line) return;
      G.progress = p.line;
      setText($('#ghProgressText'), p.line);
    });
    window.addEventListener('focus', () => { if (G.live && !G.busy) ghSchedule(150); });
    makeResizer($('#ghResizer'), '--gh-left-w', 'ghLeftW', (ev) => ev.clientX - $('#ghLeft').getBoundingClientRect().left, () => 220, () => Math.max(260, window.innerWidth * 0.55));
  }
  // ─────────────────────────────────────────────────────────

  // ───── Terminal: shells in the bottom panel ────────────────────────────────────────────────────
  // VS Code's integrated terminal: each terminal is a group of one or more panes side by side (split),
  // each pane a real shell on a pseudo-terminal in the main process (main/terminal.js) drawn by xterm.js.
  // The list on the right switches terminals; the panel title bar has New, Split and Kill. Shells live
  // as long as this page: collapsing the panel keeps them, closing the Terminal tab kills them all.
  const XTERM_BASE = new URL('../node_modules/@xterm/', location.href).href;
  const XTERM_PATHS = { 'xterm': `${XTERM_BASE}xterm/lib/xterm`, 'xterm-fit': `${XTERM_BASE}addon-fit/lib/addon-fit`, 'xterm-links': `${XTERM_BASE}addon-web-links/lib/addon-web-links` };
  // VS Code's dark terminal palette on the panel's background.
  const TERM_THEME = {
    background: '#181818', foreground: '#cccccc', cursor: '#cccccc', cursorAccent: '#181818', selectionBackground: '#264f78',
    black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510', blue: '#2472c8', magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5',
    brightBlack: '#666666', brightRed: '#f14c4c', brightGreen: '#23d18b', brightYellow: '#f5f543', brightBlue: '#3b8eea', brightMagenta: '#d670d6', brightCyan: '#29b8db', brightWhite: '#e5e5e5',
  };
  // groups: terminals in list order, each { el, panes, focus }; a pane is { id (the shell's, once it
  // started), xt, fit, host, div, group, size, shell, cwd, exited }. early: output that arrived before
  // its pane learned the shell's id.
  const T = { lib: null, loading: null, groups: [], active: null, byId: new Map(), early: new Map(), creating: 0 };

  function ensureXterm() {
    if (T.lib) return Promise.resolve(T.lib);
    if (T.loading) return T.loading;
    T.loading = new Promise((resolve, reject) => {
      if (!document.querySelector('link[data-xterm]')) document.head.append(el('link', { rel: 'stylesheet', href: `${XTERM_BASE}xterm/css/xterm.css`, 'data-xterm': '' }));
      const fail = (e) => { T.loading = null; reject(e instanceof Error ? e : new Error('xterm.js is not installed (run npm install)')); };
      ensureAmd().then((req) => {
        req(['xterm', 'xterm-fit', 'xterm-links'], (x, f, l) => {
          T.lib = { Terminal: x.Terminal, FitAddon: f.FitAddon, WebLinksAddon: l.WebLinksAddon };
          resolve(T.lib);
        }, fail);
      }, fail);
    });
    return T.loading;
  }

  const termPanes = () => T.groups.flatMap((g) => g.panes);
  const termFocused = () => (T.active ? T.active.focus : null);

  // A new terminal (group null) or a new pane beside the focused one in group g (split). T.creating
  // counts opens in flight, so showing the view meanwhile does not start a second shell of its own.
  async function termOpen(g, cwd) {
    T.creating++;
    try { return await termOpenNow(g, cwd); } finally { T.creating--; }
  }
  async function termOpenNow(g, cwd) {
    if (!shown('terminal')) activate('terminal');
    let lib;
    try { lib = await ensureXterm(); } catch (e) { showBanner(`Terminal: ${e.message}`); return null; }
    const host = el('div', { class: 'term-pane' });
    const div = el('div', { class: 'term-split', role: 'separator', 'aria-label': 'Resize terminals' });
    const xt = new lib.Terminal({
      fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace', fontSize: 13, lineHeight: 1.1,
      cursorBlink: true, scrollback: 5000, theme: TERM_THEME, allowTransparency: false, drawBoldTextInBrightColors: true,
    });
    const fit = new lib.FitAddon();
    xt.loadAddon(fit);
    // Links open on Ctrl+click, as in VS Code (the window's open handler sends http(s) to the browser).
    xt.loadAddon(new lib.WebLinksAddon((e, uri) => { if (e.ctrlKey || e.metaKey) window.open(uri); }));
    const p = { id: null, xt, fit, host, div, group: null, size: 1, shell: 'terminal', cwd: cwd || explorerRoot() || S.project || null, exited: false };
    if (!g) {
      g = { el: el('div', { class: 'term-group' }), panes: [], focus: null };
      T.groups.push(g);
    }
    p.group = g;
    const at = g.focus ? g.panes.indexOf(g.focus) + 1 : g.panes.length;
    g.panes.splice(at, 0, p);
    g.focus = p;
    T.active = g;
    renderTerminal();
    xt.open(host);
    termWire(p);
    divDrag(p);
    termFit(p);
    xt.focus();
    const r = await window.stage.terminal.create({ cwd: p.cwd, cols: xt.cols, rows: xt.rows }).catch((e) => ({ ok: false, error: e.message }));
    if (!p.group) { if (r && r.ok) window.stage.terminal.kill(r.id); return null; } // killed while starting
    if (!r || !r.ok) {
      p.exited = true;
      xt.write(`\x1b[31mThe terminal could not start: ${(r && r.error) || 'unknown error'}\x1b[0m\r\n`);
      renderTermList();
      return p;
    }
    p.id = r.id;
    p.shell = r.shell;
    p.cwd = r.cwd;
    // ConPTY reflows wrapped lines itself; xterm.js needs to know so the two agree.
    if (r.build) xt.options.windowsPty = { backend: 'conpty', buildNumber: r.build };
    T.byId.set(r.id, p);
    if (T.early.has(r.id)) { xt.write(T.early.get(r.id)); T.early.delete(r.id); }
    // Fitted while the shell was starting: tell it the size it has now.
    window.stage.terminal.resize(r.id, xt.cols, xt.rows);
    renderTermList();
    return p;
  }

  // Keys, focus, clipboard and resizing for one pane.
  function termWire(p) {
    const { xt, host } = p;
    xt.onData((d) => {
      if (p.exited) { termKill(p); return; } // any key closes a pane whose shell has ended
      if (p.id) window.stage.terminal.write(p.id, d);
    });
    xt.onResize(({ cols, rows }) => { if (p.id) window.stage.terminal.resize(p.id, cols, rows); });
    // The panel's shortcuts stay with the app; the rest belongs to the shell. Ctrl+C copies a selection
    // (and sends ^C without one), Ctrl+V and Ctrl+Shift+V paste, Ctrl+Shift+C copies.
    xt.attachCustomKeyEventHandler((e) => {
      if (e.type !== 'keydown' || !e.ctrlKey || e.altKey || e.metaKey) return true;
      const k = e.key.toLowerCase();
      if (e.code === 'Backquote' || (!e.shiftKey && k === 'j') || (e.shiftKey && e.code === 'Digit5')) return false;
      if (k === 'c' && (e.shiftKey || xt.hasSelection())) {
        e.preventDefault();
        if (xt.hasSelection()) { window.stage.copy(xt.getSelection()); xt.clearSelection(); }
        return false;
      }
      if (k === 'v') { e.preventDefault(); termPaste(p); return false; }
      return true;
    });
    xt.textarea.addEventListener('focus', () => {
      p.group.focus = p;
      T.active = p.group;
      window.stage.terminal.focus(true);
      renderTermList();
      termFocusMark();
    });
    xt.textarea.addEventListener('blur', () => window.stage.terminal.focus(false));
    // Right-click copies a selection, or pastes when there is none (Windows Terminal and VS Code on Windows).
    host.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (xt.hasSelection()) { window.stage.copy(xt.getSelection()); xt.clearSelection(); } else termPaste(p);
      xt.focus();
    });
    let queued = false;
    p.ro = new ResizeObserver(() => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => { queued = false; termFit(p); });
    });
    p.ro.observe(host);
  }
  async function termPaste(p) {
    const text = await window.stage.paste().catch(() => '');
    if (text && p.group) p.xt.paste(text);
  }
  // Fits a pane to its box; a hidden pane (panel collapsed, another terminal shown) has no size and keeps its own.
  function termFit(p) {
    if (!p.group || !p.host.offsetWidth || !p.host.offsetHeight) return;
    try { p.fit.fit(); } catch { /* not rendered yet */ }
  }

  // The split divider before pane p: dragging moves the boundary with the pane on its left.
  function divDrag(p) {
    p.div.addEventListener('pointerdown', (e) => {
      const g = p.group;
      const i = g.panes.indexOf(p);
      const a = g.panes[i - 1];
      if (!a) return;
      e.preventDefault();
      p.div.setPointerCapture(e.pointerId);
      p.div.classList.add('drag');
      const left = a.host.getBoundingClientRect().left;
      const right = p.host.getBoundingClientRect().right;
      const sum = a.size + p.size;
      const move = (ev) => {
        const x = Math.min(right - 80, Math.max(left + 80, ev.clientX));
        const share = (x - left) / Math.max(1, right - left);
        a.size = sum * share;
        p.size = sum - a.size;
        layoutGroup(g);
      };
      const up = () => { p.div.classList.remove('drag'); p.div.removeEventListener('pointermove', move); p.div.removeEventListener('pointerup', up); };
      p.div.addEventListener('pointermove', move);
      p.div.addEventListener('pointerup', up);
    });
    p.div.addEventListener('dblclick', () => { for (const x of p.group.panes) x.size = 1; layoutGroup(p.group); });
  }

  // Puts a node list into parent in order, moving only nodes that are out of place (moving a live
  // terminal's element would drop its focus).
  function syncChildren(parent, nodes) {
    nodes.forEach((n, i) => { if (parent.children[i] !== n) parent.insertBefore(n, parent.children[i] || null); });
    while (parent.children.length > nodes.length) parent.lastElementChild.remove();
  }
  function layoutGroup(g) {
    syncChildren(g.el, g.panes.flatMap((p, i) => (i ? [p.div, p.host] : [p.host])));
    for (const p of g.panes) setVar(p.host, 'flex', `${p.size} 1 0`);
    toggle(g.el, 'multi', g.panes.length > 1);
  }
  function termFocusMark() {
    for (const p of termPanes()) toggle(p.host, 'focus', p.group.focus === p);
  }

  function renderTerminal() {
    if (!T.groups.includes(T.active)) T.active = T.groups[0] || null;
    syncChildren($('#termPanes'), T.groups.map((g) => g.el));
    for (const g of T.groups) {
      layoutGroup(g);
      if (g.el.hidden !== (g !== T.active)) g.el.hidden = g !== T.active;
    }
    termFocusMark();
    renderTermList();
  }

  // The list of terminals on the right: one row per pane, a split terminal's panes joined by tree marks
  // as in VS Code. A row's × kills that pane.
  function renderTermList() {
    const list = $('#termList');
    const rows = [];
    T.groups.forEach((g, gi) => g.panes.forEach((p, pi) => {
      const n = g.panes.length;
      const mark = n < 2 ? '' : pi === 0 ? '┌' : pi === n - 1 ? '└' : '├';
      const on = g === T.active && g.focus === p;
      rows.push(el('div', {
        class: `term-row${on ? ' on' : ''}${p.exited ? ' ended' : ''}`, role: 'tab', 'aria-selected': String(on), title: p.cwd || '',
        onclick: () => termShow(p),
        onauxclick: (e) => { if (e.button === 1) { e.preventDefault(); termKill(p); } },
      },
      el('span', { class: 'tree', text: mark }),
      el('span', { class: 'ic terminal', 'aria-hidden': 'true' }),
      el('span', { class: 'lbl', text: `${gi + 1}${n > 1 ? `.${pi + 1}` : ''}: ${p.shell}${p.exited ? ' (ended)' : ''}` }),
      el('span', { class: 'x', role: 'button', tabindex: '0', title: 'Kill Terminal', 'aria-label': 'Kill Terminal', onclick: (e) => { e.stopPropagation(); termKill(p); } })));
    }));
    list.replaceChildren(...rows);
    list.hidden = rows.length === 0;
  }

  function termShow(p) {
    if (!p || !p.group) return;
    p.group.focus = p;
    T.active = p.group;
    if (!shown('terminal')) activate('terminal');
    renderTerminal();
    p.xt.focus();
  }

  // Kills one pane's shell and removes it; the last one closes the Terminal tab, as VS Code hides its panel.
  function termKill(p) {
    if (!p || !p.group) return;
    const g = p.group;
    const hadFocus = p.host.contains(document.activeElement);
    if (p.id) { window.stage.terminal.kill(p.id); T.byId.delete(p.id); T.early.delete(p.id); }
    if (p.ro) p.ro.disconnect();
    p.xt.dispose();
    p.host.remove();
    p.div.remove();
    p.group = null;
    const i = g.panes.indexOf(p);
    g.panes.splice(i, 1);
    if (g.focus === p) g.focus = g.panes[Math.min(i, g.panes.length - 1)] || null;
    if (!g.panes.length) {
      const gi = T.groups.indexOf(g);
      T.groups.splice(gi, 1);
      g.el.remove();
      if (T.active === g) T.active = T.groups[Math.min(gi, T.groups.length - 1)] || null;
    }
    if (hadFocus) window.stage.terminal.focus(false);
    if (!T.groups.length) { closeDockTab('terminal'); return; }
    renderTerminal();
    const next = termFocused();
    if (next && (hadFocus || shown('terminal'))) next.xt.focus();
  }
  function termKillAll() {
    for (const p of termPanes()) termKill(p);
  }

  function termNew() { return termOpen(null); }
  function termSplit() {
    const f = termFocused();
    return f ? termOpen(T.active, f.cwd) : termOpen(null);
  }

  function onTermData({ id, data }) {
    const p = T.byId.get(id);
    if (p) p.xt.write(data);
    else T.early.set(id, (T.early.get(id) || '') + data);
  }
  // A shell that ended by itself (exit, or it crashed): exit code 0 closes its pane, as VS Code does;
  // otherwise the pane says so and closes on the next key.
  function onTermExit({ id, code }) {
    const p = T.byId.get(id);
    T.early.delete(id);
    if (!p) return;
    T.byId.delete(id);
    p.id = null;
    if (!code) { termKill(p); return; }
    p.exited = true;
    p.xt.write(`\r\n\x1b[90m[The process exited with code ${code}. Press any key to close this terminal.]\x1b[0m`);
    renderTermList();
  }

  // After the shell's panels move: the Terminal tools show with the Terminal view, and an open Terminal
  // view always has a shell in it.
  function syncTerminal() {
    const on = shown('terminal');
    const tools = $('#termTools');
    if (tools.hidden !== !on) tools.hidden = !on;
    if (!on) return;
    if (!T.groups.length && !T.creating) { termOpen(null); return; }
    requestAnimationFrame(() => { for (const p of T.active ? T.active.panes : []) termFit(p); });
  }

  // Ctrl+` shows the terminal and focuses it, or hides the panel when the terminal already has focus.
  function termToggle() {
    const f = termFocused();
    if (shown('terminal') && f && f.host.contains(document.activeElement)) { setDockOpen(false); return; }
    if (!shown('terminal')) activate('terminal');
    const p = termFocused();
    if (p) p.xt.focus();
  }

  function wireTerminal() {
    window.stage.terminal.onData(onTermData);
    window.stage.terminal.onExit(onTermExit);
    $('#termNew').addEventListener('click', () => termNew());
    $('#termSplit').addEventListener('click', () => termSplit());
    $('#termKill').addEventListener('click', () => termKill(termFocused()));
  }
  // ─────────────────────────────────────────────────────────

  // ───── Tab-strip tools, settings ────────────────────────────────────────────────────
  function showBanner(text) {
    const b = $('#banner');
    b.hidden = !text;
    b.textContent = text || '';
  }

  function setProject(p) {
    const swap = K.persistsShell && S.ui && normPath(p) !== normPath(S.project);
    if (swap) saveShell(); // under the folder being left
    S.project = p || null;
    if (swap) swapShell();
    if (K.remembersFolder) store.set('project', S.project);
    if (K.reportsProject) window.stage.window.setProject(S.project);
    if (A.mode) renderAgentsFolder();
    setText($('#projectLabel'), S.project ? baseName(S.project) : 'All projects');
    showTitle('project');
    $('#btnProject').title = S.project || 'All projects';
    closeProjectMenu();
    $('#stage').dataset.sig = '';
    select(S.selected);
  }

  // The folder changed in this window: its own tabs and layout replace the old folder's. A file with
  // unsaved changes keeps its tab, so nothing is lost; the other old file tabs are closed.
  function swapShell() {
    const old = S.ui;
    S.ui = loadShell();
    for (const k of old.tabs) {
      if (!isFileTab(k) || S.ui.tabs.includes(k)) continue;
      const f = k.slice(FILE.length);
      const d = E.docs.get(exKey(f));
      if (d && d.dirty) S.ui.tabs.push(k); else disposeDoc(f);
    }
    saveShell();
    $('#tabs').dataset.sig = '';
    renderShell();
    renderPanel();
  }

  // A folder chosen in the title-bar picker: a window on "All projects" takes it; a window that already
  // shows a folder opens the new one in its own window; a window already on it comes to the front.
  async function chooseFolder(p) {
    if (S.project && normPath(S.project) === normPath(p)) { closeMenus(); return; }
    const r = await window.stage.window.openFolder(p, { inPlace: !S.project });
    if (!r || !r.ok) { showBanner((r && r.error) || 'Could not open the folder.'); return; }
    if (r.inPlace) setProject(r.path);
    closeMenus(); // a chosen folder closes the whole sessions pop-up, not only the folder list
  }

  async function openProjectMenu(hint) {
    const menu = $('#projectMenu');
    menu.hidden = false;
    $('#btnProject').setAttribute('aria-expanded', 'true');
    setText($('#pathError'), hint || '');
    $('#pathError').style.color = hint ? 'var(--muted)' : '';
    const list = $('#knownList');
    list.replaceChildren(el('div', { class: 'small muted', style: 'padding:6px 9px', text: 'Loading…' }));
    S.known = await window.stage.folders.known();
    const kindLabel = { recent: 'recent', repo: 'config', claude: 'has sessions' };
    list.replaceChildren(...S.known.map((k) => el('button', {
      class: `menu-item${S.project && normPath(S.project) === normPath(k.path) ? ' active' : ''}`,
      disabled: !k.exists, title: k.exists ? k.path : 'Folder not found',
      onclick: () => chooseFolder(k.path),
    }, el('span', { class: 'grow' }, el('span', { text: k.name }), el('span', { class: 'sub', text: k.path })), el('span', { class: 'tag', text: kindLabel[k.kind] || k.kind }))));
  }

  function closeMenus() {
    closeProjectMenu();
    $('#settingsMenu').hidden = true;
    $('#sessionsMenu').hidden = true;
  }
  function closeProjectMenu() {
    $('#projectMenu').hidden = true;
    $('#btnProject').setAttribute('aria-expanded', 'false');
  }
  // The sessions pop-up hangs under the clock button in the title row.
  function openSessionsMenu() {
    closeMenus();
    const m = $('#sessionsMenu');
    m.hidden = false;
    const r = $('#btnHistory').getBoundingClientRect();
    m.style.top = `${Math.round(r.bottom + 6)}px`;
    m.style.left = `${Math.max(8, Math.round(r.right - m.offsetWidth))}px`;
    dirty();
    $('#search').focus();
  }
  function toggleSessionsMenu() {
    if ($('#sessionsMenu').hidden) openSessionsMenu(); else closeMenus();
  }

  async function browseFolder() {
    const r = await window.stage.folders.pick(S.project);
    if (!r) return;
    if (!r.ok) { showBanner(r.error); return; }
    chooseFolder(r.path);
  }

  // Settings > Sources: which session sources (VS Code, CLI, SDK) the list and the log show.
  function renderSources() {
    const box = $('#sourceChecks');
    if (!box.children.length) {
      box.replaceChildren(...SOURCES.map((src) => el('label', {},
        el('input', {
          type: 'checkbox', 'data-src': src.id,
          onchange: (e) => {
            if (e.target.checked) S.sources.add(src.id); else S.sources.delete(src.id);
            store.set('sources', [...S.sources]);
            rebuildLog();
            dirty();
          },
        }), ` ${src.label}`)));
    }
    for (const i of box.querySelectorAll('input')) i.checked = S.sources.has(i.dataset.src);
  }

  function renderSettings() {
    const chk = $('#chkFinished');
    chk.checked = !!pref('showFinished');
    chk.onchange = () => { store.set('showFinished', chk.checked); $('#stage').dataset.sig = ''; dirty(); };
    for (const k of NOTIFY_KEYS) {
      const box = $(`#chkNotify-${k}`);
      box.checked = notifyPref(k);
      box.onchange = () => { store.set(`notify.${k}`, box.checked); sendNotifyPrefs(); };
    }
    const auto = $('#chkVscodeAuto');
    auto.checked = vsPref();
    auto.onchange = () => { store.set('vscode.autoUpdate', auto.checked); sendVsPrefs(); };
    const br = $('#chkBridge');
    br.checked = !!(B.status && B.status.enabled);
    br.disabled = !(B.status && B.status.running);
    br.onchange = () => setBridge(br.checked);
    renderBridgeInfo();
    const i = S.info;
    const v = V.status;
    $('#aboutInfo').replaceChildren(...[
      el('div', { text: `Version ${i.version}` }),
      U.status && U.status.installed ? el('div', { text: `Claude extension ${U.status.installed}` }) : null,
      v && v.found && v.version ? el('div', { text: `VS Code ${v.version} (${KIND_LABEL[v.kind] || v.kind})` }) : null,
      el('div', { text: `Config: ${i.configPath}` }),
    ].filter(Boolean));
  }

  function renderLegend() {
    $('#legend').replaceChildren(...Object.entries(S.cfg.states).map(([k, d]) =>
      el('span', { title: k }, el('i', { style: `background:${d.color}` }), d.label || k)));
    const sel = $('#logFilter');
    sel.replaceChildren(el('option', { value: '', text: 'All states' }),
      ...Object.entries(S.cfg.states).map(([k, d]) => el('option', { value: k, text: d.label || k })));
    sel.value = S.logFilter;
  }

  function applyInfo(info) {
    S.info = info;
    S.cfg = info.config;
    const ask = ((S.cfg.states || {})['needs-you'] || {}).color;
    if (ask) document.documentElement.style.setProperty('--ask', ask);
    else document.documentElement.style.removeProperty('--ask');
    const problems = [info.configError].filter(Boolean);
    showBanner(problems.join('  ·  '));
    renderLegend();
    renderSettings();
    renderSources();
    $('#stage').dataset.sig = '';
    dirty();
  }

  function wireUi() {
    wireZoom();
    $('#btnProject').addEventListener('click', (e) => {
      e.stopPropagation();
      const open = $('#projectMenu').hidden;
      closeProjectMenu();
      if (open) openProjectMenu();
    });
    $('#btnBrowse').addEventListener('click', () => { closeProjectMenu(); browseFolder(); });
    $('#pathForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const r = await window.stage.folders.validate($('#pathInput').value);
      if (!r.ok) { $('#pathError').style.color = ''; setText($('#pathError'), r.error); return; }
      $('#pathInput').value = '';
      chooseFolder(r.path);
    });
    $('#projectMenu').querySelector('[data-project=""]').addEventListener('click', () => { setProject(null); closeMenus(); });
    $('#btnOpenVs').addEventListener('click', () => {
      if (S.ui && editorTab() === 'editor' && S.ui.file) { openVsPath(S.ui.file); return; }
      const s = S.selected && S.sessions.get(S.selected);
      if (s && s.source === 'vscode' && s.project) { openInVsCode(s); return; }
      window.stage.openVsCode(vsFolder()).then((r) => { if (!r || !r.ok) showBanner((r && r.error) || 'Could not open VS Code.'); });
    });
    $('#btnSettings').addEventListener('click', (e) => {
      e.stopPropagation();
      const open = $('#settingsMenu').hidden;
      closeMenus();
      if (open) { renderSettings(); $('#settingsMenu').hidden = false; }
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.menu')) closeMenus();
      if (!e.target.closest('.menu.ctx')) closeCtx();
      // Narrow windows lay the side panel over the editor; a click elsewhere closes it.
      if (S.ui && S.ui.sideOpen && window.matchMedia('(max-width: 760px)').matches && !e.target.closest('#sidepanel, #actbar, .menu')) setSideOpen(false);
    });
    document.addEventListener('pointerup', () => { chatInput.held = false; });
    document.addEventListener('pointercancel', () => { chatInput.held = false; });
    window.addEventListener('focus', repinChat);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) repinChat(); });
    document.addEventListener('keydown', (e) => {
      // Ctrl+` shows or hides the terminal, Ctrl+Shift+` opens a new one, Ctrl+Shift+5 splits it. Every
      // other key typed in a terminal belongs to its shell, except Ctrl+J (the panel).
      if (e.ctrlKey && !e.altKey && e.code === 'Backquote') { e.preventDefault(); if (e.shiftKey) termNew(); else termToggle(); return; }
      const inTerm = e.target instanceof Element && !!e.target.closest('.term-pane');
      if (e.ctrlKey && e.shiftKey && !e.altKey && e.code === 'Digit5' && (inTerm || shown('terminal'))) { e.preventDefault(); termSplit(); return; }
      if (inTerm && !(e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j')) return;
      if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'l' && C.ui) {
        e.preventDefault();
        if (document.activeElement === C.ui.ta) { C.ui.ta.blur(); return; }
        if (!shown('chat')) activate('chat');
        C.ui.ta.focus();
        return;
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSideOpen(!S.ui.sideOpen);
        return;
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setDockOpen(!S.ui.dockOpen);
        return;
      }
      if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'e') {
        e.preventDefault();
        activate('explorer');
        $('#exTree').focus();
        return;
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (editorTab() === 'editor' && S.ui.file) saveDoc(S.ui.file);
        return;
      }
      if (e.key !== 'Escape') return;
      if (drag) { cancelDrag(); return; }
      if (X.edit) { exCancelEdit(); return; }
      closeMenus();
      closeCtx();
      closePagePopup();
      const ov = $('.overlay');
      if (ov) { if (ov._cancel) ov._cancel(); else ov.remove(); }
    });
    $('#btnOpenConfig').addEventListener('click', () => { closeMenus(); window.stage.config.open(); });
    $('#btnReloadConfig').addEventListener('click', async () => { closeMenus(); applyInfo(await window.stage.config.reload()); });
    $('#btnPlan').addEventListener('click', () => openPagePopup('plan'));
    $('#btnSql').addEventListener('click', () => openPagePopup('sql'));
    $('#btnAgents').addEventListener('click', () => openAgents());
    $('#btnUpdate').addEventListener('click', () => openUpdates());
    // Stay open: the result shows on the item itself; the pop-up opens only when there is something to do.
    $('#btnCheckUpdate').addEventListener('click', async (e) => {
      e.stopPropagation();
      setText($('#updateInfo'), 'Checking…');
      const s = await window.stage.update.check();
      onUpdateStatus(s);
      if (s.available) { closeMenus(); openUpdates(); }
    });
    $('#btnCheckApp').addEventListener('click', async (e) => {
      e.stopPropagation();
      setText($('#appUpdateInfo'), 'Checking…');
      const s = await window.stage.appUpdate.check();
      onAppUpdateStatus(s);
      if (s.ready) { closeMenus(); openUpdates(); }
    });
    $('#btnCheckVscode').addEventListener('click', async (e) => {
      e.stopPropagation();
      setText($('#vscodeInfo'), 'Checking…');
      const s = await window.stage.vscode.check();
      onVsStatus(s);
      if (s.available || s.staged) { closeMenus(); openUpdates(); }
    });
    $('#btnOverview').addEventListener('click', () => select(null));
    $('#btnAgentsFolder').addEventListener('click', (e) => { e.stopPropagation(); if (document.querySelector('.agents-folder-menu')) closeCtx(); else openAgentsFolderMenu(); });
    // Activity bar: a view's icon opens it in its panel (Explorer at the side, Activity and Flutter at the
    // bottom); the open view's icon collapses that panel.
    for (const b of $('#actbar').querySelectorAll('.act[data-view]')) b.addEventListener('click', () => toggleView(b.dataset.view));
    $('#btnDockClose').addEventListener('click', () => setDockOpen(false));
    $('#btnHistory').addEventListener('click', (e) => { e.stopPropagation(); toggleSessionsMenu(); });
    $('#btnNewChat').addEventListener('click', () => newSession());
    $('#btnReloadChat').addEventListener('click', () => { const s = curSession(); if (s) loadActivity(s, true); });
    // Expand or collapse every tool and thinking row at once; rows drawn later follow the saved choice.
    $('#btnExpandChat').addEventListener('click', () => {
      S.chatExpand = !S.chatExpand;
      store.set('chatExpand', S.chatExpand);
      S.activity.open = new Map();
      const box = S.activity.view && S.activity.view.querySelector('.messages');
      if (box) for (const d of box.querySelectorAll('details.tool, details.thinking')) d.open = S.chatExpand;
      renderTitleRow();
    });
    $('#btnOpenFolder').addEventListener('click', () => { const f = (curSession() || {}).project || C.newFor || S.project; if (f) window.stage.folders.open(f); });
    $('#search').addEventListener('input', (e) => { S.search = e.target.value; dirty(); });

    $('#logFilter').addEventListener('change', (e) => { S.logFilter = e.target.value; rebuildLog(); });
    $('#logSelected').addEventListener('change', (e) => { S.logSelected = e.target.checked; rebuildLog(); });

    wireExplorer();
    makeResizer($('#resizerSide'), '--side-w', 'sideW', (ev) => ev.clientX - $('#actbar').offsetWidth, () => 180, () => window.innerWidth * 0.45);
    // The bottom panel sits on the window's bottom edge, so its height is the distance up to the pointer.
    makeResizer($('#resizerDock'), '--dock-h', 'dockH', (ev) => window.innerHeight - ev.clientY, () => 120, () => window.innerHeight * 0.7);
  }

  // Drag handle for one panel edge: the size lives in a CSS variable and is remembered per edge.
  // Double-click returns the edge to its stylesheet default.
  function makeResizer(handle, cssVar, key, measure, min, max, onStart) {
    const root = document.documentElement.style;
    // A saved size is clamped to the current window — on start and on every window resize — so a size
    // saved in a larger window can't push the rest of the layout off screen.
    const fit = () => {
      const saved = store.get(key, null);
      if (!saved) return;
      const px = Math.round(Math.min(max(), Math.max(min(), saved)));
      root.setProperty(cssVar, `${px}px`);
      if (px !== saved) store.set(key, px);
    };
    fit();
    requestAnimationFrame(fit);
    window.addEventListener('resize', fit);
    handle.addEventListener('dblclick', () => { root.removeProperty(cssVar); store.set(key, null); });
    handle.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (onStart) onStart();
      handle.setPointerCapture(e.pointerId);
      handle.classList.add('drag');
      const move = (ev) => {
        const px = Math.round(Math.min(max(), Math.max(min(), measure(ev))));
        root.setProperty(cssVar, `${px}px`);
        store.set(key, px);
      };
      const up = () => { handle.classList.remove('drag'); handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up); };
      handle.addEventListener('pointermove', move);
      handle.addEventListener('pointerup', up);
    });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Boot ────────────────────────────────────────────────────
  function handle(ev) {
    switch (ev.kind) {
      case 'agent': onAgent(ev); break;
      case 'session': upsertSession(ev); dirty(); break;
      default: break;
    }
    if (C.selectWhenSeen) trySelectNew();
  }

  async function boot() {
    const early = [];
    let ready = false;
    window.stage.onEvents((batch) => { if (ready) batch.forEach(handle); else early.push(...batch); });
    window.stage.chat.onEvent(onChatEvent);
    window.stage.chat.onPermission(onPermission);
    window.stage.chat.onPermissionDone(onPermissionDone);
    window.stage.flutter.onOutput((o) => appendLog(o.cwd, o.text, o.channel));
    window.stage.flutter.onState(onFlutterState);
    window.stage.flutter.onDevicesChanged(() => { if (F.live) devicesSoon(); });
    window.stage.mirror.onState(onMirrorState);
    window.stage.update.onStatus(onUpdateStatus);
    window.stage.update.onProgress(onUpdateProgress);
    window.stage.update.onInstalled(onUpdateInstalled);
    window.stage.appUpdate.onStatus(onAppUpdateStatus);
    window.stage.vscode.onStatus(onVsStatus);
    window.stage.vscode.onProgress(onVsProgress);
    window.stage.vscode.onInstalled(onVsInstalled);
    window.stage.bridge.onStatus(onBridgeStatus);
    window.stage.explorer.onChanged(onExplorerChanged);
    wireTerminal(); // before the first renderShell, which may start a shell
    window.stage.onKey(keyCommand);
    window.stage.update.status().then(onUpdateStatus);
    window.stage.vscode.status().then(onVsStatus);
    window.stage.appUpdate.status().then(onAppUpdateStatus);
    S.ui = loadShell();
    renderShell();
    wireUi();
    for (const id of await window.stage.mirror.running()) F.mirrors.add(id);
    // Chats keep running in the main process across a page reload.
    for (const c of await window.stage.chat.state()) C.chats.set(c.chatId, c);
    const info = await window.stage.init();
    applyInfo(info);
    sendNotifyPrefs();
    sendVsPrefs();
    // Clicking a toast brings the window up on that session, leaving a project filter that hides it.
    window.stage.onFocusSession(({ key }) => {
      const s = S.sessions.get(key);
      if (!s) return;
      if (S.project && normPath(s.project) !== normPath(S.project)) setProject(null);
      select(key);
      showChatTab();
      dirty();
    });
    setText($('#projectLabel'), S.project ? baseName(S.project) : 'All projects');
    showTitle('project');
    if (K.reportsProject) window.stage.window.setProject(S.project); // main.js finds the window already on a folder
    renderSources();
    // Approvals bridge: current state, and the first-run offer's buttons.
    $('#btnBridgeOn').onclick = () => setBridge(true);
    $('#btnBridgeLater').onclick = () => { store.set('bridge.asked', true); renderBridgeBanner(); };
    window.stage.bridge.status().then(onBridgeStatus).catch(() => {});
    const snap = info.snapshot;
    for (const s of snap.sessions) upsertSession(s);
    for (const a of snap.agents) onAgent({ ...a, replay: true });
    ready = true;
    early.forEach(handle);
    if (A.mode) {
      renderAgentsFolder();
      select(A.key);
      // Opened again from a window: switch to that window's folder, then to its session.
      window.stage.agents.onShow((req) => {
        const r = req && typeof req === 'object' ? req : { key: req };
        if (r.project !== undefined && normPath(r.project || '') !== normPath(S.project || '')) setProject(r.project || null);
        select(r.key || null);
        dirty();
      });
    }
    // GitHub window: start on the folder it was opened from, and switch when another folder's icon is pressed.
    if (A.gh) {
      ghOpenFor(W.project);
      window.stage.github.onShow((p) => ghOpenFor(p));
    }
    // Opened from the New session screen's folder choice (?new=1): start on this folder's New session.
    if (W.newSession && W.project && !A.solo) startNewIn(W.project);
    // Opened from a sessions-menu row in another folder (?session=<key>): start on that session.
    if (W.session && !A.solo) { select(W.session); showChatTab(); }
    // Reopened with nothing open: land on the New session screen for the window's folder,
    // else the folder of the most recently active session.
    if (!A.mode && !A.solo && !C.newFor && !S.selected && S.ui && S.ui.tab === 'chat') {
      const f = S.project || (recentFolders()[0] || {}).path;
      if (f) startNewIn(f);
    }
    renderPanel();
    initUsage();
    dirty();
    setInterval(dirty, 1000);
  }

  // ───── Title-bar usage meter ────────────────────────────────────────────────────
  // Rows come from main/usage.js (5H, Week, then each per-model week such as Fable), pushed on every poll.
  const UM = { state: null };
  function renderUsage(st) {
    UM.state = st || null;
    const box = $('#usageMeter');
    if (!box) return;
    const rows = (st && st.rows) || [];
    if (!st || st.available === false || (!rows.length && !st.loading && !st.error)) { box.hidden = true; return; }
    box.hidden = false;
    toggle(box, 'stale', !!st.error);
    if (!rows.length) { box.replaceChildren(el('span', { class: 'muted', text: st.error ? 'Usage unavailable' : 'Usage …' })); return; }
    box.replaceChildren(...rows.map((r) => {
      const p = Math.round(r.pct);
      return el('div', { class: `um${p >= 90 ? ' hot' : p >= 70 ? ' warm' : ''}` },
        el('b', { text: r.label }),
        el('span', { class: 'track' }, el('i', { style: `width:${Math.max(0, Math.min(100, r.pct))}%` })),
        el('span', { class: 'pct', text: `${p}%` }),
        r.resetsAt ? el('span', { class: 'rs', text: fmtReset(r.resetsAt) }) : null);
    }));
  }
  // Tooltip is built on hover so "updated … ago" is current.
  function usageTip() {
    const st = UM.state;
    if (!st) return '';
    const lines = (st.rows || []).map((r) => `${r.title}: ${Math.round(r.pct)}% used${r.resetsAt ? ` · resets ${new Date(r.resetsAt).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}`);
    if (st.at) lines.push(`Updated ${fmtDur(Date.now() - st.at)} ago`);
    if (st.error) lines.push(`Last refresh failed: ${st.error}`);
    lines.push('Click for /usage');
    return lines.join('\n');
  }
  function initUsage() {
    const box = $('#usageMeter');
    if (!box || A.solo) return;
    box.addEventListener('mouseenter', () => { box.title = usageTip(); });
    box.addEventListener('click', () => openPopup('usage'));
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPopup('usage'); } });
    window.stage.usage.onUpdate(renderUsage);
    window.stage.usage.get().then(renderUsage).catch(() => {});
  }
  // ─────────────────────────────────────────────────────────

  // Dev hook used by CAS_SCRIPT screenshots.
  window.__cas = {
    office: () => (O.view ? O.view.state() : null),
    // The office's POV and chess, for the headless check: pov(id|null), chess('play'|'resign'|[from, to]).
    pov: (id) => { if (O.view) { if (id === 'chess') O.view.focus('chess'); else O.view.follow(id); paintPov(); } },
    chess: (what, id) => (O.view ? (what === 'play' ? O.view.chess.play(id) : what === 'resign' ? O.view.chess.resign() : O.view.chess.move(what[0], what[1])) : null),
    usage: renderUsage,
    select, setProject, activate, setSideOpen, setDockOpen, closeDockTab, openPopup: (kind) => openPopup(kind),
    ui: () => ({ ...S.ui }), curSession, onChatEvent, onPermission, onBridgeStatus,
    firstSession() { const x = visibleSessions(Date.now())[0]; return x && x.s.key; },
    openFile, closeFileTab, saveDoc, key: keyCommand, startNewIn, closeNewTab,
    explorer: {
      root: () => X.root, expand: (p) => exToggle(p, true), reveal: exReveal, menu: (p) => exMenuAt(p), beginRename: (p) => exBeginRenameAt(p), beginCreate: (p, dir) => exBeginCreate(p, !!dir),
      rows: () => exRows().filter((r) => !r.edit).map((r) => ({ name: r.name, depth: r.depth, dir: r.dir, git: r.git })),
      git: () => ({ repo: X.git.repo, files: Object.keys(X.git.files).length, dirs: Object.keys(X.git.dirs).length }),
    },
    editor: () => ({ loaded: !!E.monaco, file: S.ui && S.ui.file, docs: [...E.docs.values()].map((d) => ({ path: d.path, kind: d.kind, dirty: d.dirty, eol: d.eol, conflict: d.conflict, missing: d.missing })) }),
    type: (text) => { if (E.editor) E.editor.trigger('cas', 'type', { text }); },
    text: () => (E.editor && E.editor.getModel() ? E.editor.getValue() : null),
    github: {
      open: openGithubWindow, refresh: ghRefresh, setRepo: ghSetRepo, view: ghSetView,
      select: (p) => ghSelect({ kind: 'file', path: p }), commit: ghCommit, branchMenu: ghBranchMenu, repoMenu: ghRepoMenu,
      remote: () => ({ login: GR.login, accounts: GR.accounts, loading: GR.loading, error: GR.error, owners: GR.data ? GR.data.groups.map((g) => `${g.owner}:${g.repos.length}`) : null, cloned: Object.keys(GR.local).length }),
      state: () => ({ repo: G.cur, pinned: G.repo, branch: G.info && G.info.branch, files: G.info ? G.info.files.map((f) => `${f.status} ${f.path}`) : null, view: G.view, sel: G.sel, busy: G.busy, msg: G.msg, error: G.infoError, commits: G.log ? G.log.commits.length : null, commit: G.commit && G.commit.sha, diff: G.models ? G.models.path : null, diffShown: !$('#ghDiffHost').hidden }),
    },
    terminal: {
      list: () => T.groups.map((g) => ({ active: g === T.active, panes: g.panes.map((p) => ({ id: p.id, shell: p.shell, cwd: p.cwd, exited: p.exited, focus: g.focus === p, cols: p.xt.cols, rows: p.xt.rows, w: p.host.offsetWidth })) })),
      create: () => termNew(), split: () => termSplit(), kill: (id) => termKill(id ? T.byId.get(id) : termFocused()), toggle: termToggle,
      write: (id, d) => window.stage.terminal.write(id || (termFocused() || {}).id, d),
      text: (id) => { const p = id ? T.byId.get(id) : termFocused(); if (!p) return null; const b = p.xt.buffer.active; const out = []; for (let i = 0; i < b.length; i++) out.push(b.getLine(i).translateToString(true)); return out.join('\n').trimEnd(); },
    },
  };

  boot().catch((e) => showBanner(`Failed to start: ${e.message}`));
})();
