// Windows toasts when a session finishes a turn, needs an answer, or fails, while the window is in the
// background. Watched sessions (VS Code, CLI, SDK) come from transcript events; chats this app runs also
// report approvals and SDK errors directly. One toast per session per change of state.
// Each toast belongs to the window showing that session's folder: only that window's focus hides it,
// only that window's taskbar button flashes, and a click brings that window up on the session.
const { Notification: ElectronNotification } = require('electron');

const KINDS = {
  done: { pref: 'done', title: 'Claude finished' },
  ask: { pref: 'needsYou', title: 'Claude needs you' },
  error: { pref: 'errors', title: 'Claude stopped with an error' },
};

class Notifier {
  // getConfig: () => config.notify defaults; ownerWindow: (project) => BrowserWindow | null, the window
  // showing that folder; showSession: (key, project) brings a window up on a session;
  // sessionInfo: (sessionId) => { source, title, project } | null; icon: path for the toast.
  // Notification is injectable for tests.
  constructor({ getConfig, ownerWindow, showSession, sessionInfo, icon, Notification = ElectronNotification }) {
    this.getConfig = getConfig;
    this.ownerWindow = ownerWindow;
    this.showSession = showSession;
    this.Notification = Notification;
    this.sessionInfo = sessionInfo;
    this.icon = icon;
    this.prefs = {};
    this.last = new Map(); // sessionId -> last main-agent kind (done | ask | error | working)
    this.shown = new Set(); // keeps toasts referenced so their click handler survives GC
  }

  setPrefs(p) { this.prefs = { ...(p || {}) }; }

  opts() { return { done: true, needsYou: true, errors: true, sound: true, ...(this.getConfig() || {}), ...this.prefs }; }

  // ───── Sources ────────────────────────────────────────────────────
  onWatcherEvent(ev) {
    if (ev.kind !== 'agent' || ev.agentId !== 'main' || !ev.sessionId) return;
    if (ev.state === 'done') {
      // The user stopped it themselves; nothing to tell them.
      if (ev.detail === 'Interrupted') { this.last.set(ev.sessionId, 'done'); return; }
      this.change(ev.sessionId, 'done', ev.detail, ev.replay);
    } else if (ev.state === 'needs-you') {
      this.change(ev.sessionId, 'ask', ev.detail || ev.tool, ev.replay);
    } else {
      // Tool errors mid-turn are routine; only the turn's end or an SDK failure is worth a toast.
      this.last.set(ev.sessionId, 'working');
    }
  }

  onChatEvent(ev) {
    if (!ev.sessionId) return;
    if (ev.type === 'result') this.change(ev.sessionId, ev.error ? 'error' : 'done', ev.error || '');
    else if (ev.type === 'error') this.change(ev.sessionId, 'error', ev.error || '');
  }

  // A bridge prompt can arrive before the watcher lists its session; its folder and host name the toast.
  onPermission(p) {
    if (p.sessionId) this.change(p.sessionId, 'ask', p.title || p.tool, false, p.bridge ? { project: p.cwd, source: p.host } : null);
  }
  // ─────────────────────────────────────────────────────────

  change(sessionId, kind, detail, replay, fallback) {
    const prev = this.last.get(sessionId);
    this.last.set(sessionId, kind);
    // Replayed history (start-up, reload) sets the baseline without toasting.
    if (replay || prev === kind) return;
    this.show(sessionId, kind, detail, fallback);
  }

  show(sessionId, kind, detail, fallback) {
    const o = this.opts();
    const k = KINDS[kind];
    const N = this.Notification;
    if (!k || !o[k.pref] || !N || !N.isSupported()) return;
    const info = this.sessionInfo(sessionId) || fallback || {};
    const live = (w) => (w && !w.isDestroyed() ? w : null);
    const owner = live(this.ownerWindow(info.project));
    if (owner && owner.isVisible() && owner.isFocused()) return;
    const where = info.title || (info.project ? info.project.split(/[\\/]/).filter(Boolean).pop() : '') || 'Session';
    const body = [where, String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 180)].filter(Boolean).join('\n');
    const n = new N({ title: k.title, body, icon: this.icon, silent: !o.sound });
    this.shown.add(n);
    const forget = () => this.shown.delete(n);
    n.on('click', () => {
      forget();
      if (info.source) { this.showSession(`${info.source}|${sessionId}`, info.project); return; }
      // No session key to select: just bring up the window that owns the folder, if one still does.
      const w = live(this.ownerWindow(info.project));
      if (!w) return;
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    });
    n.on('close', forget);
    n.on('failed', forget);
    n.show();
    if (owner) owner.flashFrame(true);
  }
}

module.exports = { Notifier };
