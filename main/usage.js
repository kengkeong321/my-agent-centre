// Plan usage for the title-bar meter: the same data as /usage (5-hour window, week, per-model week),
// polled from one idle Claude process that is kept for the life of the app, started with no MCP servers so
// it holds no MCP or database connections (Chats.probe lean). A poll also runs on window
// focus, and shortly after activity in any session (app chats, VS Code, terminal), so the meter follows
// usage without a reload.
const { EventEmitter } = require('events');

const POLL_MS = 60 * 1000;
const FOCUS_RECHECK_MS = 15 * 1000;
const NUDGE_MS = 3 * 1000;
const MIN_GAP_MS = 15 * 1000;

// Rows the meter shows, in order: 5-hour window, week (all models), then each per-model week (e.g. Fable).
// Windows the account does not have (null) are left out. Pure, so the tests can call it.
function usageRows(data) {
  const rl = (data && data.rate_limits) || null;
  if (!rl) return [];
  const row = (key, label, title, v) => (v && v.utilization != null
    ? [{ key, label, title, pct: Math.max(0, Math.min(100, Number(v.utilization) || 0)), resetsAt: v.resets_at || null }]
    : []);
  return [
    ...row('five_hour', '5H', 'Current session (5-hour window)', rl.five_hour),
    ...row('seven_day', 'Week', 'This week — all models', rl.seven_day),
    ...(Array.isArray(rl.model_scoped) ? rl.model_scoped : []).flatMap((m, i) => {
      const name = (m && m.display_name) || `Model ${i + 1}`;
      return row(`model:${name}`, name, `This week — ${name}`, m);
    }),
  ];
}

class Usage extends EventEmitter {
  constructor(chats) {
    super();
    this.chats = chats;
    this.state = { ok: false, loading: true, available: null, rows: [], at: 0, error: null };
    this.timer = null;
    this.nudgeTimer = null;
    this.busy = null;
    this.checkedAt = 0;
  }

  get() { return this.state; }

  async poll() {
    if (this.busy) return this.busy;
    this.checkedAt = Date.now();
    this.busy = (async () => {
      const r = await this.chats.control({ kind: 'usage', keep: true, lean: true });
      if (r.ok) {
        const d = r.data || {};
        this.state = { ok: true, loading: false, available: d.rate_limits_available !== false, rows: usageRows(d), at: Date.now(), error: null };
      } else {
        // Keep the last good numbers on screen and say they are stale.
        this.state = { ...this.state, loading: false, error: r.error || 'Could not read usage.' };
      }
      this.emit('update', this.state);
      return this.state;
    })().finally(() => { this.busy = null; });
    return this.busy;
  }

  start() {
    this.poll();
    this.timer = setInterval(() => this.poll(), POLL_MS);
  }

  onFocus() {
    if (Date.now() - this.checkedAt > FOCUS_RECHECK_MS) this.poll();
  }

  // Something used the plan (a turn ended, limits moved, a session wrote a transcript line). Triggers in a
  // row make one poll, and polls stay at least MIN_GAP_MS apart while sessions are busy.
  nudge() {
    if (this.nudgeTimer) return;
    const wait = Math.max(NUDGE_MS, this.checkedAt + MIN_GAP_MS - Date.now());
    this.nudgeTimer = setTimeout(() => { this.nudgeTimer = null; this.poll(); }, wait);
  }

  stop() { clearInterval(this.timer); clearTimeout(this.nudgeTimer); }
}

module.exports = { Usage, usageRows };
