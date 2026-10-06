// One transcript record -> agent state changes, plus the tool-input preview the activity pane shows.
const { clip } = require('./classify');

function newSessionState() {
  // owner: tool_use id -> agent that issued it; spawns: Agent tool_use id -> what it asked for;
  // tools: tool_use id -> its call signature (sigOf), so a tool_result can be matched to a held prompt.
  return { owner: new Map(), spawns: new Map(), tools: new Map() };
}

// A tool call's identity shared by the approvals bridge (hook payload) and the transcript: the tool
// name plus its input with keys sorted, so the two serializations compare equal.
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
const sigOf = (name, input) => `${name}|${stable(input || {})}`;

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && c.type === 'text' ? c.text : '')).join(' ');
  return '';
}

// Record rules shared by the live interpreter and the transcript (transcript.js): the tool results a
// user record carries, and its prompt text when it is a prompt the person actually typed.
function toolResultsOf(rec) {
  const c = rec.message && rec.message.content;
  return Array.isArray(c) ? c.filter((b) => b && b.type === 'tool_result') : [];
}

function promptOf(rec) {
  if (rec.type !== 'user' || rec.isMeta || toolResultsOf(rec).length) return null;
  const t = textOf(rec.message && rec.message.content).trim();
  return t && !t.startsWith('<') ? t : null;
}

const INTERRUPTED = /^\[Request interrupted/;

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
        sess.tools.set(c.id, sigOf(c.name, input));
        if (c.name === 'Agent' || c.name === 'Task') {
          sess.spawns.set(c.id, {
            agentType: input.subagent_type || 'general-purpose',
            label: input.description || input.name || '',
            prompt: typeof input.prompt === 'string' ? cut(input.prompt, 4000) : '',
          });
        }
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
      const failed = results.find((c) => c.is_error);
      out.push(failed
        ? { agentId, state: 'error', detail: clip(textOf(failed.content) || 'Tool failed', 140) }
        : { agentId, state: 'thinking', detail: '' });
      return out;
    }
    const t = promptOf(rec);
    if (!t) return out;
    if (INTERRUPTED.test(t)) out.push({ agentId, state: 'done', detail: 'Interrupted' });
    // text: the whole prompt (a subagent's first one is the task it was given), for the office's pop-up.
    else out.push({ agentId, state: 'thinking', detail: clip(t, 140), prompt: true, text: cut(t, 4000) });
  }
  return out;
}

// Readable body for a tool call: the diff, the file written, the command run, or the raw input.
// Line breaks are kept (unlike clip) so diffs and file bodies stay readable.
function cut(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n) + '\n…' : s;
}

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
  if (name === 'Agent' || name === 'Task') {
    return { type: 'md', title: [input.subagent_type, input.description].filter(Boolean).join(' · '), text: cut(input.prompt, 6000) };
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

module.exports = { newSessionState, interpret, textOf, promptOf, toolResultsOf, INTERRUPTED, previewOf, viewOf, sigOf, PROSE_RESULTS, cleanReply, cut };
