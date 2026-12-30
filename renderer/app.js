// Dev Tool — renderer. Holds the session/agent model built from main-process events and
// renders the session list, the character stage, the live activity pane and the activity log.
(function () {
  'use strict';

  // ───── Helpers ────────────────────────────────────────────────────
  // $, el, menus, sheets and the banner are shared with github.js through ui.js (window.UI).
  const { $, el } = UI;
  const setText = (e, t) => { t = t == null ? '' : String(t); if (e.textContent !== t) e.textContent = t; };
  const setVar = (e, k, v) => { if (e.style.getPropertyValue(k) !== v) e.style.setProperty(k, v); };
  const toggle = (e, c, on) => { if (e.classList.contains(c) !== !!on) e.classList.toggle(c, !!on); };
  const store = {
    get(k, d) { try { const v = localStorage.getItem('dt.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('dt.' + k, JSON.stringify(v)); } catch { /* storage blocked */ } },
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
    { id: 'codex', label: 'Codex' },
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
  const W = { project: K.project, newSession: K.newSession, session: K.session, open: K.open };

  const S = {
    info: null,
    cfg: null,
    sessions: new Map(),
    selected: null,
    // Agents / GitHub windows start on the folder they were opened for (?project=), never on the
    // primary window's saved filter: that is what kept the Agents window on one folder.
    // The primary window starts on the filter saved with the open windows (windows-state.json, ?filter=),
    // never on localStorage: dev runs share that storage and left a temp folder there.
    project: W.project || (K.remembersFolder ? K.filter : null),
    // Sessions this app starts are 'sdk'; they are part of the history too (once added to an older saved filter).
    sources: new Set((() => { const v = store.get('sources', ['vscode', 'cli', 'sdk', 'codex']); if (!store.get('sources.sdk', false)) { store.set('sources.sdk', true); if (!v.includes('sdk')) v.push('sdk'); store.set('sources', v); } if (!store.get('sources.codex', false)) { store.set('sources.codex', true); if (!v.includes('codex')) v.push('codex'); store.set('sources', v); } return v; })()),
    search: '',
    // stick: the chat pane follows the newest item until the user scrolls up.
    activity: { key: null, view: null, timer: null, busy: false, again: false, open: new Set(), plans: [], sql: [], running: [], model: null, stick: true, work: null },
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
  const NOTIFY_KEYS = ['done', 'needsYou', 'errors', 'sound', 'skipDesktop'];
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
  // And for the Claude Code and Codex CLIs: config.json "engines.<engine>.autoUpdate", Settings overrides.
  const engineAutoPref = (k) => {
    const v = store.get(`engines.${k}.autoUpdate`, null);
    if (v != null) return v;
    return (((S.cfg && S.cfg.engines) || {})[k] || {}).autoUpdate !== false;
  };
  const sendEnginePrefs = () => window.stage.engines.prefs({
    claude: { autoUpdate: engineAutoPref('claude') }, codex: { autoUpdate: engineAutoPref('codex') },
  }).catch(() => {});

  function stateDef(name) {
    const d = S.cfg.states[name];
    return d || { label: name, color: hashColor(name), prop: 'dots', anim: 'bob', eyes: 'open' };
  }
  // The session rules live in lib/session-model.js (window.SessionModel); the functions below with the
  // old names gather this page's state into its inputs. sm(now) is that input: config, the held asks,
  // the inactive marks (read from storage only when a rule needs them), the time and which chats are mid-turn.
  const chatBusy = (sessionId) => { for (const c of C.chats.values()) if (c.busy && c.sessionId === sessionId) return true; return false; };
  const sm = (now) => ({ cfg: S.cfg, asks: C.asks, answered: C.answered, get marks() { return store.get('inactiveSessions', {}); }, now, isBusy: chatBusy });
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
    if (typeof ev.pending === 'number') a.pending = ev.pending; // background tasks at the main agent's turn end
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
  // Only the drawing changes: composeMode still reads rawStatus, so a busy VS Code session is still handed off.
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
  const tabSession = (k) => { if (isStartKey(k)) return C.starting.has(k.slice(START.length)); const s = S.sessions.get(k); return !!s && inProject(s); };
  // A new chat's own tab until its session is listed ("start:<chatId>"): SessionModel.adoptStarts.
  const { startKey, isStartKey } = SessionModel;
  const START = startKey('');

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
  // A full render runs on events (dirty) and when time alone changes what is drawn (S.nextChangeAt: an
  // agent going quiet or asleep, a teammate message leaving the office floor). The one-second tick in
  // between only rewrites the age labels (tick). renderShell, run from renderStage, draws the title row.
  const PERF = { renders: 0, shells: 0, fits: 0, ticks: 0 };
  const SAFETY_MS = 60000; // a full render at least this often, whatever nextChange says
  function render() {
    if (!S.cfg) return;
    PERF.renders++;
    reportChat();
    const now = Date.now();
    S.nextChangeAt = Math.min(SessionModel.nextChange(sm(now), S.sessions), ChatRules.runningChange(S.activity.running, now, bgLimits()), now + SAFETY_MS);
    const list = visibleSessions(now);
    renderSessionList(list, now);
    renderStage(list, now);
    renderOpenVs();
    updateComposer();
    updateWorkLine(now);
  }
  // Time moves an age label (now → 1m → 2m) without anything else changing: rewrite just those. Each
  // carries data-ts (the timestamp) and data-fmt ('ago' | 'timeAgo'); data-title-fmt also sets its title.
  const AGE_FMT = { ago: (ts) => ago(ts), timeAgo: (ts) => timeAgo(ts) };
  function updateAges() {
    for (const n of document.querySelectorAll('[data-ts]')) {
      if (!n.isConnected || n.closest('[hidden]')) continue;
      const ts = Number(n.dataset.ts);
      const f = AGE_FMT[n.dataset.fmt];
      if (f) setText(n, f(ts));
      const tf = AGE_FMT[n.dataset.titleFmt];
      if (tf) {
        const t = `${n.dataset.titlePre || ''}${tf(ts)}`;
        const host = n.dataset.titleOn === 'parent' ? n.parentElement : n;
        if (host && host.title !== t) host.title = t;
      }
    }
  }
  const setAge = (n, ts, fmt) => {
    const v = String(ts || 0);
    if (n.dataset.ts !== v) n.dataset.ts = v;
    if (n.dataset.fmt !== fmt) n.dataset.fmt = fmt;
    setText(n, AGE_FMT[fmt](ts));
  };
  function tick() {
    if (document.hidden || !S.cfg) return;
    PERF.ticks++;
    updateRunTimers();
    if (Date.now() >= (S.nextChangeAt || 0)) { dirty(); return; }
    updateAges();
    if (O.view && O.view.refreshPop) O.view.refreshPop(Date.now());
  }

  // Tab-strip "Open in VS Code": the active file tab, the selected VS Code session, else the current
  // folder, else VS Code itself. Always enabled.
  // Current-folder precedence here: project filter → selected session's folder → pending new-session
  // folder (C.newFor). Same effective order as openAgents; explorerRoot and pickNewCwd differ.
  const vsFolder = () => S.project || ((S.selected && S.sessions.get(S.selected)) || {}).project || C.newFor || null;
  // VS Code is optional: with none installed its buttons and menu items are hidden (shown until the first status).
  const hasVs = () => !V.status || !!V.status.found;
  function renderOpenVs() {
    const file = S.ui && editorTab() === 'editor' ? S.ui.file : null;
    const s = S.selected && S.sessions.get(S.selected);
    const sess = !!(s && s.source === 'vscode' && s.project);
    const b = $('#btnOpenVs');
    if (b.hidden !== !hasVs()) b.hidden = !hasVs();
    if (b.disabled) b.disabled = false;
    const dir = vsFolder();
    b.title = file ? `Open ${baseName(file)} in VS Code` : sess ? `Open this session in VS Code (${baseName(s.project)})` : dir ? `Open ${baseName(dir)} in VS Code` : 'Open VS Code';
  }

  function renderSessionList(list, now) {
    if ($('#sessionsMenu').hidden) return; // drawn when the pop-up opens (openSessionsMenu → dirty)
    const box = $('#sessionList');
    if (!list.length) {
      box.replaceChildren(el('div', { class: 'empty', text: S.sessions.size ? 'No sessions match these filters.' : 'No Claude sessions yet. Start one with +.' }));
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
      const age = node.querySelector('.age');
      setAge(age, s.lastTs, 'ago');
      age.dataset.titleFmt = 'timeAgo';
      age.dataset.titleOn = 'parent';
      age.dataset.titlePre = `${s.project || ''}${s.project ? ' · ' : ''}${(SOURCES.find((x) => x.id === s.source) || { label: s.source }).label} · `;
      node.title = `${age.dataset.titlePre}${timeAgo(s.lastTs)}`;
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
    chat: { label: () => 'DevT Code', icon: 'devt', where: 'tab' },
    agents: { label: () => 'Agents', icon: 'agents', where: 'tab', visible: () => K.panels.agents }, // shown only in the Agents window
    // A file opened from the Explorer: one Monaco editor behind every file tab (see Editor).
    editor: { label: () => 'Editor', icon: 'doc', where: 'tab', visible: () => fileTabs().length > 0 },
    // Terminal Claude: `claude` typed in the bottom Terminal runs here, one tab per run (see Terminal).
    cli: { label: () => 'Claude (terminal)', icon: 'terminal', where: 'tab', visible: () => cliTabs().length > 0 },
    // Plan and SQL open as pop-ups from the buttons in the chat's title row.
    plan: { label: () => (visiblePlan() || {}).title || 'Plan', icon: 'doc', where: 'popup', visible: () => !!visiblePlan() },
    sql: { label: () => 'SQL written in this chat', icon: 'db', where: 'popup', visible: () => curSql().length > 0 },
    explorer: { label: () => 'Explorer', icon: 'files', where: 'side' },
    // Find and replace across the folder's files (see Search).
    search: { label: () => 'Search', icon: 'search', where: 'side' },
    // A phone's live screen (see Phone mirror).
    mirror: { label: () => 'Phone mirror', icon: 'mirror', where: 'side' },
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
  // Terminal Claude tabs end with the page (their pty dies on reload), so they are never saved.
  const saveShell = () => {
    if (!K.persistsShell || !S.ui) return;
    const ui = { ...S.ui };
    delete ui.cli;
    store.set(shellKey(), { ...ui, tabs: ui.tabs.filter((k) => !isCliTab(k) && !isStartKey(k)), tab: ui.tab === 'cli' ? 'chat' : ui.tab });
  };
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
    UI.menu({ clientX: r.left, clientY: r.bottom + 4 }, [
      { label: `${S.project ? '' : '✓ '}All folders`, run: () => pick(null) },
      '-',
      ...items.map(({ k, n }) => ({ label: `${S.project && normPath(S.project) === normPath(k.path) ? '✓ ' : ''}${k.name}${n ? `  ·  ${n} session${n === 1 ? '' : 's'}` : ''}`, run: () => pick(k.path) })),
      '-',
      { label: 'Browse…', run: async () => { const v = await window.stage.folders.pick(S.project); if (v && v.ok) pick(v.path); } },
    ], { cls: 'gh-m agents-folder-menu' });
  }
  // The Agents view lives in its own window (opened by windows.rs), on the selected session.
  // It is sent this window's folder too, so it shows the folder the user is working in.
  // Current-folder precedence: project filter → explorerRoot(); since the filter is checked first this
  // is effectively project → selected session → C.newFor, the same order as vsFolder.
  function openAgents() { window.stage.agents.open({ key: curSession() ? S.selected : null, project: S.project || explorerRoot() || '' }); }
  // The × on a session tab: the session stays in the list; closing the active one moves to its neighbour.
  function closeSessionTab(key) {
    const i = S.ui.tabs.indexOf(key);
    if (i < 0) return;
    S.ui.tabs.splice(i, 1);
    if (isStartKey(key)) C.starting.delete(key.slice(START.length)); // its session still joins the list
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
  // The × on the DevT Code tab drops the pending New session (its draft is kept for that folder).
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
    PERF.shells++;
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
    syncCli();
    renderActbar(side, dock);
    renderTabstrip(tab);
    renderTitleRow();
    syncExplorerRoot();
    renderExplorer();
    renderSearch();
    renderEditor();
    ghSync();
    flutterSync();
    mirrorSync();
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
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); closeDockTab(x.id); } },
    }))));
  }

  let ghWinOpen = false; // the GitHub window is open (the app sends github:state)
  function renderActbar(side, dock) {
    for (const b of $('#actbar').querySelectorAll('.act[data-view]')) {
      const id = b.dataset.view;
      // The GitHub icon is always there: it opens the GitHub window, and is "on" while that window is open.
      const vis = id === GH ? !A.solo : isVisible(id);
      if (b.hidden !== !vis) b.hidden = !vis;
      const w = PANELS[id].where;
      const on = id === GH ? ghWinOpen : w === 'tab' ? editorTab() === id : w === 'dock' ? S.ui.dockOpen && id === dock : S.ui.sideOpen && id === side;
      toggle(b, 'on', on);
      b.setAttribute('aria-pressed', String(on));
    }
  }

  // VS Code-style tabs: one per opened session (closable), the untitled "DevT Code" tab after them while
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
      if (isCliTab(key)) {
        const c = CL.panes.get(key);
        if (!c) continue;
        items.push({ id: key, label: `Claude · ${c.cwd ? baseName(c.cwd) : 'terminal'}${c.exited ? ' (ended)' : ''}`, icon: 'terminal', st: '', cli: true, title: `${c.line}${c.cwd ? ` · ${c.cwd}` : ''}`, closable: true, on: act === 'cli' && S.ui.cli === key });
        continue;
      }
      if (isStartKey(key)) {
        const e = C.starting.get(key.slice(START.length));
        if (!e) continue;
        items.push({ id: key, label: e.label, icon: 'devt', st: e.ended ? '' : 'live', dot: '', ask: false, title: e.label, closable: true, session: true, on: act === 'chat' && S.selected === key });
        continue;
      }
      const s = S.sessions.get(key);
      if (!s || !inProject(s)) continue; // kept in the list; drawn again if the session reappears (or in its folder's window)
      const st = sessionStatus(s, now);
      const label = sTitle(s);
      const dot = st === 'ask' ? 'ask' : st === 'idle' && !s.dormant && s.lastTs > (seen[key] || 0) ? 'done' : '';
      items.push({ id: key, label, icon: 'devt', st, dot, ask: st === 'ask', title: label, closable: true, session: true, on: act === 'chat' && S.selected === key });
    }
    // After the open tabs, so a new session opens to the right; select() later appends its key in the same slot.
    // A pending New session keeps its tab while another one is selected; × drops it (closeNewTab).
    if (!S.selected || C.newFor) items.push({ id: 'chat', label: 'DevT Code', icon: 'devt', st: '', ask: false, title: C.newFor ? `New session in ${C.newFor}` : 'DevT Code', closable: !!C.newFor || items.length > 0, on: act === 'chat' && !S.selected });
    const sig = JSON.stringify(items);
    if (bar.dataset.sig === sig) return; // same tab count; width changes reach fitTabs through its ResizeObserver
    bar.dataset.sig = sig;
    // File tabs: italic while a preview, a dot in place of × while unsaved, the git colour on the name.
    // The × itself is drawn by CSS (.stab .x::before). Middle-click closes any tab, as in VS Code.
    const closeTab = (x) => (x.id === 'chat' ? closeNewTab() : x.file ? closeFileTab(x.path) : x.cli ? cliClose(x.id) : closeSessionTab(x.id));
    bar.replaceChildren(...items.map((x) => el('button', {
      class: `stab${x.on ? ' on' : ''}${x.ask ? ' asks' : ''}${x.file ? ' file' : ''}${x.preview ? ' preview' : ''}${x.git ? ` g-${x.git}` : ''}`,
      role: 'tab', 'aria-selected': String(x.on), 'data-id': x.id, title: x.title, 'data-session': x.session || x.file || x.cli ? '1' : null,
      onclick: () => { if (x.file) showFileTab(x.path, true); else if (x.cli) showCliTab(x.id); else { if (x.id === 'chat') select(null); else select(x.id); showChatTab(); } },
      ondblclick: x.file ? () => pinTab(x.path) : null,
      onauxclick: x.closable ? (e) => { if (e.button === 1) { e.preventDefault(); closeTab(x); } } : null,
      onpointerdown: x.session || x.file || x.cli ? (e) => onTabPointerDown(e, x.id) : null,
    }, // finished and not yet viewed → green dot, needs you → sky-blue dot, working → the coral robot
    x.file ? el('span', { class: 'ex-ic', 'data-kind': x.kind, 'data-glyph': GLYPH[x.kind] || '', 'aria-hidden': 'true' })
      : x.dot ? el('span', { class: `tdot ${x.dot}`, 'aria-hidden': 'true' })
        : el('span', { class: `ic ${x.icon}${x.st === 'live' ? ' st-live' : ''}`, 'aria-hidden': 'true' }),
    el('span', { class: 'lbl', text: x.label }),
    x.ask ? el('span', { class: 'flag ask', text: 'Needs approval' }) : null,
    x.closable ? el('span', {
      class: `x${x.dirty ? ' dirty' : ''}`, role: 'button', tabindex: '0', title: x.dirty ? 'Unsaved changes · close' : 'Close this tab', 'aria-label': `Close tab ${x.label}`,
      onclick: (e) => { e.stopPropagation(); closeTab(x); },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); closeTab(x); } },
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
    const marked = isMarkedInactive(s);
    // Opened inside the sessions pop-up, which stays open.
    UI.menu(e, [{ section: sTitle(s) }, { label: marked ? 'Mark active' : 'Mark inactive', run: () => markInactive(key, !marked) }], { keepMenus: true });
  }
  const closeCtx = UI.closeCtx;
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
    UI.menu({ clientX: r.left, clientY: r.bottom + 4 }, [
      { section: 'Play chess vs…' },
      ...O.view.roster().filter((a) => a.rank).map((a) => ({
        label: `${a.id === busy ? '✓ ' : ''}♟ ${a.badge || a.id}  ·  ${rankText(a)}${a.free || a.id === busy ? '' : '  ·  busy'}`,
        disabled: !a.free || a.id === busy,
        run: () => { if (O.view.chess.play(a.id)) paintPov(); else { setText($('#povLabel'), `${a.badge || a.id} is busy`); setTimeout(paintPov, 2500); } },
      })),
    ], { cls: 'gh-m pov-menu' });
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
    UI.menu({ clientX: r.left, clientY: r.bottom + 4 }, [
      { label: `${tick(!st.follow && !st.focus)}Free camera`, run: () => { O.view.fit(); paintPov(); } },
      '-',
      ...O.view.roster().map((a) => ({ label: `${tick(st.follow === a.id)}${a.badge || a.id}${a.name && a.name !== a.badge ? `  ·  ${a.name}` : ''}${a.idle ? '  ·  idle' : ''}`, run: () => { O.view.follow(a.id); paintPov(); } })),
      '-',
      { label: `${tick(st.focus === 'chess')}Chess table`, run: () => { O.view.focus('chess'); paintPov(); } },
      { label: 'Play chess vs…', run: () => openChallengeMenu(r) },
      playing ? { label: 'Resign the chess game', run: () => { O.view.chess.resign(); paintPov(); } } : null,
    ], { cls: 'gh-m pov-menu' });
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
  // (bridge.rs). They are ordinary asks with p.bridge set and p.host naming where they came from;
  // the host keeps showing its own prompt too, and the first answer wins. B.status mirrors the bridge.
  const B = { status: null, alerted: null };
  const HOST_LABEL = { vscode: 'VS Code', cli: 'the terminal', sdk: 'another app', other: 'another app' };
  const HOST_NAME = { vscode: 'VS Code', cli: 'terminal', sdk: 'SDK', other: 'other' };
  const sessionOf = (id) => (id ? [...S.sessions.values()].find((x) => x.sessionId === id) || null : null);

  function hostChip(p) {
    // A peer call's helper (ask_codex / ask_claude) asks here, in the chat that called it.
    if (p.helper && p.ownerChatId) return el('span', { class: 'src host', title: 'Asked by the helper this chat called' }, `${p.helper === 'codex' ? 'Codex' : 'Claude'} helper`);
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
    renderBridgeAlert();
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

  // A bridge that is not listening drops every approval card from VS Code and terminals without a word
  // (the hosts fall back to their own prompt): say so in red. Set again only when the error changes, so
  // a dismissed alert stays dismissed; cleared once the bridge listens.
  function renderBridgeAlert() {
    const b = B.status;
    const err = b && !b.running && b.error ? b.error : null;
    if (err === B.alerted) return;
    B.alerted = err;
    showBanner(err ? `Approvals bridge is not listening: ${err.replace(/[.\s]*$/, '.')} Approval cards from VS Code and terminals will not appear here.` : '', { key: 'bridge', severity: 'error' });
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
  const { PLAN_STOP, PLAN_REVISE } = ChatRules; // the two sent as a message (lib/chat-rules.js)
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
        el('button', { class: `btn${sz} primary`, title: 'Approve the plan and start working in Auto mode (no permission prompts)', onclick: () => reply('plan-bypass') }, 'Approve & Auto'),
        el('button', { class: `btn${sz} danger`, title: 'Don’t start — Claude stops and waits for your next message', onclick: () => reply('deny', PLAN_STOP) }, 'Not approve'),
        el('button', { class: `btn${sz}`, title: 'Don’t start — Claude revises the plan and presents it again', onclick: () => reply('deny', PLAN_REVISE) }, 'Keep planning'),
        el('button', { class: `btn${sz}`, title: 'Tell Claude what to change', onclick: () => { fb.hidden = false; send.hidden = false; fb.focus(); } }, 'Other…')),
      fb, send,
    ];
  }

  // Sends the answer; an approval also switches the chat's mode chip to the mode it starts in.
  function answerPlan(ask, decision, message) {
    window.stage.chat.reply({ reqId: ask.reqId, decision, message });
    if (decision !== 'release') { markPlanAnswered(ask.plan || (ask.view && ask.view.text)); dirty(); }
    const mode = ChatRules.PLAN_MODES[decision];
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
    // One card per run: neighbouring blocks from the same agent in the same second (the time the card
    // shows), kept in the order Claude wrote them. Without a time, blocks of one reply share a card.
    const runs = [];
    for (const e of list) {
      const t = e.ts ? Math.floor(new Date(e.ts).getTime() / 1000) : NaN;
      const key = `${e.agent}|${Number.isFinite(t) ? t : String(e.id).replace(/\|[^|]*$/, '')}`;
      const last = runs[runs.length - 1];
      if (last && last.key === key) last.blocks.push(e);
      else runs.push({ key, agent: e.agent, ts: e.ts, blocks: [e] });
    }
    const cards = [...runs].reverse().map((r, i) => {
      const sql = r.blocks.map((e) => e.sql).join('\n\n');
      const n = r.blocks.reduce((sum, e) => sum + ((e.sql.match(/;\s*$/gm) || []).length || 1), 0);
      const b = el('button', { class: 'btn sm', onclick: () => copy(b, sql) }, 'Copy');
      return el('section', { class: 'sql-card' },
        el('header', {},
          el('span', { class: `pill${i === 0 ? ' approved' : ''}`, text: i === 0 ? 'Latest' : `#${runs.length - i}` }),
          el('span', { class: 'who', text: r.agent }),
          r.ts ? el('span', { text: new Date(r.ts).toLocaleString() }) : null,
          el('span', { text: `${n} statement${n > 1 ? 's' : ''}` }),
          el('span', { class: 'grow' }), b),
        sqlNode(sql));
    });
    const all = el('button', { class: 'btn sm', onclick: () => copy(all, list.map((e) => e.sql).join('\n\n')) }, 'Copy all');
    const page = el('div', { class: 'plan-page sql-page' },
      el('header', { class: 'plan-head' },
        el('div', { class: 'plan-meta' }, el('span', { class: 'pill', text: `${runs.length} run${runs.length > 1 ? 's' : ''}` }), el('span', { class: 'grow' }), all),
        el('h1', { text: 'SQL in this chat' }),
        el('div', { class: 'plan-path', text: 'Every sql block Claude wrote in this session, newest first. Copy it into MySQL Workbench to run it — this app never runs SQL.' })),
      el('div', { class: 'sql-list' }, cards));
    stage.replaceChildren(el('div', { class: 'plan-wrap' }, page));
    stage.scrollTop = keepTop;
  }

  // An agent waiting on the user can be clicked: it shows its session in a Dev Tool window.
  function agentAction(s, d) {
    if (d.state !== 'needs-you') return { hint: '', open: null };
    return { hint: 'Click to open this session', open: () => showSessionWindow(s) };
  }

  // This main window shows the session itself when it can (same folder, or "All projects"); otherwise
  // the app brings up the window already on it, or opens one (window:showSession).
  async function showSessionWindow(s) {
    if (!A.solo && (!s.project || inProject(s))) {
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
        state: def.label || d.state, detail: d.detail, elapsed: fmtDur(now - (a.since || a.ts)), since: a.since || a.ts,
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
    for (const x of list) if (x.msg) S.nextChangeAt = Math.min(S.nextChangeAt || Infinity, x.msg.ts + MSG_MS);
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
        el('div', { class: 'sub' }, el('span', { class: 'proj' }), el('span', { class: 'age' })),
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
      setText(t.querySelector('.sub .proj'), `${s.project || ''} · `);
      setAge(t.querySelector('.sub .age'), s.lastTs, 'timeAgo');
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
  // The welcome screen: the wordmark, a DevT GIF and a hint. The composer below it is live.
  // The DevT mark: a line-art robot head, the same outline style as the DevT GIFs (and the .ic.devt tab icon).
  const DEVT_MARK = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M12 7V4"/><circle cx="12" cy="2.6" r="1.4"/><rect x="4" y="7" width="16" height="13" rx="3.5"/><path d="M2 12v3M22 12v3"/>'
    + '<rect x="8.2" y="11" width="1.6" height="4" rx=".8" fill="currentColor" stroke="none"/><rect x="14.2" y="11" width="1.6" height="4" rx=".8" fill="currentColor" stroke="none"/></svg>';
  const ROBOT = '<svg viewBox="0 0 22 18" shape-rendering="crispEdges" aria-hidden="true">'
    + '<rect x="10" y="0" width="2" height="1"/><rect x="4" y="1" width="14" height="1"/><rect x="3" y="2" width="16" height="1"/>'
    + '<rect x="2" y="3" width="18" height="7"/><rect class="eye" x="6" y="4" width="3" height="3"/><rect class="eye" x="13" y="4" width="3" height="3"/>'
    + '<rect x="9" y="10" width="4" height="1"/><rect x="5" y="11" width="12" height="4"/><rect x="7" y="15" width="2" height="3"/><rect x="13" y="15" width="2" height="3"/></svg>';
  // The welcome screen and the New session panel show one of these line-art DevT robot GIFs
  // (renderer/assets/devt, drawn by scripts/make-devt-gifs.py), picked at random; a file that fails to
  // load falls back to the pixel robot.
  const DEVT_GIFS = ['celebrate', 'sleep', 'dizzy', 'heart', 'laptop'];
  const devtGif = () => el('img', {
    class: 'devt-gif', alt: '',
    src: `assets/devt/${DEVT_GIFS[Math.floor(Math.random() * DEVT_GIFS.length)]}.gif`,
    onerror: (e) => e.target.replaceWith(el('div', { class: 'robot', html: ROBOT })),
  });
  const wordmark = () => el('div', { class: 'wordmark', html: `${DEVT_MARK}<span>DevT Code</span>` });
  const emptyView = el('div', { class: 'welcome' }, wordmark(),
    el('div', { class: 'hero' },
      devtGif(),
      el('div', { class: 'hint', text: 'Type / to see commands and skills.' })));

  function select(key) {
    if (isStartKey(key)) { if (C.starting.has(key.slice(START.length))) { selectStart(key); return; } key = null; }
    let s = key && S.sessions.get(key);
    if (s) C.restoreKey = null; // a session chosen (or restored): the saved one no longer takes over
    // The Agents window follows a session from another folder (its folder switches with it).
    if (s && A.mode && S.project && s.project && !inProject(s)) { S.project = s.project; renderAgentsFolder(); }
    if (s && !inProject(s)) s = null;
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
      S.activity.running = [];
      S.activity.model = null;
      S.activity.last = null;
      S.activity.stick = true;
      if (S.ui && S.ui.tab !== 'chat' && !A.solo) { S.ui.tab = 'chat'; saveShell(); }
      S.activity.view = UI.skeleton('activity');
      loadActivity(s);
    } else if (!s) {
      S.activity.key = null;
      S.activity.view = null;
      S.activity.running = [];
    }
    $('#stage').dataset.sig = '';
    renderPanel();
    dirty();
  }

  // A starting chat's tab: its first message and a "starting" line until the watcher lists its session.
  function selectStart(key) {
    const e = C.starting.get(key.slice(START.length));
    const prev = S.selected;
    S.selected = key;
    showTitle('session');
    if (key !== prev) closePagePopup();
    if (S.ui && !S.ui.tabs.includes(key)) { S.ui.tabs.push(key); saveShell(); }
    if (S.logSelected && key !== prev) rebuildLog();
    if (S.ui && S.ui.tab !== 'chat' && !A.solo) { S.ui.tab = 'chat'; saveShell(); }
    S.activity.key = null;
    S.activity.view = startView(e);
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

  // Seconds a running step has taken; tick() keeps every [data-run-since] counting.
  const sinceNode = (ts) => el('span', { class: 'since', 'data-run-since': String(ts), text: fmtDur(Date.now() - ts) });
  function updateRunTimers() {
    const now = Date.now();
    for (const n of document.querySelectorAll('#panelView [data-run-since]')) setText(n, fmtDur(now - Number(n.dataset.runSince)));
  }
  // When a call last did something: an agent's newest step, however deep.
  const lastStepTs = (it) => {
    const kids = it.children || [];
    return kids.length ? Math.max(it.ts || 0, lastStepTs(kids[kids.length - 1])) : it.ts || 0;
  };
  // it.bg: a background task's row at the chat's end (ChatRules.taskItem); it runs until the task reports
  // back. The task's own call up the chat got its result at launch, so it draws finished.
  const isRunning = (it, now) => it.role === 'tool' && (it.bg || (!it.done && it.ts && now - lastStepTs(it) < RUNNING_MAX_MS));
  // The newest call still running under an Agent row, the deepest one when a subagent runs its own.
  function runningStep(kids, now) {
    for (let i = kids.length - 1; i >= 0; i--) {
      const k = kids[i];
      if (isRunning(k, now)) return runningStep(k.children || [], now) || k;
    }
    return null;
  }
  // cwd: the chat's project folder, so a subagent's reply can show the media it names.
  function toolRow(it, now, cwd) {
    const def = stateDef(it.state);
    const running = isRunning(it, now);
    const status = it.error ? 'err' : running ? 'run' : it.done ? 'ok' : 'stale';
    const kids = it.children || [];
    const label = it.desc || it.text || '';
    const input = inputNode(it);
    // A running Agent row names its current step, so the work shows while the row is closed.
    const step = running && kids.length ? runningStep(kids, now) : null;
    const stepText = step ? [step.tool, step.desc || step.text].filter(Boolean).join(': ') : it.agent ? 'Thinking…' : '';
    const d = el('details', { class: `tool tl ${status}`, style: `--accent:${def.color}` },
      el('summary', { title: [{ ok: 'Finished', err: 'Failed', run: 'Running', stale: 'No result' }[status], it.ts ? fmtClock(it.ts) : null].filter(Boolean).join(' · ') },
        el('span', { class: 'nm', text: it.tool }),
        el('span', { class: 'dt', text: label, title: it.text && it.text !== label ? it.text : label }),
        stepText ? el('span', { class: 'step', text: stepText, title: stepText }) : null,
        // A background task counts from its launch, not from its current step.
        running ? sinceNode(it.bg ? it.ts : step ? step.ts : it.agent ? it.last : it.ts) : null),
      input ? el('div', { class: 'io-block' }, el('div', { class: 'lbl', text: 'IN' }), input) : null,
      resultNode(it),
      kids.length ? el('div', { class: 'subs' }, kids.map((k, i) => itemNode(k, `${it.id}/${i}`, now, kids[i + 1], cwd))) : null);
    // Running subagents stay open so their work is visible without clicking; errors open too. A background
    // one stays closed: it runs while the chat goes on, and its row at the end names its step.
    d.open = isOpen(it.id, S.chatExpand || (running && kids.length > 0 && !it.bg) || it.error);
    remember(d, it.id);
    return d;
  }

  // A finished reply's media (lib/chat-media.js) under its text: pictures and GIFs as thumbnails that open
  // full size, audio and video as players that never start on their own. A tile shows only once its file
  // loads, so a missing file leaves the path as plain text and no broken icon; an empty row goes.
  // Under a player: its file name, and for a file on this computer a button that shows it in File Explorer,
  // in place of the player's Download item. An online file keeps Download; its progress shows here too.
  // A video also gets a Full screen button here: a narrow player hides its own inside the three-dot menu.
  function mediaStrip(refs) {
    if (!refs.length) return null;
    const row = el('div', { class: 'msg-media' });
    const drop = (t) => { t.remove(); if (!row.children.length) row.remove(); };
    for (const r of refs) {
      let tile;
      if (r.kind === 'image') {
        const img = el('img', { src: r.src, alt: r.name, decoding: 'async' });
        tile = el('button', { type: 'button', class: 'media-tile', title: r.path || r.src, 'aria-label': `View ${r.name}`, hidden: true,
          onclick: () => openImage({ src: r.src, name: r.name, path: r.path }) }, img);
        img.addEventListener('load', () => { tile.hidden = false; });
        img.addEventListener('error', () => drop(tile));
      } else {
        const media = el(r.kind, { src: r.src, controls: true, controlslist: r.path ? 'nodownload' : null, preload: 'metadata', title: r.kind === 'video' ? null : r.path || r.src, 'aria-label': r.name });
        tile = el('div', { class: `media-tile ${r.kind}`, hidden: true }, media,
          el('div', { class: 'media-file', 'data-url': r.path ? null : media.src }));
        paintMediaFile(tile.lastChild, r);
        media.addEventListener('loadedmetadata', () => { tile.hidden = false; });
        media.addEventListener('error', () => drop(tile));
      }
      row.append(tile);
    }
    return row;
  }

  // Online files downloaded from a player, by address: the newest "download:state" of each, so a reply
  // drawn again still shows it (src-tauri/src/downloads.rs opens File Explorer once the file is saved).
  const downloads = new Map();
  function paintMediaFile(row, r) {
    const d = (!r.path && downloads.get(row.dataset.url)) || {};
    const file = r.path || d.path;
    const video = row.parentElement.querySelector('video');
    const note = d.state === 'progress' ? `Downloading…${d.pct == null ? '' : ` ${d.pct}%`}`
      : d.state === 'done' ? 'Downloaded' : d.state === 'failed' ? `Download failed: ${d.error}` : '';
    row.replaceChildren(...[
      el('span', { class: 'media-name', text: d.name || r.name, title: file || r.src }),
      note ? el('span', { class: `media-note${d.state === 'failed' ? ' bad' : ''}`, text: note }) : null,
      video ? el('button', { type: 'button', class: 'btn sm',
        onclick: () => video.requestFullscreen().catch((e) => showBanner(`Could not open full screen: ${e.message}`)) }, 'Full screen') : null,
      file ? el('button', { type: 'button', class: 'btn sm',
        onclick: () => window.stage.explorer.reveal(file).then((x) => { if (!x.ok) showBanner(x.error); }) }, 'Open in File Explorer') : null,
      d.state === 'progress' && d.pct != null ? el('i', { class: 'media-bar', style: `width:${d.pct}%`, 'aria-hidden': 'true' }) : null,
    ].filter(Boolean));
  }
  // A link that redirects downloads from another address than its player has. The player's Download item
  // hides its clicks from the page but not its focus, so such a download belongs to the last focused one.
  let lastPlayer = null;
  document.addEventListener('focusin', (e) => {
    const row = /^(VIDEO|AUDIO)$/.test(e.target.tagName) && e.target.parentElement.querySelector('.media-file[data-url]');
    if (row) lastPlayer = { url: row.dataset.url, kind: e.target.tagName.toLowerCase() };
  });
  const mediaRows = (url) => [...document.querySelectorAll('.media-file[data-url]')].filter((x) => x.dataset.url === url);
  const downloadOf = new Map(); // a running download's id -> { url: the player it belongs to, banner: shown there }
  function onDownload(d) {
    let own = downloadOf.get(d.id);
    if (!own) {
      const kind = ChatMedia.kindOf(d.name);
      const redirected = !mediaRows(d.url).length && lastPlayer && (!kind || kind === lastPlayer.kind) && mediaRows(lastPlayer.url).length;
      own = { url: redirected ? lastPlayer.url : d.url, banner: false };
      downloadOf.set(d.id, own);
    }
    if (d.state !== 'progress') downloadOf.delete(d.id);
    downloads.set(own.url, d);
    const key = `download:${d.id}`;
    const rows = mediaRows(own.url);
    for (const row of rows) paintMediaFile(row, { name: d.name, src: own.url, path: null });
    if (rows.length) { UI.banner.clear(key); own.banner = false; return; }
    // Its player is not on screen (another chat is open): the banner carries it, until dismissed.
    if (d.state === 'progress') {
      if (own.banner && !UI.banner.get(key)) return;
      own.banner = true;
      UI.banner(`Downloading ${d.name}…${d.pct == null ? '' : ` ${d.pct}%`}`, { key, severity: 'info' });
    } else if (d.state === 'done') UI.banner(`Downloaded ${d.name}`, { key, severity: 'info', clearAfter: 8000 });
    else UI.banner(`Could not download ${d.name}: ${d.error}.`, { key, severity: 'error' });
  }

  // ───── Chat graphs ────────────────────────────────────────────────────
  // A finished reply's ```chart block (lib/chat-graphs.js, drawn here as SVG) and ```mermaid block (mermaid,
  // loaded on first use) become a graph card: the graph, Enlarge / PNG / SVG / Source, and the original code
  // block kept underneath (hidden until Source). The live reply is redrawn as text every 60 ms, so it keeps
  // the code; the graph appears once the reply finishes. A block that cannot be drawn stays code, with
  // the reason under it. Dev Tool tells both engines about these blocks (dt-core chat_rules GRAPH_RULE).
  const MERMAID_URL = new URL('../node_modules/mermaid/dist/mermaid.min.js', location.href).href;
  let mermaidLoading = null;
  let mermaidSeq = 0;
  let graphTip = null;
  let graphCross = null;
  // Read fresh, not through cssToken's cache: the accent can change while the app runs.
  const liveToken = (name, fallback) => (getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim() || fallback;
  const graphTheme = () => ({ bg: liveToken('--bg', '#1f1f1f'), text: liveToken('--text', '#cccccc'), muted: liveToken('--muted', '#9d9d9d'), font: liveToken('--font', 'system-ui, sans-serif') });

  function ensureMermaid() {
    if (window.mermaid) return Promise.resolve(window.mermaid);
    if (!mermaidLoading) {
      mermaidLoading = new Promise((resolve, reject) => {
        // A self-contained IIFE that sets window.mermaid (no AMD define, so Monaco's loader is no trap).
        const s = el('script', { src: MERMAID_URL });
        s.onload = () => (window.mermaid ? resolve(window.mermaid) : reject(new Error('mermaid did not load')));
        s.onerror = () => { mermaidLoading = null; reject(new Error('mermaid is not installed (run npm install)')); };
        document.head.append(s);
      });
    }
    return mermaidLoading;
  }

  // Strict security (labels are text, no click handlers), theme from the stylesheet, and plain SVG text
  // labels: an HTML label (foreignObject) would taint the canvas and stop Save PNG.
  async function mermaidSvg(src) {
    const mm = await ensureMermaid();
    const t = graphTheme();
    mm.initialize({
      startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true, theme: 'base', fontFamily: t.font,
      themeVariables: {
        darkMode: true, background: t.bg, fontFamily: t.font, fontSize: '14px',
        primaryColor: liveToken('--surface-3', '#313131'), primaryTextColor: t.text, primaryBorderColor: liveToken('--brand', '#d97757'),
        secondaryColor: liveToken('--surface-2', '#2a2d2e'), tertiaryColor: liveToken('--surface', '#181818'),
        lineColor: t.muted, textColor: t.text, mainBkg: liveToken('--surface-3', '#313131'), nodeBorder: liveToken('--brand', '#d97757'),
        noteBkgColor: liveToken('--surface-2', '#2a2d2e'), noteTextColor: t.text, noteBorderColor: liveToken('--line', '#3c3c3c'),
        actorBkg: liveToken('--surface-3', '#313131'), actorBorder: liveToken('--brand', '#d97757'), actorTextColor: t.text, signalColor: t.muted, signalTextColor: t.text,
      },
    });
    const id = `dtmm${++mermaidSeq}`;
    try {
      return (await mm.render(id, src)).svg;
    } finally {
      for (const n of document.querySelectorAll(`#${id}, #d${id}`)) if (!n.closest('.graph-view')) n.remove();
    }
  }

  // A diagram's own fills (classDef / style, often pastel like fill:#fdd) keep the theme's light label
  // colour and turn unreadable. Every node and subgraph label whose text falls under 4.5:1 against its
  // fill takes the theme's dark or light text, whichever reads better. Inline !important beats
  // mermaid's own !important rules and survives the PNG / SVG export.
  const rgbOf = (c) => {
    const m = /^rgba?\(([^)]+)\)/.exec(c || '');
    const p = m ? m[1].split(/[\s,/]+/).filter(Boolean).map(Number) : [];
    return p.length >= 3 && !(p.length > 3 && p[3] === 0) ? p.slice(0, 3) : null;
  };
  const luminance = (rgb) => rgb.reduce((s, v, i) => {
    const c = v / 255;
    return s + [0.2126, 0.7152, 0.0722][i] * (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  }, 0);
  const contrast = (a, b) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  const cssRgb = (c) => {
    const s = el('span', { style: `color:${c}` });
    document.body.append(s);
    const v = rgbOf(getComputedStyle(s).color);
    s.remove();
    return v;
  };
  function readableLabels(svg, tries = 0) {
    if (!svg) return;
    // Computed fills need the SVG in the document; a reply's node is attached right after it is built.
    if (!svg.isConnected) { if (tries < 20) requestAnimationFrame(() => readableLabels(svg, tries + 1)); return; }
    const t = graphTheme();
    const inks = [[t.bg, cssRgb(t.bg)], [t.text, cssRgb(t.text)]].filter(([, rgb]) => rgb);
    for (const g of svg.querySelectorAll('g.node, g.cluster')) {
      const shape = [...g.querySelectorAll('rect, polygon, circle, ellipse, path')]
        .find((s) => !s.closest('.label, .cluster-label, text') && rgbOf(getComputedStyle(s).fill));
      if (!shape) continue;
      const bg = rgbOf(getComputedStyle(shape).fill);
      for (const txt of g.querySelectorAll('text, tspan')) {
        const ink = rgbOf(getComputedStyle(txt).fill);
        if (ink && contrast(ink, bg) >= 4.5) continue;
        const best = inks.reduce((a, b) => (contrast(b[1], bg) > contrast(a[1], bg) ? b : a), inks[0]);
        if (best) txt.style.setProperty('fill', best[0], 'important');
      }
    }
  }

  // The graph as a standalone SVG file: real width and height (mermaid draws at width 100%), the
  // namespace, and the chat's background so dark-theme text stays readable in any viewer.
  function graphFile(view) {
    const svg = view.querySelector('svg');
    if (!svg) return null;
    const c = svg.cloneNode(true);
    const vb = (c.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    const box = svg.getBoundingClientRect();
    const w = Math.ceil(vb.length === 4 && vb[2] > 0 ? vb[2] : box.width || 640);
    const h = Math.ceil(vb.length === 4 && vb[3] > 0 ? vb[3] : box.height || 320);
    c.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    c.setAttribute('width', w);
    c.setAttribute('height', h);
    c.style.maxWidth = '';
    c.style.backgroundColor = graphTheme().bg;
    for (const n of c.querySelectorAll('.cross')) n.setAttribute('visibility', 'hidden');
    return { text: new XMLSerializer().serializeToString(c), w, h };
  }

  // PNG bytes at 2x (capped at 4096 px a side) on the chat background.
  async function graphPng(f) {
    const scale = Math.min(2, 4096 / Math.max(f.w, f.h));
    const url = URL.createObjectURL(new Blob([f.text], { type: 'image/svg+xml' }));
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const cv = document.createElement('canvas');
      cv.width = Math.round(f.w * scale);
      cv.height = Math.round(f.h * scale);
      const g = cv.getContext('2d');
      g.fillStyle = graphTheme().bg;
      g.fillRect(0, 0, cv.width, cv.height);
      g.drawImage(img, 0, 0, cv.width, cv.height);
      const blob = await new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error('The PNG could not be made.'))), 'image/png'));
      return new Uint8Array(await blob.arrayBuffer());
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async function saveGraph(card, kind) {
    const f = graphFile(card.querySelector('.graph-view'));
    if (!f) return;
    const name = `${(card.dataset.name || 'graph').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'graph'}.${kind}`;
    try {
      const r = await window.stage.saveAs(kind === 'png' ? { name, bytes: await graphPng(f) } : { name, text: f.text });
      if (r && r.ok) UI.banner(`Saved ${r.path}`, { key: 'graph', severity: 'info', clearAfter: 6000 });
      else if (r && !r.cancelled) showBanner(r.error || 'Could not save the graph.');
    } catch (e) {
      showBanner(`Could not save the graph: ${(e && e.message) || e}`);
    }
  }

  // One tooltip for every chart: a hover target's data-tip (JSON from chat-graphs.js), put in with
  // textContent. Values lead, names follow, each keyed by a short stroke of its series colour.
  function graphHover(e) {
    const hit = e.target instanceof Element && e.target.closest('.graph-view .hit');
    const svg = e.target instanceof Element && e.target.closest('.graph-view svg');
    const cross = svg && svg.querySelector('.cross');
    // The crosshair shown last goes when the pointer leaves its column, even straight out of the chart.
    if (graphCross && (graphCross !== cross || !hit)) { graphCross.setAttribute('visibility', 'hidden'); graphCross = null; }
    if (!hit) {
      if (graphTip) graphTip.hidden = true;
      return;
    }
    let tip;
    try { tip = JSON.parse(hit.getAttribute('data-tip')); } catch { return; }
    if (!graphTip) { graphTip = el('div', { class: 'graph-tip', role: 'tooltip' }); document.body.append(graphTip); }
    graphTip.replaceChildren(el('div', { class: 'gt-title', text: tip.t }),
      ...tip.rows.map(([name, value, i]) => el('div', { class: 'gt-row' },
        el('i', { class: 'gt-key', style: `background:${i >= 0 ? ChatGraphs.SERIES[i] : ChatGraphs.DEFAULT_THEME.other}` }),
        el('b', { text: value }), el('span', { text: name }))));
    graphTip.hidden = false;
    const r = graphTip.getBoundingClientRect();
    const x = e.clientX + 14 + r.width > innerWidth ? e.clientX - 14 - r.width : e.clientX + 14;
    const y = Math.min(innerHeight - r.height - 4, Math.max(4, e.clientY - r.height / 2));
    graphTip.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    if (cross && hit.hasAttribute('data-x')) {
      const gx = hit.getAttribute('data-x');
      cross.setAttribute('x1', gx);
      cross.setAttribute('x2', gx);
      cross.setAttribute('visibility', 'visible');
      graphCross = cross;
    }
  }
  document.addEventListener('pointermove', graphHover);
  document.addEventListener('pointerdown', () => { if (graphTip) graphTip.hidden = true; });

  // Turns every ```chart / ```mermaid code block under root into a graph card.
  function upgradeGraphs(root) {
    for (const wrap of root.querySelectorAll('.code-wrap[data-lang="chart"], .code-wrap[data-lang="mermaid"]')) {
      const code = wrap.querySelector('pre > code');
      if (!code || !code.textContent.trim()) continue;
      const src = code.textContent;
      const lang = wrap.dataset.lang;
      const view = el('div', { class: 'graph-view' });
      const card = el('div', { class: 'graph-card', 'data-lang': lang });
      const btn = (label, title, onclick) => el('button', { type: 'button', class: 'btn sm', title, onclick }, label);
      const sourceBtn = btn('Source', `Show the ${lang} source`, () => {
        const on = wrap.hidden;
        wrap.hidden = !on;
        view.hidden = on;
        sourceBtn.setAttribute('aria-pressed', String(on));
      });
      sourceBtn.setAttribute('aria-pressed', 'false');
      const tools = el('div', { class: 'graph-tools', hidden: true },
        btn('Enlarge', 'Open the graph full size', () => {
          const f = graphFile(view);
          if (f) openImage({ src: URL.createObjectURL(new Blob([f.text], { type: 'image/svg+xml' })), name: card.dataset.name || 'Graph', revoke: true, cls: 'graph' });
        }),
        btn('PNG', 'Save as a PNG image', () => saveGraph(card, 'png')),
        btn('SVG', 'Save as an SVG image', () => saveGraph(card, 'svg')),
        sourceBtn);
      wrap.replaceWith(card);
      card.append(tools, view, wrap);
      wrap.hidden = true;
      const fail = (msg) => {
        card.classList.add('failed');
        tools.remove();
        view.remove();
        wrap.hidden = false;
        card.append(el('div', { class: 'graph-err', text: msg }));
      };
      const ready = (svg) => {
        view.innerHTML = svg;
        tools.hidden = false;
      };
      if (lang === 'chart') {
        const r = ChatGraphs.parseChart(src);
        if (!r.ok) { fail(r.error); continue; }
        card.dataset.name = r.spec.title || `${r.spec.type} chart`;
        ready(ChatGraphs.chartSvg(r.spec, graphTheme()));
      } else {
        const first = (/^\s*(\S+)/.exec(src) || [])[1] || 'diagram';
        card.dataset.name = /^(graph|flowchart)$/i.test(first) ? 'flowchart' : first;
        view.append(el('div', { class: 'graph-wait', text: 'Drawing diagram…' }));
        // mermaid's parse errors are several lines (where, a caret, what it expected): keep the first and last.
        mermaidSvg(src).then((svg) => { ready(svg); readableLabels(view.querySelector('svg')); }, (e) => {
          const lines = String((e && (e.str || e.message)) || e).split('\n').map((l) => l.trim()).filter(Boolean);
          const why = lines.length > 1 ? `${lines[0]} ${lines[lines.length - 1]}` : lines[0] || 'unknown error';
          fail(`Diagram could not be drawn: ${why.length > 200 ? `${why.slice(0, 199)}…` : why}`);
        });
      }
    }
  }
  // ─────────────────────────────────────────────────────────

  // next: the item that follows, so a thinking block can say how long it took. cwd: the chat's project
  // folder, which a relative media path in a reply is read against.
  function itemNode(it, key, now, next, cwd) {
    if (it.role === 'user') return userBubble(it.text, `u:${key}`);
    if (it.role === 'assistant') {
      const n = el('div', { class: 'msg assistant tl', html: Markdown.render(it.text, { run: true }) });
      upgradeGraphs(n);
      const strip = mediaStrip(ChatMedia.mediaRefs(it.text, cwd));
      if (strip) n.append(strip);
      return n;
    }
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
    return toolRow(it, now, cwd);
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
    const bg = t && t.s && S.activity.key === t.s.key ? bgTasks(now) : [];
    const box = w.parentNode;
    // A task dropped for being quiet too long: its row goes.
    if (t && t.s && box && box._key === t.s.key && box._bg && box._bg.children.length !== bg.length) { paintBg(box); scheduleActivityReload(); }
    const on = !!(t && t.s) && ((c && c.busy) || bg.length > 0 || sessionStatus(t.s, now) === 'live') && !pendingFor(t.sessionId);
    if (on && w.hidden) setText(w.querySelector('.verb'), `${VERBS[Math.floor(Math.random() * VERBS.length)]}…`);
    if (w.hidden !== !on) w.hidden = !on;
  }

  async function loadActivity(s, keepScroll) {
    if (!s.projectKey) {
      S.activity.view = el('div', { class: 'empty', text: 'This session has no transcript file yet. Send a message below to start one.' });
      renderPanel();
      return;
    }
    if (S.activity.busy) { S.activity.again = true; return; }
    S.activity.busy = true;
    let r;
    try {
      r = s.source === 'codex' ? await window.stage.codex.transcript({ sessionId: s.sessionId }) : await window.stage.transcript({ projectKey: s.projectKey, sessionId: s.sessionId });
    } finally { S.activity.busy = false; }
    if (S.activity.key !== s.key) return;
    if (S.activity.again) { S.activity.again = false; scheduleActivityReload(); }
    S.activity.plans = r.plans || [];
    S.activity.sql = r.sql || [];
    S.activity.running = r.running || [];
    S.activity.model = r.model || null;
    S.activity.last = r.lastPrompt || null;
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
    box._nodes = r.items.map((it, i) => itemNode(it, String(i), now, r.items[i + 1], s.project));
    box.append(...box._nodes);
    box._sigs = r.items.map((it, i) => itemSig(it, r.items[i + 1]));
    box._key = s.key;
    box._plain = !r.error && !r.truncated && r.items.length > 0; // only a plain list is patched in place
    if (!r.items.length && !r.error) box.append(el('div', { class: 'empty', text: 'Nothing in this session yet. Send a message below to start.' }));
    box.append(workLine());
    pruneStream(s.sessionId, r.items);
    prunePending(s.sessionId, r.items);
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
      const text = [...cur.childNodes].filter((n) => !(n.classList && (n.classList.contains('att-row') || n.classList.contains('edit-sent')))).map((n) => n.textContent).join(' ').replace(/\s+/g, ' ').trim();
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
  const itemSig = ChatRules.itemSig; // what makes an item draw differently (lib/chat-rules.js)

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
      const n = itemNode(r.items[i], String(i), now, r.items[i + 1], s.project);
      box.insertBefore(n, anchor);
      box._nodes.push(n);
      if (box._ro) box._ro.observe(n);
    }
    box._sigs = sigs;
    const count = r.items.length;
    if (!S.activity.stick && count > (S.activity.count || 0)) S.activity.unread = true;
    S.activity.count = count;
    pruneStream(s.sessionId, r.items);
    prunePending(s.sessionId, r.items);
    placeStream(box, s.sessionId);
    if (box._showJump) box._showJump();
    if (S.activity.stick && box._toBottom) requestAnimationFrame(box._toBottom);
    updateWorkLine(now);
    return true;
  }

  // ── Live reply: text and thinking stream in token by token from the SDK for chats this app runs
  // (claude.rs, includePartialMessages). A streamed block shows under the last message until the
  // transcript has the finished block, then the transcript's copy replaces it.
  // How a stream event grows ST and when its blocks go: lib/chat-rules.js (applyStream, pruneStream).
  const ST = new Map(); // sessionId -> [{ id, final, at, blocks: Map(index -> { kind, text }) }]
  function onStreamEvent(ev) {
    const r = ChatRules.applyStream(ST, ev, Date.now());
    if (!r) return;
    if (r === 'end') {
      const t = chatTarget();
      if (t && t.sessionId === ev.sessionId) scheduleActivityReload();
    }
    paintStreamSoon(ev.sessionId);
  }
  // Blocks the transcript now has are dropped; a finished message still left after a while goes too.
  const pruneStream = (sessionId, items) => ChatRules.pruneStream(ST, sessionId, items, Date.now());
  // ── Sent prompts the transcript does not have yet: a prompt sent while a turn runs shows at once,
  // under the turn, marked "Waiting", until the transcript has it (lib/chat-rules.js addPending,
  // prunePending). seen: the transcript items last drawn, so an older prompt with the same words never
  // stands in for a new one.
  const PT = new Map(); // sessionId (pendKey before there is one) -> [{ id, text, key, at, seen, idleAt, own }]
  const seen = { sessionId: null, items: [] };
  const seenItems = (sessionId) => (seen.sessionId === sessionId ? seen.items : []);
  // Where a chat's sent prompts are kept: under its session, or under the chat until the session has an id.
  function pendKey(chatId, sessionId) {
    const st = startOf(chatId);
    const c = C.chats.get(chatId);
    return sessionId || (st && st.sessionId) || (c && c.sessionId) || `chat:${chatId}`;
  }
  function prunePending(sessionId, items) {
    seen.sessionId = sessionId;
    seen.items = items;
    dropPending(sessionId);
  }
  // Drops what the transcript now has, with the thumbnails kept in case it was edited. → how many went.
  function dropPending(sessionId) {
    const was = PT.get(sessionId) || [];
    const n = ChatRules.prunePending(PT, sessionId, seen.items, Date.now());
    if (n) {
      const left = PT.get(sessionId) || [];
      for (const p of was) if (p.own && !left.includes(p)) freeThumbs(p.own.files);
    }
    return n;
  }
  // items: what the transcript had before the send, when the send was awaited first. → the new entry.
  function addPending(sessionId, text, quiet, own, items) {
    const p = ChatRules.addPending(PT, sessionId, text, items || seenItems(sessionId), Date.now(), quiet, own);
    paintStreamSoon(sessionId);
    return p;
  }
  // The key an entry is under now (its chat may have got its session id since), or null once it is gone.
  function keyOfPending(p) {
    for (const [k, list] of PT) if (list.includes(p)) return k;
    return null;
  }
  // Edit on a waiting message: Claude gives it back unread and it returns to the text box. If Claude has
  // read it by then it stays in the chat.
  async function editPending(sessionId, id, btn) {
    const p = (PT.get(sessionId) || []).find((x) => x.id === id);
    const t = chatTarget();
    if (!p || !p.own || !t || pendKey(t.chatId, t.sessionId) !== sessionId) return;
    btn.disabled = true;
    let r;
    try {
      r = await window.stage.chat.unsend({ chatId: p.own.chatId, messageId: p.own.messageId });
    } catch (e) { r = { ok: false, error: e.message }; }
    btn.disabled = false;
    if (!r || !r.ok) { setStatus(`Could not take the message back: ${(r && r.error) || 'no answer'}`, true); return; }
    if (!r.cancelled) {
      p.own.messageId = null;
      setStatus('Claude has already read this message, so it can no longer be edited.', true);
    } else {
      ChatRules.takePending(PT, keyOfPending(p), id);
      setStatus('');
      // A starting chat whose session opened meanwhile: its text box is the session's now.
      const s = t.start && !C.starting.has(t.start.id) && [...S.sessions.values()].find((x) => x.sessionId === t.start.sessionId);
      toComposer(s ? { key: s.key } : t, p.own.text, p.own.files);
    }
    paintStreamSoon(keyOfPending(p) || sessionId);
  }
  // The turn ended: what it did not take in loses its "Waiting" mark, and goes once the transcript is final.
  function idlePending(sessionId) {
    if (!PT.has(sessionId)) return;
    ChatRules.idlePending(PT, sessionId, Date.now());
    paintStreamSoon(sessionId);
    setTimeout(() => {
      if (seen.sessionId === sessionId && dropPending(sessionId)) paintStreamSoon(sessionId);
    }, 15100);
  }
  // c: the container; key: whose prompts; ro: the chat's size observer, if it has one.
  function paintPending(c, key, ro) {
    const want = ChatRules.pendingFor(PT, key);
    c._key = key;
    const have = new Map([...c.children].map((n) => [n.dataset.k, n]));
    for (const [k, n] of have) if (!want.some((p) => p.id === k)) n.remove();
    for (const p of want) {
      let n = have.get(p.id);
      if (!n) {
        n = userBubble(p.text);
        n.dataset.k = p.id;
        n.append(el('div', { class: 'wait-tag' }, el('span', { text: 'Waiting' }),
          el('button', { class: 'btn sm', type: 'button', title: 'Take this message back into the text box, if Claude has not read it yet', onclick: (e) => editPending(c._key, p.id, e.currentTarget) }, 'Edit')));
        c.append(n);
        if (ro) ro.observe(n);
      }
      const tag = n.querySelector('.wait-tag');
      if (tag.hidden !== !p.waiting) tag.hidden = !p.waiting;
      const edit = tag.querySelector('button');
      if (edit.hidden !== !p.editable) edit.hidden = !p.editable;
    }
  }
  // ── Background agents, commands and workflows still running: a row each at the chat's end until they
  // report back (transcript.rs running_of, lib/chat-rules.js runningTasks). Their own calls finished at
  // launch, maybe far up the chat.
  const bgLimits = () => ({ agentMs: RUNNING_MAX_MS, taskMs: ((S.cfg && S.cfg.ui.staleMinutes) || 30) * 60000 });
  const bgTasks = (now) => ChatRules.runningTasks(S.activity.running, now, bgLimits());
  const toEnd = (n) => { const s = n.querySelector(':scope > .subs'); if (s) s.scrollTop = s.scrollHeight; };
  function paintBg(box) {
    const c = box._bg;
    const now = Date.now();
    const want = bgTasks(now).map(ChatRules.taskItem);
    const have = new Map([...c.children].map((n) => [n.dataset.k, n]));
    for (const [k, n] of have) if (!want.some((it) => it.id === k)) n.remove();
    want.forEach((it, i) => {
      const old = have.get(it.id);
      const sig = `${itemSig(it)}|${it.tool}|${it.desc}|${it.last}`;
      let n = old;
      if (!old || old._sig !== sig) {
        n = toolRow(it, now);
        n.dataset.k = it.id;
        n._sig = sig;
        // Opened by a click: its newest steps. A row drawn open fires one toggle of its own.
        let drawn = n.open;
        n.addEventListener('toggle', () => { if (n.open && !drawn) toEnd(n); drawn = false; });
        if (old) {
          // The steps stay where the reader scrolled them, or follow the newest.
          const s = old.querySelector(':scope > .subs');
          const top = s && s.scrollHeight - s.scrollTop - s.clientHeight >= 40 ? s.scrollTop : null;
          const focused = old.contains(document.activeElement);
          old.replaceWith(n);
          const to = n.querySelector(':scope > .subs');
          if (to) to.scrollTop = top == null ? to.scrollHeight : top;
          if (focused) n.querySelector('summary').focus({ preventScroll: true });
        }
        if (box._ro) box._ro.observe(n);
      }
      if (c.children[i] !== n) c.insertBefore(n, c.children[i] || null);
    });
    if (S.activity.stick && box._toBottom) box._toBottom();
  }
  // At the chat's end, above the "working" line of the chat they belong to: the stream's container, the
  // background rows, the sent prompts.
  function placeStream(box, sessionId) {
    if (!box._stream) box._stream = el('div', { class: 'stream' });
    if (!box._bg) box._bg = el('div', { class: 'bg-run' });
    if (!box._pending) box._pending = el('div', { class: 'pending-sent' });
    const w = workLine();
    const at = w.parentNode === box ? w : null;
    if (box._pending.parentNode !== box || box._pending.nextSibling !== at) box.insertBefore(box._pending, at);
    if (box._bg.parentNode !== box || box._bg.nextSibling !== box._pending) box.insertBefore(box._bg, box._pending);
    if (box._stream.parentNode !== box || box._stream.nextSibling !== box._bg) box.insertBefore(box._stream, box._bg);
    box._streamFor = sessionId;
    paintStream(box);
    paintBg(box);
    paintPending(box._pending, sessionId, box._ro);
  }
  const paintTimers = new Map();
  function paintStreamSoon(sessionId) {
    if (paintTimers.has(sessionId)) return;
    paintTimers.set(sessionId, setTimeout(() => {
      paintTimers.delete(sessionId);
      const box = S.activity.view && S.activity.view.querySelector('.messages');
      const t = chatTarget();
      if (t && t.start) { if (pendKey(t.chatId, null) === sessionId) paintStart(t.start); return; }
      if (box && box._nodes && t && t.sessionId === sessionId) placeStream(box, sessionId);
    }, 60));
  }
  // A tool block is the transcript's running row before the transcript has it: the tool's name, its input
  // once known ("Preparing…" while the model still writes it) and the seconds since it started. Thinking
  // counts too, from its start, with or without text, and says how long it took once the next block starts.
  function paintStream(box) {
    const c = box._stream;
    const want = ChatRules.streamBlocks(ST, box._streamFor);
    const have = new Map([...c.children].map((n) => [n.dataset.k, n]));
    for (const [k, n] of have) if (!want.some((w) => w.k === k)) n.remove();
    for (const { k, b } of want) {
      let n = have.get(k);
      if (!n) {
        n = b.kind === 'thinking'
          ? el('details', { class: 'thinking tl live', 'data-k': k, open: !!S.chatExpand }, el('summary'), el('pre'))
          : b.kind === 'tool'
            ? el('details', { class: 'tool tl run live', 'data-k': k },
              el('summary', { title: 'Running' }, el('span', { class: 'nm', text: b.toolName || 'Tool' }), el('span', { class: 'dt' }), sinceNode(b.at)))
            : el('div', { class: 'msg assistant tl live', 'data-k': k });
        n._len = -1;
        c.append(n);
        if (box._ro) box._ro.observe(n);
      }
      if (b.kind === 'thinking') {
        const state = b.end == null ? 'run' : 'end';
        if (n._state !== state) {
          n._state = state;
          const sum = n.querySelector('summary');
          if (state === 'run') sum.replaceChildren('Thinking… ', sinceNode(b.at));
          else sum.replaceChildren(`Thought for ${b.end - b.at < 1000 ? '1s' : fmtDur(b.end - b.at)}`);
        }
      }
      const len = b.ready ? `ready ${b.text}` : b.text.length;
      if (n._len === len) continue;
      n._len = len;
      if (b.kind === 'thinking') n.querySelector('pre').textContent = b.text;
      else if (b.kind === 'tool') { const dt = n.querySelector('.dt'); setText(dt, b.text || (b.ready ? '' : 'Preparing…')); dt.title = b.text || ''; }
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
  // Permission modes as the menu shows them, the mode a new chat starts in, and the efforts: lib/chat-rules.js.
  const { MODES, NEW_CHAT_MODE, EFFORTS } = ChatRules;
  // chats: chatId -> { chatId, sessionId, busy, mode } for chats this app runs; asks: reqId -> permission
  // request waiting on the user; lists: folder -> { models, commands }; newFor: folder of a session
  // being started; selectWhenSeen: session to select once the watcher reports it; pendingMode:
  // { key, mode } picked on a target that has no live chat yet, so the next render keeps it.
  const C = {
    runtime: null, runtimeAt: 0, lists: new Map(), chats: new Map(), asks: new Map(), answered: new Map(), drafts: new Map(), files: new Map(), queued: [],
    edits: new Map(), // chat key -> { uuid, prev: { text, files } }: the sent message being edited, and the draft it set aside
    newFor: null, newView: null, selectWhenSeen: null, slash: null, ui: null, pendingMode: null,
    // starting: id -> { id, chatId, cwd, engine, label, shown: [text], sessionId, sending, ended, view } for a new
    // chat whose session the watcher has not listed yet; it has its own tab (startKey) meanwhile.
    starting: new Map(), startSeq: 0,
    // Reopened at launch: the saved session to select once listed, the New session folder it opened on,
    // and the last chat reported to the app (window:setSession).
    restoreKey: null, restoreOn: null, reported: '',
    // Until boot has restored the saved chat, renders report nothing: an early report of "no chat" would
    // overwrite the saved one.
    restoring: K.restore,
  };
  const pendingModeFor = (t) => (C.pendingMode && t && C.pendingMode.key === t.key ? C.pendingMode.mode : null);
  // The mode a new session opens in: the one the user set as default in the Modes menu, else NEW_CHAT_MODE.
  const newChatMode = () => { const m = store.get('chatDefaultMode', ''); return MODES.some((x) => x.id === m) ? m : NEW_CHAT_MODE; };

  function chatTarget() {
    const e = isStartKey(S.selected) && C.starting.get(S.selected.slice(START.length));
    if (e) return { key: S.selected, sessionId: null, cwd: e.cwd, chatId: e.chatId, start: e };
    const s = S.selected && S.sessions.get(S.selected);
    if (s) return { key: s.key, sessionId: s.sessionId, cwd: s.project, s };
    if (C.newFor) return { key: `new|${C.newFor}`, sessionId: null, cwd: C.newFor };
    return null;
  }

  // How many prompts this app holds for a session, chat and bridged alike.
  function pendingFor(sessionId) { return SessionModel.pendingFor(C.asks, sessionId); }

  // The oldest prompt held for one agent of a session (p.agentId is set on subagent prompts).
  function heldFor(sessionId, agentId) { return SessionModel.heldFor(C.asks, sessionId, agentId); }

  function liveChat(t) { return ChatRules.liveChat(C.chats, null, t); }

  // Which engine a target talks to: an open session keeps its own; a new chat uses the picker, else Main engine.
  function chatEngine(t) { if (t && t.start) return t.start.engine; return ChatRules.engineFor(t, C.newEngine, store.get('mainEngine', 'claude'), engineReadiness()); }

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
    C.newFor = cwd; // a chat already sent from here keeps its own tab (C.starting)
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
  // Only the folders still on disk: one deleted or moved since its sessions ran is left out.
  async function liveFolders(list) {
    const ok = await window.stage.folders.exists(list.map((f) => f.path)).catch(() => null);
    return ok ? list.filter((_f, i) => ok[i]) : list;
  }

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
  async function renderRecentList(box) {
    const all = recentFolders();
    const sig = all.map((f) => f.path).join('|');
    if (box._sig === sig) return;
    box._sig = sig;
    const list = await liveFolders(all);
    if (box._sig !== sig) return; // a newer render started while the folders were checked
    if (!list.length) { box.replaceChildren(); return; }
    box.replaceChildren(el('div', { class: 'small muted label', text: 'Recent folders' }),
      ...list.slice(0, RECENT_SHOWN).map((f) => recentRow(f)),
      ...(list.length > RECENT_SHOWN ? [el('button', { class: 'btn sm more', onclick: openRecentFolders }, `More (${list.length - RECENT_SHOWN})…`)] : []));
  }

  // Every recent folder in a modal; a row starts the new session there. Escape or a click outside closes.
  async function openRecentFolders() {
    const list = await liveFolders(recentFolders());
    UI.sheet({
      title: 'Recent folders', cls: 'recent-sheet', build: (finish) => {
        const close = () => finish(null);
        return {
          body: [el('div', { class: 'list' }, ...list.map((f) => recentRow(f, close)))],
          buttons: [el('button', { class: 'btn', onclick: close }, 'Close')],
          focus: (box) => box.querySelector('.menu-item'),
        };
      },
    });
  }

  function newSessionView() {
    if (C.newView && C.newView._for === C.newFor) { renderRecentList(C.newView._recent); return C.newView; }
    const v = el('div', { class: 'welcome new-session' }, wordmark(), el('div', { class: 'hero' },
      devtGif(),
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
      el('div', { class: 'small muted hint', text: 'Type the first message below. / lists commands and skills.' })));
    v._for = C.newFor;
    v._recent = v.querySelector('.recent');
    renderRecentList(v._recent);
    C.newView = v;
    return v;
  }

  // A starting chat's screen: the New session look, its sent messages and what it is waiting on.
  function startHint(e) {
    const who = e.engine === 'codex' ? 'Codex' : 'Claude';
    if (e.sending) return `Starting ${who}…`;
    if (e.ended && !e.sessionId) return `${who} stopped before the session started.`;
    return `${who} is working on your first message — the session opens here once its transcript appears.`;
  }
  function startView(e) {
    if (e.view) return e.view;
    const v = el('div', { class: 'welcome new-session' }, wordmark(), el('div', { class: 'hero' },
      devtGif(),
      el('b', { text: 'New session' }),
      el('div', { class: 'path', text: e.cwd }),
      el('div', { class: 'small muted hint', text: startHint(e) })),
    el('div', { class: 'sent-first' }, ...e.shown.map(userBubble)),
    el('div', { class: 'sent-first pending-sent' }));
    v._hint = v.querySelector('.hint');
    v._sent = v.querySelector('.sent-first');
    v._pending = v.querySelector('.pending-sent');
    e.view = v;
    paintStart(e);
    return v;
  }
  function paintStart(e) {
    if (!e.view) return;
    setText(e.view._hint, startHint(e));
    if (e.view._sent.children.length !== e.shown.length) e.view._sent.replaceChildren(...e.shown.map(userBubble));
    if (e.chatId) paintPending(e.view._pending, pendKey(e.chatId, e.sessionId), null);
  }

  // Swaps each starting chat whose session is now listed for that session, in its tab slot, and moves
  // the chat on screen (and its draft) there. The others keep waiting.
  function adoptStarted() {
    if (!C.starting.size || !S.ui) return;
    const r = SessionModel.adoptStarts(C.starting, S.sessions, S.ui.tabs);
    if (!r.adopted.length) return;
    S.ui.tabs = r.tabs;
    saveShell();
    let pick = null;
    for (const a of r.adopted) {
      C.starting.delete(a.id);
      if (C.drafts.has(a.from)) { C.drafts.set(a.key, C.drafts.get(a.from)); C.drafts.delete(a.from); }
      if (C.files.has(a.from)) { C.files.set(a.key, C.files.get(a.from)); C.files.delete(a.from); }
      if (S.selected === a.from) pick = a.key;
    }
    if (pick) { select(pick); return; }
    renderShell();
    renderPanel();
    dirty();
  }

  // How sending behaves for a target: 'app' — the message goes through the SDK at once, also when a
  // terminal or another app is mid-turn (this app resumes the session beside it); 'vscode' — VS Code is
  // busy in it, so the message is handed to VS Code; 'locked' — something is busy in a folderless session.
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
    u.enginePill = el('button', { class: 'cpill engine', hidden: true, title: 'Engine for this new chat', onclick: (e) => {
      e.stopPropagation();
      const next = chatEngine(chatTarget()) === 'codex' ? 'claude' : 'codex';
      if (!engineReady(EN.status && EN.status[next], next)) { openGetStarted(); return; }
      C.newEngine = next;
      updateComposer();
    } }, 'Claude Code');
    u.modePill = el('button', { class: 'cpill mode', title: 'Permission mode', 'aria-haspopup': 'true', onclick: (e) => { e.stopPropagation(); toggleMenu('mode', openModeMenu); } }, 'Ask');
    u.slash = el('button', {
      class: 'slash', title: 'Commands and skills', 'aria-label': 'Commands and skills',
      onclick: () => { u.ta.value = '/'; if (u.key) C.drafts.set(u.key, '/'); autosize(); u.ta.focus(); updateSlash(); updateComposer(); },
    }, '/');
    u.send = el('button', { class: 'send', onclick: () => onSendButton() });
    // With a draft typed, Send steers, so Stop gets its own button beside it. With no draft Send is the Stop.
    u.stop = el('button', { class: 'send stop', hidden: true, title: 'Stop (Esc)', 'aria-label': 'Stop (Esc)', onclick: () => { stopChat(); u.ta.focus(); } }, '■');
    u.status = el('span', { class: 'cstatus', 'aria-live': 'polite' });
    u.runtime = el('span', { class: 'runtime' });
    u.files = el('div', { class: 'att-strip', hidden: true });
    u.edit = el('div', { class: 'edit-strip', hidden: true }, el('span', { text: 'Editing your last message' }),
      el('button', { class: 'btn sm', type: 'button', title: 'Keep the message as it was sent', onclick: () => cancelEdit() }, 'Cancel'));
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
    // The live chat's context use as a ring and a percent; a click picks where auto-compact runs.
    u.ctx = el('button', { class: 'cpill ctx', hidden: true, 'aria-haspopup': 'true', onclick: (e) => { e.stopPropagation(); toggleMenu('ctx', openCtxMenu); } },
      el('span', { class: 'ring', 'aria-hidden': 'true' }), el('span', { class: 'n' }));
    u.card = el('div', { class: 'card' }, u.menu, u.edit, u.files, el('div', { class: 'ta-row' }, u.ta),
      el('div', { class: 'bar' }, u.attach, u.slash, u.busy, u.clock, u.agents, u.enginePill, u.modelPill, u.ctx, el('span', { class: 'grow' }), u.modePill, u.stop, u.send),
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
      // Enter while Claude works steers into the running turn (as the queue's Steer).
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendPrompt(); return; }
      // Shift+Enter while Claude works: held in the queue until the turn ends. Idle, it is a new line.
      if (e.key === 'Enter' && e.shiftKey && !e.isComposing && steerable(chatTarget())) { e.preventDefault(); sendPrompt({ queue: true }); }
    });
    u.ta.addEventListener('blur', () => setTimeout(closeSlash, 150));
    // The menu follows the caret: clicking or arrowing onto a `/word` opens it, off one closes it.
    u.ta.addEventListener('click', updateSlash);
    u.ta.addEventListener('keyup', (e) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) updateSlash(); });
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
          u.mode.value = (liveChat(t) || {}).mode || pendingModeFor(t) || newChatMode();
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

  const { capital, effortName } = ChatRules;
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
    if (s) {
      const n = u.clock.querySelector('.n');
      setAge(n, s.lastTs, 'ago');
      n.dataset.titleFmt = 'timeAgo';
      n.dataset.titleOn = 'parent';
      n.dataset.titlePre = 'Last activity ';
      u.clock.title = `Last activity ${timeAgo(s.lastTs)}`;
    }
  }

  // Shift+Tab in the text box steps through the modes in menu order.
  function cycleMode() {
    const u = C.ui;
    const next = ChatRules.nextMode(u.mode.value);
    u.mode.value = next;
    u.mode.dispatchEvent(new Event('change'));
    setStatus(`Mode: ${ChatRules.modeLabel(next)}`);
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
  function popItem({ icon, title, sub, on, onclick, tag }) {
    return el('button', { class: `pop-item${on ? ' on' : ''}`, role: 'menuitemradio', 'aria-checked': String(!!on), onclick },
      icon ? el('span', { class: 'pi-icon', html: ICONS[icon] || '' }) : null,
      el('span', { class: 'pi-text' }, el('span', { class: 'pi-title' }, el('span', { text: title }), tag || null), sub ? el('span', { class: 'pi-sub', text: sub }) : null),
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
  // Each mode row carries a "Default" tag on the mode new sessions open in, and "Set as default" on hover
  // for the others. Setting it keeps the menu open and leaves the current chat's mode alone.
  function defaultTag(id) {
    const isDef = newChatMode() === id;
    return el('span', {
      class: `pi-default${isDef ? ' on' : ''}`, role: 'button', tabindex: '-1',
      title: isDef ? 'New sessions open in this mode' : 'Open new sessions in this mode',
      text: isDef ? 'Default' : 'Set as default',
      onclick: (e) => {
        e.stopPropagation();
        if (isDef) return;
        if (id === 'bypassPermissions' && !store.get('bypassOk', false)) {
          // eslint-disable-next-line no-alert
          if (!window.confirm('Auto mode: Claude will edit files and run commands without asking you first.\n\nOpen every new session in Auto?')) return;
          store.set('bypassOk', true);
        }
        store.set('chatDefaultMode', id);
        setStatus(`Default mode: ${ChatRules.modeLabel(id)}`);
        openModeMenu();
      },
    });
  }
  function openModeMenu() {
    const u = C.ui;
    popoverAbove(u.modePill, [popHead('Modes', true),
      el('div', { class: 'pop-list' }, MODES.map((m) => popItem({ icon: m.icon, title: m.label, sub: m.desc, on: u.mode.value === m.id, onclick: pick(u.mode, m.id), tag: defaultTag(m.id) }))),
      popFoot()], { align: 'right', key: 'mode' });
  }

  // ───── Context ring ────────────────────────────────────────────────────
  // The live Claude chat's context use beside the model pill: a ring and how far it is to the auto-compact
  // point. Read with get_context_usage from the running chat only (live: no probe CLI is started) — once
  // when the chat is first shown, then after each turn, a model change and a pick. A pick sends
  // /autocompact <size>, the CLI's own command: it saves the size for the model in ~/.claude/settings.json
  // (modelSettings) and applies it to the running chat; a busy chat holds it until its turn ends.
  const CTX_SIZES = [1e6, 5e5, 4e5, 3e5, 2e5, 1e5]; // the CLI takes 100k at least; the menu shows four
  function ctxTok(n) { n = Number(n) || 0; return n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}K` : String(n); }
  // The model's own window, seen while it was on auto (a saved size hides it): the menu's sizes stop there.
  function ctxModelMax() { return C.ctxMax || (C.ctxMax = new Map()); }
  // The size Auto stands for, per model, also only seen while on auto. It can be less than the model's own window.
  function ctxAutoSize() { return C.ctxAuto || (C.ctxAuto = new Map()); }
  function ctxOf(t) {
    const c = liveChat(t);
    return c && c.engine !== 'codex' && chatEngine(t) !== 'codex' ? c : null;
  }
  function refreshCtx(c) {
    if (!c) return;
    if (c.ctxLoading) { c.ctxAgain = true; return; }
    c.ctxLoading = true;
    c.ctxAgain = false;
    window.stage.chat.control({ chatId: c.chatId, sessionId: c.sessionId, kind: 'context', live: true })
      .then((r) => {
        if (!r || !r.ok || !r.data || typeof r.data !== 'object') return;
        c.ctx = r.data;
        if (r.data.model && r.data.autocompactSource === 'model-default' && r.data.rawMaxTokens) ctxModelMax().set(r.data.model, r.data.rawMaxTokens);
        if (r.data.model && r.data.autocompactSource !== 'settings' && r.data.maxTokens) ctxAutoSize().set(r.data.model, r.data.maxTokens);
      }, () => {})
      .finally(() => {
        c.ctxLoading = false;
        c.ctxTried = true;
        if (c.ctxAgain && C.chats.get(c.chatId) === c) refreshCtx(c); else paintCtx();
      });
  }
  // Cheap: called on every composer update; reads only for a chat never read yet.
  function paintCtx() {
    const u = C.ui;
    if (!u || !u.ctx) return;
    const c = ctxOf(chatTarget());
    if (c && !c.ctx && !c.ctxLoading && !c.ctxTried) refreshCtx(c);
    const d = c && c.ctx;
    if (u.ctx.hidden !== !d) u.ctx.hidden = !d;
    if (!d) return;
    const on = !!(d.isAutoCompactEnabled && d.autoCompactThreshold);
    const at = on ? d.autoCompactThreshold : d.maxTokens || 0;
    const pct = at ? Math.min(100, Math.round(((d.totalTokens || 0) / at) * 100)) : 0;
    const sig = `${pct}|${d.totalTokens}|${at}|${d.maxTokens}|${on}`;
    if (u.ctx.dataset.sig === sig) return;
    u.ctx.dataset.sig = sig;
    u.ctx.style.setProperty('--p', pct);
    toggle(u.ctx, 'warm', pct >= 70 && pct < 90);
    toggle(u.ctx, 'hot', pct >= 90);
    setText(u.ctx.lastChild, `${pct}%`);
    u.ctx.title = `Context ${ctxTok(d.totalTokens)} / ${ctxTok(d.maxTokens)} · ${on ? `auto-compacts at ${ctxTok(d.autoCompactThreshold)}` : 'auto-compact off'}\nClick to choose when it auto-compacts`;
    u.ctx.setAttribute('aria-label', `Context ${pct}% of the way to auto-compact. Choose when it auto-compacts`);
  }
  function openCtxMenu() {
    const u = C.ui;
    const t = chatTarget();
    const c = ctxOf(t);
    const d = c && c.ctx;
    if (!d) return;
    const auto = d.autocompactSource !== 'settings';
    const max = ctxModelMax().get(d.model) || (auto ? d.rawMaxTokens : 0) || 0;
    const sizes = CTX_SIZES.filter((n) => !max || n <= max).slice(0, 4);
    const autoSize = ctxAutoSize().get(d.model);
    const choose = (arg) => () => { closeCtx(); setAutoCompact(t, c, arg); };
    popoverAbove(u.ctx, [popHead('Auto-compact at'), el('div', { class: 'pop-list no-icon' },
      popItem({ title: autoSize ? `Auto (${ctxTok(autoSize)})` : 'Auto', on: auto, onclick: choose('auto') }),
      ...sizes.map((n) => popItem({ title: ctxTok(n), on: !auto && d.maxTokens === n, onclick: choose(`${n / 1e3}k`) })))],
    { key: 'ctx', cls: 'ctx-sizes' });
  }
  function setAutoCompact(t, c, arg) {
    const text = `/autocompact ${arg}`;
    const req = { chatId: c.chatId, sessionId: t.sessionId || c.sessionId, cwd: t.cwd, prompt: text, attachments: [], ...chatOpts() };
    if (c.busy) {
      ChatRules.holdAdd(HQ, { chatId: c.chatId, sessionId: req.sessionId, req, text, files: [] }, Date.now());
      setStatus('Auto-compact changes when this turn ends.');
      updateComposer();
      return;
    }
    sendInLine(c.chatId, () => window.stage.chat.send(req)).then((r) => {
      if (!r || !r.ok) setStatus((r && r.error) || 'Could not change auto-compact.', true);
    });
  }
  // ─────────────────────────────────────────────────────────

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
      u.flash.replaceChildren(el('span', { text }), el('button', { class: 'link', 'aria-label': 'Dismiss', onclick: () => { u.flash.hidden = true; } }, '×'));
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
    // Engine: the pill shows on a new chat (switchable); a Codex chat has no Claude model list.
    const eng = chatEngine(t);
    const newChat = !!(t && !t.sessionId && !t.start);
    const both = ENGINES.every((k) => engineReady(EN.status && EN.status[k], k));
    if (u.enginePill.hidden !== !(newChat && both)) u.enginePill.hidden = !(newChat && both);
    if (u.enginePill.textContent !== ENGINE_LABEL[eng]) u.enginePill.textContent = ENGINE_LABEL[eng];
    if (u.modelPill.hidden !== (eng === 'codex')) u.modelPill.hidden = eng === 'codex';
    toggle(u.note, 'warn', mode === 'locked' && !held);
    if (held) setText(u.note, `${eng === 'codex' ? 'Codex' : 'Claude'} is waiting for your answer above.`);
    else if (mode === 'vscode') setText(u.note, 'VS Code is working in this session — sending opens it there with your message.');
    else if (noCwd) setText(u.note, 'This session has no folder, so it can’t be continued here.');
    const ph = mode === 'vscode' ? 'Message for VS Code…' : `Message ${eng === 'codex' ? 'Codex' : 'Claude'}… (Ctrl+L)`;
    if (u.ta.placeholder !== ph) { u.ta.placeholder = ph; u.ta.setAttribute('aria-label', ph); }
    if (u.busy.hidden !== !busy) u.busy.hidden = !busy;
    let icon = '↑';
    let label = 'Send (Enter)';
    if (busy && empty) { icon = '■'; label = 'Stop (Esc)'; }
    else if (busy) label = eng === 'codex' ? 'Send — Codex reads it at its next step (Enter)' : 'Steer — Claude reads it at its next step (Enter). Shift+Enter queues it for after this turn';
    else if (mode === 'vscode') label = 'Send to VS Code (Enter)';
    const editing = !!(t && C.edits.has(t.key));
    if (editing && !(busy && empty)) label = busy ? 'Stop Claude and send the edited message (Enter)' : 'Send the edited message (Enter)';
    if (u.edit.hidden !== !editing) u.edit.hidden = !editing;
    paintEditSent(t);
    setText(u.send, icon);
    u.send.title = label;
    u.send.setAttribute('aria-label', label);
    toggle(u.send, 'stop', busy && empty);
    if (u.stop.hidden !== !(busy && !empty)) u.stop.hidden = !(busy && !empty);
    u.send.disabled = mode === 'locked' || (!busy && empty) || !!u.sending;
    toggle(u.root, 'busy', busy);
    paintMode();
    paintCtx();
    paintAgentsPill();
    renderQueuePanel(t);
  }

  // ── Queued messages: waiting for another process's turn to end. The main process owns them and tells
  // every window when they change (send_queue.rs); this draws the current session's.
  const queuedFor = (sessionId) => C.queued.filter((q) => q.sessionId === sessionId);

  function onQueue(list) {
    C.queued = Array.isArray(list) ? list : [];
    updateComposer();
  }

  function queueCall(call) {
    call.then((r) => { if (r && !r.ok && r.error) setStatus(r.error, true); }).catch((e) => setStatus(e.message, true));
  }

  // ── Held prompts: typed while this app's own Claude chat is busy. They wait in the queue panel, still
  // editable, and go one per turn end (lib/chat-rules.js holdOnEnd). A stopped or failed turn pauses them.
  const HQ = ChatRules.holdState();
  const filesNote = (n) => (n ? `${n} ${n === 1 ? 'file' : 'files'}` : null);

  // Holds the composer's prompt for the busy chat c. The request is fixed now: the queue may send it while
  // another chat is on screen.
  function holdPrompt(t, c, text, files) {
    const u = C.ui;
    const attachments = files.map(({ path, name: n, type, size }) => ({ path, name: n, type, size }));
    const req = { chatId: c.chatId, sessionId: t.sessionId, cwd: t.cwd, prompt: text, attachments, ...chatOpts() };
    const it = ChatRules.holdAdd(HQ, { chatId: c.chatId, sessionId: t.sessionId || c.sessionId, req, text, files }, Date.now());
    if (u.key === t.key) { u.ta.value = ''; autosize(); }
    C.drafts.delete(t.key);
    C.files.delete(t.key); // not dropFiles: the thumbnails come back if the prompt is edited
    renderFiles();
    updateComposer();
    return it;
  }

  // One send at a time per chat, in the order they were made. → the send's answer, never a throw.
  const sendLine = new Map(); // chatId -> the last send still under way
  function sendInLine(chatId, send) {
    const p = (sendLine.get(chatId) || Promise.resolve()).then(send).catch((e) => ({ ok: false, error: e.message })).then((r) => {
      if (sendLine.get(chatId) === p) { sendLine.delete(chatId); HQ.sending.delete(chatId); }
      return r;
    });
    sendLine.set(chatId, p);
    HQ.sending.add(chatId);
    return p;
  }

  // Sends one held prompt now: at a turn's end, or by hand from a paused queue (which resumes it).
  async function sendHeld(id) {
    const it = HQ.items.find((x) => x.id === id);
    if (!it || HQ.sending.has(it.chatId)) return;
    const c = C.chats.get(it.chatId);
    if (c && c.busy) return;
    ChatRules.holdTake(HQ, id);
    if (c) c.busy = true; // before the await: a prompt typed meanwhile is held, not sent alongside
    const before = seenItems(it.sessionId);
    const sent = sendInLine(it.chatId, () => window.stage.chat.send({ ...it.req, chatId: c ? c.chatId : null, sessionId: it.sessionId || it.req.sessionId || null }));
    updateComposer();
    const r = await sent;
    if (!r || !r.ok) {
      if (c) c.busy = false;
      ChatRules.holdRestore(HQ, { ...it, error: null }, (r && r.error) || 'Could not send.');
      updateComposer();
      return;
    }
    if (r.chatId !== it.chatId) ChatRules.holdMove(HQ, it.chatId, it.sessionId, r.chatId);
    HQ.paused.delete(r.chatId);
    const live = C.chats.get(r.chatId);
    if (live) live.busy = true; else C.chats.set(r.chatId, { chatId: r.chatId, sessionId: it.sessionId, busy: true, engine: 'claude', ...it.req });
    for (const a of it.files) if (a.thumb) URL.revokeObjectURL(a.thumb);
    // Out of the panel, into the chat at once: the transcript takes a few seconds to have it.
    const shown = shownText(it.text || 'See the attached files.', it.files);
    const st = startOf(r.chatId);
    if (!it.text.startsWith('/')) addPending(pendKey(r.chatId, it.sessionId), shown, true, null, before);
    else if (st) { st.shown.push(shown); paintStart(st); }
    if (r.runtime) { C.runtime = { ok: true, ...r.runtime }; renderRuntime(); }
    S.activity.stick = true;
    updateComposer();
  }

  // Steers one held prompt into the busy chat's running turn: Claude reads it at its next step, or runs it
  // as the next turn if this one ends first (claude.rs push_text). The rest of the queue waits as before.
  // It is in the chat at once, marked Waiting, also while an earlier send is still under way.
  async function steerHeld(id) {
    const it = HQ.items.find((x) => x.id === id);
    if (!it) return;
    const c = C.chats.get(it.chatId);
    if (!c || !c.busy) { sendHeld(id); return; }
    ChatRules.holdTake(HQ, id);
    // own: what Edit puts back in the text box, once the send's answer names the message; the thumbnails
    // are freed once Claude has read it (dropPending).
    const own = { chatId: c.chatId, messageId: null, text: it.text, files: it.files };
    const p = addPending(pendKey(it.chatId, it.sessionId), shownText(it.text || 'See the attached files.', it.files), false, own);
    S.activity.stick = true;
    // Only the words and files: the model, effort and mode the prompt was queued with are left out, so
    // the running turn keeps its own.
    const { cwd, prompt, attachments } = it.req;
    const sent = sendInLine(it.chatId, () => window.stage.chat.send({ chatId: c.chatId, sessionId: it.sessionId || c.sessionId || null, cwd, prompt, attachments }));
    updateComposer();
    const r = await sent;
    const key = keyOfPending(p);
    if (!r || !r.ok) {
      if (key) ChatRules.takePending(PT, key, p.id);
      ChatRules.holdRestore(HQ, { ...it, error: null }, (r && r.error) || 'Could not steer.');
    } else {
      own.chatId = r.chatId;
      own.messageId = r.messageId || null;
      if (!r.messageId) p.quiet = true; // the turn had ended by then: it is being read, not waiting
    }
    if (key) paintStreamSoon(key);
    updateComposer();
  }

  // A turn ended (result) or the process closed: the next held prompt goes, or the queue pauses.
  function holdTurnEnd(chatId, end) {
    if (ChatRules.holdOnEnd(HQ, chatId, end) !== 'send') return;
    const it = ChatRules.holdNext(HQ, chatId);
    if (it) sendHeld(it.id);
  }

  function editHeld(id, t) {
    if (!C.ui || !t) return;
    const it = ChatRules.holdTake(HQ, id);
    if (it) toComposer(t, it.text, it.files);
  }

  // Back into chat t's text box: after any draft already there, with its files. With another chat on
  // screen by now, it waits there as that chat's draft.
  function toComposer(t, text, files) {
    const u = C.ui;
    const here = u.key === t.key;
    const draft = (here ? u.ta.value : C.drafts.get(t.key)) || '';
    const next = draft.trim() ? `${draft.replace(/\s+$/, '')}\n\n${text}` : text;
    C.drafts.set(t.key, next);
    if (files.length) C.files.set(t.key, [...(C.files.get(t.key) || []), ...files].slice(0, MAX_FILES));
    if (!here) return;
    u.ta.value = next;
    renderFiles();
    autosize();
    updateComposer();
    u.ta.focus();
    u.ta.setSelectionRange(u.ta.value.length, u.ta.value.length);
  }

  // ── Edit on the last sent message: its words and files go back in the text box, and nothing changes
  // until the edited one is sent. Then Claude forgets the old message and its reply (a running turn stops
  // first) and answers the new one (claude.rs rewind). Files the old reply changed stay as they are.
  // The last message of chat t when it can be edited now: { uuid, node, text }, else null.
  function editableSent(t) {
    const last = S.activity.last;
    if (!t || !t.s || !last || S.activity.key !== t.key || chatEngine(t) === 'codex' || composeMode(t) !== 'app') return null;
    const c = liveChat(t);
    if (C.ui.sending || PT.has(t.sessionId) || (c && HQ.sending.has(c.chatId))) return null;
    if (!(c && c.busy) && sessionStatus(t.s, Date.now()) === 'live') return null; // another app's turn
    const box = S.activity.view && S.activity.view.querySelector('.messages');
    const i = box && box._nodes ? box._nodes.length - 1 - last.after : -1;
    const it = seenItems(t.sessionId)[i];
    return i >= 0 && it && it.role === 'user' ? { uuid: last.uuid, node: box._nodes[i], text: it.text } : null;
  }
  function paintEditSent(t) {
    const e = t && !C.edits.has(t.key) ? editableSent(t) : null;
    const have = document.querySelector('.messages .edit-sent');
    if (have && e && have.parentNode === e.node) return;
    if (have) have.remove();
    if (e) e.node.append(el('button', { class: 'btn sm edit-sent', type: 'button', title: 'Edit this message and send it again', onclick: () => startEdit() }, 'Edit'));
  }
  async function startEdit() {
    const t = chatTarget();
    const e = editableSent(t);
    if (!e || C.edits.has(t.key)) return;
    const { body, files } = ChatRules.sentParts(e.text);
    C.edits.set(t.key, { uuid: e.uuid, prev: { text: C.ui.ta.value, files: C.files.get(t.key) || [] } });
    setDraft(t.key, body, []);
    const edit = C.edits.get(t.key);
    const list = [];
    const gone = [];
    for (const f of files) {
      const a = await window.stage.attach.info(f.path).catch(() => null);
      if (!a || !a.ok) { gone.push(f.name); continue; }
      a.type = f.type || a.type;
      const img = /^image\//.test(a.type) ? await window.stage.attach.image(f.path).catch(() => null) : null;
      a.thumb = img && img.ok ? URL.createObjectURL(new Blob([img.bytes], { type: img.type })) : null;
      list.push(a);
    }
    if (C.edits.get(t.key) !== edit) { freeThumbs(list); return; } // cancelled or sent meanwhile
    if (list.length) {
      C.files.set(t.key, [...list, ...(C.files.get(t.key) || [])].slice(0, MAX_FILES));
      if (C.ui.key === t.key) renderFiles();
      updateComposer();
    }
    if (gone.length) setStatus(`No longer on disk, so not attached: ${gone.join(', ')}`, true);
  }
  // Puts a chat's draft in place: in the text box when that chat is on screen.
  function setDraft(key, text, files) {
    const u = C.ui;
    if (text) C.drafts.set(key, text); else C.drafts.delete(key);
    if (files.length) C.files.set(key, files); else C.files.delete(key);
    if (u.key === key) {
      u.ta.value = text;
      renderFiles();
      autosize();
      u.ta.focus();
      u.ta.setSelectionRange(text.length, text.length);
    }
    updateComposer();
  }
  // The edit is over: the draft it set aside comes back.
  function endEdit(key) {
    const e = C.edits.get(key);
    if (!e) return;
    C.edits.delete(key);
    freeThumbs(C.files.get(key));
    setDraft(key, e.prev.text, e.prev.files);
  }
  function cancelEdit() {
    const t = chatTarget();
    if (!t || C.ui.sending) return;
    endEdit(t.key);
    setStatus('');
  }
  async function sendEdit(t, text, files) {
    const u = C.ui;
    const edit = C.edits.get(t.key);
    const last = S.activity.key === t.key ? S.activity.last : null;
    if (composeMode(t) !== 'app') { setStatus('VS Code is working in this session, so the message can’t be changed now.', true); return; }
    if (!last || last.uuid !== edit.uuid) { setStatus('Another message was sent since, so this one can no longer be changed. Copy your text if you need it, then Cancel.', true); return; }
    const c = liveChat(t);
    const busy = !!(c && c.busy);
    if (busy && ChatRules.holdFor(HQ, c.chatId).length) HQ.paused.add(c.chatId); // as stopChat
    u.sending = true;
    updateComposer();
    setStatus(busy ? 'Stopping…' : c ? '' : 'Starting Claude…');
    const before = seenItems(t.sessionId);
    const attachments = files.map(({ path, name: n, type, size }) => ({ path, name: n, type, size }));
    const req = { chatId: c && c.chatId, sessionId: t.sessionId, cwd: t.cwd, prompt: text, attachments, ...chatOpts(), rewindTo: edit.uuid };
    const send = () => window.stage.chat.send(req);
    const r = await (c ? sendInLine(c.chatId, send) : send().catch((e) => ({ ok: false, error: e.message })));
    u.sending = false;
    if (!r || !r.ok) { setStatus((r && r.error) || 'Could not send.', true); updateComposer(); return; }
    setStatus('');
    // What the stopped reply had streamed goes with it.
    const live = (ST.get(t.sessionId) || []).filter((m) => !m.final);
    if (live.length) ST.set(t.sessionId, live); else ST.delete(t.sessionId);
    const x = C.chats.get(r.chatId);
    if (x) x.busy = true; else C.chats.set(r.chatId, { chatId: r.chatId, sessionId: t.sessionId, busy: true, engine: 'claude', ...chatOpts() });
    if (!text.startsWith('/')) addPending(t.sessionId, shownText(text || 'See the attached files.', files), true, null, before);
    if (r.runtime) { C.runtime = { ok: true, ...r.runtime }; renderRuntime(); }
    S.activity.stick = true;
    endEdit(t.key);
    if (S.activity.key === t.key) scheduleActivityReload();
  }

  function cancelHeld(id) {
    const it = ChatRules.holdTake(HQ, id);
    if (it) for (const a of it.files) if (a.thumb) URL.revokeObjectURL(a.thumb);
    updateComposer();
  }

  // The panel at the chat's right: this chat's held prompts, then the messages waiting for another
  // process (send_queue.rs). Called on every tick through updateComposer, so it redraws only on a change.
  function renderQueuePanel(t) {
    const box = $('#queuePanel');
    if (!box) return;
    const c = liveChat(t);
    const chatId = (c && c.chatId) || (t && t.chatId) || null;
    const held = t ? ChatRules.holdFor(HQ, chatId, t.sessionId) : [];
    const other = t && t.sessionId ? queuedFor(t.sessionId) : [];
    const hid = held.length ? held[0].chatId : chatId;
    const paused = held.length > 0 && (HQ.paused.has(hid) || !C.chats.has(hid));
    const sending = held.length > 0 && HQ.sending.has(hid);
    const busy = !!(c && c.busy);
    const sig = JSON.stringify([held.map((h) => [h.id, h.text, h.files.length, h.error]), paused, sending, busy,
      other.map((q) => [q.id, q.error || '', !!q.sending])]);
    if (sig === box._sig) return;
    box._sig = sig;
    const show = held.length + other.length > 0;
    box.hidden = !show;
    toggle($('#panelBody'), 'has-queue', show);
    if (!show) { box.replaceChildren(); return; }
    // Send on a row: only when nothing runs, so it never pushes into a turn (the queue's whole point).
    // Steer: the user's own choice to push one into the running turn. Not a /command, which would run as
    // a turn of its own and take the running turn's command output.
    const canSend = !busy && !sending;
    const canSteer = busy && !sending && !!c && c.engine !== 'codex';
    const parts = [];
    if (held.length) {
      const state = sending ? 'Sending…' : paused ? 'Paused' : busy ? 'Sends when Claude finishes' : 'Next';
      parts.push(el('div', { class: 'qp-head' },
        el('span', { class: 'qp-title', text: 'Queue' }), el('span', { class: 'qp-count', text: String(held.length) }),
        el('span', { class: 'grow' }), el('span', { class: `qp-state${paused ? ' paused' : ''}`, text: state })));
      parts.push(el('ol', { class: 'qp-list' }, held.map((h) => el('li', { class: 'qp-item' },
        el('div', { class: 'qp-text', title: h.text, text: h.text || 'Attached files' }),
        h.files.length ? el('div', { class: 'qp-files', text: filesNote(h.files.length) }) : null,
        h.error ? el('div', { class: 'qp-err', role: 'alert', text: h.error }) : null,
        el('div', { class: 'qp-actions' },
          canSend ? el('button', { class: 'btn sm primary', title: 'Send this prompt now and resume the queue', onclick: () => sendHeld(h.id) }, 'Send') : null,
          canSteer && !h.text.startsWith('/') ? el('button', { class: 'btn sm primary', title: 'Send into the running turn: Claude reads it at its next step, or right after this turn', onclick: () => steerHeld(h.id) }, 'Steer') : null,
          el('button', { class: 'btn sm', title: 'Move this prompt back into the text box', disabled: sending, onclick: () => editHeld(h.id, chatTarget()) }, 'Edit'),
          el('button', { class: 'btn sm', title: 'Remove this prompt from the queue', disabled: sending, onclick: () => cancelHeld(h.id) }, 'Cancel'))))));
    }
    if (other.length) {
      const sendNow = el('button', {
        class: 'btn sm',
        title: 'Send now — this starts a second Claude process on this session while the other run may still be working.',
        onclick: () => queueCall(window.stage.chat.queueSendNow({ sessionId: t.sessionId })),
      }, 'Send now');
      sendNow.disabled = other.some((q) => q.sending);
      parts.push(el('div', { class: 'qp-head' },
        el('span', { class: 'qp-title', text: 'Waiting for the other window' }), el('span', { class: 'qp-count', text: String(other.length) }),
        el('span', { class: 'grow' }), sendNow));
      parts.push(el('ol', { class: 'qp-list' }, other.map((q) => {
        const cancel = el('button', { class: 'btn sm', title: 'Remove this message from the queue', onclick: () => queueCall(window.stage.chat.queueCancel({ id: q.id })) }, 'Cancel');
        cancel.disabled = !!q.sending;
        return el('li', { class: 'qp-item' },
          el('div', { class: 'qp-text', title: q.prompt, text: q.prompt || 'Attached files' }),
          (q.attachments || []).length ? el('div', { class: 'qp-files', text: filesNote(q.attachments.length) }) : null,
          q.error ? el('div', { class: 'qp-err', role: 'alert', text: q.error }) : null,
          el('div', { class: 'qp-actions' }, cancel));
      })));
    }
    const focused = box.contains(document.activeElement);
    box.replaceChildren(...parts);
    if (focused) box.focus({ preventScroll: true });
  }

  // ── Attachments: chips above the text box, kept per session like drafts. A file on disk is used
  // where it is; clipboard data with no file (a screenshot) is saved by the main process first.
  const { MAX_FILES, fmtBytes, attIcon, typeFromName } = ChatRules;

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

  const freeThumbs = (files) => { for (const a of files || []) if (a.thumb) URL.revokeObjectURL(a.thumb); };
  // Drops a draft's attachments and frees their image thumbnails' blob URLs (a sent message never shows
  // a draft thumb: the send passes path, name, type and size only).
  function dropFiles(key) {
    freeThumbs(C.files.get(key));
    C.files.delete(key);
  }

  function renderFiles() {
    const u = C.ui;
    if (!u) return;
    const list = (u.key && C.files.get(u.key)) || [];
    u.files.hidden = !list.length;
    // An image chip opens the image at full size; × only removes it.
    u.files.replaceChildren(...list.map((a, i) => el('div', {
      class: `att${a.thumb ? ' viewable' : ''}`, title: a.thumb ? `${a.path}\nClick to view` : a.path,
      onclick: a.thumb ? () => openImage({ src: a.thumb, name: a.name, path: a.path }) : null,
    },
      a.thumb ? el('img', { src: a.thumb, alt: '' }) : el('span', { class: 'att-ic', 'aria-hidden': 'true', text: attIcon(a.type) }),
      el('span', { class: 'att-nm', text: a.name }),
      el('span', { class: 'att-sz', text: fmtBytes(a.size) }),
      el('button', {
        class: 'att-x', 'aria-label': `Remove ${a.name}`, title: 'Remove',
        onclick: (e) => { e.stopPropagation(); if (a.thumb) URL.revokeObjectURL(a.thumb); list.splice(i, 1); renderFiles(); updateComposer(); },
      }, '×'))));
  }

  // A sent message shows its attached files (ChatRules.sentParts) as chips that open the file's folder.
  // A long prompt (a pasted log or transcript) folds to its first lines; its toggle opens and shuts it.
  // id: where the open state is remembered across redraws (none for a prompt still waiting to send).
  const USER_FOLD_LINES = 8;
  const USER_FOLD_CHARS = 800;
  function userText(body, id) {
    const n = el('div', { class: 'user-text', text: body });
    if (body.split('\n').length <= USER_FOLD_LINES && body.length <= USER_FOLD_CHARS) return n;
    const btn = el('button', { class: 'user-fold', type: 'button' });
    const wrap = el('div', { class: 'user-long' }, n, btn);
    const set = (open) => {
      toggle(wrap, 'shut', !open);
      setText(btn, open ? 'Show less' : 'Show more');
      btn.setAttribute('aria-expanded', String(open));
    };
    set(id ? isOpen(id, S.chatExpand) : S.chatExpand);
    btn.addEventListener('click', () => {
      const open = wrap.classList.contains('shut');
      set(open);
      if (id) S.activity.open.set(id, open);
    });
    wrap._setOpen = set;
    return wrap;
  }
  function userBubble(text, id) {
    const { body, files } = ChatRules.sentParts(text);
    if (!files.length) return el('div', { class: 'msg user' }, userText(text, id));
    return el('div', { class: 'msg user' },
      // An image chip opens the image at full size; any other file shows in its folder.
      el('div', { class: 'att-row' }, files.map((f) => el('button', {
        class: `att sent${/^image\//.test(f.type) ? ' viewable' : ''}`,
        title: /^image\//.test(f.type) ? `${f.path}\nClick to view` : `${f.path}\nClick to show it in its folder`,
        onclick: () => (/^image\//.test(f.type) ? viewSentImage(f) : window.stage.attach.open(f.path).then((r) => { if (!r.ok) showBanner(r.error); })),
      }, el('span', { class: 'att-ic', 'aria-hidden': 'true', text: attIcon(f.type) }), el('span', { class: 'att-nm', text: f.name }),
      f.size ? el('span', { class: 'att-sz', text: f.size }) : null))),
      body ? userText(body, id) : null);
  }

  function onSendButton() {
    const c = liveChat(chatTarget());
    // Attached files alone are a draft too, as in updateComposer: the button shows Send then.
    const empty = !C.ui.ta.value.trim() && !(C.files.get(C.ui.key) || []).length;
    if (c && c.busy && empty) stopChat(); else sendPrompt();
  }

  function ensureRuntime() {
    if (!engineOn('claude') || Date.now() - C.runtimeAt < 60000) { renderRuntime(); return; }
    C.runtimeAt = Date.now();
    window.stage.chat.runtime().then((r) => { C.runtime = r; renderRuntime(); });
  }

  function renderRuntime() {
    const u = C.ui;
    const r = C.runtime;
    if (!u) return;
    if (u.runtime.hidden !== !engineOn('claude')) u.runtime.hidden = !engineOn('claude');
    if (!r) return;
    setText(u.runtime, r.ok ? `Claude ${r.version || ''} · ${r.from}` : r.error);
    u.runtime.title = r.ok ? r.path : '';
    toggle(u.runtime, 'err', !r.ok);
    const cli = EN.status && EN.status.claude;
    if (cli && cli.available && engineOn('claude')) {
      u.runtime.append(' ', el('button', { class: 'link upd', title: `Update to ${cli.latest}`, onclick: () => openUpdates() }, `⬆ ${cli.latest}`));
    }
  }

  // ───── Updates: this app, Claude Code, Codex and VS Code ────────────────────────────────────────────────────
  // selfupdate.rs downloads this app's next release. engines.rs updates the Claude Code and Codex CLIs (by
  // itself when Settings allow it). vscode.rs asks VS Code's update service about VS Code itself, downloads and
  // installs a new one beside the running copy and restarts VS Code only when asked. Each lights the dot in the
  // activity bar and has a card in the Updates pop-up, with a bar while it runs.
  const V = { status: null, card: null };
  const AU = { status: null, card: null }; // this app itself (selfupdate.rs)
  const KIND_LABEL = { user: 'user setup', system: 'system setup', archive: 'zip' };

  function renderUpdateBadge() {
    const v = V.status || {};
    const a = AU.status || {};
    const b = $('#btnUpdate');
    const lines = [
      a.ready ? `Dev Tool ${a.ready} downloaded · restart to install` : null,
      ...ENGINES.map(engineBadgeLine),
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

  function vsInfoText(s) {
    if (!s || !s.found) return 'Not installed (optional)';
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
    renderOpenVs();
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
    UI.banner(`VS Code updated to ${to}.`, { key: 'update', severity: 'info', clearAfter: 8000 });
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
    if (s && s.ready && s.ready !== wasReady) showBanner(`Dev Tool ${s.ready} is ready. Open Updates (the dot in the activity bar) to restart, or it installs when you quit.`, { key: 'update', severity: 'info' });
  }

  // The Dev Tool card of the Updates pop-up.
  function renderAppCard(card, s) {
    const kids = [el('h4', { text: 'Dev Tool' })];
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
    if (s && !s.found && s.phase && s.phase !== 'idle') {
      kids.push(el('p', { class: 'upd-q', text: `${s.phase === 'downloading' ? 'Downloading' : 'Installing'} VS Code…` }),
        el('div', { class: 'ubar' }, el('div', { class: 'track' }, el('i', { style: `width:${s.pct || 0}%` }))));
    } else if (!s || !s.found) {
      kids.push(el('p', { class: 'upd-q', text: 'VS Code not installed (optional).' }),
        el('div', { class: 'upd-acts' }, act('Install VS Code', () => window.stage.vscode.install())));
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

  // A Claude Code or Codex line for the Updates button's tooltip, or null.
  function engineBadgeLine(k) {
    const e = EN.status && EN.status[k];
    if (!e || !engineOn(k) || !e.installed) return null;
    if (e.busy) return `${ENGINE_LABEL[k]} updating…`;
    if (k === 'codex' && !e.supported) return `Codex ${e.version || '?'} is not supported · update to ${e.minVersion} or newer`;
    return e.available && e.canUpdate ? `${ENGINE_LABEL[k]} ${e.latest} available · installed ${e.version}` : null;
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
    // Claude Code and Codex: their update with a bar and the live output. Sign-in and switches stay in Get started.
    const engines = ENGINES.filter(engineOn).map((k) => {
      EN.done[k] = null; // a finished update's result shows until the pop-up closes
      EN.upd[k] = el('section', { class: 'upd-card' });
      renderEngineUpd(EN.upd[k], k);
      return EN.upd[k];
    });
    const sheet = el('div', { class: 'sheet pop upd', role: 'dialog', 'aria-label': 'Updates' },
      el('header', {}, el('b', { text: 'Updates' }), el('span', { class: 'grow' }), el('button', { class: 'btn sm', onclick: closePopup }, 'Close')),
      el('div', { class: 'pop-body upd-cards' }, AU.card, ...engines, V.card));
    const ov = el('div', { class: 'overlay popup', onclick: (e) => { if (e.target === ov) closePopup(); } }, sheet);
    document.body.append(ov);
    const first = sheet.querySelector('.btn.primary:not([disabled])');
    if (first) first.focus();
  }

  // ─────────────────────────────────────────────────────────

  // ───── What's new: Claude Code and Codex release notes after an update ────────────────────────────────────────────────────
  // engines.rs leaves one news entry per engine when its CLI version goes up (whoever updated it); the
  // first main window to claim an unshown one (engines:newsShown) pops it up, once. Settings → What's new
  // reopens the last one any time.
  // Notes come from engines:notes (the official changelogs, read in the main process).
  const WN = { queue: [], open: null, claimed: new Set() };

  function onEngineNews(news) {
    if (K.solo) return;
    for (const k of WhatsNew.pending(news, engineOn)) if (WN.open !== k && !WN.queue.includes(k)) WN.queue.push(k);
    whatsNewNext();
  }

  // One at a time, and never over another pop-up or page: waits until the screen is free. An entry is
  // claimed once (engines:newsShown answers true in one window only), then waits here until it can show.
  function whatsNewNext() {
    if (WN.open || !WN.queue.length) return;
    if (document.querySelector('.overlay')) { setTimeout(whatsNewNext, 3000); return; }
    const k = WN.queue[0];
    const claim = WN.claimed.has(k) ? Promise.resolve(true) : window.stage.engines.newsShown({ engine: k }).catch(() => false);
    claim.then((mine) => {
      if (mine !== true) { WN.queue = WN.queue.filter((x) => x !== k); whatsNewNext(); return; }
      WN.claimed.add(k);
      if (WN.open || document.querySelector('.overlay')) { setTimeout(whatsNewNext, 3000); return; }
      WN.queue = WN.queue.filter((x) => x !== k);
      openWhatsNew(k);
    });
  }

  function openWhatsNew(k) {
    closePopup();
    WN.open = k;
    const head = el('b', { text: WhatsNew.title(k) });
    const body = el('div', { class: 'pop-body wn-body' }, UI.skeleton('activity', 4));
    const foot = el('div', { class: 'wn-foot' });
    const close = () => { closePopup(); };
    const sheet = el('div', { class: 'sheet pop wn', role: 'dialog', 'aria-label': "What's new" },
      el('header', {}, head, el('span', { class: 'grow' }), el('button', { class: 'btn sm', onclick: close }, 'Close')),
      body, foot);
    const ov = el('div', { class: 'overlay popup', onclick: (e) => { if (e.target === ov) close(); } }, sheet);
    ov._cancel = close;
    // The overlay is removed by closePopup, Escape or a click outside: the next queued engine follows.
    new MutationObserver((_, mo) => {
      if (ov.isConnected) return;
      mo.disconnect();
      if (WN.open === k) WN.open = null;
      setTimeout(whatsNewNext, 300);
    }).observe(document.body, { childList: true });
    document.body.append(ov);
    window.stage.engines.notes({ engine: k }).catch((err) => ({ ok: false, error: err.message, versions: [] })).then((r) => {
      if (!ov.isConnected) return;
      setText(head, WhatsNew.title(k, r.from, r.to));
      const parts = (r.versions || []).map((v) => el('section', { class: 'wn-ver' },
        el('h4', { text: v.version }),
        el('div', { class: 'md-body', html: Markdown.render(WhatsNew.grouped(v.markdown)) })));
      const note = WhatsNew.footNote(r);
      body.replaceChildren(...parts, ...(note ? [el('div', { class: r.ok ? 'pop-note' : 'pop-err', text: note })] : []));
      const url = r.url;
      foot.replaceChildren(url ? el('button', { class: 'btn primary', onclick: () => window.open(url) }, 'View full changelog') : '');
    });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Engines: Get started, Claude and Codex command lines ────────────────────────────────────────────────────
  // engines.rs finds each CLI, its version and sign-in, and installs or updates it. Sign-in runs the CLI's
  // own login in a terminal tab; while a card waits on it the status is re-read every 3 s.
  const ENGINES = ['claude', 'codex'];
  const ENGINE_LABEL = { claude: 'Claude Code', codex: 'Codex' };
  // run: an install or update in progress ({ text: its output so far, from: the version before }), which
  // outlives the pop-up, so reopening it (or a reload, from the status's log) shows the same running view.
  // done: its result, shown until the Updates pop-up closes. upd: the Updates pop-up's cards.
  const EN = { status: null, gs: null, poll: null, run: { claude: null, codex: null }, done: { claude: null, codex: null }, upd: { claude: null, codex: null } };

  // An engine switched off (Settings, or its card's switch) is { enabled: false }: never ready, so the pill,
  // the Main engine, the meter and new chats leave it out. Old sessions still route by their source.
  const engineReady = (e, k) => ChatRules.engineReady(e, k);
  function engineOn(k) { return !(EN.status && EN.status[k] && EN.status[k].enabled === false); }
  const otherEngine = (k) => (k === 'claude' ? 'codex' : 'claude');
  // The last engine that is on cannot be switched off.
  function engineLocked(k) { return engineOn(k) && !engineOn(otherEngine(k)); }

  // Switches an engine on or off (saved by the app). Switching off the Main engine moves Main to the other.
  async function setEngineOn(k, on) {
    const r = await window.stage.engines.setEnabled({ engine: k, on }).catch((err) => ({ ok: false, error: err.message }));
    if (r && r.ok && !on) {
      if (store.get('mainEngine', 'claude') === k) store.set('mainEngine', otherEngine(k));
      if (C.newEngine === k) C.newEngine = null;
    }
    if (r && r.status) onEnginesChanged(r.status);
    else renderEngines();
    if (!r || !r.ok) showBanner(r && r.error ? r.error : 'The engine switch could not be saved.');
  }
  function engineSwitch(k) {
    const input = el('input', { type: 'checkbox', disabled: engineLocked(k) });
    input.checked = engineOn(k);
    input.onchange = () => setEngineOn(k, input.checked);
    return el('label', { class: 'eng-switch', title: engineLocked(k) ? 'One engine must stay on' : '' }, input, engineOn(k) ? 'On' : 'Off');
  }
  function engineReadiness() {
    const s = EN.status;
    return s ? { claude: engineReady(s.claude, 'claude'), codex: engineReady(s.codex, 'codex') } : null;
  }
  // The Main engine as it takes effect: the saved choice, or the other engine when only that one is ready.
  function mainEngine() { return ChatRules.engineFor(null, null, store.get('mainEngine', 'claude'), engineReadiness()); }

  function engineInfoText(e, k) {
    if (!e) return 'Checking…';
    if (e.enabled === false) return 'Off';
    if (e.busy) return 'Installing…';
    if (!e.installed) return 'Not installed';
    if (k === 'codex' && !e.supported) return `Codex ${e.version || '?'} is not supported. Update to ${e.minVersion} or newer.`;
    if (!e.signedIn) return `${e.version || ''} · not signed in`.trim();
    if (e.available) return `${e.latest} available · installed ${e.version}`;
    return `Ready · ${e.version || ''}`.trim();
  }

  // One engine's card, in Get started ('start').
  function renderEngineCard(card, k, where) {
    const e = EN.status && EN.status[k];
    const kids = [el('div', { class: 'eng-head' }, el('h4', { text: ENGINE_LABEL[k] }), e ? engineSwitch(k) : null)];
    const btn = (label, fn, primary = true) => el('button', { class: `btn${primary ? ' primary' : ''}`, onclick: () => fn() }, label);
    toggle(card, 'off', !!(e && e.enabled === false));
    card.title = '';
    if (e && e.enabled === false) {
      card.replaceChildren(...kids);
      return;
    }
    if (!e) {
      kids.push(el('p', { class: 'upd-q', text: 'Checking…' }));
    } else if (e.busy) {
      kids.push(el('p', { class: 'upd-q', text: `Installing ${ENGINE_LABEL[k]}…` }), el('div', { class: 'ubar' }, el('div', { class: 'track' }, el('i', { class: 'indet' }))));
      kids.push(engineLog(k));
    } else if (!e.installed) {
      kids.push(el('p', { class: 'upd-q', text: 'Not installed.' }), el('div', { class: 'upd-acts' }, btn('Install', () => engineInstall(k, false))));
    } else if (k === 'codex' && !e.supported) {
      kids.push(el('p', { class: 'upd-q', text: engineInfoText(e, k) }), el('div', { class: 'upd-acts' }, btn('Update Codex', () => engineInstall(k, true))));
    } else if (!e.signedIn) {
      kids.push(el('p', { class: 'upd-q', text: `${ENGINE_LABEL[k]} ${e.version || ''} is installed. Sign in to use it.`.replace(/\s+/g, ' ') }),
        el('div', { class: 'upd-acts' }, btn('Sign in', () => engineLogin(k))));
    } else if (e.available && e.canUpdate) {
      kids.push(el('p', { class: 'upd-q', text: `Update ${ENGINE_LABEL[k]} from ${e.version} to ${e.latest}?` }),
        el('div', { class: 'upd-acts' }, btn('Update', () => engineInstall(k, true))));
    } else {
      kids.push(el('p', { class: 'upd-q', text: where === 'start' ? `✓ Ready · ${e.version || ''}`.trim() : `${ENGINE_LABEL[k]} ${e.version || ''} is up to date.`.replace(/\s+/g, ' ') }));
    }
    // Every signed-in state (unsupported, update available, up to date) names the account and can sign out.
    if (e && e.installed && e.signedIn && !e.busy) {
      const a = e.account;
      kids.push(a && a.email
        ? el('p', { class: 'eng-acct' }, 'Signed in as ', el('b', { text: a.email }), a.plan ? ` · ${a.plan}` : '')
        : el('p', { class: 'eng-acct', text: a && a.plan ? `Signed in · ${a.plan}` : 'Signed in' }),
      el('div', { class: 'upd-acts' }, btn('Sign out', () => engineLogout(k), false)));
    }
    if (e && e.error && !e.busy) kids.push(el('div', { class: 'pop-err', text: e.error }));
    if (e && e.installed && e.path) card.title = e.path;
    card.replaceChildren(...kids);
  }

  // An install's output: what it printed so far, then each new line (onEnginesProgress) while it runs.
  function engineLog(k, text) {
    const live = text == null;
    const log = el('pre', { class: 'upd-log eng-log', ...(live ? { 'data-eng': k } : {}) });
    log.textContent = live ? (EN.run[k] ? EN.run[k].text : '') : text;
    requestAnimationFrame(() => { log.scrollTop = log.scrollHeight; });
    return log;
  }

  // One engine's card in the Updates pop-up: the update question, or the update running (sliding bar and
  // live output), or its result (full bar, red on failure).
  function renderEngineUpd(card, k) {
    const e = EN.status && EN.status[k];
    const name = ENGINE_LABEL[k];
    const run = EN.run[k];
    const done = EN.done[k];
    const q = (text) => el('p', { class: 'upd-q', text });
    const bar = (pct, failed) => el('div', { class: `ubar${failed ? ' fail' : ''}` },
      el('div', { class: 'track' }, el('i', pct == null ? { class: 'indet' } : { style: `width:${pct}%` })));
    const btn = (label, fn, primary = true) => el('button', { class: `btn${primary ? ' primary' : ''}`, onclick: () => fn() }, label);
    const kids = [el('h4', { text: name })];
    if (!e) {
      kids.push(q('Checking…'));
    } else if (run || e.busy) {
      const to = e.latest && e.latest !== e.version ? ` to ${e.latest}` : '';
      kids.push(q(e.installed ? `Updating ${name}${to}…` : `Installing ${name}…`), bar(null), engineLog(k),
        el('div', { class: 'upd-acts' }, el('button', { class: 'btn primary', disabled: true }, el('span', { class: 'spin' }), ' Updating…')));
    } else if (done) {
      kids.push(done.ok
        ? el('div', { class: 'upd-ok', text: done.from && done.to && done.from !== done.to ? `✓ Updated to ${done.to} (was ${done.from})` : `✓ ${name} ${done.to || ''} is up to date`.replace(/\s+/g, ' ') })
        : el('div', { class: 'pop-err', text: done.error || 'The update failed.' }),
      bar(100, !done.ok), done.text ? engineLog(k, done.text) : null,
      el('div', { class: 'upd-acts' }, done.ok ? null : btn('Try again', () => engineUpdate(k)), btn('Close', closePopup, false)));
    } else if (!e.installed) {
      kids.push(q(`${name} is not installed.`), el('div', { class: 'upd-acts' }, btn('Get started', () => openGetStarted(), false)));
    } else if (k === 'codex' && !e.supported) {
      kids.push(q(engineInfoText(e, k)), el('div', { class: 'upd-acts' }, btn('Update', () => engineUpdate(k)), btn('Later', closePopup, false)));
    } else if (e.available && e.canUpdate) {
      kids.push(q(`Update ${name} from ${e.version} to ${e.latest}?`), el('div', { class: 'upd-acts' }, btn('Update', () => engineUpdate(k)), btn('Later', closePopup, false)));
    } else {
      kids.push(q(`${name} ${e.version || ''} is up to date.`.replace(/\s+/g, ' ')));
      if (e.error) kids.push(el('div', { class: 'pop-err', text: `Couldn't update: ${e.error}` }));
    }
    card.replaceChildren(...kids.filter(Boolean));
  }

  // The Updates card's Update / Try again. The running view shows at once; the status's busy flag keeps it.
  // A refusal (another install running, a chat in a turn) never runs, so its error is the result.
  async function engineUpdate(k) {
    const e = EN.status && EN.status[k];
    const from = e && e.installed ? e.version : null;
    EN.done[k] = null;
    if (!EN.run[k]) EN.run[k] = { text: '', from };
    renderEngines();
    const r = await engineInstall(k, true);
    if (r && !r.ok) {
      const text = (EN.done[k] && EN.done[k].text) || (EN.run[k] && EN.run[k].text) || '';
      EN.run[k] = null;
      EN.done[k] = { ok: false, error: r.error || 'The update failed.', from, to: from, text };
      renderEngines();
    }
  }

  // Settings rows. "Check for Claude update" is the Claude CLI chats run (never the VS Code extension's copy).
  // "Check for Codex update" is the Codex CLI (manual updates only).
  function cliUpdateText(e, k) {
    if (!e) return '';
    if (e.busy) return 'Updating…';
    if (!e.installed) return 'Not installed';
    if (k === 'codex' && !e.supported) return `${e.version || '?'} is not supported · update to ${e.minVersion} or newer`;
    if (e.available) return `${e.latest} available · installed ${e.version}`;
    if (e.error) return `Couldn't update: ${e.error}`;
    return e.version ? `Up to date · ${e.version}` : 'Installed';
  }
  function renderClaudeUpdateInfo() {
    const info = $('#updateInfo');
    if (!info) return;
    setText(info, cliUpdateText(EN.status && EN.status.claude, 'claude'));
  }
  // "Claude and Codex": sign-in state and the Main engine (versions live in the update rows).
  function engineSummary() {
    const s = EN.status;
    if (!s) return '';
    const short = { claude: 'Claude', codex: 'Codex' };
    const one = (k) => {
      const e = s[k];
      if (e && e.enabled === false) return null;
      if (!e || !e.installed) return `${short[k]} not installed`;
      if (!e.signedIn) return `${short[k]} not signed in`;
      if (k === 'codex' && !e.supported) return 'Codex needs an update';
      return e.account && e.account.email ? `${short[k]} ${e.account.email}` : `${short[k]} signed in`;
    };
    const ready = ENGINES.some((k) => engineReady(s[k], k));
    const both = ENGINES.every(engineOn);
    return [...ENGINES.map(one), ready && both ? `Main: ${short[mainEngine()]}` : null].filter(Boolean).join(' · ');
  }

  function renderEngines() {
    renderUpdateBadge();
    const sum = $('#engineInfo');
    if (sum) { setText(sum, engineSummary()); sum.title = sum.textContent; } // full emails when the row clips
    renderClaudeUpdateInfo();
    const cx = $('#codexUpdateInfo');
    if (cx) setText(cx, cliUpdateText(EN.status && EN.status.codex, 'codex'));
    renderEngineSwitches();
    for (const k of ENGINES) {
      if (EN.gs && EN.gs.cards[k].isConnected) renderEngineCard(EN.gs.cards[k], k, 'start');
      if (EN.upd[k] && EN.upd[k].isConnected) renderEngineUpd(EN.upd[k], k);
    }
    if (EN.gs && EN.gs.main.isConnected) renderMainPick(EN.gs.main);
  }

  // Settings: the two engine switches, the update row of each engine that is on, and the peer row (it needs both).
  function renderEngineSwitches() {
    const known = !!EN.status;
    for (const k of ENGINES) {
      const box = $(`#chkEngine-${k}`);
      if (box) {
        box.checked = engineOn(k);
        box.disabled = !known || engineLocked(k);
        box.closest('label').title = engineLocked(k) ? 'One engine must stay on' : '';
        box.onchange = () => setEngineOn(k, box.checked);
      }
    }
    const rows = { claude: $('#btnCheckUpdate'), codex: $('#btnCheckCodex') };
    for (const k of ENGINES) {
      const auto = $(`#chkAuto-${k}`);
      for (const r of [rows[k], $(`#btnNews-${k}`), auto && auto.closest('label')]) if (r && r.hidden !== !engineOn(k)) r.hidden = !engineOn(k);
    }
    const peer = $('#chkPeer');
    if (peer) {
      const both = ENGINES.every(engineOn);
      peer.disabled = !both;
      peer.closest('label').title = both ? '' : 'Needs both Claude Code and Codex switched on';
    }
  }

  function onEnginesChanged(s) {
    // busy starts an install's running view (a reloaded page takes its output so far from the log); its end
    // becomes the result: no error is a success.
    for (const k of ENGINES) {
      const e = s && s[k];
      if (!e) continue;
      if (e.busy) {
        if (!EN.run[k]) EN.run[k] = { text: e.log || '', from: e.installed ? e.version : null };
        EN.done[k] = null;
      } else if (EN.run[k]) {
        EN.done[k] = { ok: !e.error, error: e.error, from: EN.run[k].from, to: e.version, text: EN.run[k].text };
        EN.run[k] = null;
      }
    }
    EN.status = s;
    renderRuntime(); // its ⬆ link follows the CLI's update state
    // Lists read while Claude was off or not ready came back empty: the next use loads them again.
    for (const v of C.lists.values()) if (!v.loading && !v.commands.length) v.at = 0;
    renderEngines();
    updateComposer(); // the engine a new chat uses can change with readiness
    onUsageEngines(s); // an engine's meter rows show only while it is signed in
  }

  function onEnginesProgress({ engine, text }) {
    if (!EN.run[engine]) {
      const e = EN.status && EN.status[engine];
      EN.run[engine] = { text: '', from: e && e.installed ? e.version : null };
    }
    const line = String(text) + '\n';
    EN.run[engine].text = (EN.run[engine].text + line).slice(-4000);
    for (const log of document.querySelectorAll(`pre.eng-log[data-eng="${engine}"]`)) {
      log.append(line);
      log.scrollTop = log.scrollHeight;
    }
  }

  async function engineInstall(k, update) {
    const r = await (update ? window.stage.engines.update({ engine: k }) : window.stage.engines.install({ engine: k })).catch((err) => ({ ok: false, error: err.message }));
    if (r && r.status) onEnginesChanged(r.status);
    if (r && r.ok) {
      C.runtimeAt = 0;
      ensureRuntime();
      if (!(r.status && r.status[k] && r.status[k].signedIn)) engineLogin(k);
    }
    return r;
  }

  // The CLI's own login in a terminal tab; the cards follow it by re-reading the status.
  async function engineLogin(k) {
    const r = await window.stage.engines.login({ engine: k });
    if (!r || !r.ok) { showBanner(r && r.error ? r.error : 'Sign-in could not start.'); return; }
    closePopup();
    await cliOpen(r.command, null);
    enginePollUntilSignedIn(k);
  }

  // The CLI's own logout, after a confirm. The app closes this engine's open chats when it succeeds.
  async function engineLogout(k) {
    const e = EN.status && EN.status[k];
    const name = ENGINE_LABEL[k];
    const who = e && e.account && e.account.email ? ` ${e.account.email}` : '';
    const answer = await UI.confirm({
      title: `Sign out of ${name}?`,
      text: `Sign out${who}? Open ${name} chats here stop, and every ${name} session on this PC (VS Code and terminals) is signed out.`,
      buttons: [{ label: 'Cancel', value: null }, { label: 'Sign out', value: 'out', cls: 'danger' }],
    });
    if (answer !== 'out') return;
    const r = await window.stage.engines.logout({ engine: k }).catch((err) => ({ ok: false, error: err.message }));
    if (r && r.status) onEnginesChanged(r.status);
    C.runtimeAt = 0;
    ensureRuntime();
    if (!r || !r.ok) showBanner(r && r.error ? r.error : 'Sign out failed.');
    else UI.banner(`${name} is signed out.`, { key: 'engines', severity: 'info', clearAfter: 6000 });
  }

  function enginePollUntilSignedIn(k) {
    clearInterval(EN.poll);
    const until = Date.now() + 10 * 60 * 1000;
    EN.poll = setInterval(async () => {
      const s = await window.stage.engines.status().catch(() => null);
      if (s) onEnginesChanged(s);
      if ((s && s[k] && s[k].signedIn) || Date.now() > until) {
        clearInterval(EN.poll);
        EN.poll = null;
        if (s && s[k] && s[k].signedIn) {
          C.runtimeAt = 0;
          ensureRuntime();
          UI.banner(`${ENGINE_LABEL[k]} is signed in.`, { key: 'engines', severity: 'info', clearAfter: 6000 });
        }
      }
    }, 3000);
  }

  // Main engine: the one new chats use. Only a ready engine can be picked.
  function renderMainPick(box) {
    const s = EN.status || {};
    const cur = mainEngine();
    box.hidden = !ENGINES.every(engineOn);
    box.replaceChildren(el('span', { class: 'muted small', text: 'Main engine' }), ...ENGINES.filter(engineOn).map((k) => {
      const ready = engineReady(s[k], k);
      const input = el('input', { type: 'radio', name: 'mainEngine', value: k, disabled: !ready });
      input.checked = cur === k;
      input.onchange = () => { store.set('mainEngine', k); renderEngines(); };
      return el('label', { class: 'radio' }, input, ` ${ENGINE_LABEL[k]}`);
    }));
  }

  function openGetStarted() {
    closePopup();
    const cards = { claude: el('section', { class: 'upd-card' }), codex: el('section', { class: 'upd-card' }) };
    const main = el('div', { class: 'upd-acts main-engine' });
    EN.gs = { cards, main };
    renderEngines();
    const done = el('button', { class: 'btn', onclick: () => { store.set('onboarded', true); closePopup(); } }, 'Done');
    const sheet = el('div', { class: 'sheet pop upd', role: 'dialog', 'aria-label': 'Get started' },
      el('header', {}, el('b', { text: 'Get started' }), el('span', { class: 'grow' }), done),
      el('div', { class: 'pop-body upd-cards' }, cards.claude, cards.codex, main));
    const ov = el('div', { class: 'overlay popup' }, sheet);
    document.body.append(ov);
    window.stage.engines.status({ force: true }).then(onEnginesChanged).catch(() => {});
  }

  // First run, or no engine ready: Get started opens by itself (never in a single-session window).
  function maybeGetStarted() {
    const s = EN.status;
    if (!s || A.solo || document.querySelector('.overlay.popup')) return;
    if (!ENGINES.some((k) => engineReady(s[k], k))) openGetStarted();
  }
  // ─────────────────────────────────────────────────────────

  const LISTS_FAILED = 'Could not load models and commands';
  function ensureLists(cwd) {
    const k = normPath(cwd);
    const have = C.lists.get(k);
    // A failed answer, or one with no commands (Claude off or not ready yet), is asked again after 30 s.
    const retry = have && !have.loading && (have.error || !have.commands.length) && Date.now() - have.at > 30000;
    if (have && !retry) return;
    C.lists.set(k, { loading: true, models: [], commands: [], at: Date.now() });
    window.stage.chat.lists(cwd).then((r) => {
      C.lists.set(k, { models: r.models || [], commands: r.commands || [], defaults: r.defaults || {}, error: r.ok ? null : r.error, at: Date.now() });
      if (!r.ok) setStatus(`${LISTS_FAILED}: ${r.error}`, true);
      else if (C.ui && C.ui.flash.textContent.startsWith(LISTS_FAILED)) C.ui.flash.hidden = true; // an earlier try's error
      const t = listsTarget();
      if (t && normPath(t.cwd) === k) fillPickers(t);
      // A `/word` typed while the list was loading: show the menu now.
      if (C.ui && document.activeElement === C.ui.ta) updateSlash();
    }).catch((err) => {
      C.lists.set(k, { models: [], commands: [], defaults: {}, error: String((err && err.message) || err), at: Date.now() });
    });
  }

  const listsFor = (t) => (t && C.lists.get(normPath(t.cwd))) || { models: [], commands: [] };
  // A chat's or a folder's command list changed (new skill, plugin, MCP prompt, Claude update): claude.rs.
  function onCommandsEvent(ev) {
    const cwd = ev.cwd || (C.chats.get(ev.chatId) || {}).cwd;
    if (!cwd || !Array.isArray(ev.commands)) return;
    const k = normPath(cwd);
    const have = C.lists.get(k) || { models: [], defaults: {} };
    C.lists.set(k, { ...have, loading: false, commands: ev.commands, error: null, at: Date.now() });
    // Also when a `/word` found nothing in the old list: the menu opens now.
    if (C.slash || (C.ui && document.activeElement === C.ui.ta)) updateSlash();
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
    // Newer CLIs name alias rows without a version ('Opus'); take it from the resolved id.
    if (row && name && !/\d/.test(name) && row.resolvedModel) {
      const v = prettyModel(row.resolvedModel);
      if (/\d/.test(v)) name = v;
    }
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
    const mode = (c && c.mode) || pendingModeFor(chatTarget()) || newChatMode();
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
    const modelChanged = c.model !== o.model;
    c.model = o.model;
    c.mode = o.mode;
    const p = window.stage.chat.options({ chatId: c.chatId, ...o });
    // A new model has its own window and auto-compact size: the context ring reads it again.
    if (modelChanged && c.ctx && p && p.then) p.then(() => refreshCtx(c), () => {});
  }

  // This app's own Claude chat, working: a prompt sent now is steered (Enter, Send) or held (Shift+Enter).
  function steerable(t) {
    const c = t && liveChat(t);
    return !!(c && c.busy) && !C.edits.has(t.key) && composeMode(t) !== 'vscode' && chatEngine(t) !== 'codex';
  }

  async function sendPrompt(opts) {
    const steer = !(opts && opts.queue);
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
    // A first message makes the chat's own tab at once, before the engine has even started.
    if (!t.sessionId && !t.start) { startChat(t, text, files); return; }
    if (C.edits.has(t.key)) { sendEdit(t, text, files); return; }
    const c = liveChat(t);
    if (t.start && !c) { setStatus(`${startHint(t.start)} Your draft is kept.`, true); return; }
    // Claude busy in this app's own chat: held in the queue panel until the turn ends. Codex keeps steering mid-turn.
    // Enter and Send steer it straight on, through the queue's own Steer path; Shift+Enter leaves it held.
    // A /command always waits its turn.
    if (c && c.busy && mode !== 'vscode' && chatEngine(t) !== 'codex') {
      const it = holdPrompt(t, c, text, files);
      if (steer && !text.startsWith('/')) steerHeld(it.id);
      return;
    }
    u.sending = true;
    updateComposer();
    let r;
    let wasBusy = false;
    const before = seenItems(t.sessionId);
    if (mode === 'vscode') {
      setStatus('Opening VS Code…');
      // VS Code's input only takes text, so attachments travel as their paths.
      const paths = files.length ? `\n\nAttached files:\n${files.map((a) => `- ${a.path}`).join('\n')}` : '';
      r = await window.stage.openVsSession({ project: t.s.project, sessionId: t.sessionId, prompt: `${text || 'See the attached files.'}${paths}` });
      if (r && r.ok) r.handedOff = true;
    } else {
      const eng = chatEngine(t);
      wasBusy = !!(c && c.busy);
      setStatus(c ? '' : eng === 'codex' ? 'Starting Codex…' : 'Starting Claude…');
      const attachments = files.map(({ path, name: n, type, size }) => ({ path, name: n, type, size }));
      const req = { chatId: c && c.chatId, sessionId: t.sessionId, cwd: t.cwd, prompt: text, attachments, ...chatOpts() };
      r = eng === 'codex' ? await window.stage.codex.send({ ...req, model: null }) : await window.stage.chat.send(req);
      if (r && r.ok) r.engine = eng;
    }
    u.sending = false;
    if (!r || !r.ok) { setStatus((r && r.error) || 'Could not send.', true); updateComposer(); return; }
    if (u.key === t.key) { u.ta.value = ''; autosize(); }
    C.drafts.delete(t.key);
    dropFiles(t.key);
    renderFiles();
    if (r.handedOff) {
      setStatus('Sent to VS Code — if it is still in the input box there, press Enter.');
      updateComposer();
      return;
    }
    // Shown at once, as the transcript takes a while to have it: marked Waiting when sent into a running
    // turn. A slash command is left out: the transcript shows it as a command, never as these words.
    const shown = shownText(text || 'See the attached files.', files);
    if (!text.startsWith('/')) addPending(pendKey(r.chatId, t.sessionId), shown, !wasBusy, null, before);
    else if (t.start) { t.start.shown.push(shown); paintStart(t.start); }
    if (!C.chats.has(r.chatId)) C.chats.set(r.chatId, { chatId: r.chatId, sessionId: t.sessionId, busy: true, engine: r.engine || 'claude', ...chatOpts() });
    if (r.runtime) { C.runtime = { ok: true, ...r.runtime }; renderRuntime(); }
    S.activity.stick = true;
    updateComposer();
  }

  // Shown at once: the transcript, and so the real message, takes a few seconds to appear.
  const shownText = (text, files) => (files.length ? `${text}\n\nAttached files:\n${files.map((a) => `- ${a.path}`).join('\n')}` : text);

  // A new chat's first message: its own tab (start:<id>) opens now, in the New session tab's slot, and
  // + is free for the next New session while the engine starts. The tab turns into the session once the
  // watcher lists it (adoptStarted). If the send fails the tab goes and the draft returns to the folder's
  // New session screen.
  async function startChat(t, text, files) {
    const u = C.ui;
    const eng = chatEngine(t);
    const opts = chatOpts(); // read before select() repaints the pickers for the new tab
    const id = `p${++C.startSeq}`;
    const key = startKey(id);
    const e = { id, chatId: null, cwd: t.cwd, engine: eng, label: (text || 'See the attached files.').split('\n')[0], shown: [shownText(text, files)], sessionId: null, sending: true, ended: false, view: null };
    C.starting.set(id, e);
    C.files.delete(t.key); // held here until sent: the thumbs are freed then, or handed back on failure
    C.drafts.delete(t.key);
    if (u.key === t.key) { u.ta.value = ''; autosize(); }
    ensureSdkSource();
    C.newFor = null;
    C.pendingMode = null;
    select(key);
    const attachments = files.map(({ path, name: n, type, size }) => ({ path, name: n, type, size }));
    const req = { chatId: null, sessionId: null, cwd: t.cwd, prompt: text, attachments, ...opts };
    let r;
    try {
      r = eng === 'codex' ? await window.stage.codex.send({ ...req, model: null }) : await window.stage.chat.send(req);
    } catch (err) {
      r = { ok: false, error: err && err.message };
    }
    e.sending = false;
    if (!r || !r.ok) {
      const had = C.starting.delete(id);
      const i = S.ui ? S.ui.tabs.indexOf(key) : -1;
      if (i >= 0) { S.ui.tabs.splice(i, 1); saveShell(); }
      // Back to the folder's New session screen, unless the user already typed something new there.
      if (!(C.drafts.get(t.key) || '').trim() && !(C.files.get(t.key) || []).length) {
        C.drafts.set(t.key, text);
        if (files.length) C.files.set(t.key, files);
      } else for (const a of files) if (a.thumb) URL.revokeObjectURL(a.thumb);
      if (had && S.selected === key) startNewIn(t.cwd); else { renderShell(); renderPanel(); }
      setStatus((r && r.error) || 'Could not send.', true);
      return;
    }
    for (const a of files) if (a.thumb) URL.revokeObjectURL(a.thumb);
    if (!C.chats.has(r.chatId)) C.chats.set(r.chatId, { chatId: r.chatId, sessionId: null, busy: true, engine: eng, ...opts });
    if (r.runtime) { C.runtime = { ok: true, ...r.runtime }; renderRuntime(); }
    if (!C.starting.has(id)) return; // its tab was closed while it started; the session still joins the list
    e.chatId = r.chatId;
    // A prewarmed Claude process reports its init during the send, before this chat id was known here.
    e.sessionId = r.sessionId || C.chats.get(r.chatId).sessionId || null;
    paintStart(e);
    if (S.selected === key) { S.activity.stick = true; updateComposer(); }
    renderShell();
    adoptStarted(); // a Codex thread can already be listed
  }
  // The starting chat a chat event belongs to.
  function startOf(chatId) {
    if (chatId) for (const e of C.starting.values()) if (e.chatId === chatId) return e;
    return null;
  }

  function stopChat() {
    const c = liveChat(chatTarget());
    if (!c) return;
    // Held prompts wait after a Stop (the result's aborted flag says so too, also for a Stop from elsewhere).
    if (ChatRules.holdFor(HQ, c.chatId).length) HQ.paused.add(c.chatId);
    setStatus('Stopping…');
    if (c.engine === 'codex') window.stage.codex.interrupt({ chatId: c.chatId }); else window.stage.chat.interrupt({ chatId: c.chatId });
  }

  function onChatEvent(ev) {
    // Stream and command-list events skip the per-chat bookkeeping below (it ran for every token).
    if (ev.type === 'delta' || ev.type === 'stream-start' || ev.type === 'stream-end' || ev.type === 'tool-input' || ev.type === 'assistant') { onStreamEvent(ev); return; }
    if (ev.type === 'commands') { onCommandsEvent(ev); return; }
    if (!ev.chatId) return;
    let c = C.chats.get(ev.chatId);
    if (!c && ev.type !== 'closed') { c = { chatId: ev.chatId, sessionId: ev.sessionId, busy: false }; C.chats.set(ev.chatId, c); }
    const mine = () => { const x = liveChat(chatTarget()); return x && x.chatId === ev.chatId; };
    const st = startOf(ev.chatId);
    if (st && ev.sessionId && !st.sessionId) st.sessionId = ev.sessionId; // Codex names its thread after init
    if (ev.sessionId) ChatRules.movePending(PT, `chat:${ev.chatId}`, ev.sessionId);
    if (ev.type === 'init') {
      // A resume that came back under a new id: open it once the watcher sees it. A new chat waits in its own tab.
      if (!st && ev.sessionId && ev.sessionId !== c.sessionId) { C.selectWhenSeen = ev.sessionId; ensureSdkSource(); }
      if (c.sessionId && ev.sessionId) ChatRules.movePending(PT, c.sessionId, ev.sessionId);
      c.sessionId = ev.sessionId;
      ChatRules.holdRekey(HQ, ev.chatId, ev.sessionId);
      if (ev.mode) c.mode = ev.mode;
      if (ev.model) c.initModel = ev.model;
      if (mine()) { setStatus(''); fillPickers(chatTarget()); }
      trySelectNew();
    } else if (ev.type === 'busy' || ev.type === 'idle') {
      c.busy = ev.type === 'busy';
      if (ev.type === 'idle' && ev.sessionId) idlePending(ev.sessionId);
    } else if (ev.type === 'result') {
      // more: a steered prompt runs as the next turn, so the chat keeps working and its queue waits.
      c.busy = !!ev.more;
      if (ev.sessionId && !ev.more) idlePending(ev.sessionId);
      if (mine()) setStatus(ev.error || '', !!ev.error);
      if (ev.sessionId && ChatRules.endStreams(ST, ev.sessionId, Date.now())) paintStreamSoon(ev.sessionId);
      if (ev.text && ev.sessionId) {
        const m = ChatRules.streamMsg(ST, ev.sessionId, `cmd-${Date.now()}`);
        m.blocks.set(0, { kind: 'text', text: ev.text });
        m.final = true;
        m.at = Date.now();
        paintStreamSoon(ev.sessionId);
      }
      if (!ev.more) holdTurnEnd(ev.chatId, { aborted: !!ev.aborted, error: ev.error });
      if (!ev.more && c.engine !== 'codex' && (c.ctx || mine())) refreshCtx(c);
    } else if (ev.type === 'error') {
      if (mine()) setStatus(ev.error, true);
    } else if (ev.type === 'closed') {
      const was = c;
      C.chats.delete(ev.chatId);
      if (st) { st.ended = true; paintStart(st); renderShell(); }
      for (const [id, p] of C.asks) if (p.chatId === ev.chatId) C.asks.delete(id);
      if (was && was.busy) setStatus('Claude stopped.', true);
      holdTurnEnd(ev.chatId, { closed: true });
      if (ev.sessionId) idlePending(ev.sessionId);
      // A process that died mid-message sent no stream-end: its half-written bubble is finished here.
      if (ev.sessionId && ChatRules.endStreams(ST, ev.sessionId, Date.now())) paintStreamSoon(ev.sessionId);
    }
    if (st && st.sessionId) adoptStarted();
    // The tab and the sessions list draw a busy chat as working (sessionStatus): redraw when that may change.
    if (['busy', 'idle', 'result', 'closed'].includes(ev.type)) dirty();
    const t = chatTarget();
    if (t && ev.sessionId && t.sessionId === ev.sessionId) scheduleActivityReload();
    renderAsks(t);
    updateComposer();
  }

  // ───── Cut-off chats ────────────────────────────────────────────────────
  // Claude chats that were cut off while they worked, one line for all of them. The titles come from the
  // sessions list, which fills after the first of these events, so the text is made again at boot.
  const CUT = new Map(); // sessionId -> { cwd, continued, reason }

  function onCutOff(ev) {
    CUT.set(ev.sessionId, ev);
    paintCutOffs();
  }

  function paintCutOffs() {
    const name = (e) => {
      const s = [...S.sessions.values()].find((x) => x.sessionId === e.sessionId);
      return `“${s ? sTitle(s) : Paths.base(e.cwd)}”`;
    };
    const all = [...CUT.values()];
    const on = all.filter((e) => e.continued);
    const off = all.filter((e) => !e.continued);
    showBanner(on.length ? `Cut off while working, now carrying on by ${on.length === 1 ? 'itself' : 'themselves'}: ${on.map(name).join(', ')}.` : '', { key: 'continued', severity: 'info' });
    showBanner(off.length ? `Cut off while working and not continued: ${off.map((e) => `${name(e)} (${e.reason.replace(/\.$/, '')})`).join(', ')}. Send it a message to go on.` : '', { key: 'cut-off', severity: 'warn' });
  }

  // ───── Reopened windows ────────────────────────────────────────────────────
  // Tells the app which chat this window shows, so the next launch reopens it there. Sent only on a
  // change, and not while a reopened window still waits for its saved session to be listed: a kill in
  // that moment would otherwise save the New session screen in its place.
  function reportChat() {
    if (!K.reportsProject || A.solo || C.restoring || C.restoreKey || !window.stage.window.setSession) return;
    const s = S.selected && S.sessions.get(S.selected);
    const st = isStartKey(S.selected) && C.starting.get(S.selected.slice(START.length));
    // A starting chat has no session id yet: its folder's New session screen is what reopens.
    const chat = st ? SessionModel.savedChat(null, null, st.cwd) : SessionModel.savedChat(S.selected, s && s.project, C.newFor);
    // The page's own URL follows too, so Ctrl+R reopens this chat rather than the one it launched with.
    const search = WindowKind.reloadSearch(location.search, { filter: K.remembersFolder ? S.project : null, chat });
    if (search !== location.search) history.replaceState(history.state, '', search);
    const sig = JSON.stringify(chat);
    if (sig === C.reported) return;
    C.reported = sig;
    window.stage.window.setSession(chat).catch(() => {});
  }

  // ?restore=1: back on the chat the window showed when the app last ran. 'ok': on that folder's New
  // session screen, its saved session selected once listed. 'gone': the folder was deleted. 'none':
  // nothing was saved but the folder filter.
  async function restoreChat() {
    const want = K.sessionFolder || K.newIn || S.project;
    const check = [...new Set([want, S.project].filter(Boolean))];
    if (!check.length) return 'none';
    const ok = await window.stage.folders.exists(check).catch(() => null);
    const live = (p) => !ok || !!ok[check.indexOf(p)];
    if (S.project && !live(S.project)) setProject(null);
    if (!live(want)) return 'gone';
    // The window's own folder first: a session in a repo subfolder sits under the repo-root window.
    startNewIn(K.newIn || S.project || K.sessionFolder);
    if (K.session) {
      C.restoreKey = K.session;
      C.restoreOn = C.newFor;
      setTimeout(() => { if (C.restoreKey === K.session) { C.restoreKey = null; dirty(); } }, 30000);
      tryRestore();
    }
    return 'ok';
  }
  function tryRestore() {
    const key = C.restoreKey;
    if (!key) return;
    const listed = S.sessions.has(key);
    const draft = C.ui && C.ui.ta ? C.ui.ta.value : '';
    if (SessionModel.restorePick({ key, listed, selected: S.selected, newFor: C.newFor, openedOn: C.restoreOn, draft })) {
      select(key);
      showChatTab();
    }
    if (listed) C.restoreKey = null; // listed but the user moved on: leave them where they are
  }
  // ─────────────────────────────────────────────────────────

  function trySelectNew() {
    const id = C.selectWhenSeen;
    if (!id) return;
    for (const s of S.sessions.values()) {
      if (s.sessionId !== id) continue;
      C.selectWhenSeen = null;
      if ([...C.starting.values()].some((e) => e.sessionId === id)) return; // adoptStarted opens it in its own tab
      // New chats wait in their own tab (adoptStarted); this is a resume, so a pending New session stays.
      if (!S.selected && !C.newFor) { select(s.key); return; }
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
    const isMine = (p) => (c && (p.chatId === c.chatId || p.ownerChatId === c.chatId)) || !!(t && t.sessionId && p.sessionId === t.sessionId);
    for (const p of C.asks.values()) (isMine(p) ? mine : other).push(p);
    const nodes = mine.map(askCard);
    if (nodes.length !== u.asks.children.length || nodes.some((n, i) => u.asks.children[i] !== n)) u.asks.replaceChildren(...nodes);
    u.other.hidden = !other.length;
    if (other.length) {
      const s = sessionOf(other[0].sessionId);
      const where = (s && (s.title || baseName(s.project))) || (other[0].cwd && baseName(other[0].cwd)) || 'another session';
      setText(u.other, `${other.length} approval${other.length > 1 ? 's' : ''} waiting in ${where} →`);
      // select() ignores a session from another folder, so go through showSessionWindow: it brings up
      // the window already on that folder (or opens one) and selects the session there.
      u.other.onclick = () => {
        const x = sessionOf(other[0].sessionId);
        if (x) { showSessionWindow(x); return; }
        if (other[0].cwd) window.stage.window.openFolder(other[0].cwd); // a bridge prompt whose session is not listed yet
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
      // The preview (a long command, a diff) folds away; the answers stay visible.
      collapsible = !!body;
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
    // A tool card folds its preview only, so Allow / Deny stay one click away (.keep-actions).
    let toggleBtn = null;
    let count = null;
    const questions = p.tool === 'AskUserQuestion' && Array.isArray(p.questions);
    const what = questions ? 'questions' : 'details';
    if (collapsible) {
      toggleBtn = el('button', { class: 'ask-toggle', title: 'Collapse', 'aria-label': `Collapse ${what}`, 'aria-expanded': 'true' },
        el('span', { class: 'ex-chev', 'aria-hidden': 'true' }));
      const n = questions ? p.questions.length : p.view && p.view.type === 'code' && p.view.text ? p.view.text.split('\n').length : 0;
      const unit = questions ? 'question' : 'line';
      count = questions || n > 1 ? el('span', { class: 'ask-count', text: `${n} ${unit}${n === 1 ? '' : 's'}` }) : null;
    }
    const head = el('div', { class: 'ask-title' }, toggleBtn, el('span', { class: 'nm', text: p.tool }), hostChip(p), el('span', { text: p.title }), count);
    card = el('div', { class: `ask-card tool${collapsible ? ' collapsible' : ''}${collapsible && !questions ? ' keep-actions' : ''}`, style: '--accent:var(--ask, var(--warn))' },
      head,
      p.description ? el('div', { class: 'small muted', text: p.description }) : null,
      body,
      el('div', { class: 'ask-actions' }, buttons));
    if (collapsible) {
      head.addEventListener('click', () => {
        const shut = card.classList.toggle('collapsed');
        toggleBtn.setAttribute('aria-expanded', String(!shut));
        toggleBtn.title = shut ? 'Expand' : 'Collapse';
        toggleBtn.setAttribute('aria-label', `${shut ? 'Expand' : 'Collapse'} ${what}`);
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
  // A plan-mode tool call allowed with no card (config.json approvals.planAutoAllow): logged, never shown as a card.
  function onAutoAllowed(p) {
    const s = sessionOf(p.sessionId);
    const from = p.bridge ? ` (from ${HOST_LABEL[p.host] || 'another host'})` : '';
    if (s) addLog(s, { id: p.agentId || 'main', agentType: p.agentType || 'main' }, { ts: p.ts || Date.now(), state: 'planning', detail: `Auto-allowed ${p.tool} in plan mode${from}` });
  }
  const askProject = (p) => { const s = sessionOf(p.sessionId); return (s && s.project) || p.cwd || null; };
  const askMine = (p) => { const s = sessionOf(p.sessionId); const project = askProject(p); return !project || inProject(s && s.project ? s : { project }); };

  function onPermissionDone({ reqId }) {
    const p = C.asks.get(reqId);
    if (!C.asks.delete(reqId)) return;
    if (p.tool === 'AskUserQuestion' && p.sessionId) C.answered.set(p.sessionId, Date.now());
    if (![...C.asks.values()].some(askMine)) window.stage.attention(false);
    renderAsks(chatTarget());
    updateComposer();
    dirty();
  }

  // ── / menu: commands and skills of the session's folder, filtered as you type.
  function updateSlash() {
    const u = C.ui;
    // The `/word` at the caret, anywhere in the text (lib/chat-rules.js); a selection never opens it.
    const tok = u.ta.selectionStart === u.ta.selectionEnd ? ChatRules.slashToken(u.ta.value, u.ta.selectionStart) : null;
    if (!tok) { closeSlash(); return; }
    // Same folder the model menu uses: a new chat has no chatTarget() yet, so fall back to the folder.
    const lt = listsTarget();
    if (lt && lt.cwd) ensureLists(lt.cwd); // loads a missing list, retries an empty or failed one
    if (!C.slash && lt && lt.cwd) {
      const have = C.lists.get(normPath(lt.cwd));
      if (have && !have.loading && Date.now() - have.at > 300000) {
        have.loading = true;
        window.stage.chat.lists(lt.cwd).then((r) => { if (r && r.ok) onCommandsEvent({ cwd: lt.cwd, commands: r.commands || [] }); else have.loading = false; })
          .catch(() => { have.loading = false; });
      }
    }
    const q = tok.query.toLowerCase();
    // Pop-up commands are listed too (headless Claude doesn't report them), tagged "opens panel".
    const known = listsFor(lt).commands.filter((c) => !POPUP_CMDS[c.name] && c.name !== 'model');
    const panels = [...Object.entries(POPUP_CMDS).map(([n, d]) => ({ name: n, description: d.desc, popup: true })),
      { name: 'model', description: 'Pick the model for this chat', popup: true },
      { name: 'reload-commands', description: 'Re-read commands, skills and plugins (after installing one or a Claude update)', local: 'reload' }];
    // Mid-message only commands and skills: a pop-up or /reload-commands would throw the draft away.
    const alone = tok.atStart && !u.ta.value.slice(tok.end).trim();
    const hits = [...(alone ? panels : []), ...known]
      .filter((c) => c.name.toLowerCase().includes(q) || (c.aliases || []).some((a) => a.toLowerCase().startsWith(q)))
      .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name));
    if (!hits.length) { closeSlash(); return; }
    C.slash = { hits, i: 0, tok };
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
    const tok = C.slash && C.slash.tok;
    closeSlash();
    if (!c || !tok) return;
    const u = C.ui;
    if (c.local === 'reload') { u.ta.value = ''; autosize(); reloadCommands(); return; }
    if (c.popup) { u.ta.value = `/${c.name}`; sendPrompt(); return; }
    // Replace only the `/word` being typed; text before and after it stays.
    const v = u.ta.value;
    const ins = `/${c.name} `;
    const rest = v.slice(tok.end).replace(/^ /, '');
    u.ta.value = v.slice(0, tok.start) + ins + rest;
    const at = tok.start + ins.length;
    u.ta.setSelectionRange(at, at);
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
  // for the folder (see Chats.control in claude.rs).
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

  // An attached image at full size. src: a blob: URL; path: the file on disk (adds "Show in folder");
  // revoke: true when the viewer owns src and frees it on close. Escape, Close or a click outside closes.
  // cls: a class for the picture ('graph': a chat graph, drawn large).
  function openImage({ src, name, path, revoke = false, cls }) {
    closePopup();
    let ov;
    const close = () => {
      document.removeEventListener('keydown', onKey, true);
      if (ov) ov.remove();
      if (revoke) URL.revokeObjectURL(src);
    };
    const onKey = (e) => {
      if (!ov.isConnected) { close(); return; }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    };
    const sheet = el('div', { class: 'sheet pop img-sheet', role: 'dialog', 'aria-label': name || 'Image' },
      el('header', {},
        el('b', { class: 'img-nm', text: name || 'Image', title: path || '' }),
        el('span', { class: 'grow' }),
        path ? el('button', { class: 'btn sm', onclick: () => window.stage.attach.open(path).then((r) => { if (!r.ok) showBanner(r.error); }) }, 'Show in folder') : null,
        el('button', { class: 'btn sm', onclick: close }, 'Close')),
      el('div', { class: 'img-view' }, el('img', { src, alt: name || '', class: cls })));
    ov = el('div', { class: 'overlay popup', onclick: (e) => { if (e.target === ov) close(); } }, sheet);
    document.addEventListener('keydown', onKey, true);
    document.body.append(ov);
  }

  // A sent message's image chip: main reads the file, the viewer shows it from a blob: URL.
  async function viewSentImage(f) {
    const r = await window.stage.attach.image(f.path);
    if (!r || !r.ok) { showBanner((r && r.error) || 'Could not open that image.'); return; }
    const src = URL.createObjectURL(new Blob([r.bytes], { type: r.type }));
    openImage({ src, name: r.name, path: r.path, revoke: true });
  }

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

  // "What's contributing to your limits usage?" — the CLI's own breakdown from get_usage `behaviors`
  // (a scan of local transcripts), shown as-is: recommendations, then Skills / Subagents / Plugins /
  // MCP servers. View-only; the CLI's `fix` prompt is not offered. Day / Week switch without a reload.
  const CONTRIB_WINDOWS = { day: { label: 'Day', note: 'Last 24h · shares overlap' }, week: { label: 'Week', note: 'Last 7 days · shares overlap' } };
  const CONTRIB_TABLES = [['skills', 'Skills'], ['agents', 'Subagents'], ['plugins', 'Plugins'], ['mcp_servers', 'MCP servers']];
  function usageContrib(b) {
    const body = el('div', { class: 'contrib' });
    const tabs = Object.entries(CONTRIB_WINDOWS).filter(([k]) => b[k]).map(([k, w]) =>
      el('button', { 'data-v': k, role: 'tab', onclick: () => draw(k) }, w.label));
    if (!tabs.length) return [];
    const pct = (p) => `${Math.round(Number(p) || 0)}%`;
    function draw(k) {
      for (const t of tabs) { const on = t.dataset.v === k; t.classList.toggle('on', on); t.setAttribute('aria-selected', String(on)); }
      const w = b[k] || {};
      const recs = Array.isArray(w.recommendations) ? w.recommendations : [];
      const tables = CONTRIB_TABLES.map(([key, title]) => [title, Array.isArray(w[key]) ? w[key] : []]).filter(([, rows]) => rows.length);
      const out = [el('div', { class: 'muted small', text: CONTRIB_WINDOWS[k].note })];
      if (recs.length) {
        out.push(el('div', { class: 'plist contrib-recs' }, recs.map((r) => el('div', { class: 'prow' },
          el('div', { class: 'grow' }, el('b', { text: r.title || r.key || '' }), r.detail ? el('div', { class: 'muted small', text: r.detail }) : null),
          r.pct != null ? el('span', { class: 'contrib-pct', text: pct(r.pct) }) : null))));
      }
      if (!tables.length) {
        out.push(el('div', { class: 'muted small', text: 'No attribution data yet · accumulates as you use Claude' }));
      }
      for (const [title, rows] of tables) {
        out.push(el('table', { class: 'contrib-table' },
          el('thead', {}, el('tr', {}, el('th', { text: title }), el('th', { text: '% of usage' }))),
          el('tbody', {}, rows.map((r) => el('tr', {}, el('td', { text: r.name || '—', title: r.name || '' }), el('td', { text: pct(r.pct) }))))));
      }
      body.replaceChildren(...out);
    }
    draw(tabs[0].dataset.v);
    return [
      el('div', { class: 'contrib-head' },
        el('h4', { text: 'What’s contributing to your limits usage?' }),
        el('span', { class: 'grow' }),
        el('div', { class: 'seg', role: 'tablist', 'aria-label': 'Usage window' }, tabs)),
      el('div', { class: 'muted small', text: 'Approximate · sessions on this machine only' }),
      body,
    ];
  }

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
      if (d.behaviors && typeof d.behaviors === 'object') out.push(...usageContrib(d.behaviors));
      return out;
    },
    mcp(list, ctx) {
      const out = [];
      if (!ctx.live) out.push(el('div', { class: 'pop-note', text: 'No chat is running for this session in the app, so this is your configuration. Servers connect when a chat starts; Reconnect / Disable appear then.' }));
      if (!list.length) out.push(el('div', { class: 'muted', text: 'No MCP servers configured. Add one with claude mcp add, or in .mcp.json.' }));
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
        hooks.length ? jsonTree(hooks) : el('div', { class: 'muted', text: 'No hooks are configured. Add them under "hooks" in settings.json.' }),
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
          el('div', { class: 'grow' }, el('div', { class: 'mono', text: r.rule }), el('div', { class: 'muted small', text: r.source }))))) : el('div', { class: 'muted', text: 'No permission rules. Add them under "permissions" in settings.json.' }),
        (st.workspaceDirectories || []).length ? [el('h4', { text: 'Workspace folders' }), ...st.workspaceDirectories.map((w) => el('div', { class: 'mono small', text: `${w.path}  (${w.source})` }))] : null,
      ].flat();
    },
  };
  // ─────────────────────────────────────────────────────────

  // ───── Flutter tab ────────────────────────────────────────────────────
  // Shown for sessions whose folder has a pubspec.yaml. Two outputs per folder — the run output
  // (clean / pub get / run) and the device log stream (flutter logs) — each with its own buffer.
  // Mirror opens the selected Android device in a scrcpy window; the Phone mirror side view shows it in the app.
  const F = {
    on: false, detect: new Map(), detectAt: new Map(), roots: new Map(), known: null, knownAt: 0, knownLoading: false, logs: new Map(), running: new Map(), logsOn: new Set(), exit: new Map(), runOn: new Map(),
    mirrors: new Map(), // device id -> { deviceId, name, docked, here, ready } (mirror.rs running)
    mirrorRestart: new Map(), devices: null, loadingDevices: false, view: store.get('flutterView', 'run'), ui: null,
    // normPath -> the folder as main named it, so a running folder stays in the folder menu.
    paths: new Map(),
    // The project tabs: normPath -> folder, in strip order. closing: tabs closed while flutter stops, whose
    // last output must not land in a closed project's buffer.
    tabs: new Map(), closing: new Set(),
    // Live device detection (flutterSync): on while the panel is on screen for a Flutter folder.
    live: false, poll: null, devTimer: null, devicesStale: false,
    // The % a tab shows (lib/flutter-tabs.js): normPath -> 0..100 while `flutter run` starts or a hot
    // reload/restart runs. pctMode: 'start' until the app is live, then 'reload'. pctTail: the end of the
    // last output, so a step split across two chunks still counts. pctTimer: the clear after 100 or a stuck reload.
    pct: new Map(), pctMode: new Map(), pctTail: new Map(), pctTimer: new Map(),
  };
  const FLUTTER_LOG_MAX = 200000;
  // A buffer trims back to FLUTTER_LOG_MAX only after it overruns by this much, so a busy run
  // rewrites the whole log box once per 50k characters instead of on every chunk.
  const FLUTTER_LOG_SLACK = 50000;
  // Output waiting for the visible log box. It is written once per frame, not once per chunk.
  // reset: the box must be redrawn from the channel's buffer (it was trimmed, or the shown channel changed).
  const FL_DOM = { lk: null, text: '', reset: false, raf: 0 };
  const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
  const logKey = (k, channel) => `${k}|${channel || 'run'}`;

  // The folder the tools act on: the one picked in the bar's folder menu for this window's folder,
  // else the open folder itself (the session's, the new chat's, or the window's project).
  const flutterPickKey = (base) => `flutter.cwd:${normPath(base || '')}`;
  function flutterCwd() {
    const base = explorerRoot();
    const picked = store.get(flutterPickKey(base), '');
    const root = base ? flutterRoot(base) : null;
    return { base, root, cwd: picked || root || base || null };
  }
  // The Flutter project a folder sits in: the folder itself or the nearest parent with a pubspec.yaml,
  // so a chat opened in lib works on its app. null when there is none, undefined while still looking.
  function flutterRoot(base) {
    const k = normPath(base);
    if (F.roots.has(k)) return F.roots.get(k);
    F.roots.set(k, undefined);
    (async () => {
      let p = base;
      let root = null;
      for (let i = 0; i < 8; i++) {
        try { if ((await window.stage.flutter.detect(p)).ok) { root = p; break; } } catch { break; }
        const up = Paths.parent(p);
        if (Paths.same(up, p)) break;
        p = up;
      }
      F.roots.set(k, root);
      renderFlutter();
    })();
    return undefined;
  }
  // What main says is alive in a folder. A reloaded page finds its running projects again this way.
  function flutterNoteLive(k, cwd, r) {
    if (r.running) F.running.set(k, r.running);
    // A reloaded page finds a run already going: its startup is past, so only reloads show a %.
    if (r.running === 'run' && !F.pctMode.has(k)) F.pctMode.set(k, 'reload');
    if (r.logs) F.logsOn.add(k);
    if (!r.running && !r.logs) return;
    if (!F.paths.has(k)) F.paths.set(k, cwd);
    flutterTabAdd(k, cwd);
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
      flutterNoteLive(k, cwd, r);
      if (!!r.ok !== was) renderFlutter();
    });
  }
  // Flutter folders for the folder menu: known folders (recent, config, with sessions) that have a pubspec.yaml.
  async function flutterKnown(force) {
    if (F.knownLoading || (F.known && !force && Date.now() - F.knownAt < 60000)) return;
    F.knownLoading = true;
    try {
      const all = await window.stage.folders.known();
      const checks = await Promise.all(all.filter((f) => f.exists).map(async (f) => {
        const r = await window.stage.flutter.detect(f.path);
        flutterNoteLive(normPath(f.path), f.path, r);
        return r.ok ? f : null;
      }));
      F.known = checks.filter(Boolean).map((f) => ({ path: f.path, name: f.name || baseName(f.path) }));
      F.knownAt = Date.now();
    } catch { F.known = F.known || []; }
    F.knownLoading = false;
    if (F.ui) flutterFolderOptions(F.ui, true);
  }
  function flutterFolderOptions(u, force) {
    const { base, root, cwd } = flutterCwd();
    const list = [];
    const seen = new Set();
    // Folders can run side by side; each one's state shows after its name so you can go back to it.
    const state = (k) => {
      const r = F.running.get(k);
      if (r === 'run') return ' · running';
      if (r === 'clean') return ' · cleaning';
      return F.logsOn.has(k) ? ' · logs' : '';
    };
    const add = (p, label) => { const k = normPath(p); if (!p || seen.has(k)) return; seen.add(k); list.push({ p, label: label + state(k) }); };
    // The open folder shows as the Flutter project it sits in, under that project's name. A folder in no
    // Flutter project gets no entry.
    if (root) add(root, ((F.known || []).find((f) => Paths.same(f.path, root)) || {}).name || baseName(root));
    if (cwd && !Paths.same(cwd, base)) add(cwd, baseName(cwd));
    for (const f of F.known || []) add(f.path, f.name);
    for (const [k, p] of F.paths) if (F.running.has(k) || F.logsOn.has(k)) add(p, baseName(p));
    const sig = JSON.stringify([list, normPath(cwd)]);
    if (!force && u.folder.dataset.sig === sig) return;
    u.folder.dataset.sig = sig;
    u.folder.replaceChildren(...list.map((x) => el('option', { value: x.p, text: x.label, title: x.p })),
      el('option', { value: '__browse__', text: 'Browse…' }));
    u.folder.value = cwd || '';
  }
  async function flutterPickFolder(v) {
    const { base, root } = flutterCwd();
    let p = v;
    if (v === '__browse__') {
      const r = await window.stage.folders.pick(F.ui && F.ui.cwd);
      if (!r || !r.ok) { flutterFolderOptions(F.ui, true); return; }
      p = r.path;
    }
    if (base) store.set(flutterPickKey(base), Paths.same(p, base) || Paths.same(p, root) ? '' : p);
    flutterFolderOptions(F.ui, true);
    renderFlutter();
  }

  // The project tabs: one per folder with activity (run, clean or logs). A tab only views the per-folder
  // state above, and a click picks its folder the way the dropdown does. A tab stays after its process ends.
  function flutterTabStatus(k) {
    return FlutterTabs.tabStatus({ running: F.running.get(k) || null, logs: F.logsOn.has(k), exit: F.exit.get(k) || 0 });
  }
  // The tab's %: steps read from `flutter run` output (FlutterTabs.startupPct / reloadStep).
  const FLUTTER_PCT_HOLD = 800; // 100% stays this long, then the tab shows its dot alone again
  const FLUTTER_RELOAD_MAX = 60000; // a reload that never prints its end line stops showing after this
  function flutterPctShow(k, pct, ms = 0, then = null) {
    clearTimeout(F.pctTimer.get(k));
    F.pctTimer.delete(k);
    if (pct == null) F.pct.delete(k); else F.pct.set(k, pct);
    if (then) F.pctTimer.set(k, setTimeout(() => { F.pctTimer.delete(k); then(); }, ms));
    renderFlutterTabs();
  }
  function flutterPctEnd(k) {
    clearTimeout(F.pctTimer.get(k));
    for (const m of [F.pct, F.pctMode, F.pctTail, F.pctTimer]) m.delete(k);
  }
  // Run output while `flutter run` is alive. Only the unfinished last line carries over to the next chunk.
  function flutterPctFeed(k, text) {
    const mode = F.pctMode.get(k);
    if (!mode) return;
    const all = (F.pctTail.get(k) || '') + text;
    F.pctTail.set(k, all.slice(all.lastIndexOf('\n') + 1).slice(-200));
    const was = F.pct.has(k) ? F.pct.get(k) : null;
    if (mode === 'start') {
      const pct = FlutterTabs.startupPct(all, was || 0);
      if (pct === was) return;
      if (pct < 100) { flutterPctShow(k, pct); return; }
      flutterPctShow(k, 100, FLUTTER_PCT_HOLD, () => { F.pctMode.set(k, 'reload'); flutterPctShow(k, null); });
      return;
    }
    const step = FlutterTabs.reloadStep(all);
    if (step === 'fail') { if (was != null) flutterPctShow(k, null); return; }
    if (step === 'done') { if (was != null && was < 100) flutterPctShow(k, 100, FLUTTER_PCT_HOLD, () => flutterPctShow(k, null)); return; }
    if (step === 'start' && (was == null || was < 50)) flutterPctShow(k, 50, FLUTTER_RELOAD_MAX, () => flutterPctShow(k, null));
  }
  // Hot reload / Hot restart pressed on a live app: 0% until flutter answers.
  function flutterReloadPressed(k) {
    if (F.running.get(k) !== 'run' || F.pctMode.get(k) !== 'reload') return;
    F.pctTail.set(k, '');
    flutterPctShow(k, 0, FLUTTER_RELOAD_MAX, () => flutterPctShow(k, null));
  }
  function flutterTabAdd(k, cwd) {
    if (F.tabs.has(k) || F.closing.has(k)) return;
    F.tabs.set(k, cwd);
    renderFlutterTabs();
  }
  function renderFlutterTabs() {
    const bar = $('#flutterTabs');
    const selected = F.ui ? F.ui.k : null;
    const items = [...F.tabs].map(([k, p]) => ({ k, p, name: baseName(p), status: flutterTabStatus(k), pct: F.pct.has(k) ? F.pct.get(k) : null, on: k === selected }));
    bar.hidden = !F.on || !items.length;
    const sig = JSON.stringify(items);
    if (bar.dataset.sig === sig) return;
    bar.dataset.sig = sig;
    bar.replaceChildren(...items.map((x) => el('button', {
      class: `dtab${x.on ? ' on' : ''}`, role: 'tab', 'aria-selected': String(x.on), title: `${x.p} · ${x.status}${x.pct == null ? '' : ` · ${x.pct}%`}`,
      onclick: () => flutterPickFolder(x.p),
      onauxclick: (e) => { if (e.button === 1) { e.preventDefault(); flutterTabClose(x.k); } },
    },
    el('span', { class: `fl-dot ${x.status}`, 'aria-hidden': 'true' }),
    el('span', { class: 'lbl', text: x.name }),
    x.pct == null ? null : el('span', { class: 'fl-pct', text: `${x.pct}%` }),
    el('span', {
      class: 'x', role: 'button', tabindex: '0', title: `Close ${x.name}`, 'aria-label': `Close ${x.name}`,
      onclick: (e) => { e.stopPropagation(); flutterTabClose(x.k); },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); flutterTabClose(x.k); } },
    }))));
  }
  // × on a tab whose flutter is alive asks first, then stops it. The output goes with the tab.
  async function flutterTabClose(k) {
    const cwd = F.tabs.get(k);
    if (!cwd) return;
    if (flutterTabStatus(k) === 'running') {
      const answer = await UI.confirm({
        title: `Stop ${baseName(cwd)}?`,
        text: `Flutter is still running in ${baseName(cwd)}. Closing this tab stops it.`,
        buttons: [{ label: 'Cancel', value: null }, { label: 'Stop and close', value: 'stop', cls: 'danger' }],
      });
      if (answer !== 'stop' || !F.tabs.has(k)) return;
      const run = F.running.has(k);
      const logs = F.logsOn.has(k);
      if (run || logs) F.closing.add(k);
      if (run) window.stage.flutter.stop(cwd);
      if (logs) window.stage.flutter.stop(cwd, 'logs');
    }
    const selected = !!F.ui && F.ui.k === k;
    const next = FlutterTabs.nextAfterClose([...F.tabs.keys()], k);
    F.tabs.delete(k);
    F.logs.delete(logKey(k, 'run'));
    F.logs.delete(logKey(k, 'logs'));
    F.exit.delete(k);
    F.runOn.delete(k);
    flutterPctEnd(k);
    if (selected && next) await flutterPickFolder(F.tabs.get(next));
    else if (selected) showLog();
    updateFlutter();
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
    if (!k) { renderFlutterTabs(); return; }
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
    logDrawn(logKey(u.k, F.view));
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
    // The visible label is the accessible name; only the glyph-only ↻ carries an aria-label (below).
    const btn = (cls, label, title, onclick) => el('button', { class: `btn sm ${cls}`, title, onclick }, label);
    const device = () => (F.devices || []).find((d) => d.id === u.device.value) || null;
    u.proj = el('span', { class: 'fl-proj fl-warn', hidden: true });
    u.folder = el('select', { class: 'fl-folder', 'aria-label': 'Flutter folder', title: 'Folder to run', onchange: () => flutterPickFolder(u.folder.value) });
    u.folder.addEventListener('mousedown', () => flutterKnown(false));
    u.device = el('select', { 'aria-label': 'Flutter device', title: 'Device for run, logs and mirror', onchange: () => { store.set('flutterDevice', u.device.value); updateFlutter(); } });
    u.refresh = btn('', '↻', 'Refresh the device list', () => loadDevices());
    u.refresh.setAttribute('aria-label', 'Refresh the device list');
    u.mirror = btn('', 'Mirror', 'Show this phone’s screen in a window', async () => {
      const d = device();
      if (!d) return;
      if (F.mirrors.has(d.id)) { window.stage.mirror.stop(d.id); return; }
      const r = await window.stage.mirror.start({ deviceId: d.id, name: d.name, audio: u.sound.value });
      if (!r.ok) { setView('run'); appendLog(u.cwd, `\n${r.error}\n`, 'run'); activate('flutter'); }
    });
    u.sound = mirrorSound(device);
    u.clean = btn('', 'Clean + pub get', 'flutter clean, then flutter pub get', () => act(() => window.stage.flutter.cleanGet(u.cwd), 'run'));
    u.run = btn('primary', 'Run', 'flutter run on the selected device', () => {
      const d = device();
      F.runOn.set(u.k, d ? d.name : u.device.value);
      act(() => window.stage.flutter.run({ cwd: u.cwd, deviceId: u.device.value }), 'run');
    });
    u.reload = btn('', 'Hot reload', 'Hot reload (r)', () => { flutterReloadPressed(u.k); window.stage.flutter.input({ cwd: u.cwd, key: 'r' }); });
    u.restart = btn('', 'Hot restart', 'Hot restart (R)', () => { flutterReloadPressed(u.k); window.stage.flutter.input({ cwd: u.cwd, key: 'R' }); });
    u.stop = btn('danger', 'Stop', 'Stop flutter', () => window.stage.flutter.stop(u.cwd));
    u.logsBtn = btn('', 'Logs', 'Stream the device’s logs (flutter logs)', () => {
      if (F.logsOn.has(u.k)) { window.stage.flutter.stop(u.cwd, 'logs'); return; }
      act(() => window.stage.flutter.logs({ cwd: u.cwd, deviceId: u.device.value }), 'logs');
    });
    u.views = el('div', { class: 'seg fl-views', role: 'tablist', 'aria-label': 'Flutter output' },
      el('button', { 'data-v': 'run', onclick: () => setView('run') }, 'Run output'),
      el('button', { 'data-v': 'logs', onclick: () => setView('logs') }, 'Device logs'));
    u.pill = el('span', { class: 'pill', 'aria-live': 'polite' });
    u.clear = btn('', 'Clear', 'Clear this output', () => { F.logs.set(logKey(u.k, F.view), ''); u.log.textContent = ''; logDrawn(logKey(u.k, F.view)); });
    $('#flutterBar').replaceChildren(u.folder, u.proj, u.device, u.refresh, u.mirror, u.sound, el('span', { class: 'sep' }), u.clean, u.run,
      u.reload, u.restart, u.stop, u.logsBtn, u.pill, el('span', { class: 'grow' }), u.views, u.clear);
    u.device.addEventListener('change', updateFlutter);
    F.ui = u;
    return u;
  }

  // Where the mirrored phone's sound plays. scrcpy cannot switch it live, so a change while mirroring
  // closes the mirror and reopens it with the new setting (onMirrorState does the reopen).
  function mirrorSound(device) {
    const sel = el('select', { 'aria-label': 'Mirror sound', onchange: () => {
      store.set('mirrorAudio', sel.value);
      for (const x of [F.ui && F.ui.sound, M.sound]) if (x) x.value = sel.value;
      const d = device();
      const m = d && F.mirrors.get(d.id);
      if (!m) return;
      F.mirrorRestart.set(d.id, { name: d.name, audio: sel.value, dock: m.here });
      window.stage.mirror.stop(d.id);
    } },
    el('option', { value: 'phone', title: 'Sound stays on the phone' }, '🔈 Sound: phone'),
    el('option', { value: 'pc', title: 'Sound plays on this PC only' }, '🔊 Sound: PC'),
    el('option', { value: 'both', title: 'Sound plays on the phone and this PC (Android 13+)' }, '🔊 Sound: both'));
    sel.value = store.get('mirrorAudio', 'pc');
    if (!sel.value) sel.value = 'pc';
    return sel;
  }

  function updateFlutter() {
    renderMirror();
    const u = F.ui;
    if (!u) return;
    renderFlutterTabs();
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
    u.run.hidden = running === 'run';
    u.reload.hidden = running !== 'run';
    u.restart.hidden = running !== 'run';
    u.stop.hidden = !running;
    u.logsBtn.disabled = !u.device.value && !logsOn;
    setText(u.logsBtn, logsOn ? 'Stop logs' : 'Logs');
    toggle(u.logsBtn, 'danger', logsOn);
    const mirroring = !!(d && F.mirrors.has(d.id));
    u.mirror.disabled = !android && !mirroring;
    setText(u.mirror, mirroring ? 'Stop mirror' : 'Mirror');
    toggle(u.mirror, 'danger', mirroring);
    u.mirror.title = android || mirroring ? (mirroring ? 'Stop showing this phone’s screen' : 'Show this phone’s screen in a window (scrcpy)') : 'Mirroring works for Android devices only';
    u.sound.disabled = !android && !mirroring;
    u.sound.title = mirroring ? 'Where the phone’s sound plays. Changing it reopens the mirror.' : 'Where the phone’s sound plays while mirroring. Takes effect on the next Mirror.';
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
    const prev = F.devices;
    if (!quiet) {
      F.devices = null;
      u.device.replaceChildren(el('option', { value: '', text: 'Loading devices…' }));
    }
    updateFlutter();
    window.stage.flutter.devices(u.cwd).then((r) => {
      F.loadingDevices = false;
      if (quiet && !r.ok && F.devices) { updateFlutter(); devicesAgain(); return; }
      F.devices = r.devices || [];
      F.devicesError = r.ok ? '' : r.error || '';
      if (!r.ok && u.cwd) appendLog(u.cwd, `${r.error}\n`, 'run');
      const want = store.get('flutterDevice', '');
      u.device.replaceChildren(...(F.devices.length
        ? F.devices.map((d) => el('option', { value: d.id, text: `${d.name}${d.platform ? ` · ${d.platform}` : ''}` }))
        : [el('option', { value: '', text: 'No devices found' })]));
      u.device.title = F.devices.length ? '' : 'No devices found — connect one or start an emulator, then ↻ to look again';
      // A phone or emulator that just connected takes the selection (and is remembered); else the device
      // on screen while still connected; else the saved one; else the first phone; else the first device.
      const pick = FlutterDevices.pickDevice({ prev, list: F.devices, keep, saved: want });
      if (pick.id) u.device.value = pick.id;
      if (pick.auto) store.set('flutterDevice', pick.id);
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

  // Called from renderShell and renderFlutter: while the Flutter panel or the Phone mirror is on screen, main runs
  // `adb track-devices` and says when devices change (flutter:devicesChanged). Without the SDK's adb,
  // the list is re-read every 15 s while the window has focus.
  function flutterSync() {
    const on = (!!F.on && shown('flutter')) || shown('mirror');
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
    if (F.closing.has(k)) return;
    if (!F.paths.has(k)) F.paths.set(k, cwd);
    const lk = logKey(k, channel);
    text = String(text).replace(ANSI, '');
    let all = (F.logs.get(lk) || '') + text;
    const cut = all.length > FLUTTER_LOG_MAX + FLUTTER_LOG_SLACK;
    if (cut) all = all.slice(all.length - FLUTTER_LOG_MAX);
    F.logs.set(lk, all);
    if (channel === 'run' && F.running.get(k) === 'run') flutterPctFeed(k, text);
    const u = F.ui;
    if (!u || u.k !== k || F.view !== channel) return;
    const d = FL_DOM;
    if (d.lk !== lk) { d.lk = lk; d.text = ''; d.reset = true; }
    // A hidden window gets no frames, so a long backlog becomes one redraw from the buffer.
    if (cut || d.text.length > FLUTTER_LOG_MAX) { d.text = ''; d.reset = true; } else if (!d.reset) d.text += text;
    if (!d.raf) d.raf = requestAnimationFrame(flushLog);
  }

  // Writes the frame's waiting output into the log box: one append and one layout read per frame.
  function flushLog() {
    const d = FL_DOM;
    d.raf = 0;
    const { lk, text, reset } = d;
    d.text = '';
    d.reset = false;
    const u = F.ui;
    if (!u || lk !== logKey(u.k, F.view) || (!reset && !text)) return;
    const atBottom = u.log.scrollHeight - u.log.scrollTop - u.log.clientHeight < 40;
    if (reset) u.log.textContent = F.logs.get(lk) || ''; else u.log.append(text);
    if (atBottom) u.log.scrollTop = u.log.scrollHeight;
  }

  // The log box was just drawn from the buffer (channel switch, Clear): drop output already in it.
  function logDrawn(lk) {
    FL_DOM.lk = lk;
    FL_DOM.text = '';
    FL_DOM.reset = false;
  }

  function onFlutterState({ cwd, channel, running, code }) {
    const k = normPath(cwd);
    if (!F.paths.has(k)) F.paths.set(k, cwd);
    if (running) { F.closing.delete(k); flutterTabAdd(k, cwd); }
    const closing = F.closing.has(k);
    const closed = () => { if (!F.running.has(k) && !F.logsOn.has(k)) F.closing.delete(k); };
    if (channel === 'logs') {
      if (running) F.logsOn.add(k); else { F.logsOn.delete(k); appendLog(cwd, '\n[device logs stopped]\n', 'logs'); }
      closed();
      if (F.ui) flutterFolderOptions(F.ui, true);
      updateFlutter();
      return;
    }
    // A new `flutter run` starts its tab at 0%; clean, or the process ending, shows none.
    if (running === 'run' && F.running.get(k) !== 'run') { flutterPctEnd(k); F.pctMode.set(k, 'start'); F.pct.set(k, 0); }
    else if (running !== 'run') flutterPctEnd(k);
    if (running) { F.running.set(k, running); F.exit.delete(k); } else F.running.delete(k);
    if (!running) {
      if (code && !closing) F.exit.set(k, code);
      appendLog(cwd, code ? `\n[stopped · exit code ${code}]\n` : '\n[done]\n', 'run');
      if (code && !closing && F.ui && F.ui.k === k) { setView('run'); activate('flutter'); }
    }
    closed();
    if (F.ui) flutterFolderOptions(F.ui, true);
    updateFlutter();
    if (!running) devicesAgain(); // a device change seen during the run
  }

  async function loadMirrors() {
    const list = await window.stage.mirror.running();
    F.mirrors = new Map(list.map((m) => [m.deviceId, m]));
  }

  async function onMirrorState({ deviceId, running, error }) {
    const was = F.mirrors.get(deviceId);
    if (running) await loadMirrors(); else F.mirrors.delete(deviceId);
    const m = F.mirrors.get(deviceId);
    if (m && m.here && !(was && was.here)) { // docked here, maybe from the button on its own window
      M.sel = deviceId;
      M.error = '';
      M.sent = '';
      activate('mirror');
    }
    // A Sound change while mirroring stopped this mirror on purpose: reopen it with the new setting.
    const again = !running && F.mirrorRestart.get(deviceId);
    if (again) {
      F.mirrorRestart.delete(deviceId);
      updateFlutter();
      const r = await window.stage.mirror.start({ deviceId, name: again.name, audio: again.audio, dock: again.dock });
      if (!r.ok && again.dock) { M.error = r.error; renderMirror(); return; }
      if (!r.ok && F.ui) { appendLog(F.ui.cwd, `\n${r.error}\n`, 'run'); setView('run'); activate('flutter'); }
      return;
    }
    if (error && was && was.docked) { if (was.here) M.error = error; }
    else if (error && F.ui && F.ui.cwd) { appendLog(F.ui.cwd, `\n[mirror] ${error}\n`, 'run'); setView('run'); activate('flutter'); }
    updateFlutter();
  }
  // ─────────────────────────────────────────────────────────

  // ───── Phone mirror (side view) ────────────────────────────────────────────────────
  // The phone's live screen in the side panel. The picture is scrcpy's own window, kept over #mrSlot by
  // mirror_bar.rs: this page only reports where the slot is, and "nowhere" while the view is closed or
  // something of the page (a menu, a dialog) lies over the slot, since a native window covers all of the page.
  // sent: the last area reported, as JSON. timer: runs while a mirror shows here.
  const M = { ui: null, sound: null, sel: store.get('mirrorDevice', ''), error: '', sent: '', shownId: null, timer: null, watch: null, starting: false };

  // The Android devices to pick from; a mirrored one stays listed while the device list is being read.
  function mirrorDevices() {
    const list = (F.devices || []).filter((d) => /^android/i.test(d.platform)).map((d) => ({ id: d.id, name: d.name }));
    for (const m of F.mirrors.values()) if (!list.some((d) => d.id === m.deviceId)) list.push({ id: m.deviceId, name: m.name });
    return list;
  }
  function mirrorDevice() {
    const list = mirrorDevices();
    return list.find((d) => d.id === M.sel) || list.find((d) => (F.mirrors.get(d.id) || {}).here) || list[0] || null;
  }

  function mirrorUi() {
    if (M.ui) return M.ui;
    const icon = (label, path, onclick) => el('button', { class: 'icon-sm', title: label, 'aria-label': label, onclick,
      html: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>` });
    const withId = (fn) => () => { const d = mirrorDevice(); if (d) fn(d.id); };
    const u = {};
    u.device = el('select', { 'aria-label': 'Phone', onchange: () => { M.sel = u.device.value; M.error = ''; store.set('mirrorDevice', M.sel); renderMirror(); } });
    u.refresh = icon('Refresh the phone list', '<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2.5v2.5H11"/>', () => { flutterUi(); loadDevices(); });
    u.left = icon('Rotate left', '<path d="M2.5 3v3.5H6"/><path d="M2.8 6.5A5.5 5.5 0 1 1 2.5 9"/>', withId((deviceId) => window.stage.mirror.rotate({ deviceId, right: false })));
    u.right = icon('Rotate right', '<path d="M13.5 3v3.5H10"/><path d="M13.2 6.5A5.5 5.5 0 1 0 13.5 9"/>', withId((deviceId) => window.stage.mirror.rotate({ deviceId, right: true })));
    u.out = icon('Open in its own window', '<path d="M9.5 2.5h4v4M13.5 2.5 8 8"/><path d="M6.5 3.5h-4v10h10v-4"/>', withId((id) => window.stage.mirror.undock(id)));
    u.stop = icon('Stop mirror', '<path d="M4 4l8 8M12 4l-8 8"/>', withId((id) => window.stage.mirror.stop(id)));
    M.sound = mirrorSound(mirrorDevice);
    M.sound.title = 'Where the phone’s sound plays. Changing it reopens the mirror.';
    u.tools = el('span', { class: 'mr-tools' }, u.left, u.right, u.out, u.stop);
    $('#mrBar').replaceChildren(u.device, u.refresh, M.sound, u.tools);
    M.watch = new ResizeObserver(() => mirrorArea());
    M.watch.observe($('#mrSlot'));
    // A click that opens a menu: checked on the next frame, not a timer tick later.
    document.addEventListener('click', () => { if (M.timer) requestAnimationFrame(mirrorArea); });
    M.ui = u;
    return u;
  }

  async function mirrorShow(d) {
    if (M.starting) return;
    M.starting = true;
    M.error = '';
    renderMirror();
    const r = F.mirrors.has(d.id) ? await window.stage.mirror.dock(d.id)
      : await window.stage.mirror.start({ deviceId: d.id, name: d.name, audio: M.sound.value, dock: true });
    M.starting = false;
    if (!r.ok) M.error = r.error || 'The mirror could not open.';
    renderMirror();
  }

  function renderMirror() {
    if (!S.ui || !shown('mirror')) return;
    const u = mirrorUi();
    const list = mirrorDevices();
    const d = mirrorDevice();
    const m = d ? F.mirrors.get(d.id) : null;
    const loading = F.loadingDevices || !F.devices;
    const options = JSON.stringify(list);
    if (u.device.dataset.sig !== options) {
      u.device.dataset.sig = options;
      u.device.replaceChildren(...list.map((x) => el('option', { value: x.id, text: x.name })));
    }
    if (d) u.device.value = d.id;
    u.device.hidden = !list.length;
    u.refresh.disabled = F.loadingDevices;
    M.sound.hidden = !d;
    u.tools.hidden = !(m && m.here);
    for (const b of [u.left, u.right]) b.disabled = !(m && m.ready);

    // What the slot says; a mirror that shows here covers it.
    const state = m && m.here ? (m.ready ? 'live' : 'opening') : m ? 'elsewhere' : M.starting ? 'opening' : d ? 'idle' : loading ? 'loading' : 'none';
    const slot = $('#mrSlot');
    const sig = JSON.stringify([state, d, M.error, F.devicesError]);
    if (slot.dataset.sig !== sig) {
      slot.dataset.sig = sig;
      const p = (text, cls = '') => el('p', { class: cls, text });
      const err = M.error ? [el('p', { class: 'mr-err', role: 'alert', text: M.error })] : [];
      const show = (label) => el('button', { class: 'btn sm primary', onclick: () => mirrorShow(d) }, label);
      slot.replaceChildren(...({
        live: () => [],
        opening: () => [p('Opening the phone’s screen…', 'muted')],
        elsewhere: () => [p(m.docked ? 'This phone is showing in another Dev Tool window.' : 'This phone is showing in its own window.'), ...err,
          el('div', { class: 'row' }, show('Show it here'), el('button', { class: 'btn sm', onclick: () => window.stage.mirror.stop(d.id) }, 'Stop mirror'))],
        idle: () => [...err, show('Mirror')],
        loading: () => [p('Looking for phones…', 'muted')],
        none: () => [p('No Android phone found.'), p(F.devicesError || 'Connect one with USB debugging on, or start an emulator.', 'muted small')],
      })[state]());
    }
    mirrorTimer();
  }

  // Called from renderShell: the view opened or closed.
  function mirrorSync() {
    if (shown('mirror')) {
      flutterUi(); // owns the device list
      if (!F.devices && !F.loadingDevices) loadDevices();
      renderMirror();
    }
    mirrorTimer();
  }

  function mirrorTimer() {
    const d = shown('mirror') ? mirrorDevice() : null;
    const on = !!(d && (F.mirrors.get(d.id) || {}).here);
    if (on && !M.timer) M.timer = setInterval(mirrorArea, 100);
    if (!on && M.timer) { clearInterval(M.timer); M.timer = null; }
    mirrorArea();
  }

  // Reports the slot's place for the picked phone, in physical pixels, when it changed.
  function mirrorArea() {
    const d = shown('mirror') ? mirrorDevice() : null;
    const id = d && (F.mirrors.get(d.id) || {}).here ? d.id : null;
    if (M.shownId && M.shownId !== id) {
      window.stage.mirror.area({ deviceId: M.shownId, area: null });
      M.sent = '';
    }
    M.shownId = id;
    if (!id) return;
    const slot = $('#mrSlot');
    const r = slot.getBoundingClientRect();
    const free = (fx, fy) => { const e = document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy); return !e || slot.contains(e); };
    const covered = [0.02, 0.5, 0.98].some((fx) => [0.01, 0.25, 0.5, 0.75, 0.99].some((fy) => !free(fx, fy)));
    const k = window.devicePixelRatio;
    const area = covered || r.width < 1 || r.height < 1 ? null : { x: Math.round(r.left * k), y: Math.round(r.top * k), w: Math.round(r.width * k), h: Math.round(r.height * k) };
    const sent = JSON.stringify([id, area]);
    if (sent === M.sent) return;
    M.sent = sent;
    window.stage.mirror.area({ deviceId: id, area });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Explorer: the session's folder as a file tree ────────────────────────────────────
  // The Explorer side view shows the selected session's folder (or the folder a new chat starts in,
  // or the open project folder when it has no session)
  // the way VS Code does: folders first, listed when expanded, git status letters and colours, a
  // context menu, inline New File / New Folder / Rename, Delete to the Recycle Bin, and live refresh
  // from the watcher in explorer.rs. Nodes are keyed by normPath so a path from the watcher, from
  // git and from a listing all meet.
  const X = {
    raw: null, // the folder as the session names it
    root: null, // the same folder as the main process canonicalised it
    nodes: new Map(), // normPath -> { path, name, entries: [...] | null, loading, error }
    expanded: new Set(), // normPath of open folders, remembered per root
    selected: null, // normPath of the highlighted row
    git: { files: {}, dirs: {}, ghosts: ExGhosts.build([], ''), repo: null, head: null, busy: false, again: false, timer: null }, // head: { branch, detached, oid } for the branch chip; ghosts: the deleted files (lib/ex-ghosts.js)
    edit: null, // { kind: 'create', parent, parentPath, dir } | { kind: 'rename', key, path, name }
    error: null, // why the root could not be listed
    lost: null, // why live refresh is off
    ver: 0, // bumps on every change the tree must redraw for
    hist: ExHistory.create(), // Undo / Redo of New File / New Folder / Rename / Delete in this root
    histBusy: false, // an Undo or Redo is running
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
  // The Explorer tree's own folder: as explorerRoot, but a session in a subfolder of the window's folder
  // keeps the window's folder, and with no window folder the session's git work tree wins over its cwd.
  // Only the tree uses this; terminal, tools, GitHub and Agents keep explorerRoot.
  const treeRoot = () => SessionModel.explorerFolder(S.project, curSession()) || C.newFor || S.project || null;

  // Called from renderShell on every render: cheap unless the folder changed.
  function syncExplorerRoot() {
    if (A.mode) return;
    const raw = treeRoot();
    if (normPath(raw) === normPath(X.raw)) return;
    X.raw = raw;
    X.root = null;
    X.nodes.clear();
    X.expanded = new Set();
    X.selected = null;
    X.edit = null;
    X.error = null;
    X.lost = null;
    X.hist.clear();
    X.git = { ...X.git, files: {}, dirs: {}, ghosts: ExGhosts.build([], ''), repo: null, head: null };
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
    // Ghost text starts learning the folder now, so it is ready before the first keystroke.
    if (ghostOn()) window.stage.search.suggest({ root: X.root, path: '', prefix: '' }).catch(() => {});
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
    if (want) { X.expanded.add(k); const n = X.nodes.get(k); if ((!n || !n.entries) && !exGhost(p)) loadDir(p); } else X.expanded.delete(k);
    saveExpanded();
    X.ver++;
    dirty();
  }

  // The rows on screen: a depth-first walk of the expanded folders, plus the inline New File / New
  // Folder input where it is being typed. Everything under an ignored folder is ignored too. A file git
  // reports as deleted is a ghost row at the place it had, until it is committed or restored; a folder
  // deleted with everything in it is one ghost folder.
  function exRows() {
    const rows = [];
    const root = X.root && X.nodes.get(exKey(X.root));
    if (!root) return rows;
    const gone = X.git.ghosts;
    const ghost = (g, depth) => {
      const key = exKey(g.path);
      const open = g.dir && X.expanded.has(key);
      rows.push({ key, path: g.path, name: g.name, dir: g.dir, depth, open, git: 'D', ghost: g });
      if (open) for (const c of gone.in(g.rel)) ghost(c, depth + 1);
    };
    const walk = (n, depth, inherit) => {
      if (X.edit && X.edit.kind === 'create' && X.edit.parent === exKey(n.path)) rows.push({ key: '\0new', edit: true, depth, dir: X.edit.dir });
      if (!n.entries) return;
      for (const { entry: e, ghost: g } of ExGhosts.merge(n.entries, gone.in(exRel(n.path)))) {
        if (g) { ghost(g, depth); continue; }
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
    exSyncUndo();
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
    exRenderBranch(has);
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

  // The Explorer's branch bar (panel bottom): the folder's repository's current branch (a detached HEAD shows its
  // commit); hidden outside a repository. Click: the GitHub window's branch menu (github.js ghBranchMenuAt).
  // It follows HEAD through refreshGit, which the watcher runs when .git/HEAD moves.
  function exRenderBranch(has) {
    const btn = $('#exBranch');
    const h = has && X.git.repo ? X.git.head : null;
    const name = !h ? '' : h.branch || (h.oid ? h.oid.slice(0, 7) : '');
    if (btn.hidden !== !name) btn.hidden = !name;
    if (!name) return;
    setText($('#exBranchName'), name);
    btn.title = h.branch ? `Branch: ${h.branch} (switch branch…)` : `Detached HEAD at ${name} (switch branch…)`;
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
    toggle(row, 'ghost', !!r.ghost);
    const editing = !!(X.edit && X.edit.kind === 'rename' && X.edit.key === r.key);
    toggle(row, 'editing', editing);
    for (const g of ['M', 'U', 'A', 'D', 'R', 'C', 'I']) toggle(row, `g-${g}`, r.git === g);
    row.setAttribute('aria-level', String(r.depth + 1));
    if (r.dir) row.setAttribute('aria-expanded', String(r.open)); else row.removeAttribute('aria-expanded');
    row.setAttribute('aria-selected', String(X.selected === r.key));
    const name = row.querySelector('.ex-name');
    if (editing) { if (!name.querySelector('input')) name.replaceChildren(exInput(X.edit.name)); } else setText(name, r.name);
    setText(row.querySelector('.ex-badge'), r.git && r.git !== 'I' ? (r.dir && !r.ghost ? '•' : r.git) : '');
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
    if (!X.edit && (e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'z' || k === 'y') { e.preventDefault(); exStep(k === 'y' || e.shiftKey ? 'redo' : 'undo'); return; }
    }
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
      case 'F2': if (cur && !cur.ghost) exBeginRename(cur); break;
      case 'Delete': if (cur && !cur.ghost) exDelete(cur); break;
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
      if ((!n || !n.entries) && !exGhost(cur)) await loadDir(cur);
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

  // The folder a header button acts on: the selected folder, the selected file's folder (for a ghost, the
  // nearest one still on disk), or the root.
  function exSelDir() {
    const n = X.selected && X.nodes.get(X.selected);
    if (n) return n.path;
    if (X.selected) for (const node of X.nodes.values()) if (node.entries && node.entries.some((x) => x.key === X.selected)) return node.path;
    return X.selected ? exNodeAbove(X.selected).path : X.root;
  }
  // The nearest listed folder above p.
  function exNodeAbove(p) {
    for (let k = exKey(exParent(p)); Paths.isUnder(k, X.root); k = exParent(k)) { const n = X.nodes.get(k); if (n) return n; }
    return X.nodes.get(exKey(X.root)) || { path: X.root };
  }
  function exEntry(p) {
    const k = exKey(p);
    for (const node of X.nodes.values()) if (node.entries) { const e = node.entries.find((x) => x.key === k); if (e) return e; }
    return null;
  }
  // The ghost at p (lib/ex-ghosts.js) when p is not on disk, else null; exDeleted: the deleted file git
  // reports at p, whatever the listing says.
  const exGhost = (p) => { const rel = X.root && exRel(p); const g = rel ? X.git.ghosts.get(rel) : null; return g && !exEntry(p) ? g : null; };
  const exDeleted = (p) => { const rel = X.root && exRel(p); const g = rel ? X.git.ghosts.get(rel) : null; return g && !g.dir ? g : null; };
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
    if (ed.kind === 'create') X.hist.push({ kind: 'create', path: r.path, dir: !!ed.dir });
    else if (!r.unchanged) X.hist.push({ kind: 'rename', from: ed.path, to: r.path, dir: !!ed.dir });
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
    X.hist.push({ kind: 'delete', path: r.path, dir: !!r.dir, at: res.at });
    exDropDocs(r.path);
    await loadDir(exParent(r.path));
    scheduleGit(150);
    X.ver++;
    dirty();
    $('#exTree').focus();
  }
  // Open tabs on a path that went to the Recycle Bin close; one with unsaved changes stays and says the
  // file is gone.
  function exDropDocs(path) {
    const k = exKey(path);
    const under = (key) => key === k || key.startsWith(`${k}\\`);
    for (const d of [...E.docs.values()]) {
      if (!under(d.key)) continue;
      if (d.dirty) { d.missing = true; } else closeFileTab(d.path, { force: true });
    }
    if (X.selected && under(X.selected)) X.selected = null;
  }

  // ── Undo / Redo of Explorer's own New File / New Folder / Rename / Delete (lib/ex-history.js), newest
  // first. Undo of New File / New Folder sends it to the Recycle Bin, Undo of Delete brings the same item
  // back from there; nothing is ever deleted for good. A step that cannot apply (the name is taken, the
  // item left the Recycle Bin, a tab has unsaved changes) says why in the banner and stays on its stack.
  async function exStep(which) {
    const h = X.hist;
    const s = which === 'undo' ? h.nextUndo() : h.nextRedo();
    if (!s || X.histBusy || !X.root) return false;
    const root = X.root;
    const api = window.stage.explorer;
    let r;
    let next = null; // the step as it goes onto the other stack: one sent to the Recycle Bin carries its new at
    let show = null; // the entry to select afterwards
    const dirs = [];
    X.histBusy = true;
    exSyncUndo();
    try {
      if (s.kind === 'rename') {
        const [from, to] = which === 'undo' ? [s.to, s.from] : [s.from, s.to];
        r = await api.rename({ root, from, name: baseName(to) });
        if (r.ok) { if (root === X.root) retargetDocs(from, r.path); show = r.path; }
        dirs.push(exParent(from));
      } else if ((s.kind === 'create') === (which === 'undo')) { // Undo New File / Folder, Redo Delete
        const busy = s.kind === 'create' ? [...E.docs.values()].find((d) => d.dirty && (d.key === exKey(s.path) || d.key.startsWith(`${exKey(s.path)}\\`))) : null;
        if (busy) r = { ok: false, error: `${baseName(busy.path)} has unsaved changes. Save or close it, then Undo again.` };
        else {
          r = await api.trash({ root, path: s.path });
          if (r.ok) { next = { ...s, at: r.at }; if (root === X.root) exDropDocs(s.path); }
        }
        dirs.push(exParent(s.path));
      } else { // Undo Delete, Redo New File / Folder: the same item back from the Recycle Bin
        r = await api.restore({ root, path: s.path, since: s.at });
        if (r.ok) show = r.path;
        dirs.push(exParent(s.path));
      }
    } finally {
      X.histBusy = false;
    }
    if (root !== X.root) return false; // the folder changed meanwhile; its history went with it
    if (!r || !r.ok) {
      showBanner((r && r.error) || `Could not ${which}.`, { key: 'explorer', severity: 'warn' });
      exSyncUndo();
      return false;
    }
    showBanner('', { key: 'explorer' });
    if (which === 'undo') h.undone(next); else h.redone(next);
    for (const d of dirs) await loadDir(d);
    if (show) X.selected = exKey(show);
    scheduleGit(150);
    X.ver++;
    dirty();
    return true;
  }
  function exSyncUndo() {
    const h = X.hist;
    const off = !X.root || X.histBusy;
    for (const [id, verb, step, keys] of [['#exUndo', 'Undo', h.nextUndo(), 'Ctrl+Z'], ['#exRedo', 'Redo', h.nextRedo(), 'Ctrl+Y']]) {
      const b = $(id);
      if (!b) continue;
      const dis = off || !step;
      if (b.disabled !== dis) b.disabled = dis;
      const t = step ? `${verb} ${ExHistory.describe(step)} (${keys})` : `${verb} (${keys})`;
      if (b.title !== t) b.title = t;
    }
  }

  // Brings a ghost back as the last commit has it: one file, or every deleted file in a ghost folder.
  // Git's own restore (the GitHub window's Discard), which first copies a file that turned up there
  // meanwhile to the Recycle Bin. Edits that were staged before the file was deleted are in no commit,
  // so losing them is asked about.
  async function exRestore(g) {
    const root = X.root;
    const repo = X.git.repo;
    if (!root || !repo || X.restoring) return false;
    const staged = g.files.filter((f) => f.staged);
    if (staged.length) {
      const ok = await confirmSheet({
        title: `Restore ${g.name}?`,
        text: staged.length === 1 ? `${baseName(staged[0].path)} had staged changes before it was deleted. The last committed version comes back without them.` : `${staged.length} files had staged changes before they were deleted. The last committed versions come back without them.`,
        buttons: [{ label: 'Restore', value: true, cls: 'primary' }, { label: 'Cancel', value: false }],
      });
      if (!ok || root !== X.root) return false;
    }
    X.restoring = true;
    let r;
    try { r = await window.stage.git.discard(repo, g.files.map((f) => ({ path: f.path, status: 'D' }))); } finally { X.restoring = false; }
    if (G.live) ghSchedule(0);
    if (root !== X.root) return false;
    scheduleGit(0);
    if (!r || !r.ok) { showBanner((r && r.error) || `Could not restore ${g.name}.`, { key: 'explorer', severity: 'warn' }); return false; }
    showBanner('', { key: 'explorer' });
    await loadDir(exNodeAbove(g.path).path);
    const k = exKey(g.path);
    for (const d of [...E.docs.values()]) if (d.key === k || d.key.startsWith(`${k}\\`)) checkDocOnDisk(d);
    X.ver++;
    dirty();
    return true;
  }

  // Right-click menu, the same items as VS Code's Explorer. r is a row, or null for the root. A ghost
  // is not on disk, so it has its own.
  function exMenu(e, r) {
    if (r && r.ghost) {
      const n = r.ghost.files.length;
      UI.menu(e, [
        { label: r.dir ? `Restore Folder (${n} file${n === 1 ? '' : 's'})` : 'Restore File', run: () => exRestore(r.ghost) }, '-',
        { label: 'Copy Path', run: () => window.stage.copy(r.path) }, { label: 'Copy Relative Path', run: () => window.stage.copy(exRelDisplay(r.path)) },
        '-', { label: 'Show in GitHub Window', run: () => window.stage.github.open({ project: X.git.repo }) },
      ], { keepMenus: true });
      return;
    }
    const node = r || { path: X.root, name: baseName(X.root), dir: true, root: true, key: exKey(X.root) };
    const parent = node.dir ? node.path : exParent(node.path);
    UI.menu(e, [
      { label: 'New File…', run: () => exBeginCreate(parent, false) }, { label: 'New Folder…', run: () => exBeginCreate(parent, true) }, '-',
      hasVs() ? { label: 'Open in VS Code', run: () => openVsPath(node.path) } : null, { label: 'Reveal in File Explorer', run: () => window.stage.explorer.reveal(node.path) }, '-',
      { label: 'Copy Path', run: () => window.stage.copy(node.path) }, { label: 'Copy Relative Path', run: () => window.stage.copy(node.root ? '.' : exRelDisplay(node.path)) },
      ...(node.root ? [] : ['-', { label: 'Rename…', run: () => exBeginRename(node), key: 'F2' }, { label: 'Delete', run: () => exDelete(node), key: 'Delete' }]),
    ], { keepMenus: true });
  }
  const exMenuAt = (p) => { const row = [...$('#exTree').children].find((c) => c.dataset.k === exKey(p)); const b = row ? row.getBoundingClientRect() : { left: 60, bottom: 80 }; exMenu({ clientX: b.left + 40, clientY: b.bottom }, p ? exEntry(p) || (row && row._r) || null : null); };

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
      X.git.ghosts = ExGhosts.build(r.deleted, root);
      X.git.repo = r.repo || null;
      X.git.head = r.repo ? { branch: r.branch || null, detached: !!r.detached, oid: r.oid || null } : null;
      X.ver++;
      $('#tabs').dataset.sig = '';
      dirty();
      // A tab on a deleted file: one opened before git answered gets its last version now, and one
      // showing a version whose file is no longer deleted is checked against the disk.
      for (const d of [...E.docs.values()]) {
        if (d.kind === 'error' && d.missing && exDeleted(d.path)) { disposeDoc(d.path); loadDoc(d.path); } else if (d.gone && !exDeleted(d.path)) checkDocOnDisk(d);
      }
    }
    if (X.git.again) { X.git.again = false; scheduleGit(300); }
  }

  // ── Live refresh: the watcher names what changed; only open folders are listed again, open files
  // are checked against the disk, and git runs once the burst is over.
  function onExplorerChanged(ev) {
    if (G.live) ghSchedule(600); // the GitHub tab re-reads its status too
    if (!X.root || normPath(ev.root) !== exKey(X.root)) return;
    if (ev.lost) { X.lost = ev.lost; X.ver++; dirty(); return; }
    if (ev.all || ev.paths.length) window.stage.search.suggestDirty({ root: X.root, paths: ev.paths, all: !!ev.all }).catch(() => {});
    const rootK = exKey(X.root);
    const stale = new Set();
    if (ev.all) { stale.add(rootK); for (const k of X.expanded) stale.add(k); }
    else for (const p of ev.paths) { const pk = exKey(exParent(p)); if (pk === rootK || X.expanded.has(pk)) stale.add(pk); }
    // A closed folder that changed is listed again when it opens, so a file deleted in it is not drawn as still there.
    for (const k of ev.all ? X.nodes.keys() : ev.paths.map((p) => exKey(exParent(p)))) { const n = X.nodes.get(k); if (n && !stale.has(k)) n.entries = null; }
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
    $('#exUndo').addEventListener('click', () => exStep('undo'));
    $('#exRedo').addEventListener('click', () => exStep('redo'));
    $('#exRefresh').addEventListener('click', exRefresh);
    $('#exBranch').addEventListener('click', (e) => {
      e.stopPropagation();
      if (document.querySelector('.gh-drop[data-for="exBranch"]')) { closeCtx(); return; } // a second click closes it
      GHT.ghBranchMenuAt(X.git.repo, e.currentTarget);
    });
    $('#exCollapse').addEventListener('click', () => { X.expanded = new Set(); saveExpanded(); X.ver++; dirty(); });
    $('#exPick').addEventListener('click', (e) => { e.stopPropagation(); showChatTab(); openSessionsMenu(); });
    tree.addEventListener('keydown', exKeydown);
    tree.addEventListener('contextmenu', (e) => { if (e.target === tree) { e.preventDefault(); exMenu(e, null); } });
    tree.addEventListener('click', (e) => { if (e.target === tree && X.selected) { X.selected = null; X.ver++; dirty(); } });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Search: find and replace across the folder's files ────────────────────────────────────
  // The Search side view (Ctrl+Shift+F, Ctrl+Shift+H with Replace open), as VS Code's: a query with
  // Match Case / Whole Word / Regex, files to include / exclude, and results grouped by file. The
  // search runs in the main process (search.rs) over the Explorer's folder; a newer search cancels
  // the older one there, and an answer to an older request is dropped here. Matching and replacing
  // share renderer/lib/search-query.js with main, so the preview shows exactly what Replace writes.
  const Q = {
    query: '', replace: '', include: '', exclude: '', matchCase: false, wholeWord: false, regex: false,
    showReplace: false, showDetails: false,
    res: null, // the last answer: { root, files, fileCount, matchCount, limitHit, opts (the query it ran) }
    error: null, // a bad expression, or why the search failed
    busy: false,
    seq: 0, // bumps per request; an answer to an older one is dropped
    timer: null,
    root: null, // the folder the results (or the running search) belong to
    collapsed: new Set(), // file paths folded shut
    dismissed: new Set(), // file paths and "path|offset" rows the user removed from the list
    sel: null, // the highlighted row's key
    rows: [], // the rows as drawn: { kind: 'file' | 'match', key, f, m }
    ver: 0,
    undo: null, // the last replace, until undone or dismissed: { id (main's batch), docs: [{ key, model, ver, saved }], n, files, root }
  };
  const SR_SAVED = ['query', 'replace', 'include', 'exclude', 'matchCase', 'wholeWord', 'regex', 'showReplace', 'showDetails'];
  const srSave = () => store.set('search', Object.fromEntries(SR_SAVED.map((k) => [k, Q[k]])));
  const srOpts = () => ({ query: Q.query, regex: Q.regex, matchCase: Q.matchCase, wholeWord: Q.wholeWord, include: Q.include, exclude: Q.exclude });
  const srChanged = () => { Q.ver++; dirty(); };

  // Typing searches after a pause; Enter, a toggle or the include / exclude boxes search at once.
  function searchSoon(ms = 300) {
    clearTimeout(Q.timer);
    Q.timer = setTimeout(runSearch, ms);
  }
  async function runSearch() {
    clearTimeout(Q.timer);
    const my = ++Q.seq;
    const root = X.root;
    const opts = srOpts();
    Q.root = root;
    Q.dismissed.clear();
    if (!opts.query || !root) {
      if (Q.busy) window.stage.search.cancel();
      Q.busy = false; Q.res = null; Q.error = null;
      srChanged();
      return;
    }
    // A bad expression is reported here, without a round trip.
    const pre = SearchQuery.buildRegex(opts);
    if (!pre.ok) { if (Q.busy) window.stage.search.cancel(); Q.busy = false; Q.res = null; Q.error = pre.error; srChanged(); return; }
    Q.busy = true;
    Q.error = null;
    srChanged();
    const r = await window.stage.search.find({ root, ...opts });
    if (my !== Q.seq) return; // a newer search owns the panel now
    Q.busy = false;
    if (r.canceled) return;
    if (!r.ok) { Q.res = null; Q.error = r.error || 'The search failed.'; } else { Q.res = { ...r, opts }; Q.error = null; }
    srChanged();
    return Q.res;
  }
  function srClear() {
    clearTimeout(Q.timer);
    Q.seq++;
    if (Q.busy) window.stage.search.cancel();
    Q.busy = false; Q.res = null; Q.error = null; Q.query = ''; Q.sel = null;
    $('#srQuery').value = '';
    srSave();
    srChanged();
    $('#srQuery').focus();
  }

  // Ctrl+Shift+F / Ctrl+Shift+H: the view opens with the editor's one-line selection as the query.
  function openSearch(withReplace) {
    if (A.solo || !S.ui) return;
    const sel = editorSelection();
    if (sel) { Q.query = sel; $('#srQuery').value = sel; srSave(); runSearch(); }
    if (withReplace && !Q.showReplace) { Q.showReplace = true; srSave(); Q.ver++; }
    activate('search');
    const box = withReplace && sel ? $('#srReplace') : $('#srQuery');
    requestAnimationFrame(() => { box.focus(); box.select(); });
  }
  function editorSelection() {
    if (editorTab() !== 'editor' || !E.editor) return null;
    const model = E.editor.getModel();
    const range = E.editor.getSelection();
    if (!model || !range || range.isEmpty()) return null;
    const t = model.getValueInRange(range);
    return t && !/[\r\n]/.test(t) ? t : null;
  }

  // The rows to draw, in order: each file, then its matches unless it is folded.
  function srRows() {
    const rows = [];
    if (!Q.res) return rows;
    for (const f of Q.res.files) {
      if (Q.dismissed.has(f.path)) continue;
      const ms = f.matches.filter((m) => !Q.dismissed.has(`${f.path}|${m.offset}`));
      if (!ms.length) continue;
      rows.push({ kind: 'file', key: f.path, f, ms });
      if (!Q.collapsed.has(f.path)) for (const m of ms) rows.push({ kind: 'match', key: `${f.path}|${m.offset}`, f, m });
    }
    return rows;
  }
  const srReplacing = () => Q.showReplace && !!Q.res;
  // The strip under the summary that offers to undo the last replace until it is undone or dismissed.
  function renderSrUndo() {
    const box = $('#srUndo');
    const u = Q.undo;
    if (box.hidden !== !u) box.hidden = !u;
    if (!u) { box.replaceChildren(); return; }
    box.replaceChildren(
      el('span', { class: 'grow', text: `Replaced ${u.n} in ${u.files} file${u.files === 1 ? '' : 's'}.` }),
      el('button', { class: 'btn sm', onclick: srUndo }, 'Undo'),
      el('button', { class: 'icon-sm', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: () => { Q.undo = null; srChanged(); } }, '×'));
  }

  function renderSearch() {
    if (A.mode) return;
    const panel = panelEl('search');
    if (!panel || panel.hidden) return;
    // The folder changed under the results: search it instead. The last replace stays with its folder.
    if (Q.root !== X.root && X.root && Q.query) runSearch();
    if (Q.undo && Q.undo.root !== X.root) Q.undo = null;
    const showRepl = Q.showReplace;
    const rr = $('#srReplaceRow');
    if (rr.hidden !== !showRepl) rr.hidden = !showRepl;
    $('#srToggleReplace').setAttribute('aria-expanded', String(showRepl));
    const det = $('#srDetails');
    if (det.hidden !== !Q.showDetails) det.hidden = !Q.showDetails;
    $('#srToggleDetails').setAttribute('aria-expanded', String(Q.showDetails));
    for (const [id, on] of [['#srCase', Q.matchCase], ['#srWord', Q.wholeWord], ['#srRegex', Q.regex]]) { toggle($(id), 'on', on); $(id).setAttribute('aria-pressed', String(on)); }
    toggle($('#srQuery').parentElement, 'bad', !!Q.error && !Q.res);
    const results = $('#srResults');
    const sig = `${Q.ver}|${X.root}|${X.raw}|${showRepl}|${Q.replace}`;
    if (results.dataset.sig === sig) return;
    results.dataset.sig = sig;
    Q.rows = srRows();
    const fileRows = Q.rows.filter((r) => r.kind === 'file');
    const total = fileRows.reduce((k, r) => k + r.ms.length, 0);
    const files = fileRows.length;
    const sum = $('#srSummary');
    let text = '';
    let cls = '';
    if (!X.root) text = X.raw ? 'Opening the folder…' : 'Open a folder to search its files.';
    else if (Q.error) { text = Q.error; cls = 'err'; }
    else if (Q.busy) text = 'Searching…';
    else if (Q.res && !files) text = Q.res.matchCount ? 'Every result was dismissed.' : 'No results found. Review the files to include / exclude and your .gitignore files.';
    else if (Q.res) {
      text = `${total} result${total === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}`;
      if (Q.res.limitHit) { text += ' — only the first results are shown; narrow the search.'; cls = 'warn'; }
    }
    sum.className = `sr-summary${cls ? ` ${cls}` : ''}`;
    setText(sum, text);
    renderSrUndo();
    $('#srReplaceAll').disabled = !(srReplacing() && files);
    for (const id of ['#srRefresh', '#srClear', '#srCollapse']) $(id).disabled = !Q.query && !Q.res;
    if (Q.sel && !Q.rows.some((r) => r.key === Q.sel)) Q.sel = null;
    results.replaceChildren(...Q.rows.map((r, i) => (r.kind === 'file' ? srFileRow(r, i) : srMatchRow(r, i))));
  }

  const SR_REPLACE_IC = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3.5h5M2 6.5h3.5"/><rect x="8.5" y="2" width="5.5" height="5.5" rx=".8"/><path d="M4 9.5v2.5h4.5M7 10.5l1.5 1.5L7 13.5"/></svg>';
  const SR_X_IC = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
  const srAct = (title, icon, fn) => el('button', { class: 'icon-sm', title, 'aria-label': title, html: icon, onclick: (e) => { e.stopPropagation(); fn(); } });
  function srFileRow(r, i) {
    const name = baseName(r.f.path);
    const dir = r.f.rel.includes('/') ? r.f.rel.slice(0, r.f.rel.lastIndexOf('/')) : '';
    const kind = fileKind(name);
    const acts = [];
    if (srReplacing()) acts.push(srAct('Replace All in This File', SR_REPLACE_IC, () => srReplace([{ f: r.f, ms: r.ms }], false)));
    acts.push(srAct('Dismiss', SR_X_IC, () => srDismiss(r.key)));
    return el('div', { class: `sr-row file${Q.collapsed.has(r.key) ? '' : ' open'}${Q.sel === r.key ? ' sel' : ''}`, role: 'treeitem', 'aria-expanded': String(!Q.collapsed.has(r.key)), 'data-i': String(i), title: r.f.path },
      el('span', { class: 'ex-chev' }),
      el('span', { class: 'ex-ic', 'data-kind': kind, 'data-glyph': GLYPH[kind] || '', 'aria-hidden': 'true' }),
      el('span', { class: 'sr-name', text: name }),
      el('span', { class: 'sr-dir', text: dir }),
      el('span', { class: 'sr-count', text: String(r.ms.length) }),
      el('span', { class: 'sr-acts' }, ...acts));
  }
  function srMatchRow(r, i) {
    const m = r.m;
    const pre = m.preview.slice(0, m.pcol);
    const hit = m.preview.slice(m.pcol, m.pcol + m.len);
    const post = m.preview.slice(m.pcol + m.len);
    const repl = srReplacing() && Q.replace !== '';
    const mid = repl
      ? [el('del', { text: hit }), el('ins', { text: SearchQuery.replacementFor(m, Q.replace, Q.res.opts.regex) })]
      : [el('mark', { text: hit })];
    const acts = [];
    if (srReplacing()) acts.push(srAct('Replace', SR_REPLACE_IC, () => srReplace([{ f: r.f, ms: [m] }], false)));
    acts.push(srAct('Dismiss', SR_X_IC, () => srDismiss(r.key)));
    return el('div', { class: `sr-row match${Q.sel === r.key ? ' sel' : ''}`, role: 'treeitem', 'data-i': String(i), title: `${m.line}: ${m.preview}` },
      el('span', { class: 'sr-line' }, m.clipped ? '…' : '', pre, ...mid, post),
      el('span', { class: 'sr-acts' }, ...acts));
  }

  function srDismiss(key) {
    const i = Q.rows.findIndex((r) => r.key === key);
    Q.dismissed.add(key);
    if (Q.sel === key) { const next = Q.rows[i + 1] || Q.rows[i - 1]; Q.sel = next ? next.key : null; }
    srChanged();
  }
  function srSelect(key) {
    if (Q.sel === key) return;
    Q.sel = key;
    for (const row of $('#srResults').children) toggle(row, 'sel', Q.rows[Number(row.dataset.i)].key === key);
    const cur = $('#srResults .sr-row.sel');
    if (cur) cur.scrollIntoView({ block: 'nearest' });
  }
  // A match opens its file with the match selected: single click as the preview tab, focus kept in the
  // list; double click (or Enter) pins the tab and moves focus to the editor. A file row folds.
  function srOpen(r, pin) {
    if (r.kind === 'file') { if (Q.collapsed.has(r.key)) Q.collapsed.delete(r.key); else Q.collapsed.add(r.key); srChanged(); return; }
    openAt(r.f.path, r.m, pin);
  }
  function srKeydown(e) {
    const i = Q.rows.findIndex((r) => r.key === Q.sel);
    const r = Q.rows[i];
    const go = (j) => { const t = Q.rows[Math.max(0, Math.min(Q.rows.length - 1, j))]; if (t) srSelect(t.key); };
    if (e.key === 'ArrowDown') { e.preventDefault(); go(i + 1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (i <= 0) $('#srQuery').focus(); else go(i - 1); }
    else if (e.key === 'Home') { e.preventDefault(); go(0); }
    else if (e.key === 'End') { e.preventDefault(); go(Q.rows.length - 1); }
    else if (!r) return;
    else if (e.key === 'Enter') { e.preventDefault(); if (r.kind === 'match') openAt(r.f.path, r.m, true); else srOpen(r); }
    else if (e.key === ' ') { e.preventDefault(); if (r.kind === 'match') openAt(r.f.path, r.m, false); else srOpen(r); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); if (r.kind === 'match') srSelect(r.f.path); else if (!Q.collapsed.has(r.key)) { Q.collapsed.add(r.key); srChanged(); } }
    else if (e.key === 'ArrowRight' && r.kind === 'file' && Q.collapsed.has(r.key)) { e.preventDefault(); Q.collapsed.delete(r.key); srChanged(); }
    else if (e.key === 'Delete') { e.preventDefault(); srDismiss(r.key); }
  }

  // ── Replace. Open files change in their editor (Ctrl+Z undoes it) and a file that had no unsaved
  // changes is saved after; a file with unsaved changes keeps them unsaved. Every other file is
  // rewritten by main, which leaves alone any file changed on disk since the search.
  // targets: [{ f (a result file), ms (its matches to replace) }]. Answers how many were replaced.
  async function srReplace(targets, ask) {
    const res = Q.res;
    if (!res || !targets.length) return 0;
    const replacement = Q.replace;
    const opts = res.opts;
    const n = targets.reduce((k, t) => k + t.ms.length, 0);
    if (ask) {
      const ok = await confirmSheet({
        title: 'Replace All',
        text: `Replace ${n} occurrence${n === 1 ? '' : 's'} across ${targets.length} file${targets.length === 1 ? '' : 's'} with "${replacement}"?`,
        buttons: [{ label: 'Replace', value: 'yes', cls: 'primary' }, { label: 'Cancel', value: null }],
      });
      if (!ok || Q.res !== res) return 0;
    }
    const q = SearchQuery.buildRegex(opts);
    if (!q.ok) return 0;
    let undoId = null;
    const disk = [];
    const problems = [];
    const docs = []; // open documents changed, so Undo can step their models back
    let files = 0;
    let done = 0;
    for (const t of targets) {
      const d = E.docs.get(exKey(t.f.path));
      if (d && d.kind === 'text' && d.model) {
        const wasDirty = d.dirty;
        const k = replaceInModel(d, q.re, opts.regex, replacement, t.ms);
        done += k;
        if (!k) continue;
        files++;
        const saved = !wasDirty && await saveDoc(d.path);
        if (!wasDirty && !saved) problems.push(`${baseName(d.path)}: changed in the editor, not saved`);
        docs.push({ key: d.key, path: d.path, model: d.model, ver: d.model.getAlternativeVersionId(), saved });
        continue;
      }
      // Every match left in the file goes by offset, so dismissed rows stay as they are.
      const all = t.f.matches.length === t.ms.length && !t.f.more;
      disk.push({ path: t.f.path, mtimeMs: t.f.mtimeMs, offsets: all ? undefined : t.ms.map((m) => m.offset) });
    }
    if (disk.length) {
      const r = await window.stage.search.replace({ root: res.root, ...opts, replacement, files: disk });
      if (!r.ok) problems.push(r.error);
      else {
        done += r.count;
        files += r.results.filter((x) => x.ok && x.count).length;
        for (const x of r.results) if (!x.ok) problems.push(`${baseName(x.path || '')}: ${x.error}`);
        if (r.count && r.undoId == null) problems.push('too large to undo');
        undoId = r.undoId;
      }
    }
    // main dropped its earlier batch, so the strip now offers only this replace (or nothing).
    Q.undo = done && (undoId != null || docs.length) ? { id: undoId, docs, n: done, files, root: res.root } : null;
    showBanner(problems.length ? `Replaced ${done}. Not replaced: ${srList(problems)}` : '', { key: 'replace', severity: 'warn' });
    scheduleGit(150);
    await runSearch();
    return done;
  }
  const srList = (xs) => `${xs.slice(0, 3).join(' · ')}${xs.length > 3 ? ` (+${xs.length - 3} more)` : ''}`;
  // Puts back the last replace: main rewrites the files it changed (except any changed on disk since),
  // and each open document steps its model back one undo step if nothing was typed there since.
  async function srUndo() {
    const u = Q.undo;
    if (!u) return 0;
    Q.undo = null;
    srChanged();
    const problems = [];
    let n = 0;
    for (const x of u.docs) {
      const d = E.docs.get(x.key);
      if (!d || d.model !== x.model || d.model.getAlternativeVersionId() !== x.ver) { problems.push(`${baseName(x.path)}: edited since the replace`); continue; }
      d.model.undo();
      n++;
      if (x.saved && !(await saveDoc(d.path))) problems.push(`${baseName(d.path)}: not saved`);
    }
    if (u.id != null) {
      const r = await window.stage.search.undo({ id: u.id });
      if (!r.ok) problems.push(r.error);
      else {
        n += r.count;
        for (const x of r.results) if (!x.ok) problems.push(`${baseName(x.path || '')}: ${x.error}`);
      }
    }
    showBanner(problems.length ? `Undid ${n} file${n === 1 ? '' : 's'}. Not undone: ${srList(problems)}` : '', { key: 'replace', severity: 'warn' });
    scheduleGit(150);
    await runSearch();
    return n;
  }
  // Replaces the chosen matches in an open document's model, found again in the model's current text
  // by line and column (the search read the file from disk). Answers how many it replaced.
  function replaceInModel(d, re, regex, replacement, ms) {
    const model = d.model;
    const want = new Set(ms.map((m) => `${m.line}:${m.col}`));
    const found = SearchQuery.findInText(model.getValue(), re, 100000).matches.filter((m) => want.has(`${m.line}:${m.col}`));
    if (!found.length) return 0;
    const M = E.monaco;
    const edits = found.map((x) => {
      const a = model.getPositionAt(x.offset);
      const b = model.getPositionAt(x.offset + x.len);
      return { range: new M.Range(a.lineNumber, a.column, b.lineNumber, b.column), text: SearchQuery.replacementFor(x, replacement, regex) };
    });
    model.pushStackElement();
    model.pushEditOperations([], edits, () => null);
    model.pushStackElement();
    return found.length;
  }

  function wireSearch() {
    const saved = store.get('search', {});
    for (const k of SR_SAVED) if (saved && typeof saved[k] === typeof Q[k]) Q[k] = saved[k];
    const q = $('#srQuery');
    const rp = $('#srReplace');
    q.value = Q.query;
    rp.value = Q.replace;
    $('#srInclude').value = Q.include;
    $('#srExclude').value = Q.exclude;
    q.addEventListener('input', () => { Q.query = q.value; srSave(); searchSoon(); });
    rp.addEventListener('input', () => { Q.replace = rp.value; srSave(); dirty(); });
    for (const [id, k] of [['#srInclude', 'include'], ['#srExclude', 'exclude']]) {
      const box = $(id);
      box.addEventListener('input', () => { Q[k] = box.value; srSave(); searchSoon(500); });
    }
    const flip = (k) => { Q[k] = !Q[k]; srSave(); runSearch(); };
    $('#srCase').addEventListener('click', () => flip('matchCase'));
    $('#srWord').addEventListener('click', () => flip('wholeWord'));
    $('#srRegex').addEventListener('click', () => flip('regex'));
    $('#srToggleReplace').addEventListener('click', () => { Q.showReplace = !Q.showReplace; srSave(); srChanged(); if (Q.showReplace) requestAnimationFrame(() => rp.focus()); });
    $('#srToggleDetails').addEventListener('click', () => { Q.showDetails = !Q.showDetails; srSave(); srChanged(); if (Q.showDetails) requestAnimationFrame(() => $('#srInclude').focus()); });
    $('#srReplaceAll').addEventListener('click', () => srReplaceAll(true));
    $('#srRefresh').addEventListener('click', runSearch);
    $('#srClear').addEventListener('click', srClear);
    $('#srCollapse').addEventListener('click', () => {
      const files = srRows().filter((r) => r.kind === 'file').map((r) => r.key);
      if (files.every((p) => Q.collapsed.has(p))) Q.collapsed.clear(); else for (const p of files) Q.collapsed.add(p);
      srChanged();
    });
    // Keys inside the form: Enter searches now, Down goes to the results, Alt+C / W / R flip the
    // toggles, Ctrl+Alt+Enter replaces all.
    $('.sr-panel').addEventListener('keydown', (e) => {
      if (!(e.target instanceof HTMLInputElement)) return;
      if (e.altKey && !e.ctrlKey && !e.shiftKey) {
        const k = { c: 'matchCase', w: 'wholeWord', r: 'regex' }[e.key.toLowerCase()];
        if (k) { e.preventDefault(); flip(k); return; }
      }
      if (e.key === 'Enter' && e.ctrlKey && e.altKey) { e.preventDefault(); if (!$('#srReplaceAll').disabled) srReplaceAll(true); return; }
      if (e.key === 'Enter') { e.preventDefault(); runSearch(); return; }
      if (e.key === 'ArrowDown' && (e.target === q || e.target === rp) && Q.rows.length) {
        e.preventDefault();
        if (!Q.sel) Q.sel = Q.rows[0].key;
        Q.ver++;
        renderSearch();
        $('#srResults').focus();
      }
    });
    const results = $('#srResults');
    const rowOf = (e) => { const row = e.target.closest('.sr-row'); return row ? Q.rows[Number(row.dataset.i)] : null; };
    results.addEventListener('click', (e) => { const r = rowOf(e); if (!r) return; srSelect(r.key); srOpen(r, false); });
    results.addEventListener('dblclick', (e) => { const r = rowOf(e); if (r && r.kind === 'match') openAt(r.f.path, r.m, true); });
    results.addEventListener('keydown', srKeydown);
  }
  const srReplaceAll = (ask) => srReplace(srRows().filter((r) => r.kind === 'file').map((r) => ({ f: r.f, ms: r.ms })), ask);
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
  // revealNext: { key, line, col, len } — the match a Search result opened, selected once its model is shown.
  // compare: { key, original } while a conflicted file is shown against its text on disk, or
  // { key, mode: 'merge', original, modified, labels, reveal } while a file's merge-conflict blocks are
  // compared Current against Incoming (diff: that view's diff editor, kept for reuse).
  const E = { monaco: null, loading: null, editor: null, docs: new Map(), focusNext: false, revealNext: null, compare: null, diff: null };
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
  // A stylesheet token (styles.css :root), read once from the document and kept; the fallback is the
  // token's value there, for a name the stylesheet no longer defines. Monaco and xterm take plain colour strings.
  const cssTokens = new Map();
  function cssToken(name, fallback) {
    if (!cssTokens.has(name)) cssTokens.set(name, (getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim() || fallback);
    return cssTokens.get(name);
  }
  // The editor's colours match the stylesheet's tokens; the focus border follows the accent (Settings), and so
  // does the caret once an accent other than the default is chosen (the default keeps Monaco's own caret).
  function dtTheme(accent) {
    const chosen = Theme.normalize(accent);
    const brand = chosen || Theme.DEFAULT;
    const bg = cssToken('--bg', '#1f1f1f');
    return {
      base: 'vs-dark', inherit: true, rules: [],
      colors: {
        'editor.background': bg, 'editor.lineHighlightBackground': cssToken('--surface-2', '#2a2d2e'), 'editorLineNumber.foreground': cssToken('--faint', '#6e6e6e'), 'editorLineNumber.activeForeground': cssToken('--text', '#cccccc'),
        'editor.selectionBackground': '#264f78', 'editorGutter.background': bg, 'minimap.background': bg, 'editorWidget.background': '#202020', 'editorWidget.border': cssToken('--border', '#2b2b2b'),
        'input.background': cssToken('--surface-3', '#313131'), 'focusBorder': brand, 'editorIndentGuide.background1': '#404040', 'editorIndentGuide.activeBackground1': '#707070', 'scrollbarSlider.background': '#79797966',
        ...(chosen && chosen !== Theme.DEFAULT ? { 'editorCursor.foreground': brand } : {}),
      },
    };
  }
  // Redefining a theme under its name and setting it again restyles every editor that uses it.
  function applyMonacoAccent(accent) {
    const m = E.monaco;
    if (!m) return; // not loaded yet: setupMonaco reads the saved accent when it is
    m.editor.defineTheme('dt', dtTheme(accent));
    m.editor.setTheme('dt');
  }
  function setupMonaco(m) {
    m.editor.defineTheme('dt', dtTheme(store.get('accent', null)));
    // The TypeScript service's checks are the heavy part, and without web workers they would run on the
    // UI thread; colouring and editing do not need them.
    const ts = m.languages.typescript;
    if (ts) for (const d of [ts.javascriptDefaults, ts.typescriptDefaults]) d.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true, noSuggestionDiagnostics: true });
    setupMergeLens(m);
    setupGhostText(m);
  }
  // Ghost text: the rest of the line, grey, Tab to take it, Esc to drop it (lib/ghost-text.js). The open
  // file's own lines first, so unsaved edits count, then the project's files (search:suggest, learned by
  // the main process). Only editor tabs: the GitHub viewers and files restored from git get none.
  function ghostOn() { return store.get('ghost.enabled', true); }
  function ghostOpts() { return { inlineSuggest: { enabled: ghostOn(), mode: 'prefix' } }; }
  function setupGhostText(m) {
    m.languages.registerInlineCompletionsProvider('*', {
      async provideInlineCompletions(model, pos, _ctx, token) {
        const none = { items: [] };
        if (!ghostOn()) return none;
        const d = [...E.docs.values()].find((x) => x.model === model);
        if (!d || d.gone) return none;
        const prefix = GhostText.prefixAt(model.getLineContent(pos.lineNumber), pos.column);
        if (!prefix) return none;
        let text = GhostText.fromLines(model.getLinesContent(), pos.lineNumber - 1, prefix);
        if (!text && X.root) {
          const r = await window.stage.search.suggest({ root: X.root, path: d.path, prefix }).catch(() => null);
          if (token.isCancellationRequested) return none;
          text = r && r.ok ? r.text : null;
        }
        if (!text) return none;
        return { items: [{ insertText: text, range: new m.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column) }] };
      },
      freeInlineCompletions() {},
    });
  }
  function ensureEditor() {
    if (E.editor) return E.editor;
    const m = E.monaco;
    E.editor = m.editor.create($('#edHost'), {
      model: null, theme: 'dt', automaticLayout: true, fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace', fontSize: 13, fontLigatures: true,
      minimap: { enabled: true }, renderWhitespace: 'selection', scrollBeyondLastLine: false, smoothScrolling: true, cursorBlinking: 'smooth',
      bracketPairColorization: { enabled: true }, padding: { top: 6 }, mouseWheelZoom: true, roundedSelection: false,
      ...ghostOpts(),
    });
    // The app's shortcuts (SHORTCUTS), bound again inside Monaco, which owns the keys while it has focus.
    bindShortcuts(E.editor, m);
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
  // Opens a file with one Search match selected and scrolled to the middle (renderEditor applies it once
  // the file's model is on screen). pin: a kept tab and the focus in the editor, as a double click.
  function openAt(p, m, pin) {
    E.revealNext = { key: exKey(p), line: m.line, col: m.col, len: m.len };
    openFile(p, { pin: !!pin, focus: !!pin });
    renderEditor(); // already on screen: select it now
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
      const next = S.ui.tabs.slice(0, j).reverse().concat(S.ui.tabs.slice(j)).find((k) => isFileTab(k) || isCliTab(k) || tabSession(k));
      S.ui.file = null;
      if (wasActive) {
        if (next && isFileTab(next)) { S.ui.file = next.slice(FILE.length); S.ui.tab = 'editor'; loadDoc(S.ui.file); }
        else if (next && isCliTab(next)) { S.ui.cli = next; S.ui.tab = 'cli'; }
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
    if (editorTab() === 'cli' && S.ui.cli) { cliClose(S.ui.cli); return; }
    if (S.selected && S.ui.tabs.includes(S.selected)) closeSessionTab(S.selected);
  }
  // The tab strip as drawn: S.ui.tabs, then the untitled DevT Code tab when nothing is selected.
  function tabOrder() {
    const o = [];
    for (const k of S.ui.tabs) if (isFileTab(k) || (isCliTab(k) && CL.panes.has(k)) || tabSession(k)) o.push(k);
    if (!S.selected) o.push('chat');
    return o;
  }
  function activateTab(id) {
    if (id === 'chat') { select(null); showChatTab(); } else if (isFileTab(id)) showFileTab(id.slice(FILE.length), true); else if (isCliTab(id)) showCliTab(id); else { select(id); showChatTab(); }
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
    let r = await window.stage.explorer.read(p);
    if (E.docs.get(k) !== d) return d; // closed meanwhile
    // A file git reports as deleted opens as its last committed version, read-only (d.gone).
    const ghost = !r.ok && r.missing ? exDeleted(p) : null;
    if (ghost) {
      d.gone = true;
      r = await window.stage.git.fileAt(X.git.repo, { rev: 'HEAD', path: ghost.files[0].path });
      if (E.docs.get(k) !== d) return d;
    }
    if (!r.ok) { d.kind = 'error'; d.error = r.error; d.missing = !!r.missing; }
    else {
      d.mtimeMs = r.mtimeMs || 0;
      d.size = r.size;
      if (r.image) { d.kind = 'image'; d.dataUrl = r.dataUrl; } else if (r.binary) d.kind = 'binary'; else if (r.tooLarge) d.kind = 'large';
      else {
        d.kind = 'text';
        d.bom = !!r.bom;
        d.eol = d.gone ? (r.text.includes('\r\n') ? '\r\n' : '\n') : r.eol;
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
      edUndoSync();
      scheduleMerge(d);
    });
    d.mergeDeco = [];
    updateMerge(d);
  }
  function disposeDoc(p) {
    const k = exKey(p);
    const d = E.docs.get(k);
    if (!d) return;
    E.docs.delete(k);
    if (d.sub) d.sub.dispose();
    clearTimeout(d.mergeTimer);
    closeCompare(k);
    if (d.model) { if (E.editor && E.editor.getModel() === d.model) E.editor.setModel(null); d.model.dispose(); }
  }
  // Writes the model back with the file's own BOM and line endings. The main process refuses when the
  // file changed on disk meanwhile; the notice then offers Reload or Overwrite.
  async function saveDoc(p, opts = {}) {
    const d = E.docs.get(exKey(p));
    if (!d || d.kind !== 'text' || !d.model || d.saving || d.gone) return false;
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
    closeCompare(d.key);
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
    closeCompare(d.key);
    $('#tabs').dataset.sig = '';
    renderShell();
    dirty();
  }
  // After a disk change: a clean file reloads quietly, an edited one gets the conflict notice.
  async function checkDocOnDisk(d) {
    if (d.loading) return;
    const r = await window.stage.explorer.stat(d.path);
    if (E.docs.get(d.key) !== d) return;
    if (d.gone) { if (r.ok) { disposeDoc(d.path); loadDoc(d.path); } return; } // the file is back
    if (!r.ok) { if (r.missing && !d.missing) { d.missing = true; renderShell(); } return; }
    if (Math.abs(r.mtimeMs - d.mtimeMs) < 1 && r.size === d.size) { if (d.missing) { d.missing = false; renderShell(); } return; }
    if (d.kind !== 'text' || !d.dirty) reloadDoc(d);
    else { d.conflict = true; if (E.compare && E.compare.key === d.key && !E.compare.mode) openCompare(d); renderShell(); }
  }
  // Compare (from the conflict notice): the file on disk on the left, read-only, and the open document on
  // the right. The right side is the document's own model, so edits there are the unsaved text that
  // Overwrite then saves.
  async function openCompare(d) {
    const r = await window.stage.explorer.read(d.path);
    if (E.docs.get(d.key) !== d || !d.model || !E.monaco) return;
    if (!r.ok || typeof r.text !== 'string') { showBanner(`Could not read ${baseName(d.path)} from disk: ${r.error || 'not a text file'}`); return; }
    const m = E.monaco;
    const eol = r.eol === '\r\n' ? m.editor.EndOfLineSequence.CRLF : m.editor.EndOfLineSequence.LF;
    if (E.compare && E.compare.key === d.key && !E.compare.mode) { E.compare.original.setValue(r.text); E.compare.original.setEOL(eol); return; }
    closeCompare();
    const original = m.editor.createModel(r.text, langFor(d.path));
    original.setEOL(eol);
    ensureDiff().getModifiedEditor().updateOptions({ readOnly: false });
    E.compare = { key: d.key, original };
    E.diff.setModel({ original, modified: d.model });
    renderShell();
  }
  function ensureDiff() {
    if (E.diff) return E.diff;
    const m = E.monaco;
    E.diff = m.editor.createDiffEditor($('#edDiffHost'), {
      theme: 'dt', readOnly: false, originalEditable: false, automaticLayout: true, renderSideBySide: true,
      useInlineViewWhenSpaceIsLimited: false, fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace', fontSize: 13,
      minimap: { enabled: false }, scrollBeyondLastLine: false, renderOverviewRuler: true, renderMarginRevertIcon: true,
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 5, revealLineCount: 20 },
    });
    E.diff.getModifiedEditor().updateOptions(ghostOpts());
    bindShortcuts(E.diff.getModifiedEditor(), m);
    return E.diff;
  }
  // Ends the compare view, of the given document only when a key is passed.
  function closeCompare(key) {
    const c = E.compare;
    if (!c || (key && c.key !== key)) return;
    E.compare = null;
    if (E.diff) { E.diff.setModel(null); E.diff.getModifiedEditor().updateOptions({ readOnly: false }); }
    if (c.reveal) c.reveal.dispose();
    c.original.dispose();
    if (c.mode === 'merge') c.modified.dispose();
  }
  // ── Git merge conflicts, the VS Code way: Current (local) and Incoming (pulled) blocks are coloured,
  // each gets Accept Current / Incoming / Both and Compare lenses, and the notice bar counts them. The
  // markers are re-read from the text (lib/merge-conflicts.js), so a hand edit counts too. d.merge is
  // this; d.conflict is the unrelated "changed on disk" state above.
  const MERGE_SIDES = { current: 'Accept Current Change', incoming: 'Accept Incoming Change', both: 'Accept Both Changes' };
  function setupMergeLens(m) {
    m.editor.registerCommand('dt.mergeAccept', (_acc, key, line, side) => { const d = E.docs.get(key); if (d) mergeAccept(d, side, line); });
    m.editor.registerCommand('dt.mergeCompare', (_acc, key, line) => { const d = E.docs.get(key); if (d) openMergeCompare(d, line); });
    m.languages.registerCodeLensProvider('*', {
      provideCodeLenses(model) {
        const d = [...E.docs.values()].find((o) => o.model === model);
        const blocks = d ? MergeConflicts.parseConflicts(model.getLinesContent()) : [];
        const lenses = [];
        for (const b of blocks) {
          const range = new m.Range(b.start, 1, b.start, 1);
          for (const side of Object.keys(MERGE_SIDES)) lenses.push({ range, command: { id: 'dt.mergeAccept', title: MERGE_SIDES[side], arguments: [d.key, b.start, side] } });
          lenses.push({ range, command: { id: 'dt.mergeCompare', title: 'Compare Changes', arguments: [d.key, b.start] } });
        }
        return { lenses, dispose() {} };
      },
    });
  }
  function scheduleMerge(d) {
    clearTimeout(d.mergeTimer);
    d.mergeTimer = setTimeout(() => { if (E.docs.get(d.key) === d && d.model && !d.model.isDisposed()) updateMerge(d); }, 100);
  }
  // Re-reads the blocks, repaints their colours, and redraws the notice when the count changes.
  function updateMerge(d) {
    const m = E.monaco;
    const blocks = MergeConflicts.parseConflicts(d.model.getLinesContent());
    const was = d.merge ? d.merge.length : 0;
    d.merge = blocks;
    if (blocks.length) d.mergeSeen = true;
    const ruler = (color) => ({ color, position: m.editor.OverviewRulerLane.Full });
    const lines = (a, b, cls, color) => (a <= b ? [{ range: new m.Range(a, 1, b, 1), options: { isWholeLine: true, className: cls, overviewRuler: color ? ruler(color) : undefined, minimap: color ? { color, position: m.editor.MinimapPosition.Inline } : undefined } }] : []);
    const head = (n, cls, text) => ({ range: new m.Range(n, 1, n, d.model.getLineMaxColumn(n)), options: { isWholeLine: true, className: cls, after: { content: text, inlineClassName: 'mc-label' } } });
    const decos = [];
    for (const b of blocks) {
      const curEnd = (b.base || b.sep) - 1;
      decos.push(head(b.start, 'mc-cur-head', ' (Current Change)'));
      decos.push(...lines(b.start + 1, curEnd, 'mc-cur', '#367366'));
      if (b.base) decos.push(...lines(b.base, b.sep - 1, 'mc-base'));
      decos.push(...lines(b.sep + 1, b.end - 1, 'mc-inc', '#395f8f'));
      decos.push(head(b.end, 'mc-inc-head', ' (Incoming Change)'));
    }
    d.mergeDeco = d.model.deltaDecorations(d.mergeDeco || [], decos);
    if (was !== blocks.length) renderShell();
  }
  // One edit that swaps a block (its marker lines too) for the chosen side's lines. Whole lines go, so
  // an empty side leaves no blank line behind.
  function mergeEdit(model, b, side) {
    const m = E.monaco;
    const text = MergeConflicts.resolve(b, side);
    const eol = model.getEOL();
    const last = model.getLineCount();
    if (b.end < last) return { range: new m.Range(b.start, 1, b.end + 1, 1), text: text.length ? text.join(eol) + eol : '' };
    if (!text.length && b.start > 1) return { range: new m.Range(b.start - 1, model.getLineMaxColumn(b.start - 1), b.end, model.getLineMaxColumn(b.end)), text: '' };
    return { range: new m.Range(b.start, 1, b.end, model.getLineMaxColumn(b.end)), text: text.join(eol) };
  }
  // Accepts one side for the block starting at line, or for every block when line is omitted. One undo
  // step; the file is not saved, as in VS Code.
  function mergeAccept(d, side, line) {
    if (!d.model || d.gone) return;
    const blocks = MergeConflicts.parseConflicts(d.model.getLinesContent()).filter((b) => line == null || b.start === line);
    if (!blocks.length) return;
    d.model.pushStackElement();
    d.model.pushEditOperations([], blocks.map((b) => mergeEdit(d.model, b, side)), () => null);
    d.model.pushStackElement();
    clearTimeout(d.mergeTimer);
    updateMerge(d);
  }
  // Moves the cursor to the next (dir 1) or previous (dir -1) block, wrapping around.
  function mergeGo(d, dir) {
    const ed = E.editor;
    if (!ed || ed.getModel() !== d.model || !d.merge || !d.merge.length) return;
    const at = ed.getPosition() ? ed.getPosition().lineNumber : 0;
    const bs = d.merge;
    const b = dir > 0 ? bs.find((x) => x.start > at) || bs[0] : [...bs].reverse().find((x) => x.start < at) || bs[bs.length - 1];
    ed.setPosition({ lineNumber: b.start, column: 1 });
    ed.revealLineInCenter(b.start);
    ed.focus();
  }
  // Compare Changes: every block taken as Current on the left, as Incoming on the right, both read-only.
  // line: the block to scroll to (the first one when omitted).
  function openMergeCompare(d, line) {
    if (!d.model || !E.monaco) return;
    const m = E.monaco;
    const lines = d.model.getLinesContent();
    const blocks = MergeConflicts.parseConflicts(lines);
    if (!blocks.length) return;
    closeCompare();
    const lang = d.model.getLanguageId();
    const original = m.editor.createModel(MergeConflicts.resolveAll(lines, 'current').join('\n'), lang);
    const modified = m.editor.createModel(MergeConflicts.resolveAll(lines, 'incoming').join('\n'), lang);
    const b0 = blocks.find((b) => b.start === line) || blocks[0];
    // Where that block lands on the left: every earlier block shrinks to its Current lines.
    let shift = 0;
    for (const b of blocks) { if (b.start >= b0.start) break; shift += (b.end - b.start + 1) - b.current.length; }
    const target = Math.max(1, b0.start - shift);
    const diff = ensureDiff();
    diff.getModifiedEditor().updateOptions({ readOnly: true });
    E.compare = { key: d.key, mode: 'merge', original, modified, labels: [b0.currentLabel, b0.incomingLabel], reveal: null };
    diff.setModel({ original, modified });
    const c = E.compare;
    c.reveal = diff.onDidUpdateDiff(() => {
      if (E.compare !== c) return;
      diff.getOriginalEditor().revealLineInCenter(target);
      c.reveal.dispose();
      c.reveal = null;
    });
    renderShell();
  }
  // Stages the file (git add) once no markers are left; saves first when it has unsaved edits.
  async function markMergeResolved(d) {
    if (d.dirty && !(await saveDoc(d.path))) return;
    const dir = d.path.slice(0, Math.max(d.path.lastIndexOf('\\'), d.path.lastIndexOf('/')));
    const r = await window.stage.git.markResolved(dir, [d.path]);
    if (!r.ok) { showBanner(`Could not mark ${baseName(d.path)} as resolved: ${r.error}`); return; }
    d.mergeSeen = false;
    scheduleGit(0);
    if (G.live) ghSchedule(0);
    renderShell();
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
        if (E.compare && E.diff && E.diff.getModel() && E.diff.getModel().modified === d.model) closeCompare();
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
    const diffHost = $('#edDiffHost');
    const d = p ? E.docs.get(exKey(p)) : null;
    if (E.compare && (!d || E.compare.key !== d.key)) closeCompare(); // another file is showing
    const comparing = !!(E.compare && d && E.compare.key === d.key);
    if (diffHost.hidden !== !comparing) diffHost.hidden = !comparing;
    renderCrumbs(p, d);
    edUndoSync();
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
    if (comparing) { host.hidden = true; return; }
    host.hidden = false;
    const ed = ensureEditor();
    if (ed.getModel() !== d.model) {
      for (const o of E.docs.values()) if (o.model && o.model === ed.getModel()) o.view = ed.saveViewState();
      ed.setModel(d.model);
      ed.updateOptions({ readOnly: !!d.gone });
      if (d.view) ed.restoreViewState(d.view);
      edUndoSync();
    }
    if (E.revealNext && E.revealNext.key === d.key) {
      const r = E.revealNext;
      E.revealNext = null;
      const model = d.model;
      const start = model.validatePosition({ lineNumber: r.line, column: r.col });
      const end = model.getPositionAt(model.getOffsetAt(start) + r.len);
      const range = new E.monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column);
      ed.setSelection(range);
      ed.revealRangeInCenterIfOutsideViewport(range);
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
    const open = hasVs() && !d.gone ? el('button', { class: 'btn sm', onclick: () => openVsPath(d.path) }, 'Open in VS Code') : null;
    const reveal = d.gone ? null : el('button', { class: 'btn sm', onclick: () => window.stage.explorer.reveal(d.path) }, 'Reveal in File Explorer');
    if (d.kind === 'image') return el('div', { class: 'ed-img' }, el('img', { src: d.dataUrl, alt: name }), el('div', { class: 'small muted', text: `${name} · ${fmtBytes(d.size)}` }));
    const why = d.kind === 'binary' ? 'This file is binary, so it cannot be edited here.'
      : d.kind === 'large' ? `This file is ${fmtBytes(d.size)}, larger than the editor opens here.`
        : d.error || 'This file could not be opened.';
    return el('div', { class: 'ed-msg' }, el('b', { text: name }), el('p', { class: 'muted', text: why }), el('div', { class: 'row' }, open, reveal));
  }
  function renderNotice(box, d) {
    const nMerge = d.merge ? d.merge.length : 0;
    // Merge: blocks left, or none left in a file git still lists as conflicted (or, with no git badges,
    // that had markers here).
    const gitC = !!(X.root && X.git.files[exRel(d.path)] === 'C');
    const ghost = d.gone ? exDeleted(d.path) : null; // null once the deletion is committed
    const merge = d.kind === 'text' && !!d.model && (nMerge > 0 || gitC || (!!d.mergeSeen && !X.git.repo));
    const kind = d.gone ? 'gone' : d.conflict ? 'conflict' : d.missing ? 'missing' : d.saveError ? 'error' : merge ? 'merge' : null;
    const comparing = !!(E.compare && E.compare.key === d.key);
    const sig = kind ? `${kind}|${d.path}|${d.saveError || ''}|${comparing}|${nMerge}|${!!d.dirty}|${E.compare ? E.compare.mode || '' : ''}|${!!ghost}` : '';
    if (box.dataset.sig === sig) { if (box.hidden !== !kind) box.hidden = !kind; return; }
    box.dataset.sig = sig;
    box.hidden = !kind;
    if (!kind) return;
    toggle(box, 'danger', kind === 'error');
    toggle(box, 'merge', kind === 'merge');
    const btn = (label, fn, cls) => el('button', { class: `btn sm${cls ? ` ${cls}` : ''}`, onclick: fn }, label);
    // Compare leads; Overwrite is secondary, since it throws away what changed on disk.
    if (kind === 'gone') box.replaceChildren(el('span', { class: 'grow', text: 'Deleted. This is the last committed version, read-only.' }),
      ...(ghost ? [btn('Restore File', () => { const g = exDeleted(d.path); if (g) exRestore(g); }, 'primary')] : []), btn('Close', () => closeFileTab(d.path, { force: true })));
    else if (kind === 'conflict') box.replaceChildren(el('span', { class: 'grow', text: comparing && !E.compare.mode ? 'Comparing: on disk (left) with your unsaved changes (right).' : 'This file changed on disk since you opened it.' }),
      comparing && !E.compare.mode ? btn('Close Compare', () => { closeCompare(d.key); renderShell(); }, 'primary') : btn('Compare', () => openCompare(d), 'primary'),
      btn('Reload from disk', () => reloadDoc(d)), btn('Overwrite', () => saveDoc(d.path, { force: true })));
    else if (kind === 'merge') {
      const plural = (n) => `${n} merge conflict${n === 1 ? '' : 's'}`;
      const ls = E.compare && E.compare.labels ? E.compare.labels : [];
      if (comparing) box.replaceChildren(el('span', { class: 'grow', text: `Comparing: Current${ls[0] ? ` (${ls[0]})` : ''} on the left, Incoming${ls[1] ? ` (${ls[1]})` : ''} on the right.` }),
        btn('Close Compare', () => { closeCompare(d.key); renderShell(); }, 'primary'));
      else if (nMerge) box.replaceChildren(el('span', { class: 'grow', text: `${plural(nMerge)} in this file.` }),
        btn('‹ Previous', () => mergeGo(d, -1)), btn('Next ›', () => mergeGo(d, 1)),
        btn('Accept All Current', () => mergeAccept(d, 'current')), btn('Accept All Incoming', () => mergeAccept(d, 'incoming')),
        btn('Accept All Both', () => mergeAccept(d, 'both')), btn('Compare', () => openMergeCompare(d), 'primary'));
      else box.replaceChildren(el('span', { class: 'grow', text: d.dirty ? 'All conflicts resolved. Save, then mark the file as resolved.' : 'All conflicts resolved.' }),
        btn(d.dirty ? 'Save and Mark as Resolved' : 'Mark as Resolved', () => markMergeResolved(d), 'primary'));
    } else if (kind === 'missing') box.replaceChildren(el('span', { class: 'grow', text: 'This file was deleted or moved on disk.' }), btn('Save anyway', () => saveDoc(d.path, { force: true }), 'primary'), btn('Close', () => closeFileTab(d.path, { force: true })));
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
    nodes.push(el('span', { class: 'meta', text: meta }), edUndoBox());
    box.replaceChildren(...nodes);
  }
  // Undo / Redo at the end of the breadcrumbs: the open text file's own Monaco undo stack, the same one
  // Ctrl+Z / Ctrl+Y use. Built once and moved into each new crumb row; edUndoSync shows it for a text file
  // in the editor (not an image, a binary or the compare view) and greys out a side with nothing to do.
  function edUndoBox() {
    if (E.undoBox) return E.undoBox;
    const icon = (a, b) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${a}"/><path d="${b}"/></svg>`;
    const run = (cmd) => { if (!E.editor || !E.editor.getModel()) return; E.editor.focus(); E.editor.trigger('toolbar', cmd, null); edUndoSync(); };
    E.undoBox = el('span', { class: 'ed-undo', hidden: true },
      el('button', { class: 'ed-undo-btn', title: 'Undo (Ctrl+Z)', 'aria-label': 'Undo', disabled: true, onclick: () => run('undo'), html: icon('M5 3 2 6l3 3', 'M2 6h7.5a3.5 3.5 0 0 1 0 7H7') }),
      el('button', { class: 'ed-undo-btn', title: 'Redo (Ctrl+Y)', 'aria-label': 'Redo', disabled: true, onclick: () => run('redo'), html: icon('M11 3l3 3-3 3', 'M14 6H6.5a3.5 3.5 0 0 0 0 7H9') }));
    return E.undoBox;
  }
  function edUndoSync() {
    const box = E.undoBox;
    if (!box) return;
    const p = S.ui && S.ui.file;
    const d = p ? E.docs.get(exKey(p)) : null;
    const on = !!(d && d.kind === 'text' && d.model && E.editor && E.editor.getModel() === d.model && !(E.compare && E.compare.key === d.key));
    if (box.hidden !== !on) box.hidden = !on;
    const [u, r] = box.children;
    const cu = on && d.model.canUndo();
    const cr = on && d.model.canRedo();
    if (u.disabled !== !cu) u.disabled = !cu;
    if (r.disabled !== !cr) r.disabled = !cr;
  }

  // A small modal with a question and buttons; resolves with the chosen value, null on Escape or a
  // click outside.
  const confirmSheet = UI.confirm;
  // ─────────────────────────────────────────────────────────

  // ───── GitHub: a GitHub Desktop-style tab ────────────────────────────────────
  // The GitHub Desktop-style tab lives in github.js (window.GitHubTab): it gets what it uses from the page
  // here and hands back what the page calls.
  const GHT = GitHubTab({
    setText, toggle, store, normPath, baseName, showTitle, timeAgo, ago, A, S, editorTab, shown,
    renderTabstrip, X, explorerRoot, scheduleGit, langFor, ensureMonaco, openFile, termOpen, closeMenus, makeResizer,
  });
  const { GH, G, openGithubWindow, ghSync, ghSchedule, ghOpenFor } = GHT;
  // ─────────────────────────────────────────────────────────

  // ───── Terminal: shells in the bottom panel ────────────────────────────────────────────────────
  // VS Code's integrated terminal: each terminal is a group of one or more panes side by side (split),
  // each pane a real shell on a pseudo-terminal in the main process (terminal.rs) drawn by xterm.js.
  // The list on the right switches terminals; the panel title bar has New, Split and Kill. Shells live
  // as long as this page: collapsing the panel keeps them, closing the Terminal tab kills them all.
  const XTERM_BASE = new URL('../node_modules/@xterm/', location.href).href;
  const XTERM_PATHS = { 'xterm': `${XTERM_BASE}xterm/lib/xterm`, 'xterm-fit': `${XTERM_BASE}addon-fit/lib/addon-fit`, 'xterm-links': `${XTERM_BASE}addon-web-links/lib/addon-web-links` };
  // VS Code's dark terminal palette on the panel's background (the stylesheet's --surface / --text, read
  // when the first terminal is made, so after the stylesheet loaded).
  function termTheme() {
    const surface = cssToken('--surface', '#181818');
    const text = cssToken('--text', '#cccccc');
    return {
      background: surface, foreground: text, cursor: text, cursorAccent: surface, selectionBackground: '#264f78',
      black: '#000000', red: '#cd3131', green: '#0dbc79', yellow: '#e5e510', blue: '#2472c8', magenta: '#bc3fbc', cyan: '#11a8cd', white: '#e5e5e5',
      brightBlack: '#666666', brightRed: '#f14c4c', brightGreen: '#23d18b', brightYellow: '#f5f543', brightBlue: '#3b8eea', brightMagenta: '#d670d6', brightCyan: '#29b8db', brightWhite: '#e5e5e5',
    };
  }
  // groups: terminals in list order, each { el, panes, focus }; a pane is { id (the shell's, once it
  // started), xt, fit, host, div, group, size, shell, cwd, exited }. early: output that arrived before
  // its pane learned the shell's id.
  const T = { lib: null, loading: null, groups: [], active: null, byId: new Map(), early: new Map(), creating: 0, fitKey: null };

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
  // shell: 'bash' (Git Bash) or 'cmd' for a chat block's ▶ Run; the default is PowerShell.
  async function termOpen(g, cwd, shell) {
    T.creating++;
    try { return await termOpenNow(g, cwd, shell); } finally { T.creating--; }
  }
  async function termOpenNow(g, cwd, shell) {
    if (!shown('terminal')) activate('terminal');
    let lib;
    try { lib = await ensureXterm(); } catch (e) { showBanner(`Terminal: ${e.message}`); return null; }
    const host = el('div', { class: 'term-pane' });
    const div = el('div', { class: 'term-split', role: 'separator', 'aria-label': 'Resize terminals' });
    const { xt, fit } = termMake(lib);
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
    const r = await window.stage.terminal.create({ cwd: p.cwd, cols: xt.cols, rows: xt.rows, ...(shell ? { shell } : {}) }).catch((e) => ({ ok: false, error: e.message }));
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

  // An xterm.js terminal with the panel's look; links open on Ctrl+click, as in VS Code (the window's
  // open handler sends http(s) to the browser). Shared by the bottom panes and the terminal Claude tabs.
  function termMake(lib) {
    const xt = new lib.Terminal({
      fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace', fontSize: 13, lineHeight: 1.1,
      cursorBlink: true, scrollback: 5000, theme: termTheme(), allowTransparency: false, drawBoldTextInBrightColors: true,
    });
    const fit = new lib.FitAddon();
    xt.loadAddon(fit);
    xt.loadAddon(new lib.WebLinksAddon((e, uri) => { if (e.ctrlKey || e.metaKey) window.open(uri); }));
    return { xt, fit };
  }
  // A pane still on screen: a bottom pane in its group, or a terminal Claude tab not yet closed.
  const termLive = (p) => (p.kind === 'cli' ? CL.panes.get(p.key) === p : !!p.group);

  // Keys, focus, clipboard and resizing for one pane (a bottom pane, or a terminal Claude tab's).
  function termWire(p) {
    const { xt, host } = p;
    xt.onData((d) => {
      if (p.exited) { if (p.kind === 'cli') cliClose(p.key); else termKill(p); return; } // any key closes a pane whose shell has ended
      if (!p.id) return;
      if (p.kind !== 'cli') {
        if (p.held) { p.held.push(d); return; } // keys typed while an Enter waits for its line's echo
        if (d === '\r' && termEnter(p)) return; // `claude` opens in a middle tab instead
        p.typedAt = performance.now();
      }
      window.stage.terminal.write(p.id, d);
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
      if (p.kind === 'cli') { window.stage.terminal.focus(true); return; }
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
    if (text && termLive(p)) p.xt.paste(text);
  }
  // Fits a pane to its box; a hidden pane (panel collapsed, another terminal shown) has no size and keeps its own.
  function termFit(p) {
    PERF.fits++;
    if (!termLive(p) || !p.host.offsetWidth || !p.host.offsetHeight) return;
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
      el('span', {
        class: 'x', role: 'button', tabindex: '0', title: 'Kill Terminal', 'aria-label': 'Kill Terminal',
        onclick: (e) => { e.stopPropagation(); termKill(p); },
        onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); termKill(p); } },
      })));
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
    p.held = null; // an Enter waiting for its echo has nowhere to go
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

  // ▶ Run on a shell block in a finished chat reply: the block runs in the bottom Terminal, in a shell of
  // its language's kind (Git Bash, PowerShell or cmd) in the chat's folder. A pane of that shell and
  // folder sitting at its prompt is reused (the folder its prompt shows now, not the one it started in);
  // otherwise a new one opens and gets the block once its first prompt is on screen. Resolves true once
  // the block was sent.
  const termIdle = (p) => !!p.id && !p.exited && !p.held && p.xt.buffer.active.type === 'normal' && TermCommand.promptIdle(termLine(p.xt), p.shell);
  function termPromptDir(p) {
    if (!termIdle(p)) return null;
    const b = p.xt.buffer.active;
    const above = b.getLine(b.baseY + b.cursorY - 1);
    return TermCommand.promptDir(termLine(p.xt), above ? above.translateToString(true) : '', p.shell);
  }
  // A pane a Run picked is its own until the block has been answered: claimed while its shell starts,
  // then busy until output came after the block and it has sat quiet at its prompt for 500 ms. Its
  // prompt is still on screen right after the write, so a second Run would otherwise type into it too.
  const termRunFree = (p, now) => !p.runClaim && (!p.ranAt || (p.parsedAt > p.ranAt && now - p.parsedAt > 500));
  async function termRun(code, lang) {
    const shell = TermCommand.shellFor(lang);
    const text = shell ? TermCommand.runText(code, lang) : '';
    if (!text) return false;
    const t = chatTarget();
    const cwd = (t && t.cwd) || explorerRoot() || null;
    const now = performance.now();
    let p = cwd ? termPanes().find((q) => q.shell === shell && termRunFree(q, now) && Paths.same(termPromptDir(q), cwd)) : null;
    if (!p) {
      p = await termOpen(null, cwd, shell);
      if (!p) return false;
      p.runClaim = true;
      const ready = !!p.id && (await termReady(p));
      p.runClaim = false;
      if (!ready) return false;
    }
    termShow(p);
    p.ranAt = performance.now();
    window.stage.terminal.write(p.id, text);
    return true;
  }
  // A new pane is ready at its prompt, or (a custom prompt the check does not know) once its first
  // output has been quiet for 800 ms. False when it ended or closed first; 15 s at most.
  function termReady(p) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      const check = () => {
        if (!p.group || p.exited || !p.id) { resolve(false); return; }
        const now = performance.now();
        if (termIdle(p) || (p.parsedAt && now - p.parsedAt > 800) || now - t0 > 15000) { resolve(true); return; }
        setTimeout(check, 100);
      };
      check();
    });
  }

  function termNew() { return termOpen(null); }
  function termSplit() {
    const f = termFocused();
    return f ? termOpen(T.active, f.cwd) : termOpen(null);
  }

  function onTermData({ id, data }) {
    const p = T.byId.get(id);
    if (p) p.xt.write(data, () => { p.parsedAt = performance.now(); }); // on screen now (termEnter waits for it)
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
    if (!code) { if (p.kind === 'cli') cliClose(p.key); else termKill(p); return; }
    p.exited = true;
    p.xt.write(`\r\n\x1b[90m[The process exited with code ${code}. Press any key to close this ${p.kind === 'cli' ? 'tab' : 'terminal'}.]\x1b[0m`);
    if (p.kind === 'cli') { $('#tabs').dataset.sig = ''; renderShell(); } else renderTermList();
  }

  // After the shell's panels move: the Terminal tools show with the Terminal view, and an open Terminal
  // view always has a shell in it.
  function syncTerminal() {
    const on = shown('terminal');
    const tools = $('#termTools');
    if (tools.hidden !== !on) tools.hidden = !on;
    if (!on) { T.fitKey = null; return; }
    if (!T.groups.length && !T.creating) { termOpen(null); return; }
    const key = T.active ? T.active : null;
    if (T.fitKey === key) return;
    T.fitKey = key;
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

  // ── Terminal Claude in a middle tab. Enter on a `claude …` line in a bottom pane cancels that line in
  // the shell (Ctrl+C leaves a fresh prompt) and runs the same line in a new pty shown as a tab beside
  // the session and file tabs ("cli:<n>" entries in S.ui.tabs; S.ui.cli is the active one). Exit code 0
  // closes the tab; closing the tab ends Claude. Never saved: the pty dies with the page.
  const CLI = 'cli:';
  const CL = { panes: new Map(), seq: 0 };
  const isCliTab = (k) => typeof k === 'string' && k.startsWith(CLI);
  const cliTabs = () => (S.ui ? S.ui.tabs.filter(isCliTab) : []);

  // The command line under the cursor, prompt included: the wrapped rows that make it up, stopping at
  // PSReadLine's grey inline prediction (dim or italic cells after the cursor), which Enter does not run.
  function termLine(xt) {
    const b = xt.buffer.active;
    const y = b.baseY + b.cursorY;
    let start = y;
    while (start > 0 && b.getLine(start) && b.getLine(start).isWrapped) start--;
    let end = y;
    while (b.getLine(end + 1) && b.getLine(end + 1).isWrapped) end++;
    let text = '';
    for (let i = start; i <= end; i++) {
      const line = b.getLine(i);
      if (!line) break;
      let cut = line.length;
      if (i >= y) {
        for (let x = i === y ? b.cursorX : 0; x < line.length; x++) {
          const c = line.getCell(x);
          if (c && c.getChars() && (c.isDim() || c.isItalic())) { cut = x; break; }
        }
      }
      text += line.translateToString(i === end || cut < line.length, 0, cut);
      if (cut < line.length) break;
    }
    return text;
  }
  // On Enter in a bottom pane: true when the line runs Claude and was moved to a middle tab.
  function termClaude(p) {
    if (p.xt.buffer.active.type !== 'normal') return false; // a full-screen program owns the keys
    const hit = TermCommand.claudeLine(termLine(p.xt), { win: /^powershell|^pwsh/i.test(p.shell || '') });
    if (!hit) return false;
    window.stage.terminal.write(p.id, '\x03');
    cliOpen(hit.line, hit.cwd || p.cwd);
    return true;
  }
  // termClaude reads the shell's echo, so an Enter typed before the last letters are echoed sees
  // `claud` and would run Claude in the bottom pane. When a keystroke's echo is still in flight, the
  // Enter (and any keys after it) waits until output is on screen and quiet for 15 ms, 200 ms at
  // most, then the line is checked again. Returns true when it took the Enter.
  function termEnter(p) {
    if (termClaude(p)) return true;
    if (!(p.typedAt > (p.parsedAt || 0))) return false; // echo is up to date: an ordinary Enter
    p.held = ['\r'];
    const t0 = performance.now();
    const settle = () => {
      if (!p.held) return; // pane killed meanwhile
      const now = performance.now();
      const echoed = p.parsedAt > p.typedAt && now - p.parsedAt >= 15;
      if (!echoed && now - t0 < 200) { setTimeout(settle, 10); return; }
      const held = p.held;
      p.held = null;
      if (!termLive(p) || !p.id) return;
      if (termClaude(p)) return; // keys typed after that Enter belonged to Claude's startup; drop them
      window.stage.terminal.write(p.id, held.join(''));
    };
    setTimeout(settle, 10);
    return true;
  }

  async function cliOpen(line, cwd) {
    let lib;
    try { lib = await ensureXterm(); } catch (e) { showBanner(`Terminal: ${e.message}`); return null; }
    const key = `${CLI}${++CL.seq}`;
    const host = el('div', { class: 'term-pane cli-pane' });
    const { xt, fit } = termMake(lib);
    const p = { kind: 'cli', key, id: null, xt, fit, host, line, cwd: cwd || null, exited: false };
    CL.panes.set(key, p);
    // The new tab goes right after the one on screen.
    const tab = editorTab();
    const cur = tab === 'editor' && S.ui.file ? FILE + S.ui.file : tab === 'cli' ? S.ui.cli : S.selected;
    const at = cur ? S.ui.tabs.indexOf(cur) : -1;
    S.ui.tabs.splice(at >= 0 ? at + 1 : S.ui.tabs.length, 0, key);
    $('#cliPanes').append(host);
    showCliTab(key);
    xt.open(host);
    termWire(p);
    termFit(p);
    xt.focus();
    const r = await window.stage.terminal.create({ cwd: p.cwd, command: line, cols: xt.cols, rows: xt.rows }).catch((e) => ({ ok: false, error: e.message }));
    if (!termLive(p)) { if (r && r.ok) window.stage.terminal.kill(r.id); return null; } // closed while starting
    if (!r || !r.ok) {
      p.exited = true;
      xt.write(`\x1b[31mClaude could not start: ${(r && r.error) || 'unknown error'}\x1b[0m\r\n`);
      $('#tabs').dataset.sig = '';
      renderShell();
      return p;
    }
    p.id = r.id;
    p.cwd = r.cwd;
    if (r.build) xt.options.windowsPty = { backend: 'conpty', buildNumber: r.build };
    T.byId.set(r.id, p);
    if (T.early.has(r.id)) { xt.write(T.early.get(r.id)); T.early.delete(r.id); }
    window.stage.terminal.resize(r.id, xt.cols, xt.rows);
    $('#tabs').dataset.sig = '';
    renderShell();
    return p;
  }

  function showCliTab(key) {
    if (!CL.panes.has(key)) return;
    S.ui.cli = key;
    S.ui.tab = 'cli';
    saveShell();
    $('#tabs').dataset.sig = '';
    renderShell();
    dirty();
    const p = CL.panes.get(key);
    requestAnimationFrame(() => { if (termLive(p)) p.xt.focus(); });
  }

  // The tab's × (or exit code 0): ends Claude and removes the tab; the neighbour (left first) takes over.
  function cliClose(key) {
    const p = CL.panes.get(key);
    const wasActive = editorTab() === 'cli' && S.ui.cli === key;
    if (p) {
      const hadFocus = p.host.contains(document.activeElement);
      CL.panes.delete(key);
      if (p.id) { window.stage.terminal.kill(p.id); T.byId.delete(p.id); T.early.delete(p.id); }
      if (p.ro) p.ro.disconnect();
      p.xt.dispose();
      p.host.remove();
      if (hadFocus) window.stage.terminal.focus(false);
    }
    const j = S.ui.tabs.indexOf(key);
    if (j >= 0) S.ui.tabs.splice(j, 1);
    if (S.ui.cli === key) {
      S.ui.cli = null;
      const next = j < 0 ? null : S.ui.tabs.slice(0, j).reverse().concat(S.ui.tabs.slice(j)).find((k) => isFileTab(k) || isCliTab(k) || tabSession(k));
      if (!wasActive) S.ui.cli = cliTabs()[0] || null;
      else if (next && isCliTab(next)) { showCliTab(next); return; }
      else if (next && isFileTab(next)) { showFileTab(next.slice(FILE.length), true); return; }
      else { S.ui.tab = 'chat'; if (next && S.selected !== next) { select(next); return; } }
    }
    saveShell();
    $('#tabs').dataset.sig = '';
    renderShell();
    dirty();
  }

  // After the shell's panels move: only the active terminal Claude pane shows (its ResizeObserver fits it).
  function syncCli() {
    const on = shown('cli');
    for (const [k, p] of CL.panes) {
      const vis = on && S.ui.cli === k;
      if (p.host.hidden !== !vis) p.host.hidden = !vis;
    }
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
  // One-off failures share the 'misc' key as errors; config, bridge, Replace All and update news own
  // their keys, so clearing one never hides another's unread message (ui.js banner).
  const showBanner = (text, opts) => UI.banner(text, { key: 'misc', severity: 'error', ...opts });

  function setProject(p) {
    const swap = K.persistsShell && S.ui && normPath(p) !== normPath(S.project);
    if (swap) saveShell(); // under the folder being left
    S.project = p || null;
    if (swap) swapShell();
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
    window.stage.folders.unhide(p); // a folder removed from the list comes back once chosen again
    closeMenus(); // at once: a chosen folder closes the whole sessions pop-up, not only the folder list
    if (S.project && normPath(S.project) === normPath(p)) return;
    const r = await window.stage.window.openFolder(p, { inPlace: !S.project });
    if (!r || !r.ok) { showBanner((r && r.error) || 'Could not open the folder.'); return; }
    if (r.inPlace) setProject(r.path);
  }

  async function openProjectMenu(hint) {
    const menu = $('#projectMenu');
    menu.hidden = false;
    $('#btnProject').setAttribute('aria-expanded', 'true');
    setText($('#pathError'), hint || '');
    $('#pathError').style.color = hint ? 'var(--muted)' : '';
    const list = $('#knownList');
    list.replaceChildren(UI.skeleton('menu', 5));
    S.known = await window.stage.folders.known();
    const kindLabel = { recent: 'recent', repo: 'config', claude: 'has sessions' };
    // Each row has a × that removes the folder from this list (folders.rs hide). Config repos and
    // transcripts stay as they are; pasting or choosing the folder again puts it back.
    const remove = async (e, k, row) => {
      e.stopPropagation();
      const r = await window.stage.folders.hide(k.path);
      if (!r || !r.ok) { $('#pathError').style.color = ''; setText($('#pathError'), (r && r.error) || 'Could not remove the folder.'); return; }
      S.known = S.known.filter((x) => x !== k);
      row.remove();
      if (!list.children.length) list.replaceChildren(el('div', { class: 'small muted menu-note', text: 'No folders. Paste a path or choose one above.' }));
    };
    const rows = S.known.filter((k) => k.exists).map((k) => {
      const row = el('div', { class: 'known-row' });
      row.append(
        el('button', {
          class: `menu-item${S.project && normPath(S.project) === normPath(k.path) ? ' active' : ''}`,
          title: k.path,
          onclick: () => chooseFolder(k.path),
        }, el('span', { class: 'grow' }, el('span', { text: k.name }), el('span', { class: 'sub', text: k.path })), el('span', { class: 'tag', text: kindLabel[k.kind] || k.kind })),
        el('button', { class: 'known-x', type: 'button', title: 'Remove from this list', 'aria-label': `Remove ${k.name} from this list`, text: '×', onclick: (e) => remove(e, k, row) }),
      );
      return row;
    });
    list.replaceChildren(...(rows.length ? rows : [el('div', { class: 'small muted menu-note', text: 'No folders. Paste a path or choose one above.' })]));
  }

  // Also drops any open drop-down (a branch list): the title-bar buttons stop their click, so the
  // document's close-on-outside-click never sees it.
  function closeMenus() {
    closeCtx();
    closeProjectMenu();
    $('#settingsMenu').hidden = true;
    closeFlyouts();
    $('#sessionsMenu').hidden = true;
  }
  // Settings flyouts (Notifications, Advanced): one open at a time, beside the Settings menu, level with
  // the row that opened it and kept inside the window.
  function closeFlyouts() {
    for (const b of document.querySelectorAll('#settingsMenu [data-flyout]')) {
      b.setAttribute('aria-expanded', 'false');
      b.classList.remove('active');
      $(`#${b.dataset.flyout}`).hidden = true;
    }
  }
  function openFlyout(btn) {
    const fly = $(`#${btn.dataset.flyout}`);
    const open = fly.hidden;
    closeFlyouts();
    if (!open) return;
    fly.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    btn.classList.add('active');
    const m = $('#settingsMenu').getBoundingClientRect();
    const r = btn.getBoundingClientRect();
    const left = Math.min(Math.round(m.right + 4), window.innerWidth - fly.offsetWidth - 8);
    const top = Math.min(Math.round(r.top - 8), window.innerHeight - fly.offsetHeight - 8);
    fly.style.left = `${Math.max(8, left)}px`;
    fly.style.top = `${Math.max(8, top)}px`;
  }
  UI.onCloseMenus(closeMenus);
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

  // Accent colour: saved per machine (dt.accent), null for the stylesheet's coral. Lands on the --brand
  // tokens (lib/theme.js) and the editor theme; the other open windows follow through the storage event
  // (boot). Too dark a custom colour is lifted (Theme.readable) so focus rings and the caret stay visible.
  function setAccent(hex) {
    const n = Theme.readable(Theme.normalize(hex));
    if (!n || n === Theme.DEFAULT) store.set('accent', null); else store.set('accent', n);
    applyAccent(n);
  }
  function applyAccent(n) {
    Theme.apply(n);
    applyMonacoAccent(n);
    syncAccentSwatches();
  }
  const accentState = () => {
    const cur = Theme.normalize(store.get('accent', null)) || Theme.DEFAULT;
    return { cur, custom: !Theme.PRESETS.some((p) => p.hex === cur) };
  };
  // The swatch row: one toggle button per preset and a Custom swatch, a label around the native colour
  // input (one tab stop; Space or Enter on it opens the picker). Built when the Settings menu opens; while
  // the picker is open or a swatch has focus the row is only updated in place (syncAccentSwatches) — a
  // rebuild would close the picker and drop the keyboard focus.
  function renderAccentSwatches() {
    const box = $('#accentSwatches');
    if (!box) return;
    const { cur } = accentState();
    const items = Theme.PRESETS.map((p) => el('button', {
      class: 'swatch', type: 'button', 'aria-pressed': 'false', 'aria-label': p.label, title: p.label, 'data-hex': p.hex,
      style: `--sw:${p.hex};--sw-ink:${Theme.inkFor(p.hex)}`, onclick: () => setAccent(p.hex),
    }));
    const pick = el('input', { type: 'color', id: 'accentCustom', 'aria-label': 'Custom accent colour', value: cur });
    pick.addEventListener('input', () => setAccent(pick.value)); // live while the picker is open
    box.replaceChildren(...items, el('label', { class: 'swatch custom' }, pick));
    syncAccentSwatches();
  }
  function syncAccentSwatches() {
    const box = $('#accentSwatches');
    if (!box) return;
    const { cur, custom } = accentState();
    for (const b of box.querySelectorAll('.swatch')) {
      if (!b.classList.contains('custom')) {
        const on = b.dataset.hex === cur;
        toggle(b, 'on', on);
        b.setAttribute('aria-pressed', String(on));
        continue;
      }
      toggle(b, 'on', custom);
      b.title = custom ? `Custom (${cur})` : 'Custom colour…';
      if (custom) { b.style.setProperty('--sw', cur); b.style.setProperty('--sw-ink', Theme.inkFor(cur)); } else { b.style.removeProperty('--sw'); b.style.removeProperty('--sw-ink'); }
      const pick = b.querySelector('input');
      if (pick && pick.value !== cur && document.activeElement !== pick) pick.value = cur; // the picker opens on the current colour
    }
  }

  function renderSettings() {
    renderAccentSwatches();
    const chk = $('#chkFinished');
    chk.checked = !!pref('showFinished');
    chk.onchange = () => { store.set('showFinished', chk.checked); $('#stage').dataset.sig = ''; dirty(); };
    const ghost = $('#chkGhost');
    ghost.checked = ghostOn();
    ghost.onchange = () => {
      store.set('ghost.enabled', ghost.checked);
      if (E.editor) E.editor.updateOptions(ghostOpts());
      if (E.diff) E.diff.getModifiedEditor().updateOptions(ghostOpts());
    };
    for (const k of NOTIFY_KEYS) {
      const box = $(`#chkNotify-${k}`);
      box.checked = notifyPref(k);
      box.onchange = () => { store.set(`notify.${k}`, box.checked); sendNotifyPrefs(); };
    }
    const peer = $('#chkPeer');
    peer.checked = store.get('peer.enabled', true);
    peer.onchange = () => { store.set('peer.enabled', peer.checked); window.stage.codex.setPeer({ enabled: peer.checked }); };
    renderEngineSwitches();
    const auto = $('#chkVscodeAuto');
    auto.checked = vsPref();
    auto.onchange = () => { store.set('vscode.autoUpdate', auto.checked); sendVsPrefs(); };
    for (const k of ENGINES) {
      const box = $(`#chkAuto-${k}`);
      box.checked = engineAutoPref(k);
      box.onchange = () => { store.set(`engines.${k}.autoUpdate`, box.checked); sendEnginePrefs(); };
    }
    const br = $('#chkBridge');
    br.checked = !!(B.status && B.status.enabled);
    br.disabled = !(B.status && B.status.running);
    br.onchange = () => setBridge(br.checked);
    renderBridgeInfo();
    const i = S.info;
    const v = V.status;
    $('#aboutInfo').replaceChildren(...[
      el('div', { text: `Version ${i.version}` }),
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
    showBanner(info.configError || '', { key: 'config', severity: 'error' });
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
    // A flyout row toggles its flyout; any other click inside Settings closes an open one.
    $('#settingsMenu').addEventListener('click', (e) => {
      const b = e.target instanceof Element && e.target.closest('[data-flyout]');
      if (b) openFlyout(b); else closeFlyouts();
    });
    $('#settingsMenu').addEventListener('scroll', closeFlyouts); // a flyout stays level with its row
    document.addEventListener('click', (e) => {
      if (!e.target.closest('.menu')) closeMenus();
      if (!e.target.closest('.menu.ctx')) closeCtx();
      // Narrow windows lay the side panel over the editor; a click elsewhere closes it.
      if (S.ui && S.ui.sideOpen && window.matchMedia('(max-width: 760px)').matches && !e.target.closest('#sidepanel, #actbar, .menu')) setSideOpen(false);
    });
    // The copy icon on every fenced code block (markdown.js draws it). Delegated, so blocks redrawn by
    // innerHTML (the live reply) keep working. textContent is the original text, unescaped.
    document.addEventListener('click', async (e) => {
      const b = e.target instanceof Element && e.target.closest('.code-copy');
      if (!b) return;
      const code = b.parentElement && b.parentElement.querySelector('pre > code');
      if (!code) return;
      let ok = false;
      try { ok = (await window.stage.copy(code.textContent)) !== false; } catch { /* shown on the button */ }
      b.classList.toggle('done', ok);
      b.title = ok ? 'Copied' : 'Copy failed';
      clearTimeout(b._t);
      b._t = setTimeout(() => { b.classList.remove('done'); b.title = 'Copy'; }, 1500);
    });
    // ▶ Run on a shell block in a finished chat reply (markdown.js draws it): runs the block in the
    // bottom Terminal (termRun). Disabled while its shell starts, so a double click runs it once.
    document.addEventListener('click', async (e) => {
      const b = e.target instanceof Element && e.target.closest('.code-run');
      if (!b || b.disabled) return;
      const wrap = b.parentElement;
      const code = wrap && wrap.querySelector('pre > code');
      if (!code) return;
      b.disabled = true;
      let ok = false;
      try { ok = await termRun(code.textContent, wrap.dataset.lang); } catch (err) { showBanner(`Run: ${err.message}`); }
      b.disabled = false;
      b.classList.toggle('done', ok);
      b.title = ok ? 'Sent to the terminal' : 'Could not run';
      clearTimeout(b._t);
      b._t = setTimeout(() => { b.classList.remove('done'); b.title = 'Run in terminal'; }, 1500);
    });
    document.addEventListener('pointerup', () => { chatInput.held = false; });
    document.addEventListener('pointercancel', () => { chatInput.held = false; });
    // No browser menu (Back, Refresh, Save as, Print) on right-click. Our own menus call preventDefault
    // first; text fields keep the native Cut/Copy/Paste menu.
    document.addEventListener('contextmenu', (e) => {
      if (e.defaultPrevented) return;
      const t = e.target instanceof Element ? e.target : null;
      if (t && t.closest('input, textarea, [contenteditable]:not([contenteditable="false"])')) return;
      e.preventDefault();
    });
    window.addEventListener('focus', repinChat);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) repinChat(); });
    document.addEventListener('keydown', (e) => {
      const inTerm = e.target instanceof Element && !!e.target.closest('.term-pane');
      const sc = Shortcuts.find(SHORTCUTS, e, { inTerm });
      if (sc) { e.preventDefault(); sc.run(); return; }
      if (inTerm || e.key !== 'Escape') return; // a terminal's Escape belongs to its shell
      if (drag) { cancelDrag(); return; }
      if (X.edit) { exCancelEdit(); return; }
      if (UI.closeChildCtx()) return; // a menu over a pop-up: the pop-up stays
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
    $('#btnEngines').addEventListener('click', () => { closeMenus(); openGetStarted(); });
    // Stay open: the result shows on the item itself; the pop-up opens only when there is something to do.
    // A CLI check: re-read the engines (newest versions included); Updates opens when there is something to do.
    const checkCli = async (k, info) => {
      setText($(info), 'Checking…');
      const s = await window.stage.engines.status({ force: true }).catch(() => null);
      if (s) onEnginesChanged(s); else renderEngines();
      const e = s && s[k];
      if (e && e.installed && (e.busy || e.available || (k === 'codex' && !e.supported))) { closeMenus(); openUpdates(); }
    };
    $('#btnCheckUpdate').addEventListener('click', async (e) => {
      e.stopPropagation();
      checkCli('claude', '#updateInfo');
    });
    $('#btnCheckCodex').addEventListener('click', (e) => { e.stopPropagation(); checkCli('codex', '#codexUpdateInfo'); });
    for (const k of ENGINES) $(`#btnNews-${k}`).addEventListener('click', () => { closeMenus(); openWhatsNew(k); });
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
      if (box) for (const u of box.querySelectorAll('.user-long')) u._setOpen(S.chatExpand);
      renderTitleRow();
    });
    $('#btnOpenFolder').addEventListener('click', () => { const f = (curSession() || {}).project || C.newFor || S.project; if (f) window.stage.folders.open(f); });
    $('#search').addEventListener('input', (e) => { S.search = e.target.value; dirty(); });

    $('#logFilter').addEventListener('change', (e) => { S.logFilter = e.target.value; rebuildLog(); });
    $('#logSelected').addEventListener('change', (e) => { S.logSelected = e.target.checked; rebuildLog(); });

    wireExplorer();
    wireSearch();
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

  // ───── Shortcuts ────────────────────────────────────────────────────
  // Every keyboard shortcut the page runs, in one table. The document's keydown handler and the Monaco
  // editor (bindShortcuts; Monaco owns the keys while it has focus) both run these entries, so a key does
  // the same thing wherever focus is. Matching rules: lib/shortcuts.js. inTerm: the key also works while a
  // terminal has focus (every other key belongs to its shell). when(ctx): the shortcut applies now; when it
  // does not, the key goes on as if unbound. Ctrl+W, Ctrl+T, Ctrl+1…9 and Ctrl +/−/0 are taken by the shim
  // (stage-tauri.js) before the page's own handlers see them and arrive as stage:key / stage:zoom.
  const SHORTCUTS = [
    { keys: 'Ctrl+`', inTerm: true, run: () => termToggle() }, // show or hide the terminal
    { keys: 'Ctrl+Shift+`', inTerm: true, run: () => termNew() },
    { keys: 'Ctrl+Shift+5', inTerm: true, when: (ctx) => ctx.inTerm || shown('terminal'), run: () => termSplit() },
    { keys: 'Ctrl+J', inTerm: true, run: () => setDockOpen(!S.ui.dockOpen) }, // the bottom panel
    { keys: 'Ctrl+B', run: () => setSideOpen(!S.ui.sideOpen) }, // the side panel
    { keys: 'Ctrl+L', when: () => !!C.ui, run: () => toggleChatFocus() },
    { keys: 'Ctrl+Shift+E', run: () => { activate('explorer'); $('#exTree').focus(); } },
    { keys: 'Ctrl+Shift+F', when: () => !A.solo, run: () => openSearch(false) },
    { keys: 'Ctrl+Shift+H', when: () => !A.solo, run: () => openSearch(true) }, // Search with Replace showing
    { keys: 'Ctrl+S', run: () => { if (editorTab() === 'editor' && S.ui.file) saveDoc(S.ui.file); } },
  ];
  // Ctrl+L: into the chat's text box, showing the chat first; pressed there, back out of it.
  function toggleChatFocus() {
    if (document.activeElement === C.ui.ta) { C.ui.ta.blur(); return; }
    if (!shown('chat')) activate('chat');
    C.ui.ta.focus();
  }
  // Binds the table inside a Monaco editor. Monaco takes the key whether or not when() holds, so a
  // shortcut that does not apply there does nothing, as it would in a text box.
  function bindShortcuts(editor, monaco) {
    for (const sc of SHORTCUTS) {
      if (!sc.binding) sc.binding = Shortcuts.parse(sc.keys);
      editor.addCommand(Shortcuts.monacoKey(sc.binding, monaco), () => { if (!sc.when || sc.when({ inTerm: false })) sc.run(); });
    }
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
    if (C.starting.size) adoptStarted();
    if (C.restoreKey) tryRestore();
  }

  async function boot() {
    Theme.apply(store.get('accent', null)); // before the first paint, so the saved accent never flashes coral
    window.addEventListener('storage', (e) => { if (e.key === 'dt.accent') applyAccent(store.get('accent', null)); }); // changed in another window
    const early = [];
    let ready = false;
    window.stage.onEvents((batch) => { if (ready) batch.forEach(handle); else early.push(...batch); });
    window.stage.chat.onEvent(onChatEvent);
    window.stage.onDownload(onDownload);
    window.stage.chat.onQueue(onQueue);
    window.stage.chat.queueList().then(onQueue).catch(() => {});
    window.stage.chat.onPermission(onPermission);
    window.stage.chat.onPermissionDone(onPermissionDone);
    window.stage.chat.onAutoAllowed(onAutoAllowed);
    if (!A.solo) window.stage.chat.onCutOff(onCutOff);
    window.stage.flutter.onOutput((o) => appendLog(o.cwd, o.text, o.channel));
    window.stage.flutter.onState(onFlutterState);
    window.stage.flutter.onDevicesChanged(() => { if (F.live) devicesSoon(); });
    window.stage.mirror.onState(onMirrorState);
    window.stage.appUpdate.onStatus(onAppUpdateStatus);
    window.stage.vscode.onStatus(onVsStatus);
    window.stage.vscode.onProgress(onVsProgress);
    window.stage.vscode.onInstalled(onVsInstalled);
    window.stage.engines.onChanged(onEnginesChanged);
    window.stage.engines.onProgress(onEnginesProgress);
    window.stage.engines.onNews(onEngineNews);
    window.stage.bridge.onStatus(onBridgeStatus);
    window.stage.explorer.onChanged(onExplorerChanged);
    wireTerminal(); // before the first renderShell, which may start a shell
    window.stage.onKey(keyCommand);
    window.stage.vscode.status().then(onVsStatus);
    window.stage.appUpdate.status().then(onAppUpdateStatus);
    window.stage.engines.status().then((s) => { onEnginesChanged(s); maybeGetStarted(); }).catch(() => {});
    S.ui = loadShell();
    renderShell();
    wireUi();
    await loadMirrors();
    mirrorSync();
    // Chats keep running in the main process across a page reload.
    for (const c of await window.stage.chat.state()) C.chats.set(c.chatId, c);
    const codexLive = await window.stage.codex.state().catch(() => []);
    for (const c of Array.isArray(codexLive) ? codexLive : []) C.chats.set(c.chatId, { ...c, engine: 'codex' });
    const info = await window.stage.init();
    applyInfo(info);
    sendNotifyPrefs();
    sendVsPrefs();
    sendEnginePrefs(); // the first one also starts the engines' update check
    window.stage.engines.news().then(onEngineNews).catch(() => {});
    window.stage.codex.setPeer({ enabled: store.get('peer.enabled', true) }).catch(() => {});
    // Clicking a toast brings the window up on that session, leaving a project filter that hides it.
    window.stage.onFocusSession(({ key }) => {
      const s = S.sessions.get(key);
      if (!s) return;
      if (!inProject(s)) setProject(null);
      select(key);
      showChatTab();
      dirty();
    });
    setText($('#projectLabel'), S.project ? baseName(S.project) : 'All projects');
    showTitle('project');
    if (K.reportsProject) window.stage.window.setProject(S.project); // the app finds the window already on a folder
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
    window.stage.chat.cards().then((l) => l.forEach((p) => { if (!C.asks.has(p.reqId)) onPermission(p); })).catch(() => {});
    if (!A.solo) window.stage.chat.cutOffs().then((l) => l.forEach(onCutOff)).catch(() => {});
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
    // Main windows: mark the GitHub icon while the GitHub window is open.
    if (!A.solo) {
      const setGh = (open) => { if (ghWinOpen === !!open) return; ghWinOpen = !!open; if (S.ui) renderActbar(sideView(), dockView()); };
      window.stage.github.onState(setGh);
      window.stage.github.isOpen().then(setGh).catch(() => {});
      // A conflicted file double-clicked in the GitHub window: open it here, where the merge bar resolves it.
      window.stage.onOpenFile((o) => { if (o && o.path) openFile(o.path, { pin: true, focus: true }); });
    }
    // GitHub window: start on the folder it was opened from, and switch when another folder's icon is pressed.
    if (A.gh) {
      ghOpenFor(W.project);
      window.stage.github.onShow((p) => ghOpenFor(p));
    }
    // Opened from the New session screen's folder choice (?new=1): start on this folder's New session.
    if (W.newSession && W.project && !A.solo) startNewIn(W.project);
    // Reopened at launch: back on its saved chat (Reopened windows, above).
    const restored = K.restore && !A.mode && !A.solo ? await restoreChat() : null;
    C.restoring = false;
    // Opened from a sessions-menu row in another folder (?session=<key>): start on that session.
    if (W.session && !K.restore && !A.solo) { select(W.session); showChatTab(); }
    // Opened for a conflicted file double-clicked in the GitHub window (?open=<file>): show it in the editor.
    if (W.open && !A.solo) openFile(W.open, { pin: true, focus: true });
    // Reopened with nothing open: land on the New session screen for the window's folder,
    // else the folder of the most recently active session.
    if (!A.mode && !A.solo && !C.newFor && !S.selected && S.ui && (S.ui.tab === 'chat' || restored === 'gone')) {
      const f = S.project || ((await liveFolders(recentFolders()))[0] || {}).path;
      if (f) startNewIn(f);
    }
    // Its saved folder was deleted: the Recent folders list, to pick where to carry on.
    if (restored === 'gone') openRecentFolders();
    renderPanel();
    initUsage();
    initMcpLive();
    dirty();
    setInterval(tick, 1000);
  }

  // ───── Title-bar usage meter ────────────────────────────────────────────────────
  // Rows come from usage.rs (5H, Week, then each per-model week such as Fable), pushed on every poll, then
  // Codex's from limits.rs (each window the plan has: 5H, Week, Month). An engine that is not signed in
  // shows nothing; with neither signed in the meter is hidden.
  const UM = { state: null, codex: [], codexAt: 0, codexReady: false, wantLimits: false, on: false };
  const CODEX_USAGE_GAP_MS = 45 * 1000;
  function renderUsage(st) {
    if (st !== undefined) UM.state = st || null;
    const box = $('#usageMeter');
    if (!box) return;
    const m = ChatRules.meterRows(UM.state, UM.codex, engineReadiness());
    if (m.hidden) { box.hidden = true; return; }
    box.hidden = false;
    toggle(box, 'stale', m.stale);
    if (!m.rows.length) { box.replaceChildren(el('span', { class: 'muted', text: m.placeholder })); return; }
    box.replaceChildren(...m.rows.map((r) => {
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
    const ready = engineReadiness();
    const m = ChatRules.meterRows(st, UM.codex, ready);
    if (m.hidden) return '';
    const lines = m.rows.map((r) => `${r.title}: ${Math.round(r.pct)}% used${r.resetsAt ? ` · resets ${new Date(r.resetsAt).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}`);
    if (ready && ready.claude && st) {
      if (st.at) lines.push(`Updated ${fmtDur(Date.now() - st.at)} ago`);
      if (st.error) lines.push(`Last refresh failed: ${st.error}`);
    }
    lines.push('Click for /usage');
    return lines.join('\n');
  }
  // Codex sign-in and plan usage, on each Claude poll and its own minute beat: a status read, whose
  // answer (and engines' changed event) lands in onUsageEngines, which reads the rows once per refresh.
  function codexRows(rows) { UM.codex = Array.isArray(rows) ? rows : []; renderUsage(); }
  function refreshCodexUsage(force) {
    if (!engineOn('codex')) return; // switched off: no status read, no limits read
    if (!force && Date.now() - UM.codexAt < CODEX_USAGE_GAP_MS) return;
    UM.codexAt = Date.now();
    UM.wantLimits = true;
    window.stage.engines.status().then(onUsageEngines).catch(() => {});
  }
  // Engine status known (a refresh, or Get started sign-in/out): rows only while Codex is signed in, read
  // when a refresh asked for them or Codex has just become signed in.
  function onUsageEngines(s) {
    if (!UM.on || !s) return;
    const codex = engineReady(s.codex, 'codex');
    if (!codex) UM.codex = [];
    else if (UM.wantLimits || !UM.codexReady) window.stage.codex.limits().then(codexRows).catch(() => {});
    UM.wantLimits = false;
    UM.codexReady = codex;
    renderUsage();
  }
  function initUsage() {
    const box = $('#usageMeter');
    if (!box || A.solo) return;
    box.addEventListener('mouseenter', () => { box.title = usageTip(); });
    box.addEventListener('click', () => openPopup('usage'));
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPopup('usage'); } });
    window.stage.usage.onUpdate((st) => { renderUsage(st); refreshCodexUsage(); });
    window.stage.usage.get().then(renderUsage).catch(() => {});
    // A live Codex chat also pushes fresh rows as it runs.
    window.stage.codex.onRateLimit((ev) => codexRows(ev && ev.rows));
    UM.on = true;
    refreshCodexUsage(true);
    // Its own minute beat too, for when Claude's poll is slow or never answers (Claude signed out).
    setInterval(() => refreshCodexUsage(), 60 * 1000);
  }
  // ─────────────────────────────────────────────────────────

  // ───── Title-bar MCP meter ────────────────────────────────────────────────────
  // Live MCP server processes of every Claude session on this computer (mcp_live.rs), rescanned every
  // 20 seconds and on focus. Click lists them by session with a Stop button per server.
  const MM = { state: null };
  function renderMcpLive(st) {
    MM.state = st || null;
    const box = $('#mcpMeter');
    if (!box) return;
    if (!st || st.available === false) { box.hidden = true; return; }
    box.hidden = false;
    const n = st.total || 0;
    toggle(box, 'zero', !n);
    toggle(box, 'stale', !!st.error);
    box.replaceChildren(el('span', { class: 'dot' }), el('b', { text: 'MCP' }), el('span', { class: 'n', text: st.loading && !st.at ? '…' : String(n) }));
    if (document.querySelector('.overlay.popup .mcp-live')) drawMcpLive();
  }
  function mcpTip() {
    const st = MM.state;
    if (!st) return '';
    const n = st.total || 0;
    const lines = [`${n} MCP server${n === 1 ? '' : 's'} live in ${st.sessions.length} Claude session${st.sessions.length === 1 ? '' : 's'} on this computer`];
    for (const s of st.sessions) lines.push(`${s.label} (claude.exe ${s.pid}): ${s.servers.map((x) => x.name).join(', ')}`);
    if (st.at) lines.push(`Updated ${fmtDur(Date.now() - st.at)} ago`);
    if (st.error) lines.push(`Last scan failed: ${st.error}`);
    lines.push('Click to view');
    return lines.join('\n');
  }
  // The pop-up's list, redrawn from MM.state after every scan while it is open.
  function drawMcpLive() {
    const body = document.querySelector('.overlay.popup .mcp-live');
    if (!body) return;
    const st = MM.state || { sessions: [] };
    const out = [];
    if (st.error) out.push(el('div', { class: 'pop-err', text: `Last scan failed: ${st.error}` }));
    if (!st.sessions.length) out.push(st.loading ? UI.skeleton('mcp') : el('div', { class: 'muted', text: 'No MCP server process is running on this computer.' }));
    for (const s of st.sessions) {
      out.push(el('div', { class: 'mcp-group' },
        el('h4', { text: `${s.label} · claude.exe ${s.pid} · since ${s.created ? fmtClock(s.created) : '—'}` }),
        ...s.servers.map((m) => el('div', { class: 'prow', title: m.cmd },
          el('div', { class: 'grow' },
            el('div', {}, el('b', { text: m.name }), el('span', { class: 'pill st-connected', text: m.scope })),
            el('div', { class: 'muted small mono', text: `${m.exe} · pid ${m.pid} · running ${fmtDur(Date.now() - m.created)} · ${fmtBytes(m.mem)}` })),
          el('div', { class: 'acts' },
            el('button', { class: 'btn sm danger', onclick: () => stopMcpServer(s, m) }, 'Stop'))))));
    }
    out.push(el('div', { class: 'pop-note', text: 'Stop ends that server process and its children. Its session then shows the server as failed; use /mcp → Reconnect in that session to start it again.' }));
    const remote = el('div', { class: 'mcp-group mcp-remote' });
    out.push(remote);
    body.replaceChildren(...out);
    if (MM.remote) fillMcpRemote(remote, MM.remote);
  }
  function fillMcpRemote(box, list) {
    if (!list.length) { box.replaceChildren(); return; }
    box.replaceChildren(el('h4', { text: 'Remote connectors (chats in this app)' }),
      ...list.map((c) => el('div', { class: 'prow' },
        el('div', { class: 'grow' },
          el('div', {}, el('b', { text: c.cwd ? baseName(c.cwd) : c.chatId })),
          el('div', { class: 'muted small', text: c.servers.map((x) => `${x.name} (${x.type})`).join(', ') })))));
  }
  async function stopMcpServer(s, m) {
    if (!window.confirm(`Stop the MCP server "${m.name}" (pid ${m.pid})?\n\nIt belongs to ${s.label} · claude.exe ${s.pid}. That session will show the server as failed until you reconnect it with /mcp.`)) return;
    const r = await window.stage.mcpLive.stop(m.pid);
    if (!r.ok) showBanner(r.error);
  }
  function openMcpLive() {
    closePopup();
    MM.remote = null;
    const body = el('div', { class: 'pop-body mcp-live' });
    const refresh = () => {
      window.stage.mcpLive.scan().then(renderMcpLive).catch(() => {});
      window.stage.mcpLive.remote().then((list) => { MM.remote = list || []; const box = document.querySelector('.overlay.popup .mcp-remote'); if (box) fillMcpRemote(box, MM.remote); }).catch(() => {});
    };
    const sheet = el('div', { class: 'sheet pop', role: 'dialog', 'aria-label': 'Live MCP servers' },
      el('header', {},
        el('div', {}, el('b', { text: 'Live MCP servers' }), el('span', { class: 'muted small', text: '  every Claude session on this computer' })),
        el('span', { class: 'grow' }),
        el('button', { class: 'btn sm', onclick: refresh }, '↻ Refresh'),
        el('button', { class: 'btn sm', onclick: closePopup }, 'Close')),
      body);
    const ov = el('div', { class: 'overlay popup', onclick: (e) => { if (e.target === ov) closePopup(); } }, sheet);
    document.body.append(ov);
    drawMcpLive();
    refresh();
  }
  function initMcpLive() {
    const box = $('#mcpMeter');
    if (!box || A.solo) return;
    box.addEventListener('mouseenter', () => { box.title = mcpTip(); });
    box.addEventListener('click', openMcpLive);
    box.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openMcpLive(); } });
    window.stage.mcpLive.onUpdate(renderMcpLive);
    window.stage.mcpLive.get().then(renderMcpLive).catch(() => {});
  }
  // ─────────────────────────────────────────────────────────

  // Dev hook used by DT_SCRIPT screenshots.
  window.__dt = {
    office: () => (O.view ? O.view.state() : null),
    // Idle-cost counters since launch: full renders, renderShell runs, terminal fits, label-only ticks,
    // and the office's drawn frames and shadow-casting meshes.
    perf: () => ({ ...PERF, nextChangeIn: (S.nextChangeAt || 0) - Date.now(), office: O.view ? O.view.state() : null }),
    // A bridge status as main would push it (a screenshot run never starts the bridge).
    bridgeStatus: (s) => onBridgeStatus(s),
    // The office's POV and chess, for the headless check: pov(id|null), chess('play'|'resign'|[from, to]).
    pov: (id) => { if (O.view) { if (id === 'chess') O.view.focus('chess'); else O.view.follow(id); paintPov(); } },
    chess: (what, id) => (O.view ? (what === 'play' ? O.view.chess.play(id) : what === 'resign' ? O.view.chess.resign() : O.view.chess.move(what[0], what[1])) : null),
    usage: renderUsage,
    mcpLive: renderMcpLive, openMcpLive,
    select, setProject, activate, setSideOpen, setDockOpen, closeDockTab, openPopup: (kind) => openPopup(kind),
    ui: () => ({ ...S.ui }), curSession, onChatEvent, onPermission, onBridgeStatus,
    viewImage: (path) => viewSentImage({ path }),
    // One transcript item drawn as the chat draws it (a reply's media row included), for the headless check.
    chatItem: (it, cwd) => itemNode(it, 'dt', Date.now(), null, cwd),
    // A graph card's export, without the Save dialog: { svg: length, png: byte length }.
    graphExport: async (card) => {
      const f = graphFile(card.querySelector('.graph-view'));
      return f ? { svg: f.text.length, w: f.w, h: f.h, png: (await graphPng(f)).length } : null;
    },
    firstSession() { const x = visibleSessions(Date.now())[0]; return x && x.s.key; },
    openFile, closeFileTab, saveDoc, key: keyCommand, startNewIn, closeNewTab,
    mirror: { state: () => ({ devices: mirrorDevices(), mirrors: [...F.mirrors.values()], sent: M.sent, text: $('#mrSlot').innerText, error: M.error }), show: () => mirrorShow(mirrorDevice()) },
    // The Flutter project tabs: state() takes an event as main would send it.
    flutter: { state: onFlutterState, output: appendLog, tabs: () => [...F.tabs.keys()], close: flutterTabClose, pick: flutterPickFolder, selected: () => (F.ui ? F.ui.k : null), log: () => { if (FL_DOM.raf) { cancelAnimationFrame(FL_DOM.raf); flushLog(); } return F.ui ? F.ui.log.textContent : ''; } },
    explorer: {
      root: () => X.root, expand: (p) => exToggle(p, true), reveal: exReveal, menu: (p) => exMenuAt(p), beginRename: (p) => exBeginRenameAt(p), beginCreate: (p, dir) => exBeginCreate(p, !!dir),
      rows: () => exRows().filter((r) => !r.edit).map((r) => ({ name: r.name, depth: r.depth, dir: r.dir, git: r.git, ghost: !!r.ghost })),
      git: () => ({ repo: X.git.repo, files: Object.keys(X.git.files).length, dirs: Object.keys(X.git.dirs).length }),
      // Restores the ghost at p (a deleted file, or a deleted folder); resolves true when it came back.
      restore: (p) => { const g = exGhost(p); return g ? exRestore(g) : Promise.resolve(false); },
      // Undo / Redo of the tree's own changes: undo() / redo() resolve true when the step applied.
      undo: () => exStep('undo'), redo: () => exStep('redo'),
      history: () => ({ ...X.hist.sizes(), nextUndo: ExHistory.describe(X.hist.nextUndo()), nextRedo: ExHistory.describe(X.hist.nextRedo()), buttons: { undo: !$('#exUndo').disabled, redo: !$('#exRedo').disabled } }),
    },
    // The Search view: open(replace?), run(query, { regex, matchCase, wholeWord, include, exclude }) resolves
    // with a summary, results() the rows on screen, replaceAll(text) without the confirmation sheet.
    search: {
      open: (replace) => openSearch(!!replace),
      run: async (query, o = {}) => {
        Object.assign(Q, { query: String(query || ''), regex: !!o.regex, matchCase: !!o.matchCase, wholeWord: !!o.wholeWord, include: o.include || '', exclude: o.exclude || '' });
        $('#srQuery').value = Q.query; $('#srInclude').value = Q.include; $('#srExclude').value = Q.exclude;
        const r = await runSearch();
        return r ? { files: r.fileCount, matches: r.matchCount, limitHit: r.limitHit, ms: r.ms } : { error: Q.error };
      },
      results: () => srRows().map((r) => (r.kind === 'file' ? { file: r.f.rel, count: r.ms.length } : { line: r.m.line, col: r.m.col, preview: r.m.preview })),
      summary: () => $('#srSummary').textContent,
      openMatch: (i = 0) => { const r = srRows().filter((x) => x.kind === 'match')[i]; if (r) openAt(r.f.path, r.m, true); return !!r; },
      replaceAll: (text) => { Q.replace = String(text == null ? '' : text); Q.showReplace = true; $('#srReplace').value = Q.replace; return srReplaceAll(false); },
      // The per-file Replace on the i-th file row; undo() presses the strip's Undo.
      replaceFile: (text, i = 0) => { Q.replace = String(text == null ? '' : text); Q.showReplace = true; $('#srReplace').value = Q.replace; const r = srRows().filter((x) => x.kind === 'file')[i]; return r ? srReplace([{ f: r.f, ms: r.ms }], false) : 0; },
      undo: () => srUndo(),
      undoState: () => (Q.undo ? { n: Q.undo.n, files: Q.undo.files, disk: Q.undo.id != null, docs: Q.undo.docs.length, strip: $('#srUndo').textContent, shown: !$('#srUndo').hidden } : null),
    },
    // The editor notice: its text and buttons ({ label, primary }); compare() presses Compare.
    notice: () => { const b = $('#edNotice'); return b.hidden ? null : { text: b.textContent, buttons: [...b.querySelectorAll('button')].map((x) => ({ label: x.textContent, primary: x.classList.contains('primary') })) }; },
    compare: () => { const d = S.ui && S.ui.file ? E.docs.get(exKey(S.ui.file)) : null; return d ? openCompare(d) : null; },
    comparing: () => (E.compare ? { key: E.compare.key, mode: E.compare.mode || null, shown: !$('#edDiffHost').hidden, original: E.compare.original.getValue(), modified: E.compare.modified ? E.compare.modified.getValue() : null } : null),
    cursor: () => { if (!E.editor) return null; const s = E.editor.getSelection(); return s && { line: s.startLineNumber, col: s.startColumn, endLine: s.endLineNumber, endCol: s.endColumn, text: E.editor.getModel() ? E.editor.getModel().getValueInRange(s) : '' }; },
    editor: () => ({ loaded: !!E.monaco, file: S.ui && S.ui.file, docs: [...E.docs.values()].map((d) => ({ path: d.path, kind: d.kind, dirty: d.dirty, eol: d.eol, conflict: d.conflict, missing: d.missing, gone: !!d.gone })) }),
    type: (text) => { if (E.editor) E.editor.trigger('dt', 'type', { text }); },
    // The breadcrumb Undo / Redo pair: shown, and which side can be pressed.
    editorUndo: () => { const b = E.undoBox; return b ? { shown: !b.hidden, undo: !b.children[0].disabled, redo: !b.children[1].disabled } : null; },
    text: () => (E.editor && E.editor.getModel() ? E.editor.getValue() : null),
    github: GHT.dt,
    terminal: {
      list: () => T.groups.map((g) => ({ active: g === T.active, panes: g.panes.map((p) => ({ id: p.id, shell: p.shell, cwd: p.cwd, exited: p.exited, focus: g.focus === p, cols: p.xt.cols, rows: p.xt.rows, w: p.host.offsetWidth })) })),
      create: () => termNew(), split: () => termSplit(), kill: (id) => termKill(id ? T.byId.get(id) : termFocused()), toggle: termToggle,
      write: (id, d) => window.stage.terminal.write(id || (termFocused() || {}).id, d),
      // As if typed into the focused bottom pane (goes through onData, so Enter on `claude` is caught).
      input: (d) => { const p = termFocused(); if (p) p.xt.input(d, true); },
      cli: () => ({ tab: S.ui && editorTab() === 'cli' ? S.ui.cli : null, tabs: cliTabs(), panes: [...CL.panes.values()].map((p) => ({ key: p.key, id: p.id, line: p.line, cwd: p.cwd, exited: p.exited, shown: !p.host.hidden, cols: p.xt.cols, rows: p.xt.rows })) }),
      cliText: (key) => { const p = CL.panes.get(key || (S.ui && S.ui.cli)); if (!p) return null; const b = p.xt.buffer.active; const out = []; for (let i = 0; i < b.length; i++) out.push(b.getLine(i).translateToString(true)); return out.join('\n').trimEnd(); },
      cliClose: (key) => cliClose(key || S.ui.cli),
      text: (id) => { const p = id ? T.byId.get(id) : termFocused(); if (!p) return null; const b = p.xt.buffer.active; const out = []; for (let i = 0; i < b.length; i++) out.push(b.getLine(i).translateToString(true)); return out.join('\n').trimEnd(); },
    },
  };

  boot().catch((e) => showBanner(`Failed to start: ${e.message}`));
})();
