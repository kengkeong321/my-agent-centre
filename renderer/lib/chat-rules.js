// Chat rules: the composer's permission modes and efforts, which live chat a target sends through, how a
// streamed reply and a prompt sent mid-turn are kept until the transcript has them, when the chat list must redraw an item, which usage
// meter rows show, and how an attachment is labelled. Pure: every input is passed in, so the same file
// serves the page (a classic <script> that sets window.ChatRules) and the tests (require). It never touches the DOM,
// window.stage, localStorage or app.js state; app.js keeps thin adapters with the old names. Needs
// lib/file-types.js loaded first (window.FileTypes) for sizes and file types.
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory(require('./file-types'));
  else root.ChatRules = factory(root.FileTypes);
})(typeof self !== 'undefined' ? self : this, function (FileTypes) {
  'use strict';

  // ───── Modes and effort ────────────────────────────────────────────────────
  // Permission modes as the menu shows them: id is what the SDK takes, short is the pill text.
  const MODES = [
    { id: 'default', label: 'Manual', short: 'Manual', icon: 'hand', desc: 'Claude asks for approval before each edit and command' },
    { id: 'acceptEdits', label: 'Edit automatically', short: 'Edit auto', icon: 'code', desc: 'Claude edits files without asking; commands still ask' },
    { id: 'plan', label: 'Plan', short: 'Plan', icon: 'plan', desc: 'Claude explores the code and presents a plan before editing' },
    { id: 'bypassPermissions', label: 'Auto', short: '⚡ Auto', icon: 'bolt', desc: 'Claude edits files and runs commands without asking first' },
  ];
  // A new session starts in Manual unless the user set another default in the Modes menu (app.js
  // newChatMode); a mode picked in one chat stays in that chat.
  const NEW_CHAT_MODE = 'default';
  const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  const EFFORT_LABEL = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };
  const capital = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '');
  const effortName = (l) => EFFORT_LABEL[l] || capital(l);
  // Shift+Tab in the text box steps through the modes in menu order; an unknown mode steps to the first.
  const CYCLE = ['default', 'acceptEdits', 'plan', 'bypassPermissions'];
  const nextMode = (cur) => CYCLE[(CYCLE.indexOf(cur) + 1) % CYCLE.length];
  const modeLabel = (id) => (MODES.find((m) => m.id === id) || MODES[0]).label;
  // The mode a plan answer starts the chat in (approvals.rs applies it; the page moves the chip).
  const PLAN_MODES = Object.freeze({ 'plan-edits': 'acceptEdits', 'plan-ask': 'default', 'plan-bypass': 'bypassPermissions' });

  // The answers to a plan that are sent as a message: Not approve, and Keep planning.
  const PLAN_STOP = 'The user did not approve this plan. Stop here and wait for the user\'s next message. Do not revise the plan and do not start working.';
  const PLAN_REVISE = 'The user wants you to keep planning. Revise the plan and present it again when it is ready.';
  // ─────────────────────────────────────────────────────────

  // ───── Targets ────────────────────────────────────────────────────
  // The chat this app runs for target t ({ sessionId } of the selected session, or { sessionId: null } for
  // a session being started, whose chat is newChat), or null. chats: chatId -> { sessionId, … }.
  // Which engine a chat target talks to. An open session keeps the engine that wrote it (source 'codex' is
  // Codex, every other source Claude); a new chat uses its picker, else the Main engine setting. ready
  // ({ claude, codex } booleans, optional): a choice that is not ready gives way to the one that is, so a
  // PC with only Codex set up never sends to Claude.
  const ENGINES = ['claude', 'codex'];
  // One engine's entry of the engines status (engines.rs) → ready to chat: switched on, installed, signed
  // in, and for Codex a supported version. A switched-off engine is { enabled: false }.
  function engineReady(e, k) {
    return !!(e && e.enabled !== false && e.installed && e.signedIn && (k !== 'codex' || e.supported));
  }
  function engineFor(t, picked, main, ready) {
    if (t && t.s) return t.s.source === 'codex' ? 'codex' : 'claude';
    let e = ENGINES.includes(picked) ? picked : ENGINES.includes(main) ? main : 'claude';
    const other = e === 'claude' ? 'codex' : 'claude';
    if (ready && !ready[e] && ready[other]) e = other;
    return e;
  }

  // The title-bar usage meter's rows: Claude's (usage.rs) then Codex's (limits.rs, labelled "Codex …"),
  // each only while its engine is signed in. ready: { claude, codex }, or null while not yet known (shows
  // nothing). → { hidden, rows, placeholder, stale }: a placeholder only while signed-in Claude has no rows
  // yet; stale when signed-in Claude's last refresh failed.
  function meterRows(claudeState, codexRows, ready) {
    const st = claudeState || null;
    const claude = !!(ready && ready.claude);
    const codex = !!(ready && ready.codex);
    const rows = [
      ...(claude && st && st.available !== false && Array.isArray(st.rows) ? st.rows : []),
      ...(codex && Array.isArray(codexRows) ? codexRows.map((r) => ({ ...r, label: `Codex ${r.label}` })) : []),
    ];
    const stale = !!(claude && st && st.error);
    if (rows.length) return { hidden: false, rows, placeholder: null, stale };
    if (claude && st && st.available !== false && (st.loading || st.error)) {
      return { hidden: false, rows, placeholder: st.error ? 'Usage unavailable' : 'Usage …', stale };
    }
    return { hidden: true, rows, placeholder: null, stale: false };
  }

  function liveChat(chats, newChat, t) {
    if (!t) return null;
    if (t.chatId) return chats.get(t.chatId) || null; // a starting chat's own tab
    if (!t.sessionId) return (newChat && chats.get(newChat)) || null;
    for (const c of chats.values()) if (c.sessionId === t.sessionId) return c;
    return null;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Chat items ────────────────────────────────────────────────────
  // What makes an item look different: two equal signatures draw the same, so the list redraws from the
  // first item whose signature changed. next: the following item (a thinking block shows how long it took).
  function itemSig(it, next) {
    if (it.role === 'tool') {
      const kids = it.children || [];
      return `t|${it.id}|${it.done ? 1 : 0}${it.error ? 1 : 0}|${(it.result || '').length}|${kids.length}|${kids.length ? itemSig(kids[kids.length - 1]) : ''}|${kids.filter((k) => k.done).length}`;
    }
    if (it.role === 'thinking') return `th|${it.ts || 0}|${(it.text || '').length}|${next && next.ts ? next.ts : 0}`;
    const t = String(it.text || '');
    return `${it.role}|${it.ts || 0}|${t.length}|${t.slice(-48)}`;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Background tasks ────────────────────────────────────────────────────
  // tasks: the transcript's running list (transcript.rs running_of): background agents, commands and
  // workflows that have not reported back. One whose process died never reports, so it goes once it has
  // been quiet too long: an agent since its newest step, anything else (it writes no steps) since its start.
  const quietAt = (t, { agentMs, taskMs }) => (t.last || t.ts || 0) + (t.agent ? agentMs : taskMs);
  const runningTasks = (tasks, now, limits) => (tasks || []).filter((t) => now <= quietAt(t, limits));
  // When the next of them goes with no new event; Infinity when none will.
  const runningChange = (tasks, now, limits) => Math.min(Infinity, ...runningTasks(tasks, now, limits).map((t) => quietAt(t, limits) + 1));
  // A running task as the tool item its row at the chat's end is drawn from. That row is the only one
  // that runs: the task's own call up the chat finished at launch and stays still.
  const taskItem = (t) => ({
    role: 'tool', id: `bg:${t.id}`, tool: t.type || t.tool || 'Task', text: '', desc: t.desc || '', state: 'thinking', view: null,
    done: false, error: false, result: '', resultMd: false, ts: t.ts, last: t.last || t.ts, bg: true, agent: !!t.agent, children: t.items || [],
  });
  // ─────────────────────────────────────────────────────────

  // ───── Streamed replies ────────────────────────────────────────────────────
  // st: sessionId -> [{ id, final, at, blocks: Map(index -> block) }], one entry per message being streamed
  // (claude.rs with includePartialMessages, dt-codex chats.rs). block: { kind: 'text' | 'thinking' | 'tool',
  // text, at: when it started, end: when the next block or the message end stopped it, toolName, toolId }.
  // A streamed block shows until the transcript has the finished block.
  const STREAM_KINDS = new Set(['text', 'thinking', 'tool']);
  function streamMsg(st, sessionId, messageId) {
    let list = st.get(sessionId);
    if (!list) { list = []; st.set(sessionId, list); }
    let m = list.find((x) => x.id === messageId);
    if (!m) { m = { id: messageId, final: false, at: 0, blocks: new Map() }; list.push(m); }
    return m;
  }
  // Ends every block of a message that has no end yet.
  const stopBlocks = (m, now, below) => { for (const [i, b] of m.blocks) if (b.end == null && (below == null || i < below)) b.end = now; };
  // Applies one stream event: a text, thinking or tool delta grows its block (a new block stops the ones
  // before it), tool-input is a tool block's finished input in a few words (found by its tool_use id),
  // stream-start opens the message, any other event ends it. Returns 'delta', 'start' or 'end',
  // or null when the event is not kept.
  function applyStream(st, ev, now) {
    if (!ev.sessionId) return null;
    if (ev.type === 'delta') {
      if (!STREAM_KINDS.has(ev.kind)) return null;
      const m = streamMsg(st, ev.sessionId, ev.messageId);
      let b = m.blocks.get(ev.index);
      if (!b) {
        stopBlocks(m, now, ev.index);
        b = { kind: ev.kind, text: '', at: now, end: null };
        if (ev.kind === 'tool') Object.assign(b, { toolName: ev.toolName || '', toolId: ev.toolId || '' });
        m.blocks.set(ev.index, b);
      }
      b.text += ev.text || '';
      return 'delta';
    }
    if (ev.type === 'tool-input') {
      for (const m of st.get(ev.sessionId) || []) {
        for (const b of m.blocks.values()) if (b.kind === 'tool' && ev.toolId && b.toolId === ev.toolId) { b.text = ev.text || ''; b.ready = true; return 'delta'; }
      }
      return null; // the transcript's row already replaced it
    }
    if (ev.type === 'stream-start') { streamMsg(st, ev.sessionId, ev.messageId); return 'start'; }
    const m = streamMsg(st, ev.sessionId, ev.messageId);
    if (!m.final) { m.final = true; m.at = now; stopBlocks(m, now); }
    return 'end';
  }
  // A tool item with this id anywhere in the items (a subagent's calls are nested in children).
  const hasTool = (items, id) => items.some((x) => x.role === 'tool' && (x.id === id || (x.children && hasTool(x.children, id))));
  // Blocks the transcript now has (its last 40 items) are dropped: text and thinking by their text, a tool
  // by its tool_use id. A thinking block with no text goes once it stopped (the next block started or the
  // message ended): the transcript may never show it. A finished message with nothing left, or finished
  // more than 15 s ago, goes too.
  function pruneStream(st, sessionId, items, now) {
    const list = st.get(sessionId);
    if (!list) return;
    const tail = items.slice(-40);
    const has = (b) => {
      if (b.kind === 'tool') return !!b.toolId && hasTool(tail, b.toolId);
      const t = b.text.trim();
      if (!t) return b.kind === 'thinking' && b.end != null;
      if (b.kind === 'text') return tail.some((x) => (x.role === 'assistant' || x.role === 'command-output') && String(x.text).trim() === t);
      const head = t.slice(0, 200);
      return tail.some((x) => x.role === 'thinking' && String(x.text).startsWith(head));
    };
    for (const m of list) for (const [i, b] of m.blocks) if (has(b)) m.blocks.delete(i);
    const keep = list.filter((m) => !(m.final && (!m.blocks.size || now - m.at > 15000)));
    if (keep.length) st.set(sessionId, keep); else st.delete(sessionId);
  }
  // The turn ended or the chat closed while messages were still streaming (an interrupt, an error, a
  // process that died): they are finished as they stand, so pruneStream's rules drop them. A tool whose
  // input was never finished did not run and never reaches the transcript, so it goes at once. → how many
  // messages changed.
  function endStreams(st, sessionId, now) {
    let n = 0;
    for (const m of st.get(sessionId) || []) {
      let changed = !m.final;
      if (!m.final) { m.final = true; m.at = now; stopBlocks(m, now); }
      for (const [i, b] of m.blocks) if (b.kind === 'tool' && !b.ready && !b.text) { m.blocks.delete(i); changed = true; }
      if (changed) n++;
    }
    return n;
  }
  // The blocks to draw, in order: text needs text; a thinking or tool block shows from its start. A
  // thinking block that stopped without any text has nothing left to show, so it goes at once.
  const shown = (b) => (b.kind === 'text' ? !!b.text.trim() : b.kind === 'tool' || !!b.text.trim() || b.end == null);
  function streamBlocks(st, sessionId) {
    const out = [];
    for (const m of st.get(sessionId) || []) {
      for (const [i, b] of [...m.blocks].sort((x, y) => x[0] - y[0])) if (shown(b)) out.push({ k: `${m.id}|${i}`, b });
    }
    return out;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Sent prompts the transcript does not have yet ────────────────────────────────────────────────────
  // A prompt sent while a turn runs shows at once, marked waiting, until the transcript has it: Claude
  // records it at the next tool result (a queued_command, read as a user item), Codex once the steered input
  // is in the thread. st: sessionId -> [{ id, text, key, at, seen, idleAt }]. seen counts the user items
  // already there when it was sent, by (ts, prompt), so an earlier prompt with the same words never stands
  // in for it, and two same prompts need two new items.
  // The prompt as both sides spell it: the "Attached files" list differs (the backend adds type and size).
  const promptKey = (text) => String(text || '').split('\n\nAttached files:')[0].replace(/\s+/g, ' ').trim();
  // The same for a user item that may be several prompts joined, each with its own "Attached files" list.
  const joinedKey = (text) => String(text || '').replace(/\n\nAttached files:(\n- [^\n]*)*/g, '').replace(/\s+/g, ' ').trim();
  const isPrompt = (x) => x && x.role === 'user' && !x.command;
  const itemKey = (x) => `${x.ts == null ? '' : x.ts}|${promptKey(x.text)}`;
  const countKeys = (items) => {
    const m = new Map();
    for (const x of items || []) if (isPrompt(x)) { const k = itemKey(x); m.set(k, (m.get(k) || 0) + 1); }
    return m;
  };
  let pendingSeq = 0;
  // items: the session's transcript items as last drawn. quiet: drawn without the "Waiting" mark (a held
  // prompt that was just sent at a turn's end is being read, not waiting). own: { chatId, messageId, text,
  // files } of a prompt that can be taken back while Claude has not read it (messageId null: it cannot).
  // → the new entry.
  function addPending(st, sessionId, text, items, now, quiet, own) {
    let list = st.get(sessionId);
    if (!list) { list = []; st.set(sessionId, list); }
    const p = { id: `p${++pendingSeq}`, text: String(text || ''), key: promptKey(text), at: now, seen: countKeys(items), idleAt: null, quiet: !!quiet, own: own || null };
    list.push(p);
    return p;
  }
  // Entries sent one after the other that the transcript has as one new user item: the CLI joins the
  // prompts still unread after a Stop with line breaks. → the entries.
  function joinedPrompts(list, items) {
    const gone = new Set();
    const have = countKeys(items);
    for (const x of items || []) {
      if (!isPrompt(x)) continue;
      const k = itemKey(x);
      const want = joinedKey(x.text);
      for (let i = 0; i < list.length; i++) {
        const run = [];
        let key = '';
        for (let j = i; j < list.length && key.length < want.length; j++) {
          const p = list[j];
          if (gone.has(p) || have.get(k) <= (p.seen.get(k) || 0)) break;
          run.push(p);
          key = key ? `${key} ${p.key}` : p.key;
        }
        if (run.length > 1 && key === want) { for (const p of run) gone.add(p); break; }
      }
    }
    return gone;
  }
  // Entries the transcript now has go, oldest first, each taking one new user item with its words, or
  // several taking one item that joins them. One still there 15 s after its turn ended goes too: the transcript is final by then. → how many went.
  function prunePending(st, sessionId, items, now) {
    const list = st.get(sessionId);
    if (!list) return 0;
    const have = countKeys(items);
    const taken = new Map();
    const joined = list.length > 1 ? joinedPrompts(list, items) : new Set();
    const keep = list.filter((p) => {
      if (joined.has(p)) return false;
      for (const [k, n] of have) {
        if (k.slice(k.indexOf('|') + 1) !== p.key) continue;
        if (n - (p.seen.get(k) || 0) - (taken.get(k) || 0) > 0) { taken.set(k, (taken.get(k) || 0) + 1); return false; }
      }
      return !(p.idleAt != null && now - p.idleAt > 15000);
    });
    if (keep.length) st.set(sessionId, keep); else st.delete(sessionId);
    return list.length - keep.length;
  }
  // The turn ended: what is still waiting was not taken in this turn, so it is no longer marked waiting.
  function idlePending(st, sessionId, now) {
    for (const p of st.get(sessionId) || []) if (p.idleAt == null) p.idleAt = now;
  }
  // Removes one entry (its prompt was taken back). → it, or null.
  function takePending(st, sessionId, id) {
    const list = st.get(sessionId) || [];
    const p = list.find((x) => x.id === id);
    if (!p) return null;
    const keep = list.filter((x) => x !== p);
    if (keep.length) st.set(sessionId, keep); else st.delete(sessionId);
    return p;
  }
  // A chat's entries follow it to its session id: from its own key while it had none, or to a new id.
  function movePending(st, from, to) {
    const list = st.get(from);
    if (!list || from === to) return;
    st.set(to, [...(st.get(to) || []), ...list]);
    st.delete(from);
  }
  // The entries to draw, in send order: { id, text, waiting, editable }. editable: still unread, and its
  // engine can give it back (Codex cannot).
  const pendingFor = (st, sessionId) => (st.get(sessionId) || []).map((p) => {
    const waiting = p.idleAt == null && !p.quiet;
    return { id: p.id, text: p.text, waiting, editable: waiting && !!(p.own && p.own.messageId) };
  });
  // ─────────────────────────────────────────────────────────

  // ───── Held prompts ────────────────────────────────────────────────────
  // A prompt sent while this app's own Claude chat is busy is held here, not pushed into the running turn,
  // so it can still be edited or cancelled. When the turn ends the oldest one goes, then the next at the
  // next turn end. A turn the user stopped, a failed turn, a closed process or a failed send pauses the
  // chat's queue and keeps every prompt; sending one by hand resumes it. Lives in the page, so a reload
  // drops it. q: { items: [{ id, chatId, sessionId, req, text, files, at, error }], paused: Set<chatId>,
  // sending: Set<chatId> }.
  const holdState = () => ({ items: [], paused: new Set(), sending: new Set() });
  let holdSeq = 0;
  // req: the send request as it stood when the prompt was typed (prompt, attachments, cwd, options).
  function holdAdd(q, { chatId, sessionId, req, text, files }, now) {
    const it = { id: `h${++holdSeq}`, chatId: chatId || null, sessionId: sessionId || null, req: req || {}, text: String(text || ''), files: files || [], at: now, error: null };
    q.items.push(it);
    return it;
  }
  // A chat's held prompts, oldest first: by its live chat id, or by session once that process is gone.
  const holdFor = (q, chatId, sessionId) => q.items.filter((it) => (chatId && it.chatId === chatId) || (sessionId && it.sessionId === sessionId));
  // Removes one prompt. → it, or null.
  function holdTake(q, id) {
    const i = q.items.findIndex((it) => it.id === id);
    if (i < 0) return null;
    const [it] = q.items.splice(i, 1);
    if (!q.items.some((x) => x.chatId === it.chatId)) q.paused.delete(it.chatId);
    return it;
  }
  // A send that failed: the prompt goes back to the front of its chat's queue, with the error, and the queue pauses.
  function holdRestore(q, it, error) {
    const i = q.items.findIndex((x) => x.chatId === it.chatId);
    q.items.splice(i < 0 ? q.items.length : i, 0, { ...it, error: error || null });
    q.paused.add(it.chatId);
  }
  // The chat's session id arrived (a new chat's init, or a resume under a new id).
  function holdRekey(q, chatId, sessionId) {
    if (!chatId || !sessionId) return;
    for (const it of q.items) if (it.chatId === chatId) it.sessionId = sessionId;
  }
  // A prompt went out through another process (the old one had closed): the rest follow that one.
  function holdMove(q, fromChatId, sessionId, toChatId) {
    if (!toChatId) return;
    for (const it of q.items) if (it.chatId === fromChatId || (sessionId && it.sessionId === sessionId)) it.chatId = toChatId;
    if (q.paused.delete(fromChatId)) q.paused.add(toChatId);
  }
  // A turn ended. end: { aborted, error, closed }. → 'send' (send holdNext now), 'pause', or null.
  function holdOnEnd(q, chatId, end) {
    const e = end || {};
    if (!q.items.some((it) => it.chatId === chatId)) { q.paused.delete(chatId); return null; }
    if (e.aborted || e.error || e.closed) { q.paused.add(chatId); return 'pause'; }
    if (q.paused.has(chatId) || q.sending.has(chatId)) return null;
    return 'send';
  }
  // The next prompt to send for a chat that is not paused or already sending, or null.
  const holdNext = (q, chatId) => (q.paused.has(chatId) || q.sending.has(chatId) ? null : q.items.find((it) => it.chatId === chatId) || null);
  // ─────────────────────────────────────────────────────────

  // ───── Attachments ────────────────────────────────────────────────────
  const MAX_FILES = 20;
  const { fmtBytes } = FileTypes;
  const attIcon = (t) => (/^image\//.test(t) ? '🖼' : /^video\//.test(t) ? '🎞' : t === 'application/pdf' ? '📄' : /^audio\//.test(t) ? '🎵' : '📎');
  // A dropped path with no MIME type: the kind its extension names, '' for anything else. Images, video
  // and audio stay 'image/x' etc. on purpose: claude.rs inlines only real image types it was handed.
  const typeFromName = (p) => {
    const m = FileTypes.mimeOf(p);
    if (!m) return '';
    if (m === 'application/pdf') return m;
    const major = m.split('/')[0];
    return major === 'image' || major === 'video' || major === 'audio' ? `${major}/x` : '';
  };
  // A sent prompt's text taken apart: { body, files: [{ path, name, type, size }] }. It ends with
  // "Attached files:" and one "- path (type, size)" line per file (messageContent in claude.rs); files sent
  // with no words had some put in for them, which are no body.
  function sentParts(text) {
    const s = String(text || '');
    const m = /\n\nAttached files:\n((?:- .+(?:\n|$))+)$/.exec(s);
    if (!m) return { body: s, files: [] };
    const files = m[1].trim().split('\n').map((l) => {
      const x = /^- (.+?)(?: \(([^,)]*)(?:, ([^)]*))?\))?$/.exec(l.trim()) || [];
      const p = x[1] || l.slice(2);
      return { path: p, name: p.split(/[\\/]/).pop(), type: x[2] || typeFromName(p), size: x[3] || '' };
    });
    const body = s.slice(0, m.index);
    return { body: body === 'See the attached files.' ? '' : body, files };
  }
  // ─────────────────────────────────────────────────────────

  // ───── / menu token ────────────────────────────────────────────────────
  // The `/word` the caret sits at the end of, anywhere in the text box: start of the text or after
  // whitespace (so `src/foo` never opens the menu). atStart = nothing but blanks before it, which is
  // where pop-up commands make sense. null when the caret is not at the end of such a word.
  const slashToken = (value, caret) => {
    const v = String(value || '');
    const end = caret == null ? v.length : Math.max(0, Math.min(caret, v.length));
    const m = /(^|\s)\/(\S*)$/.exec(v.slice(0, end));
    if (!m) return null;
    const start = m.index + m[1].length;
    return { start, end, query: m[2], atStart: v.slice(0, start).trim() === '' };
  };
  // ─────────────────────────────────────────────────────────

  return {
    MODES, NEW_CHAT_MODE, EFFORTS, CYCLE, PLAN_MODES, PLAN_STOP, PLAN_REVISE, MAX_FILES,
    slashToken,
    capital, effortName, nextMode, modeLabel,
    liveChat, itemSig, runningTasks, runningChange, taskItem, engineFor, engineReady, meterRows, ENGINES,
    streamMsg, applyStream, pruneStream, endStreams, streamBlocks,
    addPending, prunePending, idlePending, takePending, movePending, pendingFor,
    holdState, holdAdd, holdFor, holdTake, holdRestore, holdRekey, holdMove, holdOnEnd, holdNext,
    fmtBytes, attIcon, typeFromName, sentParts,
  };
});
