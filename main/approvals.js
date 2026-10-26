// Approvals: the permission prompts waiting for an answer from the page, and how an answer becomes the
// result the prompt's owner gets back. Two adapters raise prompts here: chats this app runs through the
// Agent SDK (main/claude.js, canUseTool) and the PermissionRequest hook bridge (main/bridge.js), whose
// prompts also carry release() so they can be handed back to the host that raised them.
//
// Events: 'permission' (a card to show), 'permission-done' ({ reqId }: the card is gone) and
// 'auto-allowed' (a plan-mode tool call allowed with no card, for the activity log; see autoAllowed()).
const { EventEmitter } = require('events');
const { viewOf, sigOf } = require('./interpret');
const { isReadAction } = require('./readonly');
const ChatRules = require('../renderer/lib/chat-rules'); // the plan answers' modes, shared with the page

const PLAN_MODES = ChatRules.PLAN_MODES;
// Plan mode explores, so every read needs no card: file reads, web reads, MCP lookups and read-only shell
// commands (main/readonly.js). With config.json approvals.planAutoAllow on, every tool call in plan mode
// is allowed without a card, except the two that need the user's answer: the plan approval and Claude's
// questions. Shared by app chats (claude.js) and bridged prompts (bridge.js).
const PLAN_READS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);
const PLAN_ASKS = new Set(['ExitPlanMode', 'AskUserQuestion']);
const planAutoAllow = (mode, tool, all = false, input = {}) => mode === 'plan' && !PLAN_ASKS.has(tool) && (all || isReadAction(tool, input));
// The approvals block of the app config: { planAutoAllow } with its default.
const approvalsConfig = (config) => ({ planAutoAllow: false, ...((config || {}).approvals || {}) });

// ───── Approvals ────────────────────────────────────────────────────
class Approvals extends EventEmitter {
  // nextId: () => number for the reqId (Chats shares its own counter, so ids stay as they were);
  // setMode: (chatId, mode) => void, told when a plan approval switches a chat's permission mode.
  constructor({ nextId, setMode } = {}) {
    super();
    this.asks = new Map(); // reqId -> { resolve, release, chatId, sessionId, tool, sig, input, suggestions, ts }
    let seq = 0;
    this.nextId = nextId || (() => ++seq);
    this.setMode = setMode || (() => {});
  }

  // Registers a permission prompt and shows it on the page as a card; the answer comes back through
  // reply(), which calls resolve(result). Bridge prompts (main/bridge.js) also pass release(), which
  // hands the prompt back to the host that raised it. meta rides along on the page event (bridge, host,
  // cwd, agentId, agentType). Returns the reqId.
  hold({ chatId = null, sessionId, tool, input, suggestions, title, description, resolve, release = null, meta = {} }) {
    const reqId = `r${this.nextId()}`;
    input = input || {};
    // NOTE: an empty sessionId is stored as null, so bridgeAsks('') never finds it: a bridge prompt
    // posted without session_id is not deduped on retry nor dropped by onToolResult/onInterrupted.
    this.asks.set(reqId, { resolve, release, chatId, sessionId: sessionId || null, tool, sig: sigOf(tool, input), input, suggestions: suggestions || [], ts: Date.now() });
    this.emit('permission', {
      reqId, chatId, sessionId: sessionId || null, tool,
      title: title || `Claude wants to use ${tool}`, description: description || '',
      view: viewOf(tool, input), questions: tool === 'AskUserQuestion' ? input.questions || [] : null,
      // The full plan, so the page can show it before the watcher has parsed the transcript line.
      plan: tool === 'ExitPlanMode' ? String(input.plan || '') : undefined, ts: Date.now(),
      canAlways: (suggestions || []).length > 0,
      ...meta,
    });
    return reqId;
  }

  // Records a tool call allowed with no card because of approvals.planAutoAllow, so the page can log it.
  // Reads are not reported: plan mode always allows those.
  autoAllowed({ sessionId, tool, input = {}, chatId = null, meta = {} }) {
    if (isReadAction(tool, input)) return;
    this.emit('auto-allowed', { chatId, sessionId: sessionId || null, tool, ts: Date.now(), ...meta });
  }

  get(reqId) {
    return this.asks.get(reqId);
  }

  // Every held prompt as [reqId, ask] pairs, oldest first.
  list() {
    return [...this.asks];
  }

  // Bridge prompts of a session as [reqId, ask] pairs: all of them, or those with one of the given
  // tool-call signatures (sigOf).
  bridgeAsks(sessionId, sigs) {
    return [...this.asks].filter(([, a]) => a.release && a.sessionId === sessionId && (!sigs || sigs.includes(a.sig)));
  }

  // Drops a prompt without answering it: the host answered or abandoned it elsewhere.
  cancel(reqId) {
    if (!this.asks.delete(reqId)) return false;
    this.emit('permission-done', { reqId });
    return true;
  }

  // Hands a bridge prompt back to its host; anything else is left alone.
  release(reqId) {
    const a = this.asks.get(reqId);
    if (a && a.release) this.reply({ reqId, decision: 'release' });
  }

  // Denies every prompt of a chat (interrupted or closed).
  denyChat(chatId) {
    for (const [reqId, a] of this.asks) if (a.chatId === chatId) this.reply({ reqId, decision: 'deny' });
  }

  // decision: allow | always | deny | plan-edits | plan-ask | plan-bypass | release (bridge prompts only).
  // answers: AskUserQuestion answers.
  reply({ reqId, decision, answers, message }) {
    const a = this.asks.get(reqId);
    if (!a) return { ok: false };
    if (decision === 'release' && !a.release) return { ok: false };
    this.asks.delete(reqId);
    this.emit('permission-done', { reqId });
    if (decision === 'release') {
      a.release();
    } else if (decision === 'deny') {
      a.resolve({ behavior: 'deny', message: message || 'The user declined this in Claude Dev Tool.' });
    } else if (answers) {
      a.resolve({ behavior: 'allow', updatedInput: { ...a.input, answers } });
    } else if (decision === 'plan-edits' || decision === 'plan-ask' || decision === 'plan-bypass') {
      const mode = PLAN_MODES[decision];
      this.setMode(a.chatId, mode);
      a.resolve({ behavior: 'allow', updatedInput: a.input, updatedPermissions: [{ type: 'setMode', mode, destination: 'session' }] });
    } else if (decision === 'always') {
      a.resolve({ behavior: 'allow', updatedInput: a.input, updatedPermissions: a.suggestions.map((s) => ({ ...s, destination: 'session' })) });
    } else if (decision === 'allow') {
      a.resolve({ behavior: 'allow', updatedInput: a.input });
    } else {
      // A missing or misspelt decision fails closed.
      a.resolve({ behavior: 'deny', message: `Unknown decision in Claude Dev Tool: ${decision}` });
    }
    return { ok: true };
  }
}
// ─────────────────────────────────────────────────────────

module.exports = { Approvals, PLAN_MODES, PLAN_READS, PLAN_ASKS, planAutoAllow, approvalsConfig };
