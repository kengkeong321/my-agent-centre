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
    activity: { key: null, view: null, timer: null, busy: false, again: false, open: new Set(), plans: [], stick: true },
    stageTab: 'agents', // 'agents' or the id of a plan shown as a page in the stage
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

  function sessionStatus(s, now) {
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
      const b = el('button', { class: 'session-item', onclick: () => select(b.dataset.k) },
        el('span', { class: 'live' }), el('span', { class: 'title' }), el('span', { class: 'count' }),
        el('div', { class: 'meta' }, el('span', { class: 'src' }), el('span', { class: 'txt' })));
      return b;
    }, (node, it) => {
      const s = it.s;
      toggle(node, 'sel', S.selected === s.key);
      const live = node.querySelector('.live');
      toggle(live, 'on', it.status === 'live');
      toggle(live, 'ask', it.status === 'ask');
      setText(node.querySelector('.title'), s.title || 'Untitled session');
      const working = [...s.agents.values()].filter((a) => isActiveState(display(s, a, now).state)).length;
      setText(node.querySelector('.count'), s.agents.size > 1 ? `${working}/${s.agents.size}` : '');
      const src = node.querySelector('.src');
      setText(src, (SOURCES.find((x) => x.id === s.source) || { label: s.source }).label);
      src.className = `src ${s.source}`;
      setText(node.querySelector('.txt'), `${baseName(s.project)} · ${timeAgo(s.lastTs)}`);
      node.title = s.project || '';
    });
  }

  // Stage: one session as a tree/grid of characters, or an overview tile per session.
  function renderStage(list, now) {
    const stage = $('#stage');
    const s = S.selected && S.sessions.get(S.selected);
    $('#btnOverview').hidden = !s;
    // Only the newest plan gets a tab; closing it hides it until a newer plan arrives.
    const hidden = new Set(store.get('hiddenPlans', []));
    const latest = s && S.activity.key === s.key ? S.activity.plans[S.activity.plans.length - 1] : null;
    const plans = latest && !hidden.has(latest.id) ? [latest] : [];
    const plan = S.stageTab !== 'agents' && plans.find((p) => p.id === S.stageTab);
    if (!plan) S.stageTab = 'agents';
    renderStageTabs(plans);
    $('#legend').hidden = !!plan;
    $('#stageTools').hidden = !(s && !plan);
    toggle(stage, 'canvas', !!(s && !plan));
    if (s && !plan && (stage.scrollTop || stage.scrollLeft)) stage.scrollTo(0, 0);
    if (!s) {
      $('#stageTitle').dataset.v = '';
      setText($('#stageTitle'), S.project ? `All sessions in ${baseName(S.project)}` : 'All sessions');
      renderOverview(stage, list, now);
      return;
    }
    renderStageTitle(s);
    if (plan) renderPlan(stage, plan);
    else renderSession(stage, s, now);
  }

  // ───── Agents view: zoom and pan ────────────────────────────────────────────────────
  // The Agents view is a canvas: drag (or the plain wheel) moves the whole team anywhere, Ctrl+wheel,
  // Ctrl +/−/0 and the stage-head buttons zoom it. Only the robots move; the stage itself never scrolls.
  const ZOOM_MIN = 0.3;
  const ZOOM_MAX = 2;
  const isAgentsView = () => !!(S.selected && S.sessions.get(S.selected)) && S.stageTab === 'agents';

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

  // Tabs centred at the top of the stage: the agent team, then one page per plan in the session.
  function renderStageTabs(plans) {
    const bar = $('#stageTabs');
    const tabs = plans.length ? [{ id: 'agents', label: 'Agents' }, ...plans.map((p) => ({ id: p.id, label: p.title, status: p.status }))] : [];
    const sig = tabs.map((x) => `${x.id}:${x.label}:${x.status || ''}`).join('|') + `#${S.stageTab}`;
    if (bar.dataset.sig === sig) return;
    bar.dataset.sig = sig;
    bar.hidden = !tabs.length;
    bar.firstElementChild.replaceChildren(...tabs.map((x) => el('button', {
      class: `stab${S.stageTab === x.id ? ' on' : ''}`, role: 'tab', 'aria-selected': S.stageTab === x.id ? 'true' : 'false',
      title: x.status ? `${x.label} · ${x.status}` : 'The agent team',
      onclick: () => { S.stageTab = x.id; $('#stage').dataset.sig = ''; dirty(); },
    }, el('span', { class: `ic ${x.id === 'agents' ? 'agents' : 'doc'}`, 'aria-hidden': 'true' }), el('span', { class: 'lbl', text: x.label }),
    x.id === 'agents' ? null : el('span', {
      class: 'x', role: 'button', tabindex: '0', title: 'Hide this tab', 'aria-label': `Hide tab ${x.label}`,
      onclick: (e) => { e.stopPropagation(); hidePlanTab(x.id); },
      onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); hidePlanTab(x.id); } },
    }, '×'))));
  }

  // Hiding a plan tab is visual only: the plan stays in the session. Settings > Show hidden plan tabs undoes it.
  function hidePlanTab(id) {
    store.set('hiddenPlans', [...store.get('hiddenPlans', []).filter((x) => x !== id), id].slice(-300));
    if (S.stageTab === id) S.stageTab = 'agents';
    $('#stage').dataset.sig = '';
    dirty();
  }

  // A plan as a page: title block, the formatted plan, and an "On this page" outline from its headings.
  function renderPlan(stage, plan) {
    const sig = `plan|${plan.id}|${plan.text.length}|${plan.status}`;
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
          el('span', { class: `pill ${plan.status.toLowerCase().replace(/\s+/g, '-')}`, text: plan.status }),
          plan.ts ? el('span', { text: new Date(plan.ts).toLocaleString() }) : null),
        el('h1', { text: plan.title }),
        plan.path ? el('div', { class: 'plan-path', text: plan.path }) : null),
      body);
    stage.replaceChildren(el('div', { class: 'plan-wrap' }, page, toc));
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
  const emptyView = el('div', { class: 'empty', text: 'Select a session to watch what its agents are doing, live.' });

  function select(key) {
    let s = key && S.sessions.get(key);
    if (s && S.project && normPath(s.project) !== normPath(S.project)) s = null;
    S.selected = s ? s.key : null;
    if (s && S.activity.key !== s.key) {
      S.activity.key = s.key;
      S.activity.open = new Map();
      S.activity.plans = [];
      S.activity.stick = true;
      S.stageTab = 'agents';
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

  function renderPanel() {
    const body = $('#panelBody');
    const view = (S.selected && S.activity.view) || emptyView;
    if (body.firstChild !== view) body.replaceChildren(view);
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
    if (it.role === 'user') return el('div', { class: 'msg user', text: it.text });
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
    dirty();

    const oldBox = S.activity.view && S.activity.view.querySelector('.messages');
    const oldTop = oldBox ? oldBox.scrollTop : 0;
    if (!keepScroll) S.activity.stick = true;
    const now = Date.now();
    const box = el('div', { class: 'messages', 'aria-live': 'off' });
    if (r.error) box.append(el('div', { class: 'msg error', text: r.error }));
    if (r.truncated) box.append(el('div', { class: 'msg note', text: 'Showing the most recent part of this session.' }));
    r.items.forEach((it, i) => box.append(itemNode(it, String(i), now)));
    if (!r.items.length && !r.error) box.append(el('div', { class: 'empty', text: 'Nothing in this session yet.' }));

    const status = sessionStatus(s, now);
    const srcLabel = (SOURCES.find((x) => x.id === s.source) || { label: s.source }).label;
    const head = el('div', { class: 'chat-head' },
      el('div', { class: 'row' },
        el('span', { class: 'path', title: s.project || '', text: s.project || '' }),
        s.project ? el('button', { class: 'btn sm', onclick: () => window.stage.folders.open(s.project) }, 'Open folder') : null,
        el('button', { class: 'btn sm', onclick: () => loadActivity(s, true) }, 'Refresh')),
      el('div', { class: 'row small muted' },
        el('span', { class: `live${status === 'live' ? ' on' : status === 'ask' ? ' ask' : ''}` }),
        el('span', { text: `${status === 'idle' ? 'Idle' : 'Live'} · ${srcLabel} session · updates as its agents work` })));
    if (S.activity.view && S.activity.view._ro) S.activity.view._ro.disconnect();
    S.activity.view = el('div', { class: 'chat' }, head, box);
    renderPanel();
    // Follow the newest item while stuck; content that grows after the first frame (markdown,
    // opened details) is caught by the observer. Scrolling up stops following, the bottom resumes it.
    const toBottom = () => { box.scrollTop = box.scrollHeight; };
    let settled = false;
    box.addEventListener('scroll', () => {
      if (settled) S.activity.stick = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    });
    const ro = new ResizeObserver(() => { if (S.activity.stick) toBottom(); });
    ro.observe(box);
    for (const c of box.children) ro.observe(c);
    S.activity.view._ro = ro;
    requestAnimationFrame(() => {
      if (S.activity.stick) toBottom(); else box.scrollTop = oldTop;
      for (const sub of box.querySelectorAll('.subs')) sub.scrollTop = sub.scrollHeight;
      requestAnimationFrame(() => { settled = true; });
    });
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
    const sel = S.selected && S.sessions.get(S.selected);
    if (sel && S.project && normPath(sel.project) !== normPath(S.project)) S.selected = null;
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
    const i = S.info;
    $('#aboutInfo').replaceChildren(
      el('div', { text: `Version ${i.version}` }),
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
      if (!e.target.closest('#sidebar') && !e.target.closest('#btnSidebar')) $('#sidebar').classList.remove('open');
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      closeMenus();
      const ov = $('.overlay');
      if (ov) ov.remove();
    });
    $('#btnGallery').addEventListener('click', () => { closeMenus(); openGallery(); });
    $('#btnOpenConfig').addEventListener('click', () => { closeMenus(); window.stage.config.open(); });
    $('#btnReloadConfig').addEventListener('click', async () => { closeMenus(); applyInfo(await window.stage.config.reload()); });
    $('#btnShowPlans').addEventListener('click', () => { closeMenus(); store.set('hiddenPlans', []); $('#stageTabs').dataset.sig = ''; dirty(); });
    $('#btnOverview').addEventListener('click', () => select(null));
    $('#btnSidebar').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
    $('#search').addEventListener('input', (e) => { S.search = e.target.value; dirty(); });
    $('#activeOnly').addEventListener('change', (e) => { S.activeOnly = e.target.checked; dirty(); });

    const logOpen = store.get('logOpen', true);
    const setLog = (open) => { toggle($('#log'), 'collapsed', !open); setText($('#btnLog'), `${open ? '▾' : '▸'} Activity`); store.set('logOpen', open); };
    setLog(logOpen);
    $('#btnLog').addEventListener('click', () => setLog($('#log').classList.contains('collapsed')));
    $('#logFilter').addEventListener('change', (e) => { S.logFilter = e.target.value; rebuildLog(); });
    $('#logSelected').addEventListener('change', (e) => { S.logSelected = e.target.checked; rebuildLog(); });

    makeResizer($('#resizerSide'), '--side-w', 'sideW', (ev) => ev.clientX, () => 180, () => window.innerWidth * 0.45);
    makeResizer($('#resizer'), '--panel-w', 'panelW', (ev) => window.innerWidth - ev.clientX, () => 300, () => window.innerWidth * 0.65);
    makeResizer($('#resizerLog'), '--log-h', 'logH',
      (ev) => window.innerHeight - ev.clientY - $('.log-head').offsetHeight, () => 60, () => window.innerHeight * 0.7,
      () => { if ($('#log').classList.contains('collapsed')) setLog(true); });
  }

  // Drag handle for one panel edge: the size lives in a CSS variable and is remembered per edge.
  // Double-click returns the edge to its stylesheet default.
  function makeResizer(handle, cssVar, key, measure, min, max, onStart) {
    const root = document.documentElement.style;
    const saved = store.get(key, null);
    if (saved) root.setProperty(cssVar, `${saved}px`);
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
  }

  async function boot() {
    const early = [];
    let ready = false;
    window.stage.onEvents((batch) => { if (ready) batch.forEach(handle); else early.push(...batch); });
    wireUi();
    const info = await window.stage.init();
    applyInfo(info);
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
    select, setProject,
    firstSession() { const x = visibleSessions(Date.now())[0]; return x && x.s.key; },
  };

  boot().catch((e) => showBanner(`Failed to start: ${e.message}`));
})();
