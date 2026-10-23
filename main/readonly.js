// Read-only actions: which tool calls only read (files, the web, MCP lookups, read-only shell commands),
// so plan mode can run them with no permission card (approvals.js planAutoAllow). The shell check is
// conservative: anything it cannot prove read-only (an unknown command, a write flag, redirection to a
// file, command substitution, a script block) is not a read, and the card shows as before.

// Tools that only read files or look things up.
const READ_TOOLS = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'NotebookRead',
  'WebFetch', 'WebSearch',
  'ToolSearch', 'ListAgents', 'TaskList', 'TaskGet',
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool',
]);
// An MCP tool whose name starts with one of these verbs (mcp__server__get_thing) only reads.
const MCP_READ_VERBS = new Set(['get', 'list', 'search', 'read', 'query', 'fetch', 'find', 'view', 'describe', 'whoami']);

// ───── Shell parsing ────────────────────────────────────────────────────
// Redirections that write nothing: stderr/stdout to the null device, or one stream into the other.
const SAFE_REDIRECT = /^>>?\s*(\/dev\/null|\$null|&[12])(?=$|[\s;|&)])/i;

// Splits a command line into segments (one per command between && || ; | and newlines), each a list of
// words with their quotes removed. Returns null when the line holds anything that could run or write
// beyond the plain commands: $( ), backticks, <( ), { }, a lone & (background or PowerShell's call
// operator), or a > redirection to a file.
function splitCommand(cmd) {
  const segments = [];
  let words = [];
  let word = '';
  let inWord = false;
  let quote = null;
  const endWord = () => { if (inWord) words.push(word); word = ''; inWord = false; };
  const endSegment = () => { endWord(); if (words.length) segments.push(words); words = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    const next = cmd[i + 1];
    if (quote === "'") {
      if (c === "'") quote = null; else word += c;
      continue;
    }
    if (c === '`') return null;
    if (c === '$' && next === '(') return null;
    if (quote === '"') {
      if (c === '"') quote = null; else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; inWord = true; continue; }
    if (c === '{' || c === '}') return null;
    if (c === '<' && next === '(') return null;
    if (c === '\\' && (next === '\n' || next === '\r')) { i += next === '\r' && cmd[i + 2] === '\n' ? 2 : 1; continue; }
    if (c === '>' || (c === '&' && next === '>')) {
      // A digit right before (2>) belongs to the redirection, not to a word.
      if (inWord && /^[0-9]$/.test(word)) { word = ''; inWord = false; }
      const rest = cmd.slice(c === '&' ? i + 1 : i);
      const m = SAFE_REDIRECT.exec(rest);
      if (!m) return null;
      endWord();
      i += m[0].length - (c === '&' ? 0 : 1);
      continue;
    }
    if (c === '&' || c === '|') {
      if (next === c) i++;
      else if (c === '&') return null;
      endSegment();
      continue;
    }
    if (c === ';' || c === '\n' || c === '\r') { endSegment(); continue; }
    if (c === ' ' || c === '\t') { endWord(); continue; }
    word += c;
    inWord = true;
  }
  if (quote) return null;
  endSegment();
  return segments;
}

// The command name of a segment: base name, lower case, no .exe ("C:\Git\bin\git.exe" -> "git").
const commandName = (w) => w.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
// ─────────────────────────────────────────────────────────

// ───── Command rules ────────────────────────────────────────────────────
// Each rule takes the arguments (words after the command name) and says whether the call only reads.
const any = () => true;
const without = (...bad) => (args) => !args.some((a) => bad.some((b) => a === b || a.startsWith(`${b}=`)));
const positionals = (args) => args.filter((a) => !a.startsWith('-'));

const GIT_READS = new Set(['status', 'log', 'diff', 'show', 'blame', 'grep', 'ls-files', 'ls-tree', 'cat-file', 'rev-parse', 'describe', 'shortlog', 'rev-list', 'merge-base', 'name-rev', 'whatchanged', 'help', 'version']);
const GIT_LIST_FLAGS = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list', '-l', '--show-current', '--contains', '--no-contains', '--merged', '--no-merged', '--sort', '--points-at', '--format', '--color', '--no-color', '--column', '--no-column']);
function gitReads(args) {
  let i = 0;
  // git -C <path> is a read of another folder; other global options (-c sets config, which can name a
  // pager or a diff program) are not trusted.
  while (args[i] === '-C') i += 2;
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (!sub) return true;
  // --output writes a file; -O / --open-files-in-pager runs a program.
  if (rest.some((a) => a.startsWith('--output') || a === '-O' || a.startsWith('--open-files-in-pager') || a.startsWith('--ext-diff'))) return false;
  if (GIT_READS.has(sub)) return true;
  if (sub === 'branch' || sub === 'tag') {
    // Only list: every flag is a list flag (or its =value form) and no name is given unless --list is.
    const flags = rest.filter((a) => a.startsWith('-'));
    if (!flags.every((a) => GIT_LIST_FLAGS.has(a.split('=')[0]))) return false;
    return positionals(rest).length === 0 || flags.some((a) => a === '--list' || a === '-l' || a.startsWith('--contains') || a.startsWith('--merged') || a.startsWith('--points-at'));
  }
  if (sub === 'remote') return rest.length === 0 || rest.every((a) => a === '-v' || a === '--verbose') || rest[0] === 'show' || rest[0] === 'get-url';
  if (sub === 'stash') return rest[0] === 'list' || rest[0] === 'show';
  if (sub === 'worktree') return rest[0] === 'list';
  if (sub === 'config') {
    // A lookup: --get* / --list, or one bare key (git config user.email); a key and a value sets it.
    const flags = rest.filter((a) => a.startsWith('-'));
    const okFlag = (a) => a.startsWith('--get') || ['--list', '-l', '--global', '--local', '--system', '--show-origin', '--show-scope', '--name-only'].includes(a);
    if (!flags.every(okFlag)) return false;
    const n = positionals(rest).length;
    if (flags.some((a) => a === '--list' || a === '-l')) return n === 0;
    if (flags.some((a) => a.startsWith('--get'))) return n <= 2; // key and an optional value pattern
    return n === 1;
  }
  if (sub === 'reflog') return rest.length === 0 || rest[0] === 'show' || rest[0].startsWith('-');
  return false;
}

// sed reads only with -n and no in-place edit, and no w (write file) or e (run command) in its script.
function sedReads(args) {
  if (!args.includes('-n') && !args.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))) return false;
  if (args.some((a) => /^-[a-zA-Z]*i/.test(a) || a.startsWith('--in-place'))) return false;
  return !args.some((a) => !a.startsWith('-') && /(^|[;\/}\s])[wWe](\s|$)/.test(a));
}

const RULES = {
  cat: any, head: any, tail: any, wc: any, ls: any, dir: any, pwd: any, cd: any, echo: any, printf: any,
  grep: any, egrep: any, fgrep: any, cut: any, tr: any, diff: any, cmp: any, file: any, stat: any,
  du: any, df: any, which: any, where: any, type: any, realpath: any, dirname: any, basename: any,
  jq: any, column: any, nl: any, true: any,
  rg: without('--pre'),
  tree: without('-o'),
  sort: without('-o', '--output'),
  uniq: (args) => positionals(args).length <= 1,
  find: without('-exec', '-execdir', '-delete', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'),
  sed: sedReads,
  git: gitReads,
};

// PowerShell cmdlets that only read (lower case). Get-* is covered separately.
const PS_READS = new Set([
  'select-string', 'select-object', 'where-object', 'sort-object', 'measure-object', 'format-table', 'format-list',
  'format-wide', 'out-string', 'test-path', 'resolve-path', 'split-path', 'join-path', 'convertfrom-json',
  'convertto-json', 'write-output', 'set-location', 'push-location', 'pop-location',
  // Aliases of read cmdlets.
  'gc', 'gci', 'gi', 'gl', 'gm', 'gps', 'sls', 'select', 'measure', 'ft', 'fl', 'sl',
]);
const PS_UNSAFE_GETS = new Set(['get-credential']);
// ─────────────────────────────────────────────────────────

// True when every command in the line only reads.
function isReadOnlyCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  const segments = splitCommand(cmd);
  if (!segments || !segments.length) return false;
  return segments.every((words) => {
    const name = commandName(words[0]);
    const args = words.slice(1);
    if (RULES[name]) return RULES[name](args);
    if (PS_READS.has(name)) return true;
    return name.startsWith('get-') && !PS_UNSAFE_GETS.has(name);
  });
}

// True when the tool call only reads (input is the tool's input, used for shell commands).
function isReadAction(tool, input) {
  if (READ_TOOLS.has(tool)) return true;
  if (tool === 'Bash' || tool === 'PowerShell') return isReadOnlyCommand(input && input.command);
  const m = /^mcp__.+?__(.+)$/.exec(String(tool || ''));
  if (m) return MCP_READ_VERBS.has(m[1].split(/[_-]/)[0].toLowerCase());
  return false;
}

module.exports = { isReadAction, isReadOnlyCommand, splitCommand, READ_TOOLS };
