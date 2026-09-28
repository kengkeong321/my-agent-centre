// Shared by the transcript watcher and the chat: one transcript/SDK record -> agent state changes.
// Transcript lines and SDK messages carry the same { type, message: { content, stop_reason } } shape.
const { clip } = require('./classify');

function newSessionState() {
  // owner: tool_use id -> agent that issued it; spawns: Agent tool_use id -> what it asked for.
  return { owner: new Map(), spawns: new Map() };
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && c.type === 'text' ? c.text : '')).join(' ');
  return '';
}

function interpret(sess, agentId, rec, classify) {
  const out = [];
  const msg = rec.message;
  if (!msg) return out;
  const content = msg.content;

  if (rec.type === 'assistant' && Array.isArray(content)) {
    for (const c of content) {
      if (c.type === 'thinking' || c.type === 'redacted_thinking') {
        out.push({ agentId, state: 'thinking', detail: '' });
      } else if (c.type === 'text' && c.text && c.text.trim()) {
        const end = msg.stop_reason === 'end_turn';
        out.push({ agentId, state: end ? 'done' : 'thinking', detail: clip(c.text, 140) });
      } else if (c.type === 'tool_use') {
        const input = c.input || {};
        sess.owner.set(c.id, agentId);
        if (c.name === 'Agent' || c.name === 'Task') {
          sess.spawns.set(c.id, {
            agentType: input.subagent_type || 'general-purpose',
            label: input.description || input.name || '',
          });
        }
        const r = classify(c.name, input);
        out.push({ agentId, state: r.state, detail: r.detail, tool: c.name, toolUseId: c.id });
      }
    }
    return out;
  }

  if (rec.type === 'user') {
    const results = Array.isArray(content) ? content.filter((c) => c && c.type === 'tool_result') : [];
    if (results.length) {
      const failed = results.find((c) => c.is_error);
      out.push(failed
        ? { agentId, state: 'error', detail: clip(textOf(failed.content) || 'Tool failed', 140) }
        : { agentId, state: 'thinking', detail: '' });
      return out;
    }
    if (rec.isMeta) return out;
    const t = textOf(content).trim();
    if (!t || t.startsWith('<')) return out;
    if (/^\[Request interrupted/.test(t)) out.push({ agentId, state: 'done', detail: 'Interrupted' });
    else out.push({ agentId, state: 'thinking', detail: clip(t, 140), prompt: true });
  }
  return out;
}

module.exports = { newSessionState, interpret, textOf };
