// Read-only actions: which tool calls only read (files, the web, MCP lookups, read-only shell commands),
// so plan mode can run them with no permission card (approvals.js planAutoAllow). The shell check is
// conservative: anything it cannot prove read-only (an unknown command, a write flag, redirection to a
// file, command substitution, a script block) is not a read, and the card shows as before. Flags of a
// command that can write or run something are allowlisted, because a denylist misses attached values
// (-oFILE), abbreviations (--outp) and flags nobody listed.

// Tools that only read files or look things up.
const READ_TOOLS = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'NotebookRead',
  'WebFetch', 'WebSearch',
  'ToolSearch', 'ListAgents', 'TaskList', 'TaskGet',
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool',
]);
// An MCP tool whose name starts with one of these verbs (mcp__server__get_thing) and holds none of the
// write words below only reads. "query" is not a verb here: a database server's query tool takes any SQL.
// This still trusts the tool's name, which its server chooses.
const MCP_READ_VERBS = new Set(['get', 'list', 'search', 'read', 'fetch', 'find', 'view', 'describe', 'whoami']);
const MCP_WRITE_WORDS = new Set([
  'or', 'and', 'create', 'update', 'upsert', 'delete', 'remove', 'drop', 'alter', 'insert', 'replace', 'set', 'write',
  'put', 'post', 'patch', 'add', 'edit', 'modify', 'move', 'rename', 'save', 'upload', 'send', 'run', 'exec', 'execute',
  'apply', 'commit', 'push', 'merge', 'start', 'stop', 'kill', 'cancel', 'reset', 'clear', 'purge', 'revoke', 'grant',
]);

// ───── Shell parsing ────────────────────────────────────────────────────
// Redirections that write nothing: stderr/stdout to the null device, or one stream into the other.
const SAFE_REDIRECT = /^>>?\s*(\/dev\/null|\$null|&[12])(?=$|[\s;|&)])/i;
// PowerShell closes a string at a typographic quote too, so a string here may be code there.
const SMART_QUOTES = /[\u2018-\u201f]/;

// Splits a command line into segments (one per command between && || ; | and newlines), each a list of
// words with their quotes removed. Returns null when the line holds anything that could run or write
// beyond the plain commands: $( ), backticks, <( ), { }, ( ), a lone & (background or PowerShell's call
// operator), or a > redirection to a file. Also null for anything that hides where a string ends: an
// escaped quote, $'...' with its own escapes, and typographic quotes.
function splitCommand(cmd) {
  if (SMART_QUOTES.test(cmd)) return null;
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
      if (c === '\\' && next === '"') return null;
      if (c === '"') quote = null; else word += c;
      continue;
    }
    if (c === '\\' && (next === '"' || next === "'")) return null;
    if (c === '$' && (next === '"' || next === "'")) return null;
    if (c === '(' || c === ')') return null; // a subshell in bash, a nested command in PowerShell
    if (c === "'" || c === '"') { quote = c; inWord = true; continue; }
    if (c === '{' || c === '}') return null;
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

// The command name of a segment: base name, lower case, no .exe ("C:\Git\bin\git.exe" -> "git"). A bare name
// resolves through PATH. A path counts only under the system's program folders, so ./cat or a git.exe inside
// a checkout is not taken for the real command; it gets the name '' and no rule.
const SYSTEM_DIR = /^(?:[a-z]:[\\/](?:program files(?: \(x86\))?|windows)[\\/]|\/(?:usr\/(?:local\/)?bin|bin|mingw64\/bin|c\/program files(?: \(x86\))?|c\/windows)\/)/i;
function commandName(w) {
  if (/[\\/]/.test(w) && (!SYSTEM_DIR.test(w) || w.includes('..'))) return '';
  return w.split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
}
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
  // --output writes a file; -O<program> / --open-files-in-pager and --ext-diff run a program. git accepts
  // abbreviated long options and an attached -O value, so these match by prefix.
  if (rest.some((a) => /^(?:--ou|--op|--ext|-O)/.test(a))) return false;
  if (sub === 'help' && rest.some((a) => a.startsWith('-'))) return false; // -w and -m start a viewer
  if (sub === 'cat-file' && rest.some((a) => a === '--textconv' || a === '--filters')) return false; // run configured programs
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

// sed reads only with -n and a script made of commands that cannot write or run anything: print-style
// commands and s/// with print-style flags, each with optional line or /regex/ addresses. The w and e
// commands and flags (and anything else) fail the pattern, wherever they sit in the script.
const SED_ADDR = /(?:\d+|\$|\/(?:[^/\\]|\\.)*\/I?)/.source;
const SED_CMD = /(?:[pl=dn]|[qQ]\d*|s\/(?:[^/\\]|\\.)*\/(?:[^/\\]|\\.)*\/[gpiIm\d]*)/.source;
const SED_ITEM = `(?:${SED_ADDR}(?:,(?:${SED_ADDR}|\\+\\d+))?\\s*!?\\s*)?${SED_CMD}`;
const SED_SCRIPT = new RegExp(`^\\s*${SED_ITEM}(?:\\s*;\\s*${SED_ITEM})*\\s*;?\\s*$`);
function sedReads(args) {
  const scripts = [];
  const rest = [];
  let quiet = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { rest.push(...args.slice(i + 1)); break; }
    if (a === '--quiet' || a === '--silent') quiet = true;
    else if (a === '--expression') scripts.push(args[++i]);
    else if (a.startsWith('--expression=')) scripts.push(a.slice('--expression='.length));
    else if (/^-[nErsuz]+$/.test(a)) quiet = quiet || a.includes('n');
    else if (/^-[nErsuz]*e$/.test(a)) { quiet = quiet || a.includes('n'); scripts.push(args[++i]); }
    else if (a.startsWith('-') && a !== '-') return false;
    else rest.push(a);
  }
  if (!scripts.length && rest.length) scripts.push(rest[0]);
  return quiet && scripts.length > 0 && scripts.every((s) => typeof s === 'string' && SED_SCRIPT.test(s));
}

// sort writes with -o (also attached, -oFILE, and abbreviated, --out=FILE) and runs a program with
// --compress-program, so its flags are an allowlist. -k and -t take the rest of the word as their value.
const SORT_LONG = new Set(['--reverse', '--numeric-sort', '--general-numeric-sort', '--human-numeric-sort', '--version-sort', '--month-sort', '--random-sort', '--unique', '--stable', '--check', '--merge', '--ignore-case', '--ignore-leading-blanks', '--dictionary-order', '--ignore-nonprinting', '--zero-terminated', '--key', '--field-separator']);
function sortReads(args) {
  return args.every((a) => {
    if (a === '-' || a === '--' || !a.startsWith('-')) return true;
    if (a.startsWith('--')) return SORT_LONG.has(a.split('=')[0]);
    return /^-[bcCdfgiMhmnRrsuVz]*(?:[kt].*)?$/.test(a);
  });
}

// A null-prototype object: a command called "constructor" or "__proto__" must find no rule.
const RULES = Object.assign(Object.create(null), {
  cat: any, head: any, tail: any, wc: any, ls: any, dir: any, pwd: any, cd: any, echo: any, printf: any,
  grep: any, egrep: any, fgrep: any, cut: any, tr: any, diff: any, cmp: any, stat: any,
  du: any, df: any, which: any, where: any, type: any, realpath: any, dirname: any, basename: any,
  jq: any, column: any, nl: any, true: any,
  file: without('-C', '--compile'),
  rg: without('--pre', '--hostname-bin'),
  tree: (args) => !args.some((a) => /^-[^-]*o/.test(a)),
  sort: sortReads,
  uniq: (args) => args.filter((a) => a === '-' || !a.startsWith('-')).length <= 1, // a second name is the output file
  find: without('-exec', '-execdir', '-delete', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'),
  sed: sedReads,
  git: gitReads,
});

// PowerShell cmdlets that only read (lower case). A Get-* name is not enough: any script on PATH can have one.
const PS_READS = new Set([
  'select-string', 'select-object', 'where-object', 'sort-object', 'measure-object', 'format-table', 'format-list',
  'format-wide', 'out-string', 'test-path', 'resolve-path', 'split-path', 'join-path', 'convertfrom-json',
  'convertto-json', 'write-output', 'set-location', 'push-location', 'pop-location',
  'get-content', 'get-childitem', 'get-item', 'get-itemproperty', 'get-itempropertyvalue', 'get-location', 'get-member',
  'get-filehash', 'get-acl', 'get-date', 'get-command', 'get-alias', 'get-module', 'get-variable', 'get-host',
  'get-process', 'get-service', 'get-psdrive', 'get-volume', 'get-disk', 'get-culture', 'get-timezone', 'get-uptime',
  'get-computerinfo', 'get-ciminstance', 'get-wmiobject', 'get-winevent', 'get-eventlog', 'get-nettcpconnection', 'get-netipaddress',
  // Aliases of read cmdlets.
  'gc', 'gci', 'gi', 'gl', 'gm', 'gps', 'sls', 'select', 'measure', 'ft', 'fl', 'sl',
]);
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
    return PS_READS.has(name);
  });
}

// True when the tool call only reads (input is the tool's input, used for shell commands).
function isReadAction(tool, input) {
  if (READ_TOOLS.has(tool)) return true;
  if (tool === 'Bash' || tool === 'PowerShell') return isReadOnlyCommand(input && input.command);
  const m = /^mcp__.+?__(.+)$/.exec(String(tool || ''));
  if (m) {
    const words = m[1].toLowerCase().split(/[_-]+/);
    return MCP_READ_VERBS.has(words[0]) && !words.some((w) => MCP_WRITE_WORDS.has(w));
  }
  return false;
}

module.exports = { isReadAction, isReadOnlyCommand, splitCommand, READ_TOOLS };
