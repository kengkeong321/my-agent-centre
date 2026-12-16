// Session model: the rules that turn watched sessions, their agents and the prompts this app holds
// into what the page draws — staleness, "waiting", "needs you", list order, how sending behaves, the
// recent-folder list and a saved shell layout made valid again. Pure logic: every input is passed in
// (config, held asks, inactive marks, now, the sessions), so the same file serves the page (a classic
// <script> that sets window.SessionModel) and the tests (require, module.exports). It never touches
// the DOM, window.stage, localStorage or app.js state; app.js keeps thin adapters with the old names.
//
// ctx, where a function takes one: { cfg, asks, answered, marks, now, isBusy }
//   cfg   — config.json as the page has it (cfg.ui, cfg.states)
//   asks  — the prompts this app holds: a Map reqId -> ask (C.asks) or an array of asks; chat prompts
//           and bridged ones (p.bridge) count alike
//   marks — inactive marks, session key -> lastTs when marked (localStorage dt.inactiveSessions); may
//           be a getter, it is read only when a session would otherwise draw as live
//   now   — the timestamp the rules measure quiet time against
//   isBusy — optional, sessionId -> true while a chat this app runs is in the middle of a turn there
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory(require('./paths'));
  else root.SessionModel = factory(root.Paths);
})(typeof self !== 'undefined' ? self : this, function (Paths) {
  'use strict';

  const askList = (asks) => (!asks ? [] : asks instanceof Map ? asks.values() : asks);

  // ───── States ────────────────────────────────────────────────────
  // A state is active unless config.json says active:false; 'waiting' never is. Unknown states are active.
  const isActiveState = (cfg, name) => {
    const d = ((cfg && cfg.states) || {})[name];
    return (!d || d.active !== false) && name !== 'waiting';
  };
  // ─────────────────────────────────────────────────────────

  // ───── Asks ────────────────────────────────────────────────────
  // How many prompts are held for a session (any agent). 0 for no session id.
  function pendingFor(asks, sessionId) {
    let n = 0;
    if (sessionId) for (const p of askList(asks)) if (p.sessionId === sessionId) n++;
    return n;
  }

  // The oldest prompt held for one agent of a session (p.agentId is set on subagent prompts).
  function heldFor(asks, sessionId, agentId) {
    if (!sessionId) return null;
    for (const p of askList(asks)) if (p.sessionId === sessionId && (p.agentId || 'main') === agentId) return p;
    return null;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Session merge (shared with the app's event hub) ────────────────────────────────────────────────────
  // Two keepers merge watcher events into sessions: this page (upsertSession: a live session with its
  // agents and lastTs) and the app's event hub (hub.rs; hubSession: an event-shaped record a reloaded window
  // rebuilds from, via upsertSession). The rules both apply live once, in mergeSessionFacts:
  //   key    source|sessionId (sessionKey)
  //   fields a non-empty projectKey / project / root / title / firstPrompt replaces the kept one; an empty one
  //          never clears it
  //   time   the later of the kept timestamp and the event's
  // They differ on purpose in shape and in how dormant is kept; see each.
  const SESSION_FIELDS = ['projectKey', 'project', 'root', 'title', 'firstPrompt'];
  const sessionKey = (ev) => `${ev.source}|${ev.sessionId}`;

  // Copies the event's non-empty shared fields onto s; returns the later of ts and the event's ts (0: none).
  function mergeSessionFacts(s, ev, ts) {
    for (const f of SESSION_FIELDS) if (ev[f]) s[f] = ev[f];
    return Math.max(ts || 0, ev.ts || 0);
  }

  // The hub's record after ev (a new object; prev is the record kept so far, or undefined). ts is
  // undefined until some event carried one.
  function hubSession(prev, ev) {
    prev = prev || {};
    const s = { ...prev, kind: 'session', source: ev.source, sessionId: ev.sessionId };
    // A dormant (history) session has no agents: its last activity and first prompt ride on the session.
    s.ts = mergeSessionFacts(s, ev, prev.ts) || undefined;
    // Differs from upsertSession: any agent event clears dormant, replayed ones included, and only
    // dormant:true sets it, so a session event never clears it.
    s.dormant = ev.kind === 'agent' ? false : (ev.dormant === true || !!prev.dormant);
    return s;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Sessions ────────────────────────────────────────────────────
  // Merges one watcher event into sessions (a Map key -> session), creating the session on first sight.
  function upsertSession(sessions, ev) {
    const key = sessionKey(ev);
    let s = sessions.get(key);
    if (!s) {
      s = { key, source: ev.source, sessionId: ev.sessionId, agents: new Map(), lastTs: 0 };
      sessions.set(key, s);
    }
    s.lastTs = mergeSessionFacts(s, ev, s.lastTs);
    // History sessions (read from disk, not followed live) until their transcript moves again. Differs
    // from hubSession: a replayed agent event leaves dormant as it was, and a session event's
    // dormant:false clears it.
    if (ev.kind === 'session' && ev.dormant !== undefined) s.dormant = !!ev.dormant;
    else if (ev.kind === 'agent' && !ev.replay) s.dormant = false;
    return s;
  }

  // What to draw: sessions fall back to "waiting" when the transcript goes quiet,
  // because a pending permission prompt in VS Code never reaches the transcript.
  // Thinking is exempt until staleMinutes: a long think or reply writes nothing until it finishes,
  // and a permission prompt only follows a tool call, never a think.
  function display(ctx, s, a) {
    // A prompt this app holds for this agent — its own chat's, or one bridged from VS Code / a
    // terminal — is "needs you" however quiet the transcript is.
    const held = heldFor(ctx.asks, s.sessionId, a.id);
    if (held) return { state: 'needs-you', detail: `${held.tool} — answer in the chat panel` };
    // A question answered here while the command before it still runs: the transcript shows it unanswered
    // until that command ends, but nothing is left for the user to do.
    if (a.state === 'needs-you' && a.id === 'main' && ctx.answered && ctx.answered.get(s.sessionId) >= a.ts) {
      return ctx.isBusy && ctx.isBusy(s.sessionId)
        ? { state: 'thinking', detail: 'Answered — waiting for the command before it' }
        : { state: 'waiting', detail: 'Quiet — no new activity' };
    }
    const ui = ctx.cfg.ui;
    const quiet = ctx.now - a.ts;
    const staleMs = (ui.staleMinutes || 30) * 60000;
    const limit = a.state === 'thinking' ? staleMs : (ui.idleSeconds || 20) * 1000;
    // A question or plan approval left unanswered in VS Code / a terminal (or answered without a newer
    // event reaching the watcher) would otherwise keep the session "asking" forever and lock the chat.
    if (a.state === 'needs-you' && quiet > staleMs && !pendingFor(ctx.asks, s.sessionId)) {
      return { state: 'waiting', detail: 'Asleep — the question was not answered here' };
    }
    if (isActiveState(ctx.cfg, a.state) && a.state !== 'needs-you' && quiet > limit) {
      const stale = quiet > staleMs;
      return {
        state: 'waiting',
        detail: stale ? 'Asleep — no activity for a long time'
          : a.tool ? `Quiet — waiting for approval, or a slow ${a.tool}?` : 'Quiet — no new activity',
      };
    }
    return { state: a.state, detail: a.detail };
  }

  // The earliest time after ctx.now at which display() changes for any agent with no new event — a quiet
  // agent turning "waiting", then "Asleep" — or Infinity. The page re-renders then, and in between its
  // one-second tick only updates the age labels.
  function nextChange(ctx, sessions) {
    const ui = ctx.cfg.ui;
    const staleMs = (ui.staleMinutes || 30) * 60000;
    const idleMs = (ui.idleSeconds || 20) * 1000;
    let next = Infinity;
    const at = (t) => { if (t > ctx.now && t < next) next = t; };
    for (const s of sessions.values()) {
      for (const a of s.agents.values()) {
        if (a.state === 'needs-you') {
          if (!heldFor(ctx.asks, s.sessionId, a.id) && !pendingFor(ctx.asks, s.sessionId)) at(a.ts + staleMs + 1);
          continue;
        }
        if (!isActiveState(ctx.cfg, a.state)) continue;
        const limit = a.state === 'thinking' ? staleMs : idleMs;
        if (heldFor(ctx.asks, s.sessionId, a.id)) continue;
        at(a.ts + limit + 1);
        if (limit < staleMs) at(a.ts + staleMs + 1);
      }
    }
    return next;
  }

  // 'ask' when a prompt is held for the session or an agent draws as needs-you, 'live' when an agent
  // draws as active, else 'idle'. Ignores inactive marks (composeMode relies on that).
  function rawStatus(ctx, s) {
    if (pendingFor(ctx.asks, s.sessionId)) return 'ask';
    let live = false;
    for (const a of s.agents.values()) {
      const d = display(ctx, s, a);
      if (d.state === 'needs-you') return 'ask';
      if (isActiveState(ctx.cfg, d.state)) live = true;
    }
    return live ? 'live' : 'idle';
  }

  // Marked inactive (right-click menu) at or after the session's latest activity.
  const isMarkedInactive = (marks, s) => ((marks || {})[s.key] || -1) >= s.lastTs;

  // A chat this app runs is live until its turn ends: a slow command writes nothing to the transcript, so
  // the quiet rule alone would draw it as finished. A session marked inactive draws as idle until newer
  // activity arrives. Only the drawing changes.
  function sessionStatus(ctx, s) {
    const raw = rawStatus(ctx, s);
    const st = raw === 'idle' && s.sessionId && ctx.isBusy && ctx.isBusy(s.sessionId) ? 'live' : raw;
    return st === 'live' && isMarkedInactive(ctx.marks, s) ? 'idle' : st;
  }

  // In the folder a window is filtered on; every session when there is no filter. A session started in a
  // subfolder of a git repo also belongs to the window on the repo root (root: set by the app's hub).
  const inProject = (project, s) => !project || Paths.norm(s.project) === Paths.norm(project)
    || (!!s.root && Paths.norm(s.root) === Paths.norm(project));

  // The folder the Explorer tree opens on for a session: the window's folder when the session ran in it
  // or under it, else the session's git work tree, else its own folder. null when it has no folder.
  const explorerFolder = (project, s) => {
    if (!s || !s.project) return null;
    if (project && (Paths.same(s.project, project) || Paths.isUnder(s.project, project))) return project;
    return s.root || s.project;
  };

  // A window reopened at launch: what it reports to the app for next time, as one comparable value.
  // A session wins over the New session screen; neither = nothing to reopen but the folder filter.
  const savedChat = (selected, sessionFolder, newFor) => (selected
    ? { session: selected, sessionFolder: sessionFolder || null, newIn: null }
    : { session: null, sessionFolder: null, newIn: newFor || null });

  // A reopened window picks its saved session once the watcher lists it, but only while it is still on the
  // untouched New session screen it opened on: nothing selected, same folder, nothing typed.
  const restorePick = ({ key, listed, selected, newFor, openedOn, draft }) =>
    !!key && !!listed && !selected && !!newFor && newFor === openedOn && !draft;

  // The sessions list: filter = { sources: Set, project, search }. Asking first, then live, then idle;
  // newest first within each.
  function visibleSessions(ctx, sessions, filter) {
    const q = String(filter.search || '').trim().toLowerCase();
    const out = [];
    for (const s of sessions.values()) {
      if (!filter.sources.has(s.source)) continue;
      if (!inProject(filter.project, s)) continue;
      if (q && !`${s.title || ''} ${s.project || ''}`.toLowerCase().includes(q)) continue;
      const status = sessionStatus(ctx, s);
      out.push({ s, status });
    }
    const rank = { ask: 0, live: 1, idle: 2 };
    out.sort((x, y) => rank[x.status] - rank[y.status] || y.s.lastTs - x.s.lastTs);
    return out;
  }

  // Is the main agent's turn still running, by the transcript alone? A quiet tool draws as idle (display)
  // but its turn is open. Past staleMinutes the run counts as dead, so an old session never queues forever.
  // A turn end with background tasks still running is not the end (notify.rs, send_queue.rs).
  function turnOpen(ctx, s) {
    const a = s.agents.get('main');
    if (!a || (a.state === 'done' && !(a.pending > 0))) return false;
    return ctx.now - a.ts <= (ctx.cfg.ui.staleMinutes || 30) * 60000;
  }

  // How sending behaves for a target ({ key, sessionId, s }): 'app' — the message goes through the SDK
  // at once. That covers a chat this app runs (hasLiveChat), an idle session, and a terminal or another
  // app in the middle of a turn: this app resumes the session beside it instead of waiting. 'vscode' —
  // VS Code is busy in it, so the message is handed to VS Code; 'locked' — something is busy in a
  // session with no folder, which can't be continued here.
  function composeMode(ctx, t, hasLiveChat) {
    if (!t || !t.s || hasLiveChat) return 'app';
    const idle = rawStatus(ctx, t.s) === 'idle' && !pendingFor(ctx.asks, t.sessionId);
    if (!t.s.project) return idle ? 'app' : 'locked';
    if (t.s.source === 'vscode') return idle ? 'app' : 'vscode';
    return 'app';
  }

  // Folders that sessions ran in, most recently active first, without skipFolder: [{ path, ts, name }].
  // A session in a git subfolder counts toward its repo root (root: set by the app's hub), so one
  // repo is one row. The spelling kept for a folder is the one its newest session used.
  function recentFolders(sessions, skipFolder) {
    const by = new Map();
    for (const s of sessions.values()) {
      if (!s.project) continue;
      const p = s.root || s.project;
      const k = Paths.norm(p);
      const cur = by.get(k);
      if (!cur || s.lastTs > cur.ts) by.set(k, { path: p, ts: s.lastTs || 0 });
    }
    const skip = Paths.norm(skipFolder);
    return [...by.entries()].filter(([k]) => k !== skip).map(([, f]) => f)
      .sort((a, b) => b.ts - a.ts)
      .map((f) => ({ ...f, name: Paths.base(f.path) }));
  }
  // ─────────────────────────────────────────────────────────

  // ───── Shell layout ────────────────────────────────────────────────────
  // Turns a saved shell layout into a valid one. saved: the layout stored for this window's key (null
  // when none); allProjects: the All-projects layout ('shell'), used when saved is missing, keeping only
  // its file tabs inside o.project. o = { project, panels (id -> { where }), defaults, file (file-tab
  // prefix), gh (the GitHub panel id, which is no longer a tab in a main window) }.
  function shellFromSaved(saved, allProjects, o) {
    const isFileTab = (k) => typeof k === 'string' && k.startsWith(o.file);
    let s = saved;
    if (!s) {
      const base = allProjects || {};
      const root = `${Paths.norm(o.project)}\\`;
      const inside = (k) => !isFileTab(k) || Paths.norm(k.slice(o.file.length)).startsWith(root);
      s = { ...base, tabs: Array.isArray(base.tabs) ? base.tabs.filter((k) => typeof k === 'string' && inside(k)) : [] };
    }
    // GitHub is no longer a tab in this window: a saved GitHub tab from older versions is dropped.
    const ok = (id, w) => !!o.panels[id] && o.panels[id].where === w && id !== o.gh;
    const tabs = Array.isArray(s.tabs) ? s.tabs.filter((k) => typeof k === 'string' && k !== o.gh) : [];
    const fileIn = (p) => (typeof p === 'string' && tabs.includes(o.file + p) ? p : null);
    const docks = (Array.isArray(s.docks) ? s.docks : []).filter((id, i, a) => ok(id, 'dock') && a.indexOf(id) === i);
    return {
      side: ok(s.side, 'side') ? s.side : o.defaults.side, sideOpen: s.sideOpen !== false,
      dock: ok(s.dock, 'dock') ? s.dock : o.defaults.dock, docks, dockOpen: !!s.dockOpen && docks.length > 0,
      tab: ok(s.tab, 'tab') ? s.tab : o.defaults.tab,
      tabs, file: fileIn(s.file), preview: fileIn(s.preview),
    };
  }
  // ─────────────────────────────────────────────────────────

  // ───── Starting chats ────────────────────────────────────────────────────
  // A new chat gets its own tab ("start:<chatId>") the moment its first message is sent, so opening
  // another New session never takes its place. adoptStarts swaps each one whose session the watcher now
  // lists for that session's key, in the same tab slot (dropped if that session is already a tab).
  // starting: Map id -> { sessionId }. -> { tabs, adopted: [{ id, from, key }] }
  const START = 'start:';
  const startKey = (chatId) => START + chatId;
  const isStartKey = (k) => typeof k === 'string' && k.startsWith(START);
  function adoptStarts(starting, sessions, tabs) {
    const bySid = new Map();
    for (const s of sessions.values()) if (s.sessionId) bySid.set(s.sessionId, s.key);
    const out = tabs.slice();
    const adopted = [];
    for (const [id, e] of starting) {
      const key = e && e.sessionId && bySid.get(e.sessionId);
      if (!key) continue;
      const from = startKey(id);
      const i = out.indexOf(from);
      if (i >= 0) { if (out.includes(key)) out.splice(i, 1); else out[i] = key; }
      adopted.push({ id, from, key });
    }
    return { tabs: out, adopted };
  }

  return {
    isActiveState, pendingFor, heldFor, upsertSession, display, nextChange, rawStatus, isMarkedInactive, sessionStatus,
    inProject, explorerFolder, visibleSessions, turnOpen, composeMode, recentFolders, shellFromSaved, savedChat, restorePick,
    startKey, isStartKey, adoptStarts,
    SESSION_FIELDS, sessionKey, mergeSessionFacts, hubSession,
  };
});
