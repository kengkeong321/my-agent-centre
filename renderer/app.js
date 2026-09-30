// Claude Agent Stage — renderer. Holds the session/agent model built from main-process events and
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
  const normPath = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const baseName = (p) => String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');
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

  const S = {
    info: null,
    cfg: null,
    sessions: new Map(),
    selected: null,
    project: store.get('project', null),
    sources: new Set(store.get('sources', ['vscode', 'cli'])),
    search: '',
    activeOnly: false,
    // stick: the chat pane follows the newest item until the user scrolls up.
    activity: { key: null, view: null, timer: null, busy: false, again: false, open: new Set(), plans: [], sql: [], model: null, stick: true },
    layout: null, // dock layout: which panel tabs sit in which area (see Dock)
    zoom: 1, // Agents view zoom, set from storage in wireUi
    pan: { x: 0, y: 0 }, // Agents view offset in screen pixels; reset per session
    log: [],
    logFilter: '',
    logSelected: false,
    known: [],
  };

  const pref = (k) => {
    const v = store.get(k, null);
    if (v != null) return v;
    const ui = (S.cfg && S.cfg.ui) || {};
    return { theme: ui.theme || 'system', layout: ui.layout || 'tree', size: ui.mascotSize || 'large', showFinished: ui.showFinished !== false }[k];
  };
  // Notification switches: config.json "notify" is the default, the Settings menu overrides per machine.
  const NOTIFY_KEYS = ['done', 'needsYou', 'sound'];
  const notifyPref = (k) => {
    const v = store.get(`notify.${k}`, null);
    if (v != null) return v;
    return ((S.cfg && S.cfg.notify) || {})[k] !== false;
  };
  const sendNotifyPrefs = () => window.stage.notifyPrefs(Object.fromEntries(NOTIFY_KEYS.map((k) => [k, notifyPref(k)])));

  function stateDef(name) {
    const d = S.cfg.states[name];
    return d || { label: name, color: hashColor(name), prop: 'dots', anim: 'bob', eyes: 'open' };
  }
  const isActiveState = (name) => stateDef(name).active !== false && name !== 'waiting';
  const agentInfo = (type) => (S.cfg.agents || {})[type] || {};
  const bodyColor = (type) => agentInfo(type).color || hashColor(type || 'agent');
  const badgeOf = (a) => agentInfo(a.agentType).badge || (a.id === 'main' ? 'Lead' : a.agentType || 'Agent');

  function upsertSession(ev) {
    const key = `${ev.source}|${ev.sessionId}`;
    let s = S.sessions.get(key);
    if (!s) {
      s = { key, source: ev.source, sessionId: ev.sessionId, agents: new Map(), lastTs: 0 };
      S.sessions.set(key, s);
    }
    for (const f of ['projectKey', 'project', 'title']) if (ev[f]) s[f] = ev[f];
    if (ev.ts && ev.ts > s.lastTs) s.lastTs = ev.ts;
    return s;
  }

  function onAgent(ev) {
    const s = upsertSession(ev);
    let a = s.agents.get(ev.agentId);
    if (!a) { a = { id: ev.agentId, history: [], ts: 0 }; s.agents.set(ev.agentId, a); }
    if (ev.parentId !== undefined) a.parentId = ev.parentId;
    if (ev.agentType) a.agentType = ev.agentType;
    if (ev.label) a.label = ev.label;
    if (ev.ts < a.ts) return;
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
  function display(s, a, now) {
    const ui = S.cfg.ui;
    const quiet = now - a.ts;
    const staleMs = (ui.staleMinutes || 30) * 60000;
    const limit = a.state === 'thinking' ? staleMs : (ui.idleSeconds || 20) * 1000;
    // A question or plan approval left unanswered in VS Code / a terminal (or answered without a newer
    // event reaching the watcher) would otherwise keep the session "asking" forever and lock the chat.
    if (a.state === 'needs-you' && quiet > staleMs && !pendingFor(s.sessionId)) {
      return { state: 'waiting', detail: 'Asleep — the question was not answered here' };
    }
    if (isActiveState(a.state) && a.state !== 'needs-you' && quiet > limit) {
      const stale = quiet > staleMs;
      return {
        state: 'waiting',
        detail: stale ? 'Asleep — no activity for a long time'
          : a.tool ? `Quiet — waiting for approval, or a slow ${a.tool}?` : 'Quiet — no new activity',
      };
    }
    return { state: a.state, detail: a.detail };
  }

  // A session marked inactive from its right-click menu draws as idle until newer activity arrives.
  // Only the drawing changes: composeMode still reads rawStatus, so a busy session is never sent to twice.
  function sessionStatus(s, now) {
    const st = rawStatus(s, now);
    return st === 'live' && isMarkedInactive(s) ? 'idle' : st;
  }
  const isMarkedInactive = (s) => (store.get('inactiveSessions', {})[s.key] || -1) >= s.lastTs;
  function markInactive(key, on) {
    const s = S.sessions.get(key);
    const marks = { ...store.get('inactiveSessions', {}) };
    delete marks[key];
    if (on && s) marks[key] = s.lastTs;
    store.set('inactiveSessions', Object.fromEntries(Object.entries(marks).slice(-300)));
    dirty();
  }

  function rawStatus(s, now) {
    if (pendingFor(s.sessionId)) return 'ask';
    let live = false;
    for (const a of s.agents.values()) {
      const d = display(s, a, now);
      if (d.state === 'needs-you') return 'ask';
      if (isActiveState(d.state)) live = true;
    }
    return live ? 'live' : 'idle';
  }

  function visibleSessions(now) {
    const q = S.search.trim().toLowerCase();
    const out = [];
    for (const s of S.sessions.values()) {
      if (!S.sources.has(s.source)) continue;
      if (S.project && normPath(s.project) !== normPath(S.project)) continue;
      if (q && !`${s.title || ''} ${s.project || ''}`.toLowerCase().includes(q)) continue;
      const status = sessionStatus(s, now);
      if (S.activeOnly && status === 'idle') continue;
      out.push({ s, status });
    }
    const rank = { ask: 0, live: 1, idle: 2 };
    out.sort((x, y) => rank[x.status] - rank[y.status] || y.s.lastTs - x.s.lastTs);
    return out;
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
    updateComposer();
  }

  // Top-bar "Open in VS Code": opens the selected session, only for VS Code sessions with a folder.
  function renderOpenVs() {
    const s = S.selected && S.sessions.get(S.selected);
    const can = !!(s && s.source === 'vscode' && s.project);
    const b = $('#btnOpenVs');
    if (b.disabled !== !can) b.disabled = !can;
    b.title = can ? `Open this session in VS Code (${baseName(s.project)})` : 'Select a VS Code session to open it';
  }

  function renderSessionList(list, now) {
    const box = $('#sessionList');
    if (!list.length) {
      box.replaceChildren(el('div', { class: 'empty', text: S.sessions.size ? 'No sessions match these filters.' : 'No Claude sessions in the last few hours yet.' }));
      return;
    }
    sync(box, list, (it) => it.s.key, () => {
      const b = el('button', {
        class: 'session-item', onclick: () => select(b.dataset.k),
        oncontextmenu: (e) => { e.preventDefault(); sessionMenu(e, b.dataset.k); },
      },
        el('span', { class: 'live' }), el('span', { class: 'title' }), el('span', { class: 'appr', hidden: true, text: 'Approve' }), el('span', { class: 'count' }),
        el('div', { class: 'meta' }, el('span', { class: 'src' }), el('span', { class: 'txt' })));
      return b;
    }, (node, it) => {
      const s = it.s;
      toggle(node, 'sel', S.selected === s.key);
      const live = node.querySelector('.live');
      toggle(live, 'on', it.status === 'live');
      toggle(live, 'ask', it.status === 'ask');
      setText(node.querySelector('.title'), s.title || 'Untitled session');
      const appr = node.querySelector('.appr');
      const waiting = pendingFor(s.sessionId);
      if (appr.hidden !== !waiting) appr.hidden = !waiting;
      appr.title = waiting ? `${waiting} approval${waiting > 1 ? 's' : ''} waiting in this app` : '';
      const working = [...s.agents.values()].filter((a) => isActiveState(display(s, a, now).state)).length;
      setText(node.querySelector('.count'), s.agents.size > 1 ? `${working}/${s.agents.size}` : '');
      const src = node.querySelector('.src');
      setText(src, (SOURCES.find((x) => x.id === s.source) || { label: s.source }).label);
      src.className = `src ${s.source}`;
      setText(node.querySelector('.txt'), `${baseName(s.project)} · ${timeAgo(s.lastTs)}`);
      node.title = s.project || '';
    });
  }

  // Stage: one session as a tree/grid of characters, or an overview tile per session. The plan and SQL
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
    renderDock();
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

  // ───── Dock: movable tabs ────────────────────────────────────────────────────
  // Every panel is a tab in one of four areas. Dragging a tab onto another area (or its right-click
  // menu) moves it there, and the layout is remembered. Plan, SQL and Flutter only show a tab when the
  // selected session has something for them; an area with no tabs leaves the grid.
  const AREAS = ['left', 'center', 'right', 'bottom'];
  const AREA_NAMES = { left: 'Left', center: 'Middle', right: 'Right', bottom: 'Bottom' };
  const DEFAULT_LAYOUT = {
    left: ['sessions'], center: ['chat', 'agents', 'plan', 'sql'], right: [], bottom: ['activity', 'flutter'],
    active: { left: 'sessions', center: 'chat', bottom: 'activity' },
  };

  const curSession = () => (S.selected && S.sessions.get(S.selected)) || null;
  function visiblePlan() {
    const s = curSession();
    if (!s || S.activity.key !== s.key) return null;
    const p = S.activity.plans[S.activity.plans.length - 1];
    return p && !store.get('hiddenPlans', []).includes(p.id) ? p : null;
  }
  const curSql = () => { const s = curSession(); return s && S.activity.key === s.key ? S.activity.sql : []; };

  const PANELS = {
    sessions: { label: () => 'Sessions', icon: 'list' },
    chat: { label: () => 'Chat', icon: 'chat' },
    agents: { label: () => 'Agents', icon: 'agents' },
    plan: {
      label: () => (visiblePlan() || {}).title || 'Plan', icon: 'doc', closable: true,
      visible: () => !!visiblePlan(),
      title: () => { const p = visiblePlan(); return p ? `${p.title} · ${p.status}` : 'Plan'; },
      flags: () => { const p = visiblePlan(); return p ? [planFlag(p), p.status === 'Awaiting approval' ? 'ask' : null] : []; },
    },
    sql: {
      label: () => `SQL (${curSql().length})`, icon: 'db', title: () => 'SQL written in this chat',
      visible: () => curSql().length > 0,
      flags: () => { const n = curSql().length - sqlSeen(curSession()); return [n > 0 ? `${n} NEW` : null]; },
    },
    activity: { label: () => 'Activity', icon: 'pulse' },
    flutter: { label: () => 'Flutter', icon: 'phone', visible: () => !!F.on },
  };

  // A saved layout keeps its order; panels it doesn't know (added in a later version) go to their default area.
  function loadLayout() {
    const saved = store.get('layout', null);
    const seen = new Set();
    const L = {};
    for (const a of AREAS) {
      const want = saved && Array.isArray(saved[a]) ? saved[a] : DEFAULT_LAYOUT[a];
      L[a] = want.filter((id) => PANELS[id] && !seen.has(id) && seen.add(id));
    }
    for (const a of AREAS) for (const id of DEFAULT_LAYOUT[a]) if (!seen.has(id)) { L[a].push(id); seen.add(id); }
    L.active = { ...DEFAULT_LAYOUT.active, ...((saved && saved.active) || {}) };
    return L;
  }
  const saveLayout = () => store.set('layout', S.layout);
  const areaOf = (id) => AREAS.find((a) => S.layout[a].includes(id)) || null;
  const isVisible = (id) => !PANELS[id].visible || PANELS[id].visible();
  const panelEl = (id) => document.querySelector(`.dpanel[data-panel="${id}"]`);
  const bottomCollapsed = () => $('.log-wrap').classList.contains('collapsed');
  // The left area (Sessions by default) can be hidden with the ☰ button or Ctrl+B; remembered.
  const leftCollapsed = () => !store.get('sideOpen', true);
  function setSideOpen(open) {
    store.set('sideOpen', !!open);
    const b = $('#btnSidebar');
    toggle(b, 'on', !!open);
    b.setAttribute('aria-pressed', String(!!open));
    renderDock();
    dirty();
  }

  function activeIn(a) {
    const vis = S.layout[a].filter(isVisible);
    return vis.includes(S.layout.active[a]) ? S.layout.active[a] : vis[0] || null;
  }
  // On screen right now: the active tab of its area, and not inside a collapsed bottom area.
  function shown(id) {
    const a = areaOf(id);
    return !!a && activeIn(a) === id && !(a === 'bottom' && bottomCollapsed()) && !(a === 'left' && leftCollapsed());
  }

  function activate(id) {
    const a = areaOf(id);
    if (!a) return;
    S.layout.active[a] = id;
    if (a === 'bottom' && bottomCollapsed()) setLogOpen(true);
    if (a === 'left' && leftCollapsed()) setSideOpen(true);
    saveLayout();
    renderDock();
    dirty();
  }

  function moveTab(id, area, index) {
    if (!PANELS[id] || !AREAS.includes(area)) return;
    for (const a of AREAS) S.layout[a] = S.layout[a].filter((x) => x !== id);
    const list = S.layout[area];
    list.splice(index == null ? list.length : Math.max(0, Math.min(index, list.length)), 0, id);
    S.layout.active[area] = id;
    if (area === 'bottom' && bottomCollapsed()) setLogOpen(true);
    if (area === 'left' && leftCollapsed()) setSideOpen(true);
    saveLayout();
    $('#stage').dataset.sig = '';
    renderDock();
    dirty();
  }

  function resetLayout() {
    store.set('layout', null);
    S.layout = loadLayout();
    $('#stage').dataset.sig = '';
    renderDock();
    dirty();
  }

  function renderDock() {
    if (!S.layout) return;
    for (const a of AREAS) {
      const area = $(`.area[data-area="${a}"]`);
      const body = area.querySelector('.area-body');
      const act = activeIn(a);
      for (const id of S.layout[a]) {
        const p = panelEl(id);
        if (p.parentElement !== body) body.append(p);
        if (p.hidden !== (id !== act)) p.hidden = id !== act;
      }
      const vis = S.layout[a].filter(isVisible);
      toggle(area, 'empty', !vis.length);
      renderTabs(area.querySelector('.dock-tabs'), a, vis, act);
    }
    const has = (a) => S.layout[a].some(isVisible);
    const left = has('left') && !leftCollapsed();
    const right = has('right');
    const cols = [left ? 'var(--side-w) 6px' : '', 'minmax(0, 1fr)', right ? '6px var(--panel-w)' : ''].join(' ').trim();
    const dock = $('#dock');
    if (dock.style.gridTemplateColumns !== cols) dock.style.gridTemplateColumns = cols;
    $('.area[data-area="left"]').hidden = !left;
    $('#resizerSide').hidden = !left;
    $('.area[data-area="right"]').hidden = !right;
    $('#resizer').hidden = !right;
    $('.log-wrap').hidden = !has('bottom');
  }

  function renderTabs(bar, area, ids, act) {
    if (drag) return; // never rebuild the tab being dragged (it holds the pointer capture)
    const items = ids.map((id) => {
      const p = PANELS[id];
      return { id, label: p.label(), icon: p.icon, flags: (p.flags ? p.flags() : []).filter(Boolean), title: p.title ? p.title() : p.label(), closable: !!p.closable };
    });
    const sig = JSON.stringify([items, act]);
    if (bar.dataset.sig === sig) return;
    bar.dataset.sig = sig;
    bar.replaceChildren(...items.map((x) => el('button', {
      class: `stab${x.id === act ? ' on' : ''}${x.flags.some((f) => f !== 'ask') ? ' fresh' : ''}${x.flags.includes('ask') ? ' asks' : ''}`,
      role: 'tab', 'aria-selected': String(x.id === act), 'data-id': x.id,
      title: `${x.title} — drag to another area to move it · right-click for more`,
      onclick: () => activate(x.id),
      oncontextmenu: (e) => { e.preventDefault(); tabMenu(e, x.id, area); },
      onpointerdown: (e) => onTabPointerDown(e, x.id),
    }, el('span', { class: `ic ${x.icon}`, 'aria-hidden': 'true' }), el('span', { class: 'lbl', text: x.label }),
    ...x.flags.map((f) => el('span', { class: `flag${f === 'ask' ? ' ask' : ''}`, text: f === 'ask' ? 'Needs approval' : f })),
    x.closable ? el('span', {
      class: 'x', role: 'button', tabindex: '0', title: 'Hide this tab', 'aria-label': `Hide tab ${x.label}`,
      onclick: (e) => { e.stopPropagation(); const p = visiblePlan(); if (p) hidePlanTab(p.id); },
    }, '×') : null)));
  }

  // ── Tab dragging, on pointer events. A copy of the tab follows the cursor on a transform (one
  // style write per frame), drop targets are rects measured once at drag start, and the grid never
  // changes mid-drag: areas with no tabs appear as fixed drop strips laid over the dock's edges.
  let drag = null;
  const DRAG_START_PX = 5;
  const inRect = (r, x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

  function onTabPointerDown(e, id) {
    if (e.button !== 0 || e.target.closest('.x')) return;
    const tab = e.currentTarget;
    const sx = e.clientX;
    const sy = e.clientY;
    const move = (ev) => {
      if (!drag) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < DRAG_START_PX) return;
        beginDrag(tab, id, ev, sx, sy);
      }
      drag.x = ev.clientX;
      drag.y = ev.clientY;
      if (!drag.raf) drag.raf = requestAnimationFrame(dragFrame);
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

  function beginDrag(tab, id, ev, sx, sy) {
    closeCtx();
    const r = tab.getBoundingClientRect();
    const ghost = tab.cloneNode(true);
    ghost.className = 'stab drag-ghost';
    ghost.style.width = `${r.width}px`;
    document.body.append(ghost);
    const dock = $('#dock').getBoundingClientRect();
    const targets = [];
    for (const a of AREAS) {
      const area = $(`.area[data-area="${a}"]`);
      const onScreen = a === 'center' || (!area.hidden && !(a === 'bottom' && $('.log-wrap').hidden));
      if (onScreen) {
        const bar = area.querySelector('.dock-tabs');
        targets.push({
          area: a, el: area, r: area.getBoundingClientRect(), bar: bar.getBoundingClientRect(),
          tabs: [...bar.querySelectorAll('.stab')].map((t) => ({ id: t.dataset.id, r: t.getBoundingClientRect() })),
        });
      } else {
        const zr = a === 'left' ? { left: dock.left + 8, top: dock.top + 8, width: 150, height: dock.height - 16 }
          : a === 'right' ? { left: dock.right - 158, top: dock.top + 8, width: 150, height: dock.height - 16 }
            : { left: dock.left + 8, top: dock.bottom - 88, width: dock.width - 16, height: 80 };
        const zone = el('div', { class: 'drop-zone', text: `${AREA_NAMES[a]} area` });
        Object.assign(zone.style, { left: `${zr.left}px`, top: `${zr.top}px`, width: `${zr.width}px`, height: `${zr.height}px` });
        document.body.append(zone);
        const zb = { left: zr.left, top: zr.top, right: zr.left + zr.width, bottom: zr.top + zr.height };
        targets.push({ area: a, el: zone, r: zb, zone: true, tabs: [] });
      }
    }
    const marker = el('div', { class: 'drop-marker', hidden: true });
    document.body.append(marker);
    tab.classList.add('drag-src');
    document.body.classList.add('tab-dragging');
    drag = { id, tab, ghost, marker, targets, ox: sx - r.left, oy: sy - r.top, x: ev.clientX, y: ev.clientY, raf: 0, key: null, target: null };
    dragFrame();
  }

  function dragFrame() {
    const d = drag;
    if (!d) return;
    d.raf = 0;
    d.ghost.style.transform = `translate3d(${d.x - d.ox}px, ${d.y - d.oy}px, 0)`;
    // Drop strips sit on top of the areas, so they win.
    const hit = d.targets.find((t) => t.zone && inRect(t.r, d.x, d.y)) || d.targets.find((t) => !t.zone && inRect(t.r, d.x, d.y));
    let index = null;
    let mark = null;
    if (hit && !hit.zone) {
      const others = hit.tabs.filter((t) => t.id !== d.id);
      const full = S.layout[hit.area].filter((x) => x !== d.id);
      const before = others.find((t) => d.x < t.r.left + t.r.width / 2);
      if (before) { index = full.indexOf(before.id); mark = before.r.left - 2; }
      else if (others.length) { const last = others[others.length - 1]; index = full.indexOf(last.id) + 1; mark = last.r.right + 1; }
      else mark = hit.bar.left + 8;
    }
    const key = hit ? `${hit.area}|${index}` : '';
    if (key === d.key) return;
    d.key = key;
    for (const t of d.targets) toggle(t.el, 'drop', t === hit);
    d.target = hit ? { area: hit.area, index } : null;
    if (mark == null) { d.marker.hidden = true; return; }
    d.marker.hidden = false;
    d.marker.style.transform = `translate3d(${mark}px, ${hit.bar.top + 5}px, 0)`;
    d.marker.style.height = `${hit.bar.height - 10}px`;
  }

  function endDrag(commit) {
    const d = drag;
    drag = null;
    if (d.raf) cancelAnimationFrame(d.raf);
    d.ghost.remove();
    d.marker.remove();
    for (const t of d.targets) { t.el.classList.remove('drop'); if (t.zone) t.el.remove(); }
    d.tab.classList.remove('drag-src');
    document.body.classList.remove('tab-dragging');
    if (commit && d.target) {
      moveTab(d.id, d.target.area, d.target.index);
      const landed = document.querySelector(`.dock-tabs .stab[data-id="${d.id}"]`);
      if (landed) { landed.classList.add('landed'); setTimeout(() => landed.classList.remove('landed'), 450); }
    } else {
      renderDock();
    }
  }
  const cancelDrag = () => { if (drag) endDrag(false); };

  // Right-click on a tab: move it without dragging.
  function tabMenu(e, id, area) {
    closeCtx();
    const m = el('div', { class: 'menu ctx', role: 'menu', style: `left:${e.clientX}px;top:${e.clientY}px` },
      el('div', { class: 'menu-section', text: `Move “${PANELS[id].label()}” to` }),
      AREAS.filter((a) => a !== area).map((a) => el('button', { class: 'menu-item', role: 'menuitem', onclick: () => { closeCtx(); moveTab(id, a); } }, `${AREA_NAMES[a]} area`)),
      el('hr'),
      el('button', { class: 'menu-item', role: 'menuitem', onclick: () => { closeCtx(); resetLayout(); } }, 'Reset layout'));
    document.body.append(m);
    const r = m.getBoundingClientRect();
    if (r.right > window.innerWidth) m.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`;
    if (r.bottom > window.innerHeight) m.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`;
    m.querySelector('.menu-item').focus();
  }
  // Right-click on a session in the list: mark it inactive (or undo that).
  function sessionMenu(e, key) {
    const s = S.sessions.get(key);
    if (!s) return;
    closeCtx();
    const marked = isMarkedInactive(s);
    const m = el('div', { class: 'menu ctx', role: 'menu', style: `left:${e.clientX}px;top:${e.clientY}px` },
      el('div', { class: 'menu-section', text: s.title || 'Untitled session' }),
      el('button', { class: 'menu-item', role: 'menuitem', onclick: () => { closeCtx(); markInactive(key, !marked); } }, marked ? 'Mark active' : 'Mark inactive'));
    document.body.append(m);
    const r = m.getBoundingClientRect();
    if (r.right > window.innerWidth) m.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`;
    if (r.bottom > window.innerHeight) m.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`;
    m.querySelector('.menu-item').focus();
  }
  function closeCtx() { for (const m of document.querySelectorAll('.menu.ctx')) m.remove(); }
  // ─────────────────────────────────────────────────────────

  // ───── Agents view: zoom and pan ────────────────────────────────────────────────────
  // The Agents view is a canvas: drag (or the plain wheel) moves the whole team anywhere, Ctrl+wheel,
  // Ctrl +/−/0 and the stage-head buttons zoom it. Only the robots move; the stage itself never scrolls.
  const ZOOM_MIN = 0.3;
  const ZOOM_MAX = 2;
  const isAgentsView = () => !!curSession() && shown('agents');

  function applyView() {
    const stage = $('#stage');
    setVar(stage, '--stage-zoom', String(S.zoom));
    setVar(stage, '--pan-x', `${Math.round(S.pan.x)}px`);
    setVar(stage, '--pan-y', `${Math.round(S.pan.y)}px`);
    setText($('#zoomPct'), `${Math.round(S.zoom * 100)}%`);
  }

  // Screen box around every robot card, or null when there are none.
  function cardsBox() {
    const cards = [...$('#stage').querySelectorAll('.agent')];
    if (!cards.length) return null;
    return cards.reduce((b, c) => {
      const r = c.getBoundingClientRect();
      return { l: Math.min(b.l, r.left), t: Math.min(b.t, r.top), r: Math.max(b.r, r.right), b: Math.max(b.b, r.bottom) };
    }, { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity });
  }

  // Zooms while keeping the point under (x, y) — screen coordinates — where it is. The layout recentres
  // the team when its size changes, so the drift is measured on the cards and taken out of the pan.
  function setZoom(next, x, y) {
    const z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(next * 1000) / 1000));
    if (z === S.zoom) return;
    const sr = $('#stage').getBoundingClientRect();
    if (x == null) { x = sr.left + sr.width / 2; y = sr.top + sr.height / 2; }
    const before = cardsBox();
    S.zoom = z;
    store.set('stageZoom', z);
    applyView();
    const after = before && cardsBox();
    if (after) {
      const u = (x - before.l) / Math.max(1, before.r - before.l);
      const v = (y - before.t) / Math.max(1, before.b - before.t);
      S.pan.x += x - (after.l + u * (after.r - after.l));
      S.pan.y += y - (after.t + v * (after.b - after.t));
      applyView();
    }
  }

  function panBy(dx, dy) {
    S.pan.x += dx;
    S.pan.y += dy;
    applyView();
  }

  // Largest zoom (up to 100%) at which every robot fits, with the team centred in the stage.
  function fitZoom() {
    const stage = $('#stage');
    const box = cardsBox();
    if (!box) return;
    const pad = 48;
    const w = (box.r - box.l) / S.zoom;
    const h = (box.b - box.t) / S.zoom;
    setZoom(Math.min(1, (stage.clientWidth - pad) / w, (stage.clientHeight - pad) / h));
    centerTeam();
  }

  function centerTeam() {
    const box = cardsBox();
    if (!box) return;
    const sr = $('#stage').getBoundingClientRect();
    panBy(sr.left + sr.width / 2 - (box.l + box.r) / 2, sr.top + sr.height / 2 - (box.t + box.b) / 2);
  }

  function onZoomKey(dir) {
    if (!isAgentsView()) { window.stage.zoomPage(dir); return; }
    if (dir === 'reset') setZoom(1);
    else setZoom(S.zoom + (dir === 'in' ? 0.1 : -0.1));
  }

  function wireZoom() {
    S.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(store.get('stageZoom', 1)) || 1));
    $('#stageTools').replaceChildren(
      el('div', { class: 'zoom', role: 'group', 'aria-label': 'Zoom' },
        el('button', { class: 'btn sm', title: 'Zoom out (Ctrl + −, or Ctrl + scroll down)', 'aria-label': 'Zoom out', onclick: () => onZoomKey('out') }, '−'),
        el('button', { id: 'zoomPct', class: 'btn sm pct', title: 'Reset to 100% (Ctrl + 0)', onclick: () => onZoomKey('reset') }, '100%'),
        el('button', { class: 'btn sm', title: 'Zoom in (Ctrl + +, or Ctrl + scroll up)', 'aria-label': 'Zoom in', onclick: () => onZoomKey('in') }, '+'),
        el('button', { class: 'btn sm', title: 'Fit every agent in view and centre it', onclick: fitZoom }, 'Fit')));
    applyView();
    $('#stage').addEventListener('wheel', (e) => {
      if (!isAgentsView()) return;
      e.preventDefault();
      const k = e.deltaMode === 1 ? 16 : 1;
      if (e.ctrlKey) setZoom(S.zoom * Math.exp(-e.deltaY * k * 0.0015), e.clientX, e.clientY);
      else if (e.shiftKey && !e.deltaX) panBy(-e.deltaY * k, 0);
      else panBy(-e.deltaX * k, -e.deltaY * k);
    }, { passive: false });
    window.stage.onZoom(onZoomKey);
    wirePan();
  }

  // Drag with the left (or middle) mouse button to move the team. A press that moves less than a few
  // pixels is left alone, so clicking a "Needs you" robot still works.
  function wirePan() {
    const stage = $('#stage');
    let drag = null;
    stage.addEventListener('pointerdown', (e) => {
      if (!isAgentsView() || (e.button !== 0 && e.button !== 1) || e.target.closest('button, a, input, select')) return;
      if (e.button === 1) e.preventDefault();
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, px: S.pan.x, py: S.pan.y, moved: false };
    });
    stage.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved) {
        if (Math.abs(dx) + Math.abs(dy) < 4) return;
        drag.moved = true;
        try { stage.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
        stage.classList.add('panning');
      }
      S.pan.x = drag.px + dx;
      S.pan.y = drag.py + dy;
      applyView();
    });
    let justPanned = false;
    const end = (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      if (drag.moved) { stage.classList.remove('panning'); justPanned = true; setTimeout(() => { justPanned = false; }, 0); }
      drag = null;
    };
    stage.addEventListener('pointerup', end);
    stage.addEventListener('pointercancel', end);
    // A drag that ends on a card must not count as a click on it.
    stage.addEventListener('click', (e) => { if (justPanned) { e.stopPropagation(); justPanned = false; } }, true);
  }
  // ─────────────────────────────────────────────────────────

  function renderStageTitle(s) {
    const t = $('#stageTitle');
    const title = s.title || 'Untitled session';
    if (t.dataset.v !== title + s.project) {
      t.dataset.v = title + s.project;
      t.replaceChildren(title, el('small', { text: s.project || '' }));
    }
  }

  // "Seen" is remembered per plan text, so an edited plan shows up again as UPDATED.
  const planSig = (p) => `${p.id}|${p.text.length}`;
  function planFlag(p) {
    const seen = store.get('seenPlans', []);
    if (seen.includes(planSig(p))) return null;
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

  // Hiding a plan tab is visual only: the plan stays in the session. Settings > Show hidden plan tabs undoes it.
  function hidePlanTab(id) {
    store.set('hiddenPlans', [...store.get('hiddenPlans', []).filter((x) => x !== id), id].slice(-300));
    $('#stage').dataset.sig = '';
    dirty();
  }

  // The plan approval this app is holding for the selected session, if any (a chat started here).
  function planAsk() {
    const s = S.selected && S.sessions.get(S.selected);
    if (!s) return null;
    for (const p of C.asks.values()) if (p.tool === 'ExitPlanMode' && p.sessionId === s.sessionId) return p;
    return null;
  }

  // Approve / don't approve under the plan title. Answered here when this app runs the chat; a plan
  // waiting in VS Code or a terminal can only be answered there, so the bar says where and links to it.
  function planActions(plan, ask) {
    if (plan.status !== 'Awaiting approval' && !ask) return null;
    const s = S.selected && S.sessions.get(S.selected);
    if (!ask) {
      const hint = el('div', { class: 'muted small', text: 'To approve plans here, start the session — or continue it — from this app.' });
      if (s && s.source === 'vscode' && s.project) {
        return el('div', { class: 'plan-actions note' },
          el('div', {}, el('div', { text: 'This plan is waiting for your approval in VS Code.' }), hint),
          el('button', { class: 'btn sm primary', onclick: () => openInVsCode(s) }, 'Open in VS Code to approve ↗'));
      }
      return el('div', { class: 'plan-actions note' }, el('div', {}, el('div', { text: 'This plan is waiting for approval in the terminal running this session.' }), hint));
    }
    let bar;
    const reply = (decision, message) => {
      bar.classList.add('sent');
      for (const b of bar.querySelectorAll('button, textarea')) b.disabled = true;
      answerPlan(ask, decision, message);
    };
    bar = el('div', { class: 'plan-actions' },
      el('div', { class: 'lbl', text: 'Claude is waiting for your decision on this plan' }),
      planButtons(ask, reply, ''));
    return bar;
  }

  // The four answers to a plan, shared by the plan page and the composer's plan card:
  // Approve (work, asking before each edit) · Bypass permissions (no prompts) · Reject (keep planning) ·
  // Other (typed feedback, so Claude revises the plan).
  const PLAN_REJECT = 'The user rejected this plan. Keep planning, and present a revised plan when it is ready.';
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
        el('button', { class: `btn${sz} primary`, title: 'Start working — Claude asks before each edit and command', onclick: () => reply('plan-ask') }, '✓ Approve'),
        el('button', {
          class: `btn${sz} auto`,
          title: 'Start working with no permission prompts (bypass permissions)',
          onclick: () => reply('plan-bypass'),
        }, '⚡ Bypass permissions'),
        el('button', { class: `btn${sz} danger`, title: 'Don’t start — Claude keeps planning', onclick: () => reply('deny', PLAN_REJECT) }, '✕ Reject'),
        el('button', { class: `btn${sz}`, title: 'Tell Claude what to change', onclick: () => { fb.hidden = false; send.hidden = false; fb.focus(); } }, '✎ Other…')),
      fb, send,
    ];
  }

  // Sends the answer; an approval also switches the chat's mode chip to the mode it starts in.
  function answerPlan(ask, decision, message) {
    window.stage.chat.reply({ reqId: ask.reqId, decision, message });
    const mode = { 'plan-ask': 'default', 'plan-bypass': 'bypassPermissions', 'plan-edits': 'acceptEdits' }[decision];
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
    stage._cards = null;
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
    stage._cards = null;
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

  function makeCard(size) {
    return el('div', { class: `agent${size === 'compact' ? ' compact' : ''}` },
      el('div', { class: 'bubble' }, el('span', { class: 'st' }), el('span', { class: 'dt' })),
      Mascot.create(size),
      el('div', { class: 'name' }, el('span', { class: 'badge' }), el('span', { class: 'label' })),
      el('div', { class: 'foot' }, el('span', { class: 'elapsed' }), el('div', { class: 'dots' })),
      el('div', { class: 'act', hidden: true }));
  }

  // An agent waiting on the user can be clicked to jump to its session: VS Code sessions open there,
  // terminal sessions can only be answered in their terminal, so they get a hint instead.
  function cardAction(card, s, d) {
    const asking = d.state === 'needs-you';
    const act = card.querySelector('.act');
    const canOpen = asking && s.source === 'vscode' && !!s.project;
    act.hidden = !asking;
    setText(act, canOpen ? 'Click to answer in VS Code ↗' : 'Answer it in the terminal running this session');
    toggle(card, 'actionable', canOpen);
    card.title = canOpen ? 'Open this session in VS Code to respond' : '';
    card._open = canOpen ? () => openInVsCode(s) : null;
  }

  async function openInVsCode(s) {
    const r = await window.stage.openVsSession({ project: s.project, sessionId: s.sessionId });
    if (!r || !r.ok) showBanner(r && r.error ? r.error : 'Could not open VS Code.');
  }

  function updateCard(card, s, a, now) {
    const d = display(s, a, now);
    const def = stateDef(d.state);
    const body = bodyColor(a.agentType);
    Mascot.update(card.querySelector('svg'), { state: d.state, bodyColor: body, stateDef: def });
    setVar(card, '--accent', def.color);
    setVar(card, '--body', body);
    setText(card.querySelector('.st'), def.label || d.state);
    const dt = card.querySelector('.dt');
    setText(dt, d.detail);
    dt.title = d.detail;
    setText(card.querySelector('.badge'), badgeOf(a));
    const label = a.id === 'main' ? 'Main agent' : a.label || a.agentType || '';
    setText(card.querySelector('.label'), label);
    card.querySelector('.label').title = label;
    setText(card.querySelector('.elapsed'), fmtDur(now - (a.since || a.ts)));
    toggle(card, 'is-done', d.state === 'done');
    toggle(card, 'is-ask', d.state === 'needs-you');
    cardAction(card, s, d);
    const dots = card.querySelector('.dots');
    const last = a.history[a.history.length - 1];
    const sig = `${a.history.length}:${last ? last.ts : 0}`;
    if (dots.dataset.sig !== sig) {
      dots.dataset.sig = sig;
      dots.replaceChildren(...a.history.map((h) => {
        const hd = stateDef(h.state);
        return el('i', { style: `background:${hd.color}`, title: `${hd.label || h.state} · ${fmtClock(h.ts)}${h.detail ? ' · ' + h.detail : ''}` });
      }));
    }
  }

  function renderSession(stage, s, now) {
    const layout = pref('layout');
    const size = pref('size');
    const showFinished = pref('showFinished');
    let agents = [...s.agents.values()];
    if (!showFinished) agents = agents.filter((a) => a.id === 'main' || !['done', 'error'].includes(display(s, a, now).state));
    const ids = new Set(agents.map((a) => a.id));
    const parentOf = (a) => (a.parentId && ids.has(a.parentId) && a.parentId !== a.id ? a.parentId : (a.id === 'main' || !ids.has('main') ? null : 'main'));
    const sig = [s.key, layout, size, ...agents.map((a) => `${a.id}>${parentOf(a)}`)].join('|');

    if (stage.dataset.sig !== sig) {
      stage.dataset.sig = sig;
      stage._cards = new Map();
      const mk = (a) => {
        const c = makeCard(size);
        c.addEventListener('click', () => { if (c._open) c._open(); });
        stage._cards.set(a.id, c);
        return c;
      };
      if (!agents.length) {
        stage.replaceChildren(el('div', { class: 'empty', text: 'No agents yet.' }));
      } else if (layout === 'grid') {
        stage.replaceChildren(el('div', { class: 'grid' }, agents.map(mk)));
      } else {
        const kids = new Map();
        for (const a of agents) {
          const p = parentOf(a);
          if (!kids.has(p)) kids.set(p, []);
          kids.get(p).push(a);
        }
        const node = (a) => {
          const children = kids.get(a.id) || [];
          return el('div', { class: 'node' }, mk(a), children.length ? el('div', { class: 'kids' }, children.map(node)) : null);
        };
        stage.replaceChildren(el('div', { class: 'tree' }, (kids.get(null) || []).map(node)));
      }
    }
    for (const a of agents) {
      const c = stage._cards && stage._cards.get(a.id);
      if (c) updateCard(c, s, a, now);
    }
  }

  function renderOverview(stage, list, now) {
    if (stage.dataset.sig !== 'overview') {
      stage.dataset.sig = 'overview';
      stage._cards = null;
      stage.replaceChildren(el('div', { class: 'tiles' }));
    }
    const tiles = stage.firstChild;
    if (!list.length) {
      tiles.replaceChildren(el('div', { class: 'empty', text: 'Nothing to show yet. Use Claude in VS Code or the CLI — its agents appear here.' }));
      return;
    }
    const shown = list.slice(0, 60);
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
      setText(t.querySelector('.title'), s.title || 'Untitled session');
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
        (a) => (a.more ? el('span', { class: 'more' }) : el('div', { class: 'mini' }, Mascot.create('compact'), el('span'))),
        (n, a) => {
          if (a.more) { setText(n, `+${a.more}`); return; }
          const d = display(s, a, now);
          Mascot.update(n.firstChild, { state: d.state, bodyColor: bodyColor(a.agentType), stateDef: stateDef(d.state) });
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
  const emptyView = el('div', { class: 'empty' },
    el('div', { text: 'Select a session to watch what its agents are doing, live, and chat with it.' }),
    el('button', { class: 'btn primary sm', style: 'margin-top:10px', onclick: () => newSession() }, '＋ New session'));

  function select(key) {
    let s = key && S.sessions.get(key);
    if (s && S.project && normPath(s.project) !== normPath(S.project)) s = null;
    const prev = S.selected;
    S.selected = s ? s.key : null;
    if (s) C.newFor = null;
    if (S.logSelected && S.selected !== prev) rebuildLog();
    if (s && S.activity.key !== s.key) {
      S.activity.key = s.key;
      S.activity.open = new Map();
      S.activity.plans = [];
      S.activity.sql = [];
      S.activity.model = null;
      S.activity.stick = true;
      if (S.layout) S.layout.active[areaOf('chat')] = 'chat';
      S.pan = { x: 0, y: 0 };
      applyView();
      S.activity.view = el('div', { class: 'empty', text: 'Loading activity…' });
      loadActivity(s);
    } else if (!s) {
      S.activity.key = null;
      S.activity.view = null;
    }
    $('#sidebar').classList.remove('open');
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
      el('div', { class: 'lbl', text: it.error ? 'Error' : it.resultMd ? 'Reply' : 'Output' }),
      it.resultMd ? el('div', { class: 'md-body', html: Markdown.render(it.result) }) : el('pre', { text: it.result }));
  }

  function toolRow(it, now) {
    const def = stateDef(it.state);
    const running = !it.done && it.ts && now - it.ts < RUNNING_MAX_MS;
    const status = it.error ? 'err' : it.done ? 'ok' : running ? 'run' : 'stale';
    const kids = it.children || [];
    const d = el('details', { class: `tool ${status}`, style: `--accent:${def.color}` },
      el('summary', {},
        el('span', { class: 'status', title: { ok: 'Finished', err: 'Failed', run: 'Running', stale: 'No result' }[status] }),
        el('span', { class: 'nm', text: it.tool }),
        el('span', { class: 'dt', text: it.text || '', title: it.text || '' }),
        it.ts ? el('span', { class: 'tm', text: fmtClock(it.ts) }) : null),
      inputNode(it),
      resultNode(it),
      kids.length ? el('div', { class: 'subs' }, kids.map((k, i) => itemNode(k, `${it.id}/${i}`, now))) : null);
    // Running subagents stay open so their work is visible without clicking; errors open too.
    d.open = isOpen(it.id, (running && kids.length > 0) || it.error);
    remember(d, it.id);
    return d;
  }

  function itemNode(it, key, now) {
    if (it.role === 'user') return userBubble(it.text);
    if (it.role === 'assistant') return el('div', { class: 'msg assistant', html: Markdown.render(it.text) });
    if (it.role === 'error') return el('div', { class: 'msg error', text: it.text });
    if (it.role === 'thinking') {
      const d = el('details', { class: 'thinking' }, el('summary', { text: 'Thinking' }), el('pre', { text: it.text }));
      d.open = isOpen(`th:${key}`, false);
      remember(d, `th:${key}`);
      return d;
    }
    return toolRow(it, now);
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
    // Only a position the user scrolled to is restored; a box rebuilt while the window was in the
    // background never got scrolled, and its 0 would throw the chat back to the top.
    const oldTop = oldBox && oldBox._userTop != null ? oldBox._userTop : null;
    if (!keepScroll || oldTop == null) S.activity.stick = true;
    const now = Date.now();
    const box = el('div', { class: 'messages', 'aria-live': 'off' });
    if (r.error) box.append(el('div', { class: 'msg error', text: r.error }));
    if (r.truncated) box.append(el('div', { class: 'msg note', text: 'Showing the most recent part of this session.' }));
    r.items.forEach((it, i) => box.append(itemNode(it, String(i), now)));
    if (!r.items.length && !r.error) box.append(el('div', { class: 'empty', text: 'Nothing in this session yet.' }));

    const status = sessionStatus(s, now);
    const srcLabel = (SOURCES.find((x) => x.id === s.source) || { label: s.source }).label;
    // One slim line: status, source, model and folder name (full path on hover), then icon buttons.
    const head = el('div', { class: 'chat-head' },
      el('span', { class: `live${status === 'live' ? ' on' : status === 'ask' ? ' ask' : ''}` }),
      el('span', {
        class: 'meta',
        text: [status === 'idle' ? 'Idle' : 'Live', srcLabel, r.model ? prettyModel(r.model) : null].filter(Boolean).join(' · '),
        title: r.model ? `${srcLabel} session · latest reply came from ${r.model}` : `${srcLabel} session`,
      }),
      s.project ? el('span', { class: 'folder', text: `· ${baseName(s.project)}`, title: s.project }) : null,
      el('span', { class: 'grow' }),
      s.project ? el('button', {
        class: 'icon-sm', title: `Open ${s.project}`, 'aria-label': 'Open folder',
        onclick: () => window.stage.folders.open(s.project),
      }, '📂') : null,
      el('button', { class: 'icon-sm', title: 'Reload this session’s transcript', 'aria-label': 'Refresh', onclick: () => loadActivity(s, true) }, '↻'));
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
    if (S.activity.view && S.activity.view._ro) S.activity.view._ro.disconnect();
    S.activity.view = el('div', { class: 'chat' }, head, box, jump);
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
    });
    const ro = new ResizeObserver(() => { if (S.activity.stick) toBottom(); });
    ro.observe(box);
    for (const c of box.children) ro.observe(c);
    S.activity.view._ro = ro;
    requestAnimationFrame(() => {
      if (S.activity.stick) toBottom();
      else { box._userTop = oldTop; box.scrollTop = oldTop; }
      for (const sub of box.querySelectorAll('.subs')) sub.scrollTop = sub.scrollHeight;
      showJump();
    });
  }

  // Last user input on the chat, so the scroll listener can tell a user scroll from any other.
  const chatInput = { at: 0, held: false };

  // Back from another window: rAF and ResizeObserver were paused, so pin the chat again.
  function repinChat() {
    const box = S.activity.stick && S.activity.view && S.activity.view.querySelector('.messages');
    if (box) requestAnimationFrame(() => { box.scrollTop = box.scrollHeight; });
  }

  function scheduleActivityReload() {
    clearTimeout(S.activity.timer);
    S.activity.timer = setTimeout(() => {
      const s = S.sessions.get(S.activity.key);
      if (s) loadActivity(s, true);
    }, 400);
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
  const MODES = [
    { id: 'default', label: 'Ask before edits' },
    { id: 'acceptEdits', label: 'Edit automatically' },
    { id: 'plan', label: 'Plan mode' },
    { id: 'bypassPermissions', label: 'Bypass permissions' },
  ];
  const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  // chats: chatId -> { chatId, sessionId, busy, mode } for chats this app runs; asks: reqId -> permission
  // request waiting on the user; lists: folder -> { models, commands }; newFor: folder of a session
  // being started; selectWhenSeen: session to select once the watcher reports it.
  const C = {
    runtime: null, runtimeAt: 0, lists: new Map(), chats: new Map(), asks: new Map(), drafts: new Map(), files: new Map(),
    newFor: null, newChat: null, newView: null, selectWhenSeen: null, slash: null, ui: null,
  };

  function chatTarget() {
    const s = S.selected && S.sessions.get(S.selected);
    if (s) return { key: s.key, sessionId: s.sessionId, cwd: s.project, s };
    if (C.newFor) return { key: `new|${C.newFor}`, sessionId: null, cwd: C.newFor };
    return null;
  }

  function pendingFor(sessionId) {
    let n = 0;
    if (sessionId) for (const p of C.asks.values()) if (p.sessionId === sessionId) n++;
    return n;
  }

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
    renderSourceChips();
    dirty();
  }

  async function newSession() {
    const cur = S.selected && S.sessions.get(S.selected);
    let cwd = S.project || (cur && cur.project) || null;
    if (!cwd) {
      const r = await window.stage.folders.pick(null);
      if (!r) return;
      if (!r.ok) { showBanner(r.error); return; }
      cwd = r.path;
    }
    startNewIn(cwd);
  }

  function startNewIn(cwd) {
    C.newFor = cwd;
    C.newChat = null;
    if (S.project && normPath(S.project) !== normPath(cwd)) setProject(cwd);
    select(null);
    if (C.ui) C.ui.ta.focus();
  }

  function newSessionView() {
    if (C.newView && C.newView._for === C.newFor) return C.newView;
    const v = el('div', { class: 'empty new-session' },
      el('b', { text: 'New session' }),
      el('div', { class: 'path', text: C.newFor }),
      el('div', { class: 'row' },
        el('button', {
          class: 'btn sm',
          onclick: async () => {
            const r = await window.stage.folders.pick(C.newFor);
            if (r && r.ok) startNewIn(r.path); else if (r) showBanner(r.error);
          },
        }, 'Change folder…'),
        el('button', { class: 'btn sm', onclick: () => { C.newFor = null; renderPanel(); } }, 'Cancel')),
      el('div', { class: 'small muted hint', text: 'Type the first message below. / lists commands and skills.' }));
    v._for = C.newFor;
    v._hint = v.querySelector('.hint');
    C.newView = v;
    return v;
  }

  // How sending behaves for a target: 'app' — this app runs the chat, or the session is idle, so the
  // message goes through the SDK; 'vscode' — VS Code is busy in it, so the message is handed to VS Code;
  // 'locked' — a terminal is busy in it and nothing can reach that process.
  function composeMode(t) {
    if (!t || !t.s || liveChat(t)) return 'app';
    if (rawStatus(t.s, Date.now()) === 'idle' && !pendingFor(t.sessionId)) return 'app';
    return t.s.source === 'vscode' && t.s.project ? 'vscode' : 'locked';
  }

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
    u.model = el('select', { class: 'chip-sel', 'aria-label': 'Model', title: 'Model' });
    u.effort = el('select', { class: 'chip-sel', 'aria-label': 'Effort', title: 'Effort' });
    u.mode = el('select', { class: 'chip-sel mode', 'aria-label': 'Permission mode', title: 'Permission mode' },
      MODES.map((m) => el('option', { value: m.id, text: m.label })));
    u.send = el('button', { class: 'send', onclick: () => onSendButton() });
    u.status = el('span', { class: 'cstatus', 'aria-live': 'polite' });
    u.runtime = el('span', { class: 'runtime' });
    u.files = el('div', { class: 'att-strip', hidden: true });
    u.picker = el('input', { type: 'file', multiple: true, hidden: true });
    u.attach = el('button', { class: 'attach-btn', title: 'Attach files — or paste / drop them here', 'aria-label': 'Attach files', onclick: () => u.picker.click() }, '📎');
    u.card = el('div', { class: 'card' }, u.menu, u.files, u.ta,
      el('div', { class: 'bar' }, u.attach, el('div', { class: 'chips' }, u.model, u.effort, u.mode), u.send), u.picker);
    u.root = el('div', { class: 'composer' }, u.asks, u.other, u.work, u.note, u.flash, u.card,
      el('div', { class: 'foot' },
        el('span', { class: 'hint', text: 'Enter send · Shift+Enter new line · / commands · Esc stop' }),
        el('span', { class: 'grow' }), u.status, u.runtime));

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
    u.effort.addEventListener('change', () => { store.set('chatEffort', u.effort.value); applyOptions(); });
    u.mode.addEventListener('change', () => {
      if (u.mode.value === 'bypassPermissions' && !store.get('bypassOk', false)) {
        // eslint-disable-next-line no-alert
        if (!window.confirm('Bypass permissions: Claude will edit files and run commands without asking you first.\n\nUse it?')) {
          u.mode.value = (liveChat(chatTarget()) || {}).mode || store.get('chatMode', 'default');
          if (u.mode.value === 'bypassPermissions') u.mode.value = 'default';
          paintMode();
          return;
        }
        store.set('bypassOk', true);
      }
      store.set('chatMode', u.mode.value);
      paintMode();
      applyOptions();
    });
    C.ui = u;
    return u;
  }

  function paintMode() {
    const u = C.ui;
    for (const m of MODES) toggle(u.mode, `m-${m.id}`, u.mode.value === m.id);
    u.mode.title = u.mode.value === 'bypassPermissions' ? '⚠ Claude edits and runs commands without asking' : 'Permission mode';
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

  function renderComposer() {
    const slot = $('#composerSlot');
    const t = chatTarget();
    if (!t || !t.cwd) { if (slot.firstChild) slot.replaceChildren(); return; }
    const u = composerUi();
    if (slot.firstChild !== u.root) slot.replaceChildren(u.root);
    if (u.key !== t.key) {
      u.key = t.key;
      u.ta.value = C.drafts.get(t.key) || '';
      renderFiles();
      autosize();
      closeSlash();
      setStatus('');
      requestAnimationFrame(() => u.ta.focus());
    }
    ensureRuntime();
    ensureLists(t.cwd);
    fillPickers(t);
    renderAsks(t);
    updateComposer();
  }

  // Cheap per-tick part: send mode, busy bar and the send button. Called from render() as well.
  function updateComposer() {
    const u = C.ui;
    const t = chatTarget();
    if (!u || !t || !u.root.isConnected) return;
    const c = liveChat(t);
    const busy = !!(c && c.busy);
    const mode = composeMode(t);
    const empty = !u.ta.value.trim() && !(C.files.get(t.key) || []).length;
    u.work.hidden = !busy;
    u.note.hidden = mode === 'app';
    toggle(u.note, 'warn', mode === 'locked');
    if (mode === 'vscode') setText(u.note, 'VS Code is working in this session — sending opens it there with your message.');
    else if (mode === 'locked') setText(u.note, `${t.s.source === 'cli' ? 'A terminal' : 'Another app'} is working in this session — reply here once it's idle.`);
    u.ta.placeholder = mode === 'vscode' ? 'Message for VS Code…' : t.sessionId ? 'Reply to Claude…' : 'Ask Claude to start something…';
    let icon = '↑';
    let label = 'Send (Enter)';
    if (busy && empty) { icon = '■'; label = 'Stop (Esc)'; }
    else if (busy) label = 'Queue — runs after the current turn (Enter)';
    else if (mode === 'vscode') { icon = '↗'; label = 'Send to VS Code (Enter)'; }
    setText(u.send, icon);
    u.send.title = label;
    u.send.setAttribute('aria-label', label);
    toggle(u.send, 'stop', busy && empty);
    u.send.disabled = mode === 'locked' || (!busy && empty) || !!u.sending;
    toggle(u.root, 'busy', busy);
    paintMode();
    if (!t.sessionId && C.newView && C.newView._hint) {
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
    const t = chatTarget();
    if (!u || !t || !files.length) return;
    const list = C.files.get(t.key) || [];
    C.files.set(t.key, list);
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
    const t = chatTarget();
    if (!u) return;
    const list = (t && C.files.get(t.key)) || [];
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
      body && body !== 'See the attached files.' ? el('div', { text: body }) : null,
      el('div', { class: 'att-row' }, files.map((f) => el('button', {
        class: 'att sent', title: `${f.path}\nClick to show it in its folder`,
        onclick: () => window.stage.attach.open(f.path).then((r) => { if (!r.ok) showBanner(r.error); }),
      }, el('span', { class: 'att-ic', 'aria-hidden': 'true', text: attIcon(f.type) }), el('span', { class: 'att-nm', text: f.name }),
      f.size ? el('span', { class: 'att-sz', text: f.size }) : null))));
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
      u.runtime.append(' ', el('button', { class: 'link upd', title: `Upgrade to ${U.status.latest}`, onclick: () => openUpdate() }, `⬆ ${U.status.latest}`));
    }
  }

  // ───── Claude extension updates ────────────────────────────────────────────────────
  // The main process compares the Marketplace's newest stable version with the newest installed one
  // (main/updates.js). A newer one shows a top-bar pill; the upgrade runs VS Code's own CLI.
  const U = { status: null, log: null };

  function onUpdateStatus(s) {
    U.status = s;
    const b = $('#btnUpdate');
    const show = !!(s && s.available);
    if (b.hidden !== !show) b.hidden = !show;
    if (show) {
      setText(b, `⬆ Claude ${s.latest}`);
      b.title = `Installed ${s.installed} · click to upgrade`;
    }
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

  function openUpdate() {
    closePopup();
    const s = U.status || {};
    const body = el('div', { class: 'pop-body' });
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
    const sheet = el('div', { class: 'sheet pop upd', role: 'dialog', 'aria-label': 'Upgrade Claude' },
      el('header', {}, el('b', { text: 'Claude update' }), el('span', { class: 'grow' }), el('button', { class: 'btn sm', onclick: closePopup }, 'Close')),
      body);
    const ov = el('div', { class: 'overlay popup', onclick: (e) => { if (e.target === ov && !U.log) closePopup(); } }, sheet);
    document.body.append(ov);
    go.focus();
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
      const t = chatTarget();
      if (t && normPath(t.cwd) === k) fillPickers(t);
    });
  }

  const listsFor = (t) => (t && C.lists.get(normPath(t.cwd))) || { models: [], commands: [] };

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
    setText(u.model.options[0], L.loading ? 'Loading models…' : `Default · ${def || 'model'}`);
    const want = (c && c.model) || store.get('chatModel', '');
    u.model.value = [...u.model.options].some((o) => o.value === want) ? want : '';
    u.model.title = u.model.value ? 'Model' : `Model — default is ${def || 'the CLI default'}`;
    fillEffort();
    const mode = (c && c.mode) || store.get('chatMode', 'default');
    u.mode.value = MODES.some((m) => m.id === mode) ? mode : 'default';
  }

  // Effort levels of the chosen model, and what "Default" means for it: the settings' per-model
  // effort (modelSettings.<id>.effortLevel), else the settings' effortLevel, else the model's own default.
  function fillEffort() {
    const u = C.ui;
    const t = chatTarget();
    const L = listsFor(t);
    const id = u.model.value || defaultModelId(L, liveChat(t));
    const m = modelRow(L, id) || L.models.find((x) => x.value === 'default');
    const levels = m && m.supportsEffort === false ? [] : (m && m.supportedEffortLevels) || EFFORTS;
    const d = L.defaults || {};
    const resolved = (m && m.resolvedModel) || String(id || '').replace(/\[1m\]$/i, '');
    const per = d.modelSettings && d.modelSettings[resolved] && d.modelSettings[resolved].effortLevel;
    const eff = [per, d.effortLevel].find((x) => x && levels.includes(x));
    const sig = levels.join('|');
    if (u.effortSig !== sig) {
      u.effortSig = sig;
      u.effort.replaceChildren(el('option', { value: '' }), ...levels.map((l) => el('option', { value: l, text: `Effort: ${l}` })));
    }
    setText(u.effort.options[0], levels.length ? `Default · ${eff || 'model default'}` : 'No effort setting');
    const want = store.get('chatEffort', '');
    u.effort.value = levels.includes(want) ? want : '';
    u.effort.disabled = !levels.length;
    u.effort.title = levels.length ? `Effort — default for ${modelLabel(L, id) || 'this model'} is ${eff || 'the model default'}` : 'This model has no effort levels';
  }

  const chatOpts = () => ({ model: C.ui.model.value || null, effort: C.ui.effort.value || null, mode: C.ui.mode.value });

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
    const t = chatTarget();
    const text = u.ta.value.trim();
    const files = (t && C.files.get(t.key)) || [];
    if (!t || (!text && !files.length) || u.sending) return;
    closeSlash();
    // /usage, /mcp, … open a pop-up instead of chatting; /model opens the model picker.
    const cmd = /^\/([a-z-]+)(?:\s|$)/i.exec(text);
    const name = cmd && cmd[1].toLowerCase();
    if (!files.length && (name === 'model' || (name && POPUP_CMDS[name]))) {
      u.ta.value = '';
      autosize();
      C.drafts.delete(t.key);
      updateComposer();
      if (name === 'model') { u.model.focus(); try { u.model.showPicker(); } catch { /* not supported */ } } else openPopup(name);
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
    if (!t.sessionId) C.newChat = r.chatId;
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
      C.newFor = null;
      C.newChat = null;
      select(s.key);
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
    for (const p of C.asks.values()) (c && p.chatId === c.chatId ? mine : other).push(p);
    const nodes = mine.map(askCard);
    if (nodes.length !== u.asks.children.length || nodes.some((n, i) => u.asks.children[i] !== n)) u.asks.replaceChildren(...nodes);
    u.other.hidden = !other.length;
    if (other.length) {
      setText(u.other, `${other.length} approval${other.length > 1 ? 's' : ''} waiting in another session →`);
      u.other.onclick = () => {
        const s = [...S.sessions.values()].find((x) => x.sessionId === other[0].sessionId);
        if (s) select(s.key);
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
    if (p.tool === 'AskUserQuestion' && Array.isArray(p.questions)) {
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
      ];
    } else if (p.tool === 'ExitPlanMode') {
      body = inputNode({ tool: p.tool, view: p.view });
      buttons = planButtons(p, (decision, message) => { card.classList.add('sent'); for (const b of card.querySelectorAll('button, textarea')) b.disabled = true; answerPlan(p, decision, message); }, 'sm');
    } else {
      body = inputNode({ tool: p.tool, view: p.view });
      buttons = [
        el('button', { class: 'btn primary sm', onclick: () => done('allow') }, 'Allow'),
        el('button', { class: 'btn sm', onclick: () => done('always') }, 'Allow for this session'),
        el('button', { class: 'btn sm danger', onclick: () => done('deny') }, 'Deny'),
      ];
    }
    // .tool gives the card the same input previews (diffs, plan markdown) as the transcript rows.
    card = el('div', { class: 'ask-card tool', style: '--accent:var(--ask, var(--warn))' },
      el('div', { class: 'ask-title' }, el('span', { class: 'nm', text: p.tool }), el('span', { text: p.title })),
      p.description ? el('div', { class: 'small muted', text: p.description }) : null,
      body,
      el('div', { class: 'ask-actions' }, buttons));
    p._node = card;
    return card;
  }

  function onPermission(p) {
    C.asks.set(p.reqId, p);
    const s = [...S.sessions.values()].find((x) => x.sessionId === p.sessionId);
    if (s) addLog(s, { id: 'main', agentType: 'main' }, { ts: Date.now(), state: 'needs-you', detail: `${p.tool} — approve in the chat panel` });
    if (!document.hasFocus()) window.stage.attention(true);
    renderAsks(chatTarget());
    updateComposer();
    dirty();
  }

  function onPermissionDone({ reqId }) {
    if (!C.asks.delete(reqId)) return;
    if (!C.asks.size) window.stage.attention(false);
    renderAsks(chatTarget());
    updateComposer();
    dirty();
  }

  // ── / menu: commands and skills of the session's folder, filtered as you type.
  function updateSlash() {
    const u = C.ui;
    const m = /^\/(\S*)$/.exec(u.ta.value);
    if (!m) { closeSlash(); return; }
    const q = m[1].toLowerCase();
    // Pop-up commands are listed too (headless Claude doesn't report them), tagged "opens panel".
    const known = listsFor(chatTarget()).commands.filter((c) => !POPUP_CMDS[c.name] && c.name !== 'model');
    const panels = [...Object.entries(POPUP_CMDS).map(([n, d]) => ({ name: n, description: d.desc, popup: true })),
      { name: 'model', description: 'Pick the model for this chat', popup: true }];
    const hits = [...panels, ...known]
      .filter((c) => c.name.toLowerCase().includes(q) || (c.aliases || []).some((a) => a.toLowerCase().startsWith(q)))
      .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name))
      .slice(0, 60);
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
    c.popup ? el('span', { class: 'hint tag', text: 'opens panel' }) : c.argumentHint ? el('span', { class: 'hint', text: c.argumentHint }) : null,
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
          const when = v.resets_at ? `Resets ${new Date(v.resets_at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : '';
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
    on: false, detect: new Map(), logs: new Map(), running: new Map(), logsOn: new Set(), exit: new Map(), runOn: new Map(),
    mirrors: new Set(), devices: null, loadingDevices: false, view: store.get('flutterView', 'run'), ui: null,
  };
  const FLUTTER_LOG_MAX = 200000;
  const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
  const logKey = (k, channel) => `${k}|${channel || 'run'}`;

  function renderFlutter() {
    const t = chatTarget();
    const k = t && t.cwd ? normPath(t.cwd) : null;
    if (k && !F.detect.has(k)) {
      F.detect.set(k, false);
      window.stage.flutter.detect(t.cwd).then((r) => {
        F.detect.set(k, !!r.ok);
        if (r.running) F.running.set(k, r.running);
        if (r.logs) F.logsOn.add(k);
        if (r.ok) renderFlutter();
      });
    }
    const on = !!(k && F.detect.get(k));
    if (F.on !== on) { F.on = on; renderDock(); }
    if (!on) return;
    const u = flutterUi();
    if (u.k !== k) {
      u.k = k;
      u.cwd = t.cwd;
      setText(u.proj, baseName(t.cwd));
      u.proj.title = t.cwd;
      showLog();
    }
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
    u.proj = el('span', { class: 'fl-proj' });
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
    $('#flutterBar').replaceChildren(u.proj, u.device, u.refresh, u.mirror, el('span', { class: 'sep' }), u.clean, u.run,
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
    u.clean.disabled = !!running;
    u.run.disabled = !!running || !u.device.value;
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
    let pill = 'Idle';
    let cls = '';
    if (running === 'run') { pill = `Running on ${F.runOn.get(u.k) || 'device'}`; cls = 'run'; }
    else if (running === 'clean') { pill = 'Cleaning…'; cls = 'run'; }
    else if (code) { pill = `Failed (exit ${code})`; cls = 'err'; }
    if (logsOn) pill += ' · logs on';
    setText(u.pill, pill);
    u.pill.className = `pill ${cls}`;
  }

  function loadDevices() {
    const u = F.ui;
    if (F.loadingDevices) return;
    F.loadingDevices = true;
    F.devices = null;
    u.device.replaceChildren(el('option', { value: '', text: 'Loading devices…' }));
    updateFlutter();
    window.stage.flutter.devices(u.cwd).then((r) => {
      F.loadingDevices = false;
      F.devices = r.devices || [];
      if (!r.ok) appendLog(u.cwd, `${r.error}\n`, 'run');
      const want = store.get('flutterDevice', '');
      u.device.replaceChildren(...(F.devices.length
        ? F.devices.map((d) => el('option', { value: d.id, text: `${d.name}${d.platform ? ` · ${d.platform}` : ''}` }))
        : [el('option', { value: '', text: 'No devices found' })]));
      if (F.devices.some((d) => d.id === want)) u.device.value = want;
      updateFlutter();
    });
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
  }

  function onMirrorState({ deviceId, running, error }) {
    if (running) F.mirrors.add(deviceId); else F.mirrors.delete(deviceId);
    if (error && F.ui) { appendLog(F.ui.cwd, `\n[mirror] ${error}\n`, 'run'); setView('run'); activate('flutter'); }
    updateFlutter();
  }
  // ─────────────────────────────────────────────────────────

  // ───── Top bar: project picker, sources, settings ────────────────────────────────────────────────────
  function showBanner(text) {
    const b = $('#banner');
    b.hidden = !text;
    b.textContent = text || '';
  }

  function applyTheme() {
    const t = pref('theme');
    if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
    else delete document.documentElement.dataset.theme;
  }

  function setProject(p) {
    S.project = p || null;
    store.set('project', S.project);
    setText($('#projectLabel'), S.project ? baseName(S.project) : 'All projects');
    $('#btnProject').title = S.project || 'All projects';
    closeMenus();
    $('#stage').dataset.sig = '';
    select(S.selected);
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
      onclick: () => setProject(k.path),
    }, el('span', { class: 'grow' }, el('span', { text: k.name }), el('span', { class: 'sub', text: k.path })), el('span', { class: 'tag', text: kindLabel[k.kind] || k.kind }))));
  }

  function closeMenus() {
    $('#projectMenu').hidden = true;
    $('#settingsMenu').hidden = true;
    $('#btnProject').setAttribute('aria-expanded', 'false');
  }

  async function browseFolder() {
    const r = await window.stage.folders.pick(S.project);
    if (!r) return;
    if (!r.ok) { showBanner(r.error); return; }
    setProject(r.path);
  }

  function renderSourceChips() {
    const box = $('#sourceChips');
    box.replaceChildren(...SOURCES.map((src) => el('button', {
      class: `chip${S.sources.has(src.id) ? ' on' : ''}`, 'aria-pressed': S.sources.has(src.id) ? 'true' : 'false',
      onclick: () => {
        if (S.sources.has(src.id)) S.sources.delete(src.id); else S.sources.add(src.id);
        store.set('sources', [...S.sources]);
        renderSourceChips();
        rebuildLog();
        dirty();
      },
    }, el('span', { class: 'dot' }), src.label)));
  }

  function renderSettings() {
    const seg = (id, key) => {
      for (const b of $(id).children) {
        toggle(b, 'on', pref(key) === b.dataset.v);
        b.onclick = () => { store.set(key, b.dataset.v); if (key === 'theme') applyTheme(); $('#stage').dataset.sig = ''; renderSettings(); dirty(); };
      }
    };
    seg('#segTheme', 'theme');
    seg('#segLayout', 'layout');
    seg('#segSize', 'size');
    const chk = $('#chkFinished');
    chk.checked = !!pref('showFinished');
    chk.onchange = () => { store.set('showFinished', chk.checked); $('#stage').dataset.sig = ''; dirty(); };
    for (const k of NOTIFY_KEYS) {
      const box = $(`#chkNotify-${k}`);
      box.checked = notifyPref(k);
      box.onchange = () => { store.set(`notify.${k}`, box.checked); sendNotifyPrefs(); };
    }
    const i = S.info;
    $('#aboutInfo').replaceChildren(
      el('div', { text: `Version ${i.version}` }),
      U.status && U.status.installed ? el('div', { text: `Claude extension ${U.status.installed}` }) : null,
      el('div', { text: `Config: ${i.configPath}` }));
  }

  function renderLegend() {
    $('#legend').replaceChildren(...Object.entries(S.cfg.states).map(([k, d]) =>
      el('span', { title: k }, el('i', { style: `background:${d.color}` }), d.label || k)));
    const sel = $('#logFilter');
    sel.replaceChildren(el('option', { value: '', text: 'All states' }),
      ...Object.entries(S.cfg.states).map(([k, d]) => el('option', { value: k, text: d.label || k })));
    sel.value = S.logFilter;
  }

  function openGallery() {
    const sheet = el('div', { class: 'sheet', role: 'dialog', 'aria-label': 'State gallery' },
      el('header', {}, el('b', { text: 'Every state, as defined in config.json' }), el('button', { class: 'btn sm', onclick: () => ov.remove() }, 'Close')),
      el('div', { class: 'gallery' }, Object.entries(S.cfg.states).map(([k, d]) => {
        const m = Mascot.create('large');
        Mascot.update(m, { state: k, bodyColor: bodyColor('main'), stateDef: stateDef(k) });
        return el('div', { class: 'g', style: `--accent:${d.color}` }, m, el('b', { text: d.label || k }), el('code', { text: `${k} · ${d.prop} · ${d.anim}` }));
      })));
    const ov = el('div', { class: 'overlay', onclick: (e) => { if (e.target === ov) ov.remove(); } }, sheet);
    document.body.append(ov);
  }

  function applyInfo(info) {
    S.info = info;
    S.cfg = info.config;
    const ask = ((S.cfg.states || {})['needs-you'] || {}).color;
    if (ask) document.documentElement.style.setProperty('--ask', ask);
    else document.documentElement.style.removeProperty('--ask');
    const problems = [info.configError].filter(Boolean);
    showBanner(problems.join('  ·  '));
    applyTheme();
    renderLegend();
    renderSettings();
    $('#stage').dataset.sig = '';
    dirty();
  }

  function wireUi() {
    wireZoom();
    $('#btnProject').addEventListener('click', (e) => {
      e.stopPropagation();
      const open = $('#projectMenu').hidden;
      closeMenus();
      if (open) openProjectMenu();
    });
    $('#btnBrowse').addEventListener('click', () => { closeMenus(); browseFolder(); });
    $('#pathForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const r = await window.stage.folders.validate($('#pathInput').value);
      if (!r.ok) { $('#pathError').style.color = ''; setText($('#pathError'), r.error); return; }
      $('#pathInput').value = '';
      setProject(r.path);
    });
    $('#projectMenu').querySelector('[data-project=""]').addEventListener('click', () => setProject(null));
    $('#btnOpenVs').addEventListener('click', () => {
      const s = S.selected && S.sessions.get(S.selected);
      if (s) openInVsCode(s);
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
      if (!e.target.closest('#sidebar') && !e.target.closest('#btnSidebar')) $('#sidebar').classList.remove('open');
    });
    document.addEventListener('pointerup', () => { chatInput.held = false; });
    document.addEventListener('pointercancel', () => { chatInput.held = false; });
    window.addEventListener('focus', repinChat);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) repinChat(); });
    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'l' && C.ui && C.ui.root.isConnected) {
        e.preventDefault();
        C.ui.ta.focus();
        return;
      }
      if (e.ctrlKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSideOpen(leftCollapsed());
        return;
      }
      if (e.key !== 'Escape') return;
      if (drag) { cancelDrag(); return; }
      closeMenus();
      const ov = $('.overlay');
      if (ov) ov.remove();
    });
    $('#btnGallery').addEventListener('click', () => { closeMenus(); openGallery(); });
    $('#btnOpenConfig').addEventListener('click', () => { closeMenus(); window.stage.config.open(); });
    $('#btnReloadConfig').addEventListener('click', async () => { closeMenus(); applyInfo(await window.stage.config.reload()); });
    $('#btnShowPlans').addEventListener('click', () => { closeMenus(); store.set('hiddenPlans', []); dirty(); });
    $('#btnResetLayout').addEventListener('click', () => { closeMenus(); resetLayout(); });
    $('#btnUpdate').addEventListener('click', () => openUpdate());
    // Stays open: the result shows on the item itself.
    $('#btnCheckUpdate').addEventListener('click', async (e) => {
      e.stopPropagation();
      setText($('#updateInfo'), 'Checking…');
      const s = await window.stage.update.check();
      onUpdateStatus(s);
      if (s.available) { closeMenus(); openUpdate(); }
    });
    $('#btnOverview').addEventListener('click', () => select(null));
    $('#btnNewSession').addEventListener('click', () => newSession());
    // ☰ collapses/expands the left area. Narrow windows stack the areas, so there it brings the
    // Sessions tab into view instead.
    setSideOpen(!leftCollapsed());
    $('#btnSidebar').addEventListener('click', () => {
      if (window.matchMedia('(max-width: 900px)').matches) { activate('sessions'); panelEl('sessions').scrollIntoView({ block: 'start' }); return; }
      setSideOpen(leftCollapsed());
    });
    $('#search').addEventListener('input', (e) => { S.search = e.target.value; dirty(); });
    $('#activeOnly').addEventListener('change', (e) => { S.activeOnly = e.target.checked; dirty(); });

    setLogOpen(store.get('logOpen', true));
    $('#btnLog').addEventListener('click', () => setLogOpen($('.log-wrap').classList.contains('collapsed')));
    $('#logFilter').addEventListener('change', (e) => { S.logFilter = e.target.value; rebuildLog(); });
    $('#logSelected').addEventListener('change', (e) => { S.logSelected = e.target.checked; rebuildLog(); });

    makeResizer($('#resizerSide'), '--side-w', 'sideW', (ev) => ev.clientX, () => 180, () => window.innerWidth * 0.45);
    makeResizer($('#resizer'), '--panel-w', 'panelW', (ev) => window.innerWidth - ev.clientX, () => 300, () => window.innerWidth * 0.65);
    makeResizer($('#resizerLog'), '--log-h', 'logH',
      (ev) => window.innerHeight - ev.clientY - $('.log-wrap .dock-head').offsetHeight, () => 60, logMax,
      () => { if ($('.log-wrap').classList.contains('collapsed')) setLogOpen(true); });
  }

  function setLogOpen(open) {
    toggle($('.log-wrap'), 'collapsed', !open);
    setText($('#btnLog'), open ? '▾' : '▸');
    $('#btnLog').setAttribute('aria-label', open ? 'Collapse the bottom area' : 'Expand the bottom area');
    store.set('logOpen', open);
    dirty();
  }

  // Drag handle for one panel edge: the size lives in a CSS variable and is remembered per edge.
  // Double-click returns the edge to its stylesheet default.
  // The bottom area may grow only as far as leaves the middle row MIN_MIDDLE px; taller, the middle
  // collapses and its content spills over the drag handle, which then can't be grabbed.
  const MIN_MIDDLE = 240;
  function logMax() {
    const top = $('#dock').getBoundingClientRect().top;
    const head = $('.log-wrap .dock-head').offsetHeight || 36;
    return Math.max(60, window.innerHeight - top - head - MIN_MIDDLE - 8);
  }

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
    window.stage.mirror.onState(onMirrorState);
    window.stage.update.onStatus(onUpdateStatus);
    window.stage.update.onProgress(onUpdateProgress);
    window.stage.update.onInstalled(onUpdateInstalled);
    window.stage.update.status().then(onUpdateStatus);
    S.layout = loadLayout();
    renderDock();
    wireUi();
    for (const id of await window.stage.mirror.running()) F.mirrors.add(id);
    // Chats keep running in the main process across a page reload.
    for (const c of await window.stage.chat.state()) C.chats.set(c.chatId, c);
    const info = await window.stage.init();
    applyInfo(info);
    sendNotifyPrefs();
    // Clicking a toast brings the window up on that session, leaving a project filter that hides it.
    window.stage.onFocusSession(({ key }) => {
      const s = S.sessions.get(key);
      if (!s) return;
      if (S.project && normPath(s.project) !== normPath(S.project)) setProject(null);
      select(key);
      dirty();
    });
    setText($('#projectLabel'), S.project ? baseName(S.project) : 'All projects');
    renderSourceChips();
    const snap = info.snapshot;
    for (const s of snap.sessions) upsertSession(s);
    for (const a of snap.agents) onAgent({ ...a, replay: true });
    ready = true;
    early.forEach(handle);
    renderPanel();
    dirty();
    setInterval(dirty, 1000);
  }

  // Dev hook used by CAS_SCRIPT screenshots.
  window.__cas = {
    select, setProject, moveTab, resetLayout, activate, openPopup: (kind) => openPopup(kind),
    layout: () => JSON.parse(JSON.stringify(S.layout)),
    firstSession() { const x = visibleSessions(Date.now())[0]; return x && x.s.key; },
  };

  boot().catch((e) => showBanner(`Failed to start: ${e.message}`));
})();
