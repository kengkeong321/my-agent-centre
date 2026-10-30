// Facts pulled out of one transcript line or record: title, folder (cwd), entrypoint / source, the
// prompt a person typed, and a subagent spawn (an Agent / Task tool call with its prompt). Pure: no fs,
// no Electron. Every rule for these facts lives here, used by the watcher, the folder list, the live
// interpreter and the activity pane.
//
// Two ways in, one definition of each pattern:
//   - string probes (titlesIn, cwdIn, entrypointIn, firstPromptIn, headPromptOf) scan raw JSONL text
//     with a cheap regex or a substring test, for heads and tails of big files read without parsing
//     every line;
//   - record readers (titleOf, cwdOf, entrypointOf, promptOf, spawnOf, ...) read a parsed record.

// ───── Prompt lengths ────────────────────────────────────────────────────
// Different consumers, deliberately not one number:
const AGENT_PROMPT_MAX = 4000; // a prompt / subagent task riding on an agent event (the office pop-up)
const PANE_PROMPT_MAX = 6000; // an Agent / Task call's prompt as the activity pane shows it
const FIRST_PROMPT_MAX = 200; // a session's first prompt in the session list, on one line
// ─────────────────────────────────────────────────────────

// ───── Patterns ────────────────────────────────────────────────────
const TITLE_RE = /"type":"(ai-title|custom-title)".*?"(?:aiTitle|customTitle)":"((?:[^"\\]|\\.)*)"/g;
const CWD_RE = /"cwd":"((?:[^"\\]|\\.)*)"/g;
const ENTRY_RE = /"entrypoint":"([^"]+)"/;
const USER_PROBE = '"type":"user"';
const SPAWN_TOOLS = ['Agent', 'Task'];
// ─────────────────────────────────────────────────────────

// ───── Text helpers ────────────────────────────────────────────────────
// Readable body for a tool call or prompt: at most n characters, with a marker when cut. Line breaks
// are kept (unlike classify's clip) so diffs and file bodies stay readable.
function cut(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n) + '\n…' : s;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && c.type === 'text' ? c.text : '')).join(' ');
  return '';
}

// A JSON string body as matched by a regex (still escaped) -> its value. Lenient: an undecodable body
// comes back as it was; strict: null.
function unescapeJson(s, strict = false) {
  try { return JSON.parse(`"${s}"`); } catch { return strict ? null : s; }
}
// ─────────────────────────────────────────────────────────

// ───── String probes (raw JSONL text) ────────────────────────────────────────────────────
// Titles in file order (a later line wins), merged into `into` as { aiTitle, customTitle }.
function titlesIn(text, into = { aiTitle: null, customTitle: null }) {
  let m;
  TITLE_RE.lastIndex = 0;
  while ((m = TITLE_RE.exec(text))) {
    if (m[1] === 'custom-title') into.customTitle = unescapeJson(m[2]);
    else into.aiTitle = unescapeJson(m[2]);
  }
  return into;
}

// The first (default) or last cwd in the text, decoded; null when there is none. strict: an
// undecodable value is null instead of its raw text.
function cwdIn(text, { last = false, strict = false } = {}) {
  let m, raw = null;
  CWD_RE.lastIndex = 0;
  while ((m = CWD_RE.exec(text))) {
    raw = m[1];
    if (!last) break;
  }
  CWD_RE.lastIndex = 0;
  return raw == null ? null : unescapeJson(raw, strict);
}

// The first entrypoint in the text (as written, not decoded), or null.
function entrypointIn(text) {
  const m = ENTRY_RE.exec(text);
  return m ? m[1] : null;
}

// The first prompt the user typed, on one line, from the complete lines of a head.
function firstPromptIn(head) {
  const lines = head.split('\n');
  lines.pop(); // the last one may be cut off
  for (const line of lines) {
    if (!line.includes(USER_PROBE)) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const t = promptOf(o);
    if (t) return t.replace(/\s+/g, ' ').trim().slice(0, FIRST_PROMPT_MAX);
  }
  return null;
}

// A subagent's task: the prompt on its transcript's first line, cut for an agent event; '' when the
// first line is incomplete, unparseable or not a prompt.
function headPromptOf(head) {
  try {
    const nl = head.indexOf('\n');
    const t = nl > 0 ? promptOf(JSON.parse(head.slice(0, nl))) : null;
    return t ? cut(t, AGENT_PROMPT_MAX) : '';
  } catch { return ''; }
}
// ─────────────────────────────────────────────────────────

// ───── Record readers (one parsed record) ────────────────────────────────────────────────────
// An ai-title / custom-title record's title as { key: 'aiTitle' | 'customTitle', text }, else null.
function titleOf(rec) {
  if (!rec) return null;
  if (rec.type === 'ai-title' && rec.aiTitle) return { key: 'aiTitle', text: rec.aiTitle };
  if (rec.type === 'custom-title' && rec.customTitle) return { key: 'customTitle', text: rec.customTitle };
  return null;
}

const cwdOf = (rec) => (rec && rec.cwd) || null;
const entrypointOf = (rec) => (rec && rec.entrypoint) || null;

// Which host a session runs in, from its entrypoint: 'vscode', 'cli', or 'sdk' for any other one.
function sourceOf(entrypoint) {
  if (entrypoint === 'claude-vscode') return 'vscode';
  if (entrypoint === 'cli') return 'cli';
  return entrypoint ? 'sdk' : 'cli';
}

// The tool results a user record carries.
function toolResultsOf(rec) {
  const c = rec.message && rec.message.content;
  return Array.isArray(c) ? c.filter((b) => b && b.type === 'tool_result') : [];
}

// A user record's prompt text when it is a prompt the person actually typed (not meta, not a tool
// result, not a <command> wrapper), else null.
function promptOf(rec) {
  if (rec.type !== 'user' || rec.isMeta || toolResultsOf(rec).length) return null;
  const t = textOf(rec.message && rec.message.content).trim();
  return t && !t.startsWith('<') ? t : null;
}

const isSpawnTool = (name) => SPAWN_TOOLS.includes(name);

// A tool_use block that starts a subagent -> what it asked for, its prompt cut for an agent event;
// null for any other block.
function spawnOf(block) {
  if (!block || block.type !== 'tool_use' || !isSpawnTool(block.name)) return null;
  const input = block.input || {};
  return {
    agentType: input.subagent_type || 'general-purpose',
    label: input.description || input.name || '',
    prompt: typeof input.prompt === 'string' ? cut(input.prompt, AGENT_PROMPT_MAX) : '',
  };
}

// An Agent / Task call's prompt as the activity pane shows it.
const panePromptOf = (input) => cut((input || {}).prompt, PANE_PROMPT_MAX);
// ─────────────────────────────────────────────────────────

// ───── Background tasks ────────────────────────────────────────────────────
// A tool call run in the background (Agent, Bash, Workflow) answers at once with a task id; the task's
// end comes back later as a <task-notification> prompt naming the same id. Between the two the session
// still has work running, so its turn ends are not the task's end.
const BG_LAUNCH_RE = [
  /^\s*Async agent launched successfully[\s\S]*?\bagentId:\s*([\w-]+)/,
  /^\s*Command running in background with ID:\s*([\w-]+)/,
  /^\s*Workflow launched in background\. Task ID:\s*([\w-]+)/,
];
const TASK_NOTE_RE = /^\s*<task-notification>[\s\S]*?<task-id>\s*([\w-]+)\s*<\/task-id>/;

// A tool result's text -> the background task id it launched, or null.
function backgroundIdOf(text) {
  const t = String(text || '');
  for (const re of BG_LAUNCH_RE) {
    const m = re.exec(t);
    if (m) return m[1];
  }
  return null;
}

// A user record's text -> the task id a <task-notification> reports finished, or null.
function taskNotificationIdOf(text) {
  const m = TASK_NOTE_RE.exec(String(text || ''));
  return m ? m[1] : null;
}
// ─────────────────────────────────────────────────────────

module.exports = {
  AGENT_PROMPT_MAX, PANE_PROMPT_MAX, FIRST_PROMPT_MAX, SPAWN_TOOLS,
  cut, textOf, unescapeJson,
  titlesIn, cwdIn, entrypointIn, firstPromptIn, headPromptOf,
  titleOf, cwdOf, entrypointOf, sourceOf, toolResultsOf, promptOf, isSpawnTool, spawnOf, panePromptOf,
  backgroundIdOf, taskNotificationIdOf,
};
