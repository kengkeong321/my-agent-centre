// Claude Agent Stage — renderer. Holds the session/agent model built from main-process events and
// renders the session list, the character stage, the chat tabs and the activity log.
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
    { id: 'app', label: 'App' },
    { id: 'cli', label: 'CLI' },
    { id: 'sdk', label: 'SDK' },
  ];

  const S = {
    info: null,
    cfg: null,
    sessions: new Map(),
    selected: null,
    project: store.get('project', null),
    sources: new Set(store.get('sources', ['vscode', 'app', 'cli'])),
    search: '',
    activeOnly: false,
    tabs: new Map(),
    activeTab: null,
    panelMode: 'chat',
    transcript: { key: null, timer: null },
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
    for (const f of ['projectKey', 'project', 'title', 'tabId', 'realSessionId']) if (ev[f]) s[f] = ev[f];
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
    if (s.key === S.transcript.key) scheduleTranscriptReload();
    dirty();
  }

  // What to draw: watch-only sessions fall back to "waiting" when the transcript goes quiet,
  // because a pending permission prompt in VS Code never reaches the transcript.
  function display(s, a, now) {
    if (s.source === 'app' && s.tabId) return { state: a.state, detail: a.detail };
    const ui = S.cfg.ui;
    const quiet = now - a.ts;
    if (isActiveState(a.state) && a.state !== 'needs-you' && quiet > (ui.idleSeconds || 20) * 1000) {
      const stale = quiet > (ui.staleMinutes || 30) * 60000;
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

  function liveTabSessionIds() {
    const set = new Set();
    for (const t of S.tabs.values()) if (t.sessionId) set.add(t.sessionId);
    return set;
  }

  function visibleSessions(now) {
    const hide = liveTabSessionIds();
    const q = S.search.trim().toLowerCase();
    const out = [];
    for (const s of S.sessions.values()) {
      if (!S.sources.has(s.source)) continue;
      if (s.source !== 'app' || !s.tabId) { if (hide.has(s.sessionId)) continue; }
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
    renderTabsLive(now);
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
      setText(node.querySelector('.title'), s.title || (s.tabId ? `New chat · ${baseName(s.project)}` : 'Untitled session'));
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
    if (!s) {
      setText($('#stageTitle'), S.project ? `All sessions in ${baseName(S.project)}` : 'All sessions');
      renderOverview(stage, list, now);
      return;
    }
    const t = $('#stageTitle');
    const title = s.title || (s.tabId ? `New chat · ${baseName(s.project)}` : 'Untitled session');
    if (t.dataset.v !== title + s.project) {
      t.dataset.v = title + s.project;
      t.replaceChildren(title, el('small', { text: s.project || '' }));
    }
    renderSession(stage, s, now);
  }

  function makeCard(size) {
    return el('div', { class: `agent${size === 'compact' ? ' compact' : ''}` },
      el('div', { class: 'bubble' }, el('span', { class: 'st' }), el('span', { class: 'dt' })),
      Mascot.create(size),
      el('div', { class: 'name' }, el('span', { class: 'badge' }), el('span', { class: 'label' })),
      el('div', { class: 'foot' }, el('span', { class: 'elapsed' }), el('div', { class: 'dots' })));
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
    const label = a.id === 'main' ? (s.source === 'app' ? 'Your chat' : 'Main agent') : a.label || a.agentType || '';
    setText(card.querySelector('.label'), label);
    card.querySelector('.label').title = label;
    setText(card.querySelector('.elapsed'), fmtDur(now - (a.since || a.ts)));
    toggle(card, 'is-done', d.state === 'done');
    toggle(card, 'is-ask', d.state === 'needs-you');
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
      const mk = (a) => { const c = makeCard(size); stage._cards.set(a.id, c); return c; };
      if (!agents.length) {
        stage.replaceChildren(el('div', { class: 'empty', text: 'No agents yet. Send a message to start.' }));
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
      tiles.replaceChildren(el('div', { class: 'empty', text: 'Nothing to show yet. Start a chat, or use Claude in VS Code — its agents appear here.' }));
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
      setText(t.querySelector('.title'), s.title || (s.tabId ? `New chat · ${baseName(s.project)}` : 'Untitled session'));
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

  // ───── Selection + panel ────────────────────────────────────────────────────
  function select(key) {
    S.selected = key || null;
    const s = key && S.sessions.get(key);
    if (s && s.source === 'app' && s.tabId && S.tabs.has(s.tabId)) {
      S.activeTab = s.tabId;
      S.panelMode = 'chat';
    } else if (s) {
      S.panelMode = 'transcript';
      loadTranscript(s);
    } else if (S.panelMode === 'transcript') {
      S.panelMode = 'chat';
    }
    $('#sidebar').classList.remove('open');
    $('#stage').dataset.sig = '';
    renderTabs();
    renderPanel();
    dirty();
  }

  function renderTabs() {
    const bar = $('#tabs');
    const items = [...S.tabs.values()].map((t) => ({ t }));
    const sel = S.selected && S.sessions.get(S.selected);
    if (sel && !(sel.source === 'app' && sel.tabId)) items.push({ transcript: sel });
    items.push({ plus: true });
    sync(bar, items, (it) => (it.plus ? '+' : it.transcript ? 'tr' : it.t.tabId), (it) => {
      if (it.plus) return el('button', { class: 'tab', title: 'New chat', onclick: () => { S.activeTab = null; S.panelMode = 'chat'; renderTabs(); renderPanel(); } }, '+');
      if (it.transcript) return el('button', { class: 'tab', onclick: () => { S.panelMode = 'transcript'; renderTabs(); renderPanel(); } }, el('span', { class: 'nm' }));
      const id = it.t.tabId;
      return el('button', {
        class: 'tab',
        onclick: () => { S.activeTab = id; S.panelMode = 'chat'; S.selected = `app|${id}`; $('#stage').dataset.sig = ''; renderTabs(); renderPanel(); dirty(); },
      }, el('span', { class: 'live' }), el('span', { class: 'nm' }),
      el('button', { class: 'x', title: 'Close chat', 'aria-label': 'Close chat', onclick: (e) => { e.stopPropagation(); closeTab(id); } }, '×'));
    }, (n, it) => {
      if (it.plus) { toggle(n, 'on', S.panelMode === 'chat' && !S.activeTab); return; }
      if (it.transcript) {
        setText(n.firstChild, `Transcript · ${it.transcript.title || baseName(it.transcript.project)}`);
        toggle(n, 'on', S.panelMode === 'transcript');
        return;
      }
      setText(n.querySelector('.nm'), baseName(it.t.cwd));
      n.title = it.t.cwd;
      toggle(n, 'on', S.panelMode === 'chat' && S.activeTab === it.t.tabId);
    });
    renderTabsLive(Date.now());
  }

  function renderTabsLive() {
    for (const t of S.tabs.values()) {
      const n = [...$('#tabs').children].find((c) => c.dataset.k === t.tabId);
      if (!n) continue;
      const dot = n.querySelector('.live');
      toggle(dot, 'on', t.busy && !t.asking);
      toggle(dot, 'ask', !!t.asking);
    }
  }

  function renderPanel() {
    const body = $('#panelBody');
    let view;
    if (S.panelMode === 'transcript') view = S.transcript.view || el('div', { class: 'empty', text: 'Loading transcript…' });
    else if (S.activeTab && S.tabs.has(S.activeTab)) view = S.tabs.get(S.activeTab).view;
    else view = startView();
    if (body.firstChild !== view) body.replaceChildren(view);
    if (S.panelMode === 'chat' && S.activeTab && S.tabs.has(S.activeTab)) {
      const t = S.tabs.get(S.activeTab);
      requestAnimationFrame(() => { if (!t.closed) t.input.focus(); });
    }
  }

  function startView() {
    const m = Mascot.create('large');
    Mascot.update(m, { state: 'waiting', bodyColor: bodyColor('main'), stateDef: stateDef('waiting') });
    const v = el('div', { class: 'start' }, m,
      el('h3', { text: 'Chat with Claude in any folder' }),
      el('div', { class: 'muted', text: 'Claude runs in the folder you pick, with your usual login, agents and CLAUDE.md. Its agents appear on the stage.' }),
      el('button', { class: 'btn primary', onclick: browseAndChat }, 'Select folder…'),
      S.project ? el('button', { class: 'btn', onclick: () => startChat(S.project) }, `Start chat in ${baseName(S.project)}`) : null);
    const list = el('div', { class: 'list' });
    v.append(list);
    window.stage.chat.history().then((h) => {
      const rows = h.filter((x) => !S.project || normPath(x.cwd) === normPath(S.project)).slice(0, 8);
      if (!rows.length) return;
      list.append(el('div', { class: 'menu-section', text: 'Resume a previous chat' }));
      for (const r of rows) {
        list.append(el('button', { class: 'menu-item', onclick: () => startChat(r.cwd, r.sessionId, r.title) },
          el('span', { class: 'grow' }, el('span', { text: r.title || baseName(r.cwd) }), el('span', { class: 'sub', text: `${r.cwd} · ${timeAgo(r.lastAt)}` }))));
      }
    });
    return v;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Chat tabs ────────────────────────────────────────────────────
  function createTab(info) {
    if (S.tabs.has(info.tabId)) return S.tabs.get(info.tabId);
    const t = { tabId: info.tabId, cwd: info.cwd, title: info.title, sessionId: info.sessionId || null, busy: false, asking: 0, closed: false, rows: new Map(), cards: new Map() };
    t.status = el('div', { class: 'small muted' }, 'Starting Claude…');
    t.stopBtn = el('button', { class: 'btn sm danger', hidden: true, onclick: () => window.stage.chat.interrupt(t.tabId) }, 'Stop');
    t.messages = el('div', { class: 'messages', 'aria-live': 'polite' });
    t.input = el('textarea', { rows: 2, placeholder: `Message Claude in ${baseName(t.cwd)}…`, 'aria-label': 'Message' });
    t.sendBtn = el('button', { class: 'btn primary', onclick: () => sendFromTab(t) }, 'Send');
    t.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendFromTab(t); }
    });
    t.input.addEventListener('input', () => { t.input.style.height = 'auto'; t.input.style.height = Math.min(200, t.input.scrollHeight) + 'px'; });
    t.view = el('div', { class: 'chat' },
      el('div', { class: 'chat-head' },
        el('div', { class: 'row' },
          el('span', { class: 'path', title: t.cwd, text: t.cwd }),
          el('button', { class: 'btn sm', onclick: () => window.stage.folders.open(t.cwd) }, 'Open folder'),
          t.stopBtn),
        t.status),
      t.messages,
      el('div', { class: 'composer' }, t.input,
        el('div', { class: 'row' }, el('span', { class: 'hint', text: 'Enter to send · Shift+Enter for a new line' }), t.sendBtn)));
    S.tabs.set(t.tabId, t);
    return t;
  }

  function setBusy(t, busy) {
    t.busy = busy;
    t.stopBtn.hidden = !busy;
    renderTabsLive();
  }

  function sendFromTab(t) {
    const text = t.input.value;
    if (!text.trim() || t.closed) return;
    t.input.value = '';
    t.input.style.height = 'auto';
    appendMsg(t, el('div', { class: 'msg user', text }));
    setBusy(t, true);
    window.stage.chat.send({ tabId: t.tabId, text });
  }

  function appendMsg(t, node) {
    const box = t.messages;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.append(node);
    if (atBottom) box.scrollTop = box.scrollHeight;
  }

  async function startChat(cwd, resume, title) {
    const r = await window.stage.chat.start({ cwd, resume, title });
    if (!r || !r.ok) { showBanner(r && r.error ? r.error : 'Could not start the chat.'); return; }
    const t = createTab(r);
    if (resume) appendMsg(t, el('div', { class: 'msg note', text: 'Resumed a previous chat. Earlier messages stay in that session’s history.' }));
    S.activeTab = r.tabId;
    S.panelMode = 'chat';
    S.selected = `app|${r.tabId}`;
    $('#stage').dataset.sig = '';
    renderTabs();
    renderPanel();
    dirty();
  }

  async function closeTab(tabId) {
    await window.stage.chat.close(tabId);
  }

  function onTabClosed(tabId) {
    S.tabs.delete(tabId);
    S.sessions.delete(`app|${tabId}`);
    if (S.selected === `app|${tabId}`) S.selected = null;
    if (S.activeTab === tabId) S.activeTab = [...S.tabs.keys()].pop() || null;
    $('#stage').dataset.sig = '';
    renderTabs();
    renderPanel();
    dirty();
  }

  function onChat(ev) {
    const t = S.tabs.get(ev.tabId);
    if (!t) return;
    switch (ev.type) {
      case 'init':
        t.sessionId = ev.sessionId;
        setText(t.status, `Session ${String(ev.sessionId).slice(0, 8)} · ${ev.model || ''} · permissions: ${ev.permissionMode || 'default'}`);
        break;
      case 'assistant':
        appendMsg(t, el('div', { class: 'msg assistant', html: Markdown.render(ev.text) }));
        break;
      case 'tool': {
        const def = stateDef(ev.state);
        const row = el('details', { class: 'tool', style: `--accent:${def.color}` },
          el('summary', {}, el('span', { class: 'status' }), el('span', { class: 'nm', text: ev.name }), el('span', { class: 'dt', text: ev.detail || '' })),
          el('pre', { text: ev.preview || '' }), el('div', { class: 'subs', hidden: true }));
        t.rows.set(ev.id, row);
        appendMsg(t, row);
        break;
      }
      case 'tool-result': {
        const row = t.rows.get(ev.id);
        if (!row) break;
        row.classList.add(ev.isError ? 'err' : 'ok');
        if (ev.text) row.append(el('pre', { text: ev.text }));
        if (ev.isError) row.open = true;
        break;
      }
      case 'sub': {
        const row = t.rows.get(ev.parent);
        if (!row) break;
        const subs = row.querySelector('.subs');
        subs.hidden = false;
        const def = stateDef(ev.state);
        subs.append(el('div', { style: `--accent:${def.color}` }, el('b', { text: def.label }), ev.text));
        while (subs.children.length > 60) subs.firstChild.remove();
        subs.scrollTop = subs.scrollHeight;
        break;
      }
      case 'permission': permissionCard(t, ev); break;
      case 'question': questionCard(t, ev); break;
      case 'permission-cancel':
      case 'permission-done': {
        const card = t.cards.get(ev.reqId);
        if (card && !card.classList.contains('resolved')) {
          resolveCard(t, card, ev.type === 'permission-cancel' ? 'Cancelled' : ({ allow: 'Allowed', always: 'Always allowed', deny: 'Denied', answered: 'Answered' }[ev.decision] || 'Done'));
        }
        break;
      }
      case 'result': {
        setBusy(t, false);
        const bits = [ev.isError ? `Stopped: ${ev.error || ev.subtype}` : 'Done'];
        if (ev.durationMs) bits.push(`${(ev.durationMs / 1000).toFixed(1)} s`);
        if (ev.costUsd) bits.push(`$${ev.costUsd.toFixed(3)}`);
        if (ev.turns) bits.push(`${ev.turns} turn${ev.turns === 1 ? '' : 's'}`);
        appendMsg(t, el('div', { class: 'msg note', text: bits.join(' · ') }));
        break;
      }
      case 'error':
        setBusy(t, false);
        appendMsg(t, el('div', { class: 'msg error', text: ev.text }));
        break;
      case 'closed':
        setBusy(t, false);
        t.closed = true;
        t.input.disabled = true;
        t.sendBtn.disabled = true;
        appendMsg(t, el('div', { class: 'msg note', text: 'This Claude session has ended. Close the tab, or resume it from New chat.' }));
        break;
      default: break;
    }
  }

  function resolveCard(t, card, label) {
    card.classList.add('resolved');
    card.querySelectorAll('button, input').forEach((b) => { b.disabled = true; });
    card.append(el('div', { class: 'small muted', text: label }));
    t.asking = Math.max(0, t.asking - 1);
    renderTabsLive();
  }

  function permissionCard(t, ev) {
    const answer = (decision) => window.stage.chat.answer({ tabId: t.tabId, reqId: ev.reqId, decision });
    const card = el('div', { class: 'card', role: 'group', 'aria-label': 'Permission request' },
      el('div', { class: 'h' }, 'Permission needed', el('span', { class: 'who', text: ev.who })),
      el('div', { text: ev.title }),
      ev.description ? el('div', { class: 'small muted', text: ev.description }) : null,
      ev.reason ? el('div', { class: 'small muted', text: ev.reason }) : null,
      ev.preview ? el('pre', { text: ev.preview }) : null,
      el('div', { class: 'actions' },
        el('button', { class: 'btn primary sm', onclick: () => answer('allow') }, 'Allow'),
        ev.canAlways ? el('button', { class: 'btn sm', onclick: () => answer('always') }, 'Always allow') : null,
        el('button', { class: 'btn sm danger', onclick: () => answer('deny') }, 'Deny')));
    t.cards.set(ev.reqId, card);
    t.asking++;
    renderTabsLive();
    appendMsg(t, card);
  }

  function questionCard(t, ev) {
    const picks = ev.questions.map(() => new Set());
    const others = [];
    const submit = el('button', { class: 'btn primary sm', disabled: true }, 'Send answers');
    const ready = () => ev.questions.every((q, i) => picks[i].size || (others[i] && others[i].value.trim()));
    const refresh = () => { submit.disabled = !ready(); };
    const blocks = ev.questions.map((q, i) => {
      const opts = el('div', { class: 'opts' }, (q.options || []).map((o) => {
        const b = el('button', { class: 'opt', onclick: () => {
          if (!q.multiSelect) { picks[i].clear(); b.parentNode.querySelectorAll('.opt').forEach((x) => x.classList.remove('on')); }
          if (picks[i].has(o.label)) { picks[i].delete(o.label); b.classList.remove('on'); } else { picks[i].add(o.label); b.classList.add('on'); }
          refresh();
        } }, el('span', { text: o.label }), o.description ? el('small', { text: o.description }) : null);
        return b;
      }));
      others[i] = el('input', { type: 'text', placeholder: 'Other (type your own answer)', oninput: refresh });
      return el('div', {}, q.header ? el('span', { class: 'tag src' }, q.header) : null, el('div', { class: 'q', text: q.question }), opts, others[i]);
    });
    submit.addEventListener('click', () => {
      const answers = {};
      ev.questions.forEach((q, i) => {
        const other = others[i].value.trim();
        answers[q.question] = other || [...picks[i]].join(', ');
      });
      window.stage.chat.answer({ tabId: t.tabId, reqId: ev.reqId, answers });
    });
    const card = el('div', { class: 'card', role: 'group', 'aria-label': 'Question from Claude' },
      el('div', { class: 'h' }, 'Claude has a question', el('span', { class: 'who', text: ev.who })), blocks, el('div', { class: 'actions' }, submit));
    t.cards.set(ev.reqId, card);
    t.asking++;
    renderTabsLive();
    appendMsg(t, card);
  }
  // ─────────────────────────────────────────────────────────

  // ───── Transcript (watch-only sessions) ────────────────────────────────────────────────────
  async function loadTranscript(s, keepScroll) {
    S.transcript.key = s.key;
    if (!s.projectKey) {
      S.transcript.view = el('div', { class: 'empty', text: 'This session has no transcript file yet.' });
      renderPanel();
      return;
    }
    const r = await window.stage.transcript({ projectKey: s.projectKey, sessionId: s.sessionId });
    if (S.transcript.key !== s.key) return;
    const oldBox = S.transcript.view && S.transcript.view.querySelector('.messages');
    const wasBottom = !oldBox || oldBox.scrollHeight - oldBox.scrollTop - oldBox.clientHeight < 80;
    const oldTop = oldBox ? oldBox.scrollTop : 0;
    const box = el('div', { class: 'messages' });
    if (r.error) box.append(el('div', { class: 'msg error', text: r.error }));
    if (r.truncated) box.append(el('div', { class: 'msg note', text: 'Showing the most recent part of this session.' }));
    for (const it of r.items) {
      if (it.role === 'user') box.append(el('div', { class: 'msg user', text: it.text }));
      else if (it.role === 'assistant') box.append(el('div', { class: 'msg assistant', html: Markdown.render(it.text) }));
      else if (it.role === 'error') box.append(el('div', { class: 'msg error', text: it.text }));
      else {
        const def = stateDef(it.state);
        box.append(el('div', { class: 'tool ok', style: `--accent:${def.color}` },
          el('summary', {}, el('span', { class: 'status' }), el('span', { class: 'nm', text: it.tool }), el('span', { class: 'dt', text: it.text || '' }))));
      }
    }
    const srcLabel = (SOURCES.find((x) => x.id === s.source) || { label: s.source }).label;
    const head = el('div', { class: 'chat-head' },
      el('div', { class: 'row' },
        el('span', { class: 'path', title: s.project || '', text: s.project || '' }),
        s.project ? el('button', { class: 'btn sm', onclick: () => window.stage.folders.open(s.project) }, 'Open folder') : null,
        s.source === 'app' && s.project ? el('button', { class: 'btn sm primary', onclick: () => startChat(s.project, s.sessionId, s.title) }, 'Resume here') : null,
        el('button', { class: 'btn sm', onclick: () => loadTranscript(s) }, 'Refresh')),
      el('div', { class: 'small muted', text: `Read-only · this session belongs to ${srcLabel}. To chat, reply there${s.source === 'app' ? ' or resume it here' : ''}.` }));
    S.transcript.view = el('div', { class: 'chat' }, head, box);
    if (S.panelMode === 'transcript') renderPanel();
    requestAnimationFrame(() => { box.scrollTop = wasBottom || !keepScroll ? box.scrollHeight : oldTop; });
  }

  function scheduleTranscriptReload() {
    if (S.panelMode !== 'transcript') return;
    clearTimeout(S.transcript.timer);
    S.transcript.timer = setTimeout(() => {
      const s = S.sessions.get(S.transcript.key);
      if (s) loadTranscript(s, true);
    }, 1500);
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
    renderTabs();
    renderPanel();
    dirty();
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

  async function browseAndChat() {
    const r = await window.stage.folders.pick(S.project);
    if (!r) return;
    if (!r.ok) { showBanner(r.error); return; }
    setProject(r.path);
    startChat(r.path);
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
      el('div', { text: `Claude CLI: ${i.claudePath || 'not found'}` }),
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
    const problems = [info.configError, info.claudeError].filter(Boolean);
    showBanner(problems.join('  ·  '));
    applyTheme();
    renderLegend();
    renderSettings();
    $('#stage').dataset.sig = '';
    dirty();
  }

  function wireUi() {
    $('#btnProject').addEventListener('click', (e) => {
      e.stopPropagation();
      const open = $('#projectMenu').hidden;
      closeMenus();
      if (open) openProjectMenu();
    });
    $('#btnBrowse').addEventListener('click', () => { closeMenus(); browseAndChat(); });
    $('#pathForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const r = await window.stage.folders.validate($('#pathInput').value);
      if (!r.ok) { $('#pathError').style.color = ''; setText($('#pathError'), r.error); return; }
      $('#pathInput').value = '';
      setProject(r.path);
      startChat(r.path);
    });
    $('#projectMenu').querySelector('[data-project=""]').addEventListener('click', () => setProject(null));
    $('#btnNewChat').addEventListener('click', (e) => {
      e.stopPropagation();
      if (S.project) startChat(S.project);
      else { closeMenus(); openProjectMenu('Choose a folder for the new chat.'); }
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

    const w = store.get('panelW', null);
    if (w) document.documentElement.style.setProperty('--panel-w', `${w}px`);
    const rz = $('#resizer');
    rz.addEventListener('pointerdown', (e) => {
      rz.setPointerCapture(e.pointerId);
      rz.classList.add('drag');
      const move = (ev) => {
        const px = Math.round(Math.min(window.innerWidth * 0.65, Math.max(300, window.innerWidth - ev.clientX)));
        document.documentElement.style.setProperty('--panel-w', `${px}px`);
        store.set('panelW', px);
      };
      const up = () => { rz.classList.remove('drag'); rz.removeEventListener('pointermove', move); rz.removeEventListener('pointerup', up); };
      rz.addEventListener('pointermove', move);
      rz.addEventListener('pointerup', up);
    });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Boot ────────────────────────────────────────────────────
  function handle(ev) {
    switch (ev.kind) {
      case 'agent': onAgent(ev); break;
      case 'session': upsertSession(ev); dirty(); break;
      case 'chat': onChat(ev); break;
      case 'tab-closed': onTabClosed(ev.tabId); break;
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
    for (const t of snap.tabs) createTab(t);
    for (const [, evs] of Object.entries(snap.chats)) evs.forEach(onChat);
    if (snap.tabs.length) S.activeTab = snap.tabs[snap.tabs.length - 1].tabId;
    ready = true;
    early.forEach(handle);
    renderTabs();
    renderPanel();
    dirty();
    setInterval(dirty, 1000);
  }

  // Dev hook used by CAS_SCRIPT screenshots.
  window.__cas = {
    startChat, select, setProject,
    send(text) { const t = S.tabs.get(S.activeTab); if (t) { t.input.value = text; sendFromTab(t); } },
    firstSession() { const x = visibleSessions(Date.now())[0]; return x && x.s.key; },
  };

  boot().catch((e) => showBanner(`Failed to start: ${e.message}`));
})();
