// One transcript record -> agent state changes, plus the tool-input preview the activity pane shows.
const { clip } = require('./classify');
// Record facts (prompt, spawn, tool results, text) and the prompt cut lengths live in record-facts.js;
// they are re-exported below under their old names for transcript.js and the watcher.
const { textOf, toolResultsOf, promptOf, cut, spawnOf, isSpawnTool, panePromptOf, AGENT_PROMPT_MAX, backgroundIdOf, taskNotificationIdOf } = require('./record-facts');

function newSessionState() {
  // owner: Agent tool_use id -> agent that issued it; spawns: Agent tool_use id -> what it asked for;
  // tools: tool_use id -> its call signature (sigOf), so a tool_result can be matched to a held prompt.
  // bg: background task id -> launch time, for tasks the main agent started that have not reported back.
  // tools loses each entry when its result arrives, bg when its <task-notification> does; all four are
  // capped (STATE_MAX, oldest out), so a session left running for weeks holds a bounded amount.
  return { owner: new Map(), spawns: new Map(), tools: new Map(), bg: new Map() };
}

const STATE_MAX = 2000;
function capped(map, key, value) {
  map.set(key, value);
  if (map.size > STATE_MAX) map.delete(map.keys().next().value);
}

// A tool call's identity shared by the approvals bridge (hook payload) and the transcript: the tool
// name plus its input with keys sorted, so the two serializations compare equal.
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
const sigOf = (name, input) => `${name}|${stable(input || {})}`;

const INTERRUPTED = /^\[Request interrupted/;

// A state made before bg existed (or by hand in a test) gets it on first use.
const bgOf = (sess) => sess.bg || (sess.bg = new Map());

function interpret(sess, agentId, rec, classify) {
  const out = [];
  // A task-notification that lands mid-turn is queued into the turn as an attachment, not a prompt.
  if (rec.type === 'attachment') {
    const a = rec.attachment;
    const done = agentId === 'main' && a && a.type === 'queued_command' ? taskNotificationIdOf(textOf(a.prompt)) : null;
    if (done) bgOf(sess).delete(done);
    return out;
  }
  const msg = rec.message;
  if (!msg) return out;
  const content = msg.content;

  if (rec.type === 'assistant' && Array.isArray(content)) {
    for (const c of content) {
      if (c.type === 'thinking' || c.type === 'redacted_thinking') {
        out.push({ agentId, state: 'thinking', detail: '' });
      } else if (c.type === 'text' && c.text && c.text.trim()) {
        const end = msg.stop_reason === 'end_turn';
        const ch = { agentId, state: end ? 'done' : 'thinking', detail: clip(c.text, 140) };
        // pending: background tasks still running when the main agent ends its turn; the task is done at 0.
        if (end && agentId === 'main') ch.pending = bgOf(sess).size;
        out.push(ch);
      } else if (c.type === 'tool_use') {
        const input = c.input || {};
        capped(sess.tools, c.id, sigOf(c.name, input));
        // Only an Agent call's owner is ever looked up (a subagent's meta.toolUseId names it).
        const spawn = spawnOf(c);
        if (spawn) { capped(sess.spawns, c.id, spawn); capped(sess.owner, c.id, agentId); }
        const r = classify(c.name, input);
        const ch = { agentId, state: r.state, detail: r.detail, tool: c.name, toolUseId: c.id };
        // A message to a teammate: the office shows it as a chat bubble from the sender to the receiver.
        if (c.name === 'SendMessage' && input.to) {
          const body = typeof input.message === 'string' ? input.message : input.summary || '';
          ch.msg = { to: String(input.to), text: clip(body || '…', 220) };
        }
        out.push(ch);
      }
    }
    return out;
  }

  if (rec.type === 'user') {
    const results = toolResultsOf(rec);
    if (results.length) {
      // The watcher's answered() has read the signatures by now; a matched call needs none.
      for (const b of results) {
        sess.tools.delete(b.tool_use_id);
        const id = agentId === 'main' ? backgroundIdOf(textOf(b.content)) : null;
        if (id) capped(bgOf(sess), id, Date.parse(rec.timestamp) || Date.now());
      }
      const failed = results.find((c) => c.is_error);
      out.push(failed
        ? { agentId, state: 'error', detail: clip(textOf(failed.content) || 'Tool failed', 140) }
        : { agentId, state: 'thinking', detail: '' });
      return out;
    }
    if (agentId === 'main') {
      const done = taskNotificationIdOf(textOf(msg.content));
      if (done) bgOf(sess).delete(done);
    }
    const t = promptOf(rec);
    if (!t) return out;
    if (INTERRUPTED.test(t)) out.push({ agentId, state: 'done', detail: 'Interrupted' });
    // text: the whole prompt (a subagent's first one is the task it was given), for the office's pop-up.
    else out.push({ agentId, state: 'thinking', detail: clip(t, 140), prompt: true, text: cut(t, AGENT_PROMPT_MAX) });
  }
  return out;
}

// Readable body for a tool call: the diff, the file written, the command run, or the raw input.
// Line breaks are kept (cut, unlike clip) so diffs and file bodies stay readable.
function previewOf(name, input) {
  input = input || {};
  if (name === 'Edit' || name === 'MultiEdit') {
    const edits = input.edits || [{ old_string: input.old_string, new_string: input.new_string }];
    const mark = (sign, t) => cut(t, 1500).split('\n').map((l) => `${sign} ${l}`).join('\n');
    return [input.file_path || '', ...edits.map((e) => `${mark('-', e.old_string)}\n${mark('+', e.new_string)}`)].join('\n');
  }
  if (name === 'Write') return `${input.file_path || ''}\n${cut(input.content, 3000)}`;
  if (name === 'Bash' || name === 'PowerShell') return String(input.command || '');
  if (name === 'ExitPlanMode') return cut(input.plan, 8000);
  return cut(JSON.stringify(input, null, 2), 2000);
}

// How the activity pane draws a tool call's input: code for commands and diffs, formatted text for
// plans and prompts, a checklist for todos, the options for a question, labelled fields otherwise.
const CODE_TOOLS = ['Edit', 'MultiEdit', 'Write', 'Bash', 'PowerShell'];
function viewOf(name, input) {
  input = input || {};
  if (CODE_TOOLS.includes(name)) return { type: 'code', text: previewOf(name, input) };
  if (name === 'ExitPlanMode') return { type: 'md', text: cut(input.plan, 12000) };
  if (isSpawnTool(name)) {
    return { type: 'md', title: [input.subagent_type, input.description].filter(Boolean).join(' · '), text: panePromptOf(input) };
  }
  if (name === 'TodoWrite' && Array.isArray(input.todos)) {
    return { type: 'todos', items: input.todos.map((t) => ({ text: t.content || t.activeForm || '', status: t.status || 'pending' })) };
  }
  if (name === 'AskUserQuestion' && Array.isArray(input.questions)) {
    return {
      type: 'questions',
      items: input.questions.map((q) => ({
        header: q.header || '', question: q.question || '',
        options: (q.options || []).map((o) => ({ label: o.label || '', description: o.description || '' })),
      })),
    };
  }
  const items = Object.entries(input)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([key, v]) => ({ key, value: typeof v === 'string' ? cut(v, 1500) : cut(JSON.stringify(v, null, 2), 1500) }));
  return { type: 'fields', items };
}

// Tools whose result is prose (a subagent's report, a fetched page) rather than program output.
const PROSE_RESULTS = ['Agent', 'Task', 'ExitPlanMode', 'Skill', 'WebFetch', 'WebSearch', 'SendMessage'];

// A subagent's report arrives wrapped by the harness: a preamble, then every line indented. Keep the report.
function cleanReply(text) {
  const m = /^\s*\[Subagent hand-back\][\s\S]*?The report follows:[^\n]*\n/.exec(text);
  if (m) text = text.slice(m[0].length);
  const lines = text.split('\n');
  const indents = lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)[0].length);
  const pad = indents.length ? Math.min(...indents) : 0;
  return pad ? lines.map((l) => l.slice(Math.min(pad, /^ */.exec(l)[0].length))).join('\n') : text;
}

module.exports = { newSessionState, STATE_MAX, interpret, textOf, promptOf, toolResultsOf, INTERRUPTED, previewOf, viewOf, sigOf, PROSE_RESULTS, cleanReply, cut };
