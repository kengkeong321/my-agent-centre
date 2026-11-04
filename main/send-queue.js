// Messages sent while another process (a terminal, another app) is busy in a session. This app cannot
// reach that process, so a message waits here and goes out when that run's turn really ends: the main
// agent's end_turn or an interrupt, with no background task still running, the rule main/notify.js uses.
// A tool that is merely quiet is not a turn end, so a slow build never starts a second process.
// Only sendNow() sends with the turn still open, because the user asked for it.
//
// It lives in the main process because every window has its own page, and two pages would send twice.
// Items are saved to disk, so a restart keeps them; the watcher's replay of the transcript's tail then
// tells this module whether the turn ended while the app was closed.
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { EventEmitter } = require('events');

const validItem = (x) => !!x && typeof x.id === 'string' && typeof x.sessionId === 'string' && !!x.sessionId
  && typeof x.cwd === 'string' && !!x.cwd && typeof x.prompt === 'string' && Array.isArray(x.attachments);

class SendQueue extends EventEmitter {
  // file: where items are saved; send: (req) => Promise<{ ok, chatId, error }>, Chats.send in the app.
  constructor({ file, send, settleMs = SendQueue.SETTLE_MS }) {
    super();
    this.file = file;
    this.send = send;
    this.settleMs = settleMs;
    this.turns = new Map(); // sessionId -> { open, pending }, from the main agent's latest event
    this.timers = new Map(); // sessionId -> timer waiting out the settle delay
    this.flushing = new Set(); // sessionIds being sent right now
    this.items = this.load();
  }

  // ───── Disk ────────────────────────────────────────────────────
  load() {
    try {
      const list = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!Array.isArray(list)) return [];
      return list.filter(validItem).map(({ sending, ...x }) => x);
    } catch { return []; }
  }

  save() {
    const tmp = `${this.file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.items.map(({ sending, ...x }) => x)));
      fs.renameSync(tmp, this.file);
    } catch (e) { console.error('send queue: could not save:', e.message); }
  }
  // ─────────────────────────────────────────────────────────

  // ───── Calls from the page ────────────────────────────────────────────────────
  list() { return this.items.map((x) => ({ ...x })); }

  has(sessionId) { return this.items.some((x) => x.sessionId === sessionId); }

  // The chat:send request shape, for a session that already exists. It sends after the settle delay if
  // that session's turn has already ended.
  add({ sessionId, cwd, prompt, attachments, model, effort, mode, ultracode } = {}) {
    const text = String(prompt || '').trim();
    const files = Array.isArray(attachments) ? attachments : [];
    if (!sessionId || !cwd) return { ok: false, error: 'This session has no folder, so it can’t be continued here.' };
    if (!text && !files.length) return { ok: false, error: 'Nothing to send.' };
    const item = {
      id: randomUUID(), sessionId: String(sessionId), cwd: String(cwd), prompt: text, attachments: files,
      model: model || null, effort: effort || null, mode: mode || null, ultracode: !!ultracode, at: Date.now(),
    };
    this.items.push(item);
    this.changed();
    this.armIfEnded(item.sessionId);
    return { ok: true, id: item.id };
  }

  cancel(id) {
    const item = this.items.find((x) => x.id === id);
    if (!item) return { ok: false, error: 'That message is no longer queued.' };
    if (item.sending) return { ok: false, error: 'That message is being sent.' };
    this.items = this.items.filter((x) => x !== item);
    this.changed();
    if (this.has(item.sessionId)) this.armIfEnded(item.sessionId); // a failed head may have been holding the rest
    else this.disarm(item.sessionId);
    return { ok: true };
  }

  // Sends now whatever the turn is doing, and retries a failed message.
  async sendNow(sessionId) {
    this.disarm(sessionId);
    if (!this.has(sessionId)) return { ok: false, error: 'Nothing is queued for this session.' };
    for (const x of this.of(sessionId)) delete x.error;
    this.changed();
    await this.flush(sessionId);
    const failed = this.of(sessionId).find((x) => x.error);
    return failed ? { ok: false, error: failed.error } : { ok: true };
  }
  // ─────────────────────────────────────────────────────────

  // ───── Turn tracking ────────────────────────────────────────────────────
  // Every session is followed, not only those with items, so a message queued just after a turn ended
  // still sees that end.
  onWatcherEvent(ev) {
    if (ev.kind !== 'agent' || ev.agentId !== 'main' || !ev.sessionId) return;
    const t = this.turns.get(ev.sessionId) || { open: false, pending: 0 };
    if (ev.state === 'done') {
      if (typeof ev.pending === 'number') t.pending = ev.pending;
      t.open = t.pending > 0;
    } else {
      t.open = true;
    }
    this.turns.set(ev.sessionId, t);
    // Any newer event cancels a waiting send: the run went on, or the replay had more lines.
    this.disarm(ev.sessionId);
    this.armIfEnded(ev.sessionId);
  }

  armIfEnded(sessionId) {
    const t = this.turns.get(sessionId);
    if (!t || t.open) return;
    const head = this.of(sessionId)[0];
    // A failed message holds the ones behind it, so they never overtake it. Only sendNow() retries it.
    if (!head || head.error) return;
    this.disarm(sessionId);
    const timer = setTimeout(() => {
      this.timers.delete(sessionId);
      this.flush(sessionId);
    }, this.settleMs);
    if (timer.unref) timer.unref();
    this.timers.set(sessionId, timer);
  }

  disarm(sessionId) {
    const timer = this.timers.get(sessionId);
    if (timer) { clearTimeout(timer); this.timers.delete(sessionId); }
  }
  // ─────────────────────────────────────────────────────────

  // ───── Sending ────────────────────────────────────────────────────
  // One at a time and in order: the first message opens the chat, the rest go onto that chat's own input
  // queue. A message queued during this loop is picked up by it.
  async flush(sessionId) {
    if (this.flushing.has(sessionId)) return;
    this.flushing.add(sessionId);
    let chatId = null;
    try {
      for (let item = this.of(sessionId)[0]; item; item = this.of(sessionId)[0]) {
        item.sending = true;
        this.emitList();
        const { id, at, error, sending, ...req } = item;
        let r;
        try { r = await this.send(chatId ? { ...req, chatId } : req); } catch (e) { r = { ok: false, error: e.message }; }
        item.sending = false;
        if (!r || !r.ok) {
          item.error = (r && r.error) || 'Could not send.';
          this.changed();
          break;
        }
        chatId = r.chatId || chatId;
        this.items = this.items.filter((x) => x !== item);
        this.changed();
      }
    } finally { this.flushing.delete(sessionId); }
  }
  // ─────────────────────────────────────────────────────────

  of(sessionId) { return this.items.filter((x) => x.sessionId === sessionId); }

  emitList() { this.emit('changed', this.list()); }

  changed() { this.save(); this.emitList(); }

  stop() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

// After a turn end, before sending: long enough for the next line of a run that is still going to land.
SendQueue.SETTLE_MS = 2000;

module.exports = { SendQueue };
