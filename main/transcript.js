// A session transcript as the activity pane shows it: JSONL bytes in, items, plans and SQL out.
// Pure: no fs, no Electron. The watcher feeds each file's new bytes as it grows; tests feed fixtures.
const { textOf, viewOf, PROSE_RESULTS, cleanReply, cut, promptOf, toolResultsOf } = require('./interpret');

const PLAN_FILE = /[\\/]\.claude[\\/]plans[\\/][^\\/]+\.md$/i;
const MODEL_RE = /"model":"(claude-[^"]+)"/g;
const NL = 0x0a;

// One file's transcript. rest holds the bytes after the last newline, kept undecoded so a read that
// ends inside a multi-byte character is finished by the next one.
function newTranscript() {
  return { items: [], rest: Buffer.alloc(0), model: null };
}

function parseLine(line) {
  if (!line.trim()) return undefined;
  try { return JSON.parse(line); } catch { return undefined; }
}

// tools: tool_use id -> its item, shared by every file of one session so a result finds its call and a
// nested subagent finds the Agent call that started it.
function feed(t, bytes, tools, classify) {
  const buf = t.rest.length ? Buffer.concat([t.rest, bytes]) : bytes;
  const end = buf.lastIndexOf(NL) + 1;
  const lines = buf.subarray(0, end).toString('utf8').split('\n');
  t.rest = Buffer.from(buf.subarray(end));
  // A last line not yet ended by a newline counts once it parses: a record is a JSON object, so a
  // cut-off one never does. The newline that follows it later is then an empty line.
  if (t.rest.length) {
    const tail = t.rest.toString('utf8');
    if (parseLine(tail) !== undefined) { lines.push(tail); t.rest = Buffer.alloc(0); }
  }
  for (const line of lines) {
    const o = parseLine(line);
    if (o === undefined) continue;
    const models = line.match(MODEL_RE);
    if (models) t.model = models[models.length - 1].slice(9, -1);
    apply(t.items, o, tools, classify);
  }
  return t;
}

// A slash command as typed ("/context", "/b2u-spec arg"), from the record Claude writes for it.
const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
function commandOf(text) {
  const m = /<command-name>([^<]*)<\/command-name>/.exec(text);
  if (!m) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
  const name = m[1].trim();
  return `${name.startsWith('/') ? name : `/${name}`}${args && args[1].trim() ? ` ${args[1].trim()}` : ''}`;
}
// What a local command printed (<local-command-stdout> / <local-command-stderr>).
function commandOutput(text) {
  const m = /<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/.exec(text);
  if (!m) return null;
  const out = m[2].replace(ANSI, '').trim();
  return out ? { text: cut(out, 8000), error: m[1] === 'stderr' } : null;
}

function apply(items, o, tools, classify) {
  const c = o.message && o.message.content;
  const ts = Date.parse(o.timestamp) || null;
  // Newer Claude writes a local command's output as its own system record.
  if (o.type === 'system' && o.subtype === 'local_command') {
    const out = commandOutput(typeof o.content === 'string' ? o.content : textOf(o.content));
    if (out) items.push({ role: 'command-output', text: out.text, error: out.error, ts });
    return;
  }
  if (o.type === 'user' && !o.isMeta) {
    const results = toolResultsOf(o);
    if (results.length) {
      for (const b of results) {
        const t = tools.get(b.tool_use_id);
        const prose = !!t && !b.is_error && PROSE_RESULTS.includes(t.tool);
        const body = textOf(b.content).trim();
        const text = prose ? cut(cleanReply(body).trim(), 8000) : cut(body, 1500);
        if (t) { t.done = true; t.error = !!b.is_error; t.result = text; t.resultMd = prose; }
        else if (b.is_error) items.push({ role: 'error', text, ts });
      }
    } else {
      const t = promptOf(o);
      if (t) items.push({ role: 'user', text: t, ts });
      else {
        const raw = textOf(c).trim();
        const cmd = commandOf(raw);
        const out = !cmd && commandOutput(raw);
        if (cmd) items.push({ role: 'user', text: cmd, ts, command: true });
        else if (out) items.push({ role: 'command-output', text: out.text, error: out.error, ts });
      }
    }
  } else if (o.type === 'assistant' && Array.isArray(c)) {
    for (const b of c) {
      if (b.type === 'text' && b.text.trim()) items.push({ role: 'assistant', text: b.text, ts });
      else if (b.type === 'thinking' && (b.thinking || '').trim()) items.push({ role: 'thinking', text: cut(b.thinking.trim(), 2000), ts });
      else if (b.type === 'tool_use') {
        const r = classify(b.name, b.input);
        const input = b.input || {};
        const t = {
          role: 'tool', id: b.id, tool: b.name, state: r.state, text: r.detail,
          desc: typeof input.description === 'string' ? cut(input.description.trim(), 300) : '',
          view: viewOf(b.name, b.input), done: false, error: false, result: '', resultMd: false, ts,
        };
        if (b.name === 'ExitPlanMode' && input.plan) t.plan = String(input.plan);
        if (['Write', 'Edit', 'MultiEdit'].includes(b.name) && PLAN_FILE.test(input.file_path || '')) t.planPath = input.file_path;
        tools.set(b.id, t);
        items.push(t);
      }
    }
  }
}

// The SQL shown in the chat, oldest first: every sql code block in a reply, subagent replies included.
function sqlOf(items) {
  const out = [];
  const seen = new Set();
  const add = (e) => {
    const key = e.sql.trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(e);
  };
  const walk = (list, agent) => {
    list.forEach((it, i) => {
      if (it.role === 'assistant') {
        const re = /```sql[^\n]*\n([\s\S]*?)```/gi;
        let m;
        let n = 0;
        while ((m = re.exec(it.text))) add({ id: `${agent}|${i}|${n++}`, kind: 'proposed', sql: m[1].trimEnd(), ts: it.ts, agent });
      } else if (it.role === 'tool' && it.children) {
        walk(it.children, (it.view && it.view.title) || 'subagent');
      }
    });
  };
  walk(items, 'Main agent');
  return out;
}

// The session's plans, oldest first: each plan put up for approval, then any plan file whose current
// text was never put up (a draft still being written, or edited after approval). readPlan(path) returns
// the file's text, or null when it cannot or should not be read.
function plansOf(items, readPlan) {
  const plans = [];
  const seen = new Set();
  const files = new Map();
  for (const it of items) {
    if (it.role !== 'tool') continue;
    if (it.plan && !seen.has(it.plan.trim())) {
      seen.add(it.plan.trim());
      const status = !it.done ? 'Awaiting approval' : it.error ? 'Not approved' : 'Approved';
      plans.push({ id: it.id, text: it.plan, ts: it.ts, kind: 'plan', status });
    }
    if (it.planPath) files.set(it.planPath, it.ts);
  }
  for (const [file, ts] of files) {
    const text = readPlan(file);
    if (text == null || !text.trim() || seen.has(text.trim())) continue;
    plans.push({ id: `file:${file}`, text, ts, kind: 'draft', status: 'Draft', path: file });
  }
  for (const p of plans) p.title = ((/^#\s+(.+)$/m.exec(p.text) || [])[1] || 'Plan').trim();
  return plans;
}

// The pane's payload: the main file's items with each subagent's items nested under the Agent call
// that started it. subs: [{ toolUseId, transcript }]. Attached after every file is fed, so a subagent
// spawned by another subagent still finds its parent.
function view(main, subs, tools, readPlan, limit = 400) {
  for (const sub of subs) {
    const parent = sub.toolUseId && tools.get(sub.toolUseId);
    if (parent) parent.children = sub.transcript.items.slice(-limit);
  }
  const items = main.items;
  return { items: items.slice(-limit), truncated: items.length > limit, plans: plansOf(items, readPlan), sql: sqlOf(items), model: main.model };
}

module.exports = { newTranscript, feed, view, plansOf, sqlOf };
