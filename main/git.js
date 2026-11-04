// Git: the backend of the GitHub tab (a GitHub Desktop-style view). Runs the system git for one
// repository at a time: status, diffs (text, line hunks, pictures), whole files at a version, commit
// (whole files or picked lines, co-author trailers), discard, branches, merge, fetch / pull / push,
// history, stash, undo and revert, and GitHub Desktop's history operations (cherry-pick, squash and reorder as
// non-interactive rebases with their undo, reset to commit, checkout commit, tags), and its branch work (compare,
// merge previews from git merge-tree, squash and merge, rebase, the default branch, pull request preview and
// checkout), and its Repository settings (remote URL, .gitignore, local / global identity) and the git half of
// Publish repository. Every method answers { ok, ... } or { ok: false, error } and never throws.
// The page's arguments reach the methods as they are (main/ipc.js), so an options object may be null
// and a list may be anything: each method defaults them itself.
// Writes to one repository run one after another (a queue per repository), so two quick clicks never
// collide on .git/index.lock.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const FileTypes = require('../renderer/lib/file-types'); // the extension -> MIME map, shared with the page

const LOCAL_MS = 60 * 1000;
const NET_MS = 10 * 60 * 1000;
const STATUS_MS = 15 * 1000; // the Explorer's badges: a refresh comes along soon anyway
const MAX_OUT = 64 * 1024 * 1024;
const MAX_DIFF = 2 * 1024 * 1024;
const MAX_VIEW = 5 * 1024 * 1024; // View file: the whole file, read-only
const IMAGE_MAX = 20 * 1024 * 1024;
const US = '\x1f';
const RS = '\x1e';
const posix = (p) => String(p).split(path.sep).join('/');
// The image types the diff shows as pictures (2-up), as GitHub Desktop does (FileTypes.IMAGE_PREVIEW).
const mimeOf = (p) => FileTypes.imageMime(p);
const dataUrl = (mime, buf) => `data:${mime};base64,${buf.toString('base64')}`;
// A commit, HEAD or a stash entry, or its parent (^, for a file it deleted): the revisions the page may name.
const REV_RE = /^(?:[0-9a-f]{4,64}|HEAD|stash@\{\d+\})\^?$/i;

// ───── Parsers ────────────────────────────────────────────────────
// One letter per file, as GitHub Desktop shows it: A new, M modified, D deleted, R renamed, C conflict
// (and I for an ignored entry, which only statusMap asks for).
function letterOf(x, y, kind) {
  if (kind === 'u') return 'C';
  if (kind === '?') return 'A';
  if (kind === '!') return 'I';
  if (x === 'R' || y === 'R' || kind === '2') return 'R';
  if (x === 'A') return 'A';
  if (x === 'D' || y === 'D') return 'D';
  return 'M';
}

// `git status --porcelain=v2 --branch --show-stash -z` → branch headers and one entry per file.
function parseStatusV2(out) {
  const r = { oid: null, branch: null, detached: false, upstream: null, ahead: 0, behind: 0, stash: 0, files: [] };
  const recs = String(out || '').split('\0');
  for (let i = 0; i < recs.length; i++) {
    const line = recs[i];
    if (!line) continue;
    if (line.startsWith('# ')) {
      const sp = line.indexOf(' ', 2);
      const key = sp < 0 ? line.slice(2) : line.slice(2, sp);
      const val = sp < 0 ? '' : line.slice(sp + 1);
      if (key === 'branch.oid') r.oid = val === '(initial)' ? null : val;
      else if (key === 'branch.head') { if (val === '(detached)') r.detached = true; else r.branch = val; }
      else if (key === 'branch.upstream') r.upstream = val;
      else if (key === 'branch.ab') { const m = /\+(\d+) -(\d+)/.exec(val); if (m) { r.ahead = Number(m[1]); r.behind = Number(m[2]); } }
      else if (key === 'stash') r.stash = Number(val) || 0;
      continue;
    }
    const kind = line[0];
    const parts = line.split(' ');
    let xy = '..';
    let p = null;
    let oldPath = null;
    if (kind === '1') { xy = parts[1]; p = parts.slice(8).join(' '); }
    else if (kind === '2') { xy = parts[1]; p = parts.slice(9).join(' '); oldPath = recs[++i] || null; }
    else if (kind === 'u') { xy = parts[1]; p = parts.slice(10).join(' '); }
    else if (kind === '?') { xy = '??'; p = line.slice(2); }
    else if (kind === '!') { xy = '!!'; p = line.slice(2); } // only with --ignored (the Explorer's statusMap)
    else continue;
    const x = xy[0];
    const y = xy[1];
    r.files.push({
      path: p, oldPath, x, y,
      status: letterOf(x, y, kind),
      untracked: kind === '?',
      ignored: kind === '!',
      conflicted: kind === 'u',
      staged: kind !== '?' && kind !== 'u' && kind !== '!' && x !== '.',
      unstaged: kind === '?' || kind === 'u' || (kind !== '!' && y !== '.'),
    });
  }
  return r;
}

// The Explorer tree's letter for one status entry, as VS Code shows it: U untracked, A added, M modified,
// D deleted, R renamed, C conflict, I ignored; null when there is nothing to show (a copy). xy is the
// entry's two status letters ('??' untracked, '!!' ignored). A folder carries the strongest letter
// among its children, by BADGE_RANK.
const BADGE_RANK = { C: 6, D: 5, M: 4, R: 4, A: 3, U: 2 };
function badgeOf(xy) {
  if (xy === '!!') return 'I';
  if (xy === '??') return 'U';
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'C';
  if (xy[0] === 'R' || xy[1] === 'R') return 'R';
  if (xy[0] === 'D' || xy[1] === 'D') return 'D';
  if (xy[0] === 'A') return 'A';
  if (/[MT]/.test(xy)) return 'M';
  return null;
}

// The log format below: fields split by US, commits by RS.
const LOG_FORMAT = ['%H', '%h', '%P', '%an', '%ae', '%at', '%D', '%s', '%b'].join('%x1f') + '%x1e';
function parseLog(out) {
  const commits = [];
  for (const rec of String(out || '').split(RS)) {
    const t = rec.replace(/^\s+/, '');
    if (!t) continue;
    const f = t.split(US);
    if (f.length < 9) continue;
    commits.push({
      sha: f[0], short: f[1], parents: f[2] ? f[2].split(' ') : [], author: f[3], email: f[4],
      date: Number(f[5]) * 1000, refs: f[6] ? f[6].split(', ').filter(Boolean) : [], summary: f[7], body: f[8].replace(/\s+$/, ''),
    });
  }
  return commits;
}

// `--name-status -z` output → [{ status, path, oldPath }]. Renames and copies carry two paths.
function parseNameStatus(out) {
  const recs = String(out || '').split('\0');
  const files = [];
  for (let i = 0; i < recs.length; i++) {
    const s = recs[i];
    if (!s) continue;
    const code = s[0];
    if (code === 'R' || code === 'C') { files.push({ status: 'R', oldPath: recs[i + 1], path: recs[i + 2] }); i += 2; }
    else { files.push({ status: code === 'A' ? 'A' : code === 'D' ? 'D' : code === 'U' ? 'C' : 'M', oldPath: null, path: recs[i + 1] }); i += 1; }
  }
  return files.filter((f) => f.path);
}

// `--numstat` output → { added, removed } line totals. Binary files (`-\t-`) count nothing, like GitHub.
function sumNumstat(out) {
  let added = 0;
  let removed = 0;
  for (const l of String(out || '').split(/\r?\n/)) { const m = /^(\d+)\t(\d+)\t/.exec(l); if (m) { added += Number(m[1]); removed += Number(m[2]); } }
  return { added, removed };
}

// A remote URL as a web page: git@github.com:o/r.git, ssh://git@host/o/r, https://user@host/o/r.git
// all become https://host/o/r. null when the URL is not a host/owner/repo shape (a local path).
function webUrl(url) {
  const u = String(url || '').trim();
  let host = null;
  let rest = null;
  let m = /^[\w.-]+@([\w.-]+):(?!\/)(.+)$/.exec(u); // scp-like
  if (m) { host = m[1]; rest = m[2]; }
  else if ((m = /^(?:ssh|git|https?):\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/(.+)$/i.exec(u))) { host = m[1]; rest = m[2]; }
  if (!host || !rest) return null;
  rest = rest.replace(/\.git\/?$/, '').replace(/\/+$/, '');
  if (!/^[^/]+\/[^/]+/.test(rest)) return null;
  return `https://${host}/${rest}`;
}

// A unified diff (git diff -U3) → its hunks, for the Changes view's line selection. Each line is
// { t: ' ' | '+' | '-', text, o (old line number), n (new line number), k (its index among the file's
// added and deleted lines, the number a selection names), noEol }. Headers before the first @@ are skipped.
function parseDiff(out) {
  const hunks = [];
  let h = null;
  let o = 0;
  let n = 0;
  let k = 0;
  let last = null;
  // Split on \n only: a CRLF file's lines keep their \r, which the patch must give back as it was.
  for (const line of String(out || '').split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
    if (m) {
      h = { oldStart: Number(m[1]), oldCount: m[2] == null ? 1 : Number(m[2]), newStart: Number(m[3]), newCount: m[4] == null ? 1 : Number(m[4]), title: m[5].trim(), lines: [] };
      hunks.push(h);
      o = h.oldStart;
      n = h.newStart;
      last = null;
      continue;
    }
    if (!h) continue;
    const c = line[0];
    if (c === '\\') { if (last) last.noEol = true; continue; }
    if (c === ' ') { last = { t: ' ', text: line.slice(1), o: o++, n: n++ }; h.lines.push(last); }
    else if (c === '-') { last = { t: '-', text: line.slice(1), o: o++, n: null, k: k++ }; h.lines.push(last); }
    else if (c === '+') { last = { t: '+', text: line.slice(1), o: null, n: n++, k: k++ }; h.lines.push(last); }
    else if (line === '') continue; // the output's last newline
    else h = null; // the next file's header (not expected: one file per diff)
  }
  return { hunks, changes: k };
}

// The patch that stages only the selected lines of one file, GitHub Desktop's formatPatch
// (app/src/lib/patch-formatter.ts): context and selected lines go in as they are; an unselected added
// line is dropped; an unselected deleted line stays as context; in a new file unselected lines are
// dropped. Hunks left with no change are skipped. → the patch text, or null when nothing is selected.
// file: { path, isNew }. hunks: parseDiff's. selected(k): whether change line k goes in.
function formatPatch(file, hunks, selected) {
  let body = '';
  for (const h of hunks || []) {
    let buf = '';
    let oc = 0;
    let nc = 0;
    let any = false;
    for (const l of h.lines) {
      if (l.t === ' ') { buf += ` ${l.text}\n`; oc++; nc++; }
      else if (selected(l.k)) { buf += `${l.t}${l.text}\n`; if (l.t === '+') nc++; else oc++; any = true; }
      else if (file.isNew || l.t === '+') continue;
      else { buf += ` ${l.text}\n`; oc++; nc++; }
      if (l.noEol) buf += '\\ No newline at end of file\n';
    }
    if (!any) continue;
    body += `@@ -${h.oldStart}${oc === 1 ? '' : `,${oc}`} +${h.newStart}${nc === 1 ? '' : `,${nc}`} @@\n${buf}`;
  }
  if (!body) return null;
  return `--- ${file.isNew ? '/dev/null' : `a/${file.path}`}\n+++ b/${file.path}\n${body}`;
}

// A co-author as GitHub reads it: "Name <email>" → { name, email }; a bare email borrows its local part
// as the name. null for anything else (a @handle is looked up by the page first, main/github-repos.js).
function parseCoAuthor(s) {
  const t = String(s || '').trim();
  let m = /^(.+?)\s*<\s*([^<>\s@]+@[^<>\s@]+)\s*>$/.exec(t);
  if (m) return { name: m[1].trim(), email: m[2] };
  m = /^<?([^<>\s@]+@[^<>\s@]+)>?$/.exec(t);
  if (m) return { name: m[1].split('@')[0], email: m[1] };
  return null;
}

// Appends Co-authored-by trailers to a commit message, after a blank line, or inside the message's own
// trailer block when its last paragraph already is one. Trailers it already has are not repeated.
function withCoAuthors(message, list) {
  const text = String(message || '').replace(/\s+$/, '');
  const have = new Set(text.split('\n').map((l) => l.trim().toLowerCase()));
  const add = [];
  for (const a of Array.isArray(list) ? list : []) {
    const t = `Co-authored-by: ${a.name} <${a.email}>`;
    if (!have.has(t.toLowerCase())) { have.add(t.toLowerCase()); add.push(t); }
  }
  if (!add.length) return `${text}\n`;
  const paras = text.split(/\n[ \t]*\n/);
  const last = paras.length > 1 ? paras[paras.length - 1] : '';
  const block = !!last && last.split('\n').every((l) => /^[A-Za-z0-9-]+: \S/.test(l));
  return `${text}${block ? '\n' : '\n\n'}${add.join('\n')}\n`;
}

// git's own message, without hints and blank lines: the first few lines are what the user needs.
// The entries a failed `git add` named in "The following paths are ignored by one of your .gitignore
// files:" (a tracked file inside an ignored folder makes git list the folder and exit 1), or null when
// the add failed for another reason. Entries may be folders; underAny matches the files inside them.
function ignoredPaths(r) {
  const lines = String((r && r.stderr) || '').split(/\r?\n/);
  const at = lines.findIndex((l) => /^The following paths are ignored by one of your \.gitignore files:/.test(l.trim()));
  if (at < 0) return null;
  const out = [];
  for (const l of lines.slice(at + 1)) {
    const t = l.trim();
    if (!t || /^hint:/i.test(t)) break;
    out.push(t.replace(/^"(.*)"$/, '$1').replace(/\/+$/, ''));
  }
  return out.length ? out : null;
}
const underAny = (p, list) => list.some((e) => p === e || p.startsWith(`${e}/`));

function errText(r, fallback) {
  if (r.spawnError) return r.spawnError.code === 'ENOENT' ? 'git is not installed or not on PATH.' : r.spawnError.message;
  if (r.timedOut) return 'git took too long and was stopped.';
  if (r.canceled) return 'Canceled.';
  const lines = `${r.stderr}\n${r.code ? r.stdout : ''}`.split(/\r?\n/).map((l) => l.trim())
    .filter((l) => l && !/^hint:/i.test(l) && !/^(remote: )?(Counting|Compressing|Writing|Receiving|Resolving|Enumerating|Total) /.test(l));
  return lines.slice(0, 6).join('\n') || fallback || `git exited with code ${r.code}.`;
}

// The operation in progress in a repository whose git folder is gd: 'rebase', 'merge', 'cherry-pick',
// 'revert' or null. A cherry-pick of several commits whose stopped commit was committed by hand has no
// CHERRY_PICK_HEAD but still has git's sequencer, which names what it was doing.
const SQUASH_DIR = 'cas-rewrite'; // under the git folder: a squash's message and editor until the rebase ends
function opState(gd) {
  const has = (f) => fs.existsSync(path.join(gd, f));
  if (has('rebase-merge') || has('rebase-apply')) return 'rebase';
  if (has('MERGE_HEAD')) return 'merge';
  if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (has('REVERT_HEAD')) return 'revert';
  try {
    const first = fs.readFileSync(path.join(gd, 'sequencer', 'todo'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#'));
    if (first) return /^\s*(revert|r)\s/.test(first) ? 'revert' : 'cherry-pick';
  } catch { /* no sequencer */ }
  return null;
}

// The todo lists GitHub Desktop writes for its non-interactive rebases. commits: the commits after the
// base, oldest first ({ sha, summary }). Each answers the todo text, or throws when a commit it needs is
// not among them (going on would drop commits).
// Squash (app/src/lib/git/squash.ts): toSquash are folded into onto, at onto's place in history. Those
// older than onto move up to just after it; the first one after onto is picked, the rest squashed.
function squashTodo(commits, toSquash, onto) {
  const sq = new Set(toSquash);
  if (!sq.size) throw new Error('Choose commits to squash.');
  if (sq.has(onto)) throw new Error('A commit cannot be squashed onto itself.');
  const line = (cmd, c) => `${cmd} ${c.sha} ${c.summary || ''}`.trimEnd();
  const out = [];
  const before = [];
  const after = [];
  let found = false;
  for (const c of commits) {
    if (c.sha === onto) {
      found = true;
      out.push(line('pick', c));
      for (const b of before) out.push(line('squash', b));
    } else if (sq.has(c.sha)) {
      if (found) out.push(line('squash', c)); else before.push(c);
    } else if (found) after.push(c);
    else out.push(line('pick', c));
  }
  if (!found) throw new Error('The commit to squash onto is not on this branch.');
  for (const c of after) out.push(line('pick', c));
  return `${out.join('\n')}\n`;
}
// Reorder (app/src/lib/git/reorder.ts): toMove are replayed just before beforeSha (so in a newest-first
// list they sit right below it); beforeSha null moves them to the top (newest).
function reorderTodo(commits, toMove, beforeSha) {
  const mv = new Set(toMove);
  if (!mv.size) throw new Error('Choose commits to move.');
  if (beforeSha && mv.has(beforeSha)) throw new Error('A commit cannot be moved next to itself.');
  const line = (c) => `pick ${c.sha} ${c.summary || ''}`.trimEnd();
  const out = [];
  const held = [];
  const after = [];
  let found = false;
  for (const c of commits) {
    if (mv.has(c.sha)) {
      if (found) out.push(line(c)); else held.push(c);
    } else if (beforeSha && c.sha === beforeSha) {
      found = true;
      after.push(c);
      for (const h of held.splice(0)) out.push(line(h));
    } else if (found) after.push(c);
    else out.push(line(c));
  }
  if (beforeSha && !found) throw new Error('The place to move the commits to is not on this branch.');
  for (const c of after) out.push(line(c));
  for (const h of held) out.push(line(h)); // beforeSha null: to the top
  return `${out.join('\n')}\n`;
}
// sh-quoted forward-slash path (git runs its editors through its own sh, Git for Windows' too).
const shPath = (p) => `"${posix(p).replace(/\\/g, '/').replace(/(["$`\\])/g, '\\$1')}"`;

// What checking out a pull request fetches, as GitHub Desktop's checkoutPullRequest: a branch of this
// repository comes from the remote into its remote-tracking branch and is checked out tracking it; a
// fork's (or one whose fork is gone) comes from the base repository's refs/pull/<n>/head into a local
// branch pr/<n>. pr: { number, headRef, fork }. → { refspec, branch, start, track } | { error }
function prFetchSpec(pr, remote) {
  const n = Number(pr && pr.number);
  if (!Number.isInteger(n) || n <= 0) return { error: 'Unknown pull request.' };
  if (pr.fork || !pr.headRef) return { refspec: `refs/pull/${n}/head`, branch: `pr/${n}`, start: 'FETCH_HEAD', track: false };
  const ref = String(pr.headRef);
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.lock') || /[\s~^:?*[\\\x00-\x1f\x7f]|\.\.|@\{|\/\/|^@$/.test(ref)) {
    return { error: `"${ref}" is not a branch name git can check out.` };
  }
  return { refspec: `+refs/heads/${ref}:refs/remotes/${remote}/${ref}`, branch: ref, start: `${remote}/${ref}`, track: true };
}

// The root .gitignore as GitHub Desktop reads it (lib/git/gitignore.ts): its text, or null when there is
// none. A symbolic link is refused, so saving never writes through one to a file outside the repository.
async function readIgnore(top) {
  const file = path.join(top, '.gitignore');
  try {
    if ((await fsp.lstat(file)).isSymbolicLink()) throw new Error('Cannot use a symbolic link as the root .gitignore file');
    return await fsp.readFile(file, 'utf8');
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
// Saves the whole root .gitignore, as Desktop's saveGitIgnore: '' deletes the file; otherwise the text ends
// with a newline, and with core.autocrlf and core.safecrlf both true every line ends CRLF (else adding the
// file fails). A file that used CRLF keeps it (a text box hands back LF only). config(key) → value | null.
async function saveIgnore(top, text, config) {
  const file = path.join(top, '.gitignore');
  const cur = await readIgnore(top);
  if (text === '') { if (cur !== null) await fsp.unlink(file); return; }
  const [autocrlf, safecrlf] = await Promise.all([config('core.autocrlf'), config('core.safecrlf')]);
  let out = text.replace(/\r\n|\n\r|\r/g, '\n');
  const crlf = (autocrlf === 'true' && safecrlf === 'true') || (cur !== null && /\r\n/.test(cur) && !/(^|[^\r])\n/.test(cur));
  if (!out.endsWith('\n')) out += '\n';
  if (crlf) out = out.replace(/\n/g, '\r\n');
  await fsp.writeFile(file, out, 'utf8');
}
// Git refuses a user.name made only of these characters (Desktop's identifier-rules, after git's ident.c).
const CRUD_RE = /^[\x00-\x20.,:;<>"\\']+$/;
function idError(name, email) {
  if (name != null && String(name).trim() && CRUD_RE.test(String(name))) return 'Name is invalid, it consists only of disallowed characters.';
  if ([name, email].some((v) => v != null && /[\r\n\0]/.test(String(v)))) return 'A name or email cannot span lines.';
  return null;
}
// git init's .git/description, which Desktop treats as no description.
const DEFAULT_DESCRIPTION = 'Unnamed repository; edit this file \'description\' to name the repository.\n';
// GitHub Desktop's sanitizedRepositoryName: emoji and anything but letters, digits, _ . - become '-'.
function sanitizedRepoName(name) {
  return String(name || '').replace(/\ud83c[\udf00-\udfff]|\ud83d[\udc00-\ude4f]|\ud83d[\ude80-\udeff]/g, '-').replace(/[^\w.-]/g, '-');
}
// ─────────────────────────────────────────────────────────

// ───── Git ────────────────────────────────────────────────────
class Git {
  // trash: moves a file to the Recycle Bin (Electron's shell.trashItem); tests pass their own.
  constructor(opts = {}) {
    this.trash = opts.trash || ((p) => require('electron').shell.trashItem(p));
    this.queues = new Map(); // repo key -> tail promise
    this.running = new Map(); // repo key -> network child process
  }

  // Runs git and collects its output. o: { input, timeout, onProgress, key (for Cancel), literal }.
  run(cwd, args, o = {}) {
    return new Promise((resolve) => {
      const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...(o.env || {}) };
      // Command-line config beats the repository's own .git/config, which a downloaded folder controls: its
      // fsmonitor would run on every status, its external diff and textconv programs on every diff.
      const cmd = args[0] === 'diff' ? ['diff', '--no-ext-diff', '--no-textconv', ...args.slice(1)] : args;
      const full = ['-c', 'core.quotepath=false', '-c', 'color.ui=false', '-c', 'core.fsmonitor=false', ...(o.literal ? ['--literal-pathspecs'] : []), ...cmd];
      const out = [];
      let size = 0;
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let tooBig = false;
      let spawnError = null;
      let child;
      const finish = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (o.key && this.running.get(o.key) === child) this.running.delete(o.key);
        const buf = Buffer.concat(out);
        resolve({ code: spawnError ? -1 : code, buf, stdout: buf.toString('utf8'), stderr, timedOut, tooBig, spawnError, canceled: !!(child && child._canceled) });
      };
      try {
        child = spawn('git', full, { cwd, env, windowsHide: true });
      } catch (e) { spawnError = e; finish(-1); return; }
      if (o.key) this.running.set(o.key, child);
      const timer = setTimeout(() => { timedOut = true; child.kill(); }, o.timeout || LOCAL_MS);
      child.on('error', (e) => { spawnError = e; finish(-1); });
      child.stdout.on('data', (c) => { size += c.length; if (size > MAX_OUT) { tooBig = true; child.kill(); } else out.push(c); });
      child.stderr.on('data', (c) => {
        const s = c.toString('utf8');
        stderr += s;
        if (stderr.length > 256 * 1024) stderr = stderr.slice(-128 * 1024);
        if (o.onProgress) for (const l of s.split(/[\r\n]+/)) if (l.trim()) o.onProgress(l.trim());
      });
      child.stdin.on('error', () => { /* git closed stdin early */ });
      if (o.input != null) child.stdin.end(o.input); else child.stdin.end();
      child.on('close', (code) => finish(code));
    });
  }

  // Serialises writes per repository.
  queue(repo, fn) {
    const k = repo.toLowerCase();
    const prev = this.queues.get(k) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => {});
    this.queues.set(k, tail);
    tail.then(() => { if (this.queues.get(k) === tail) this.queues.delete(k); });
    return next;
  }

  // The repository's top-level folder for any folder inside it.
  async top(p) {
    const raw = String(p || '').trim();
    if (!raw) return { ok: false, error: 'No repository selected.' };
    let dir;
    try {
      dir = fs.realpathSync.native(path.resolve(raw));
      if (!fs.statSync(dir).isDirectory()) return { ok: false, error: 'That path is not a folder.' };
    } catch { return { ok: false, error: 'That folder does not exist.' }; }
    const r = await this.run(dir, ['rev-parse', '--show-toplevel']);
    if (r.code !== 0) return { ok: false, error: r.spawnError ? errText(r) : 'This folder is not a git repository.', notRepo: !r.spawnError };
    return { ok: true, repo: path.resolve(r.stdout.trim()) };
  }

  // Resolves the repository, then runs fn(top) — inside the write queue when write is true.
  async with(repo, fn, write) {
    try {
      const t = await this.top(repo);
      if (!t.ok) return t;
      return await (write ? this.queue(t.repo, () => fn(t.repo)) : fn(t.repo));
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // A path from the page, relative to the repository (posix). Refuses anything outside it.
  rel(repo, p) {
    const abs = path.resolve(repo, String(p || ''));
    const r = path.relative(repo, abs);
    if (!r || r.startsWith('..') || path.isAbsolute(r)) throw new Error(`Path is outside the repository: ${p}`);
    return posix(r);
  }

  async checkRef(repo, name) {
    const n = String(name || '').trim();
    if (!n) return { ok: false, error: 'Enter a branch name.' };
    const r = await this.run(repo, ['check-ref-format', '--branch', n]);
    return r.code === 0 ? { ok: true, name: r.stdout.trim() } : { ok: false, error: `"${n}" is not a valid branch name.` };
  }

  async gitDir(repo) {
    const r = await this.run(repo, ['rev-parse', '--absolute-git-dir']);
    return r.code === 0 ? path.resolve(r.stdout.trim()) : path.join(repo, '.git');
  }

  // ── Read
  // Everything the toolbar and the Changes list need in one call.
  info(repo) {
    return this.with(repo, async (top) => {
      const [st, gd, remotes, pullRebase, userName, userEmail] = await Promise.all([
        this.run(top, ['status', '--porcelain=v2', '--branch', '--show-stash', '-z', '--untracked-files=all', '--find-renames']),
        this.gitDir(top),
        this.run(top, ['remote', '-v']),
        this.run(top, ['config', '--get', 'pull.rebase']),
        this.run(top, ['config', '--get', 'user.name']),
        this.run(top, ['config', '--get', 'user.email']),
      ]);
      if (st.code !== 0) return { ok: false, error: errText(st) };
      const s = parseStatusV2(st.stdout);
      const state = opState(gd);
      let mergeMsg = null;
      if (state) { try { mergeMsg = fs.readFileSync(path.join(gd, 'MERGE_MSG'), 'utf8').replace(/^#.*$/gm, '').trim(); } catch { /* none */ } }
      // A squash and merge waiting for its commit (git merge --squash leaves no MERGE_HEAD, only SQUASH_MSG).
      let squash = false;
      if (!state) { try { mergeMsg = fs.readFileSync(path.join(gd, 'SQUASH_MSG'), 'utf8').replace(/^#.*$/gm, '').trim(); squash = true; } catch { /* none */ } }
      let lastFetched = null;
      try { lastFetched = fs.statSync(path.join(gd, 'FETCH_HEAD')).mtimeMs; } catch { /* never fetched */ }
      const rm = new Map();
      for (const l of remotes.stdout.split(/\r?\n/)) { const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(l.trim()); if (m) rm.set(m[1], m[2]); }
      const list = [...rm].map(([name, url]) => ({ name, url, web: webUrl(url) }));
      const origin = list.find((x) => x.name === 'origin') || list[0] || null;
      return {
        ok: true, repo: top, name: path.basename(top), ...s, state, squash, mergeMsg, lastFetched,
        conflicted: s.files.filter((f) => f.conflicted).length,
        remotes: list, remote: origin ? origin.name : null, webUrl: origin ? origin.web : null,
        pullRebase: pullRebase.stdout.trim() || null,
        userName: userName.stdout.trim() || null, userEmail: userEmail.stdout.trim() || null, // who commits here
      };
    });
  }

  // The Explorer tree's badges for the folder dir (a repository's top level or any folder inside it).
  // → { ok, repo, files, dirs }: files maps a path under dir (posix, lower-case) to its letter (badgeOf);
  // dirs the same for folders, where I is an ignored folder and any other letter is the strongest among
  // its children. Entries elsewhere in the repository are left out. Not a repository, or no git:
  // { ok: true, repo: null, files: {}, dirs: {}, reason }. Read-only and outside the write queue;
  // GIT_OPTIONAL_LOCKS=0 (run) keeps status from rewriting .git/index, which the Explorer's watcher
  // would otherwise see as a change and ask for another status: a loop.
  async statusMap(dir) {
    const none = (reason) => ({ ok: true, repo: null, files: {}, dirs: {}, reason });
    try {
      const base = path.resolve(String(dir || ''));
      const t = await this.top(base);
      if (!t.ok) return none(t.notRepo === false && /not installed/.test(t.error) ? 'git is not installed' : 'not a git repository');
      const repo = t.repo;
      const st = await this.run(repo, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignored=matching'], { timeout: STATUS_MS });
      if (st.code !== 0) return { ...none(st.stderr.trim() || errText(st)), repo };
      const files = {};
      const dirs = {};
      for (const f of parseStatusV2(st.stdout).files) {
        const code = badgeOf(f.x + f.y);
        if (!code) continue;
        const rel = posix(path.relative(base, path.resolve(repo, f.path))).toLowerCase();
        if (rel.startsWith('../') || rel === '..' || path.isAbsolute(rel)) continue; // elsewhere in the repo
        const isDir = f.path.endsWith('/');
        const key = isDir ? rel.replace(/\/$/, '') : rel;
        if (isDir) dirs[key] = code; else files[key] = code;
        if (code === 'I') continue; // ignored entries do not colour their folders
        const parts = key.split('/');
        for (let n = parts.length - 1; n > 0; n--) {
          const anc = parts.slice(0, n).join('/');
          const cur = dirs[anc];
          if (!cur || cur === 'I' || (BADGE_RANK[code] || 0) > (BADGE_RANK[cur] || 0)) dirs[anc] = code;
        }
      }
      return { ok: true, repo, files, dirs };
    } catch (e) { return none(e.message); }
  }

  // Commits to pull / push for many repositories, from the last fetch (no network), for the repository menu.
  // → { ok, map: { [path]: { behind, ahead, changed, stashed } } }; a path with no upstream, no changes and
  // no stash, or no repository, is left out.
  async aheadBehind(paths) {
    const map = {};
    await Promise.all((Array.isArray(paths) ? paths : []).filter(Boolean).map(async (p) => {
      try {
        if (!fs.statSync(p).isDirectory()) return;
        // changed: uncommitted changes (untracked files count, ignored ones do not), for the menu's blue dot.
        // stashed: at least one stash, for the menu's orange dot.
        const [r, s, st] = await Promise.all([
          this.run(p, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD']),
          this.run(p, ['status', '--porcelain', '--untracked-files=normal']),
          this.run(p, ['rev-parse', '--verify', '-q', 'refs/stash']),
        ]);
        const m = r.code === 0 && /^(\d+)\s+(\d+)/.exec(r.stdout.trim());
        const changed = s.code === 0 && s.stdout.trim() !== '';
        const stashed = st.code === 0 && st.stdout.trim() !== '';
        if (m || changed || stashed) map[p] = { behind: m ? Number(m[1]) : 0, ahead: m ? Number(m[2]) : 0, changed, stashed };
      } catch { /* missing folder */ }
    }));
    return { ok: true, map };
  }

  // A blob at rev:path as text, or null when it is not there.
  async blob(repo, spec) {
    const r = await this.run(repo, ['cat-file', 'blob', spec]);
    return r.code === 0 ? r.buf : null;
  }

  // Both sides of one file's change, for the diff view.
  // mode 'work': HEAD (or the old path of a rename) against the working file.
  // mode 'commit': the commit's first parent against the commit. mode 'stash': the stash's base
  // against the stash (untracked files live in the stash's third parent).
  // An image (FileTypes.IMAGE_PREVIEW) answers { image: true, mime, before, after }, each side { dataUrl, size } or null.
  // lines: true (mode 'work' only) adds git's hunks for line selection: { hunks, changes, diffId } where
  // diffId names this exact diff (commit() refuses a selection made on another); ws: true shows the diff
  // with whitespace ignored (git diff -w), while diffId stays the full diff's.
  diff(repo, opts) {
    const req = opts || {};
    return this.with(repo, async (top) => {
      const p = this.rel(top, req.path);
      const old = req.oldPath ? this.rel(top, req.oldPath) : p;
      const status = req.status || 'M';
      const mime = mimeOf(p);
      const limit = mime ? IMAGE_MAX : MAX_DIFF;
      let a = null;
      let b = null;
      const work = req.mode !== 'commit' && req.mode !== 'stash' && req.mode !== 'range';
      if (!work) {
        const rev = String(req.sha || '');
        if (!/^[0-9a-f]{4,64}$/i.test(rev) && !/^stash@\{\d+\}$/.test(rev)) return { ok: false, error: 'Unknown commit.' };
        // mode 'range': base (a commit, the merge base of Preview pull request) against sha.
        const from = req.mode === 'range' ? String(req.base || '') : `${rev}^`;
        if (req.mode === 'range' && !/^[0-9a-f]{4,64}$/i.test(from)) return { ok: false, error: 'Unknown commit.' };
        if (status !== 'A') a = await this.blob(top, `${from}:${old}`);
        if (status !== 'D') {
          b = await this.blob(top, `${rev}:${p}`);
          if (b == null && req.mode === 'stash') b = await this.blob(top, `${rev}^3:${p}`);
        }
      } else {
        if (!req.untracked && status !== 'A') a = await this.blob(top, `HEAD:${old}`);
        if (status !== 'D') {
          try {
            const abs = path.join(top, p);
            const st = await fsp.stat(abs);
            if (st.size > limit) return { ok: true, tooLarge: true };
            b = await fsp.readFile(abs);
          } catch { b = null; }
        }
      }
      const big = (x) => x && x.length > limit;
      if (big(a) || big(b)) return { ok: true, tooLarge: true };
      if (mime) {
        const side = (x) => (x ? { dataUrl: dataUrl(mime, x), size: x.length } : null);
        return { ok: true, image: true, mime, before: side(a), after: side(b) };
      }
      const bin = (x) => !!x && x.subarray(0, 8000).includes(0);
      if (bin(a) || bin(b)) return { ok: true, binary: true };
      const out = { ok: true, original: a ? a.toString('utf8') : '', modified: b ? b.toString('utf8') : '' };
      if (work && req.lines) {
        const f = { path: p, oldPath: old, status, untracked: !!req.untracked };
        // When git cannot diff it (an added file since deleted from disk), the page shows the plain diff.
        const full = await this.workDiff(top, f, false);
        const w = full.ok && req.ws ? await this.workDiff(top, f, true) : null;
        if (full.ok && (!w || w.ok)) {
          out.diffId = full.id;
          out.changes = full.changes;
          out.hunks = w ? w.hunks : full.hunks;
          out.ws = !!w;
        }
      }
      return out;
    });
  }

  // git's diff of one changed file against HEAD, as the Changes view shows it and a partial commit
  // stages it: new files (untracked, added, or before the first commit) against nothing, a staged
  // rename against the old path's HEAD content, anything else `git diff HEAD` (which runs the file
  // through git's own filters, so CRLF checkouts diff as git stores them).
  // f: { path, oldPath, status, untracked } relative and checked. → { ok, hunks, changes, id, isNew }
  async workDiff(top, f, ws) {
    const head = await this.run(top, ['rev-parse', '--verify', '-q', 'HEAD']);
    const isNew = f.untracked || f.status === 'A' || head.code !== 0;
    const opts = ['--no-ext-diff', '--no-textconv', '--no-color', '-U3', ...(ws ? ['-w'] : [])];
    let r;
    let tmp = null;
    try {
      if (isNew) r = await this.run(top, ['diff', '--no-index', ...opts, '--', '/dev/null', f.path], { literal: true });
      else if (f.status === 'R' && f.oldPath && f.oldPath !== f.path) {
        const blob = (await this.blob(top, `HEAD:${f.oldPath}`)) || Buffer.alloc(0);
        tmp = path.join(os.tmpdir(), `cas-old-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        await fsp.writeFile(tmp, blob);
        r = await this.run(top, ['diff', '--no-index', ...opts, '--', tmp, f.path]);
      } else r = await this.run(top, ['diff', ...opts, 'HEAD', '--', f.path], { literal: true });
    } finally { if (tmp) fsp.unlink(tmp).catch(() => {}); }
    if (r.code !== 0 && r.code !== 1) return { ok: false, error: errText(r) };
    const d = parseDiff(r.stdout);
    const id = crypto.createHash('sha1').update(JSON.stringify(d.hunks)).digest('hex');
    return { ok: true, hunks: d.hunks, changes: d.changes, id, isNew };
  }

  // One file's whole content at one version, for View file: rev null / '' is the working tree, else a
  // commit, sha^ (its parent, for a file the commit deleted), HEAD, or a stash entry (whose untracked
  // files live in its third parent). → { ok, path, size, text | image + dataUrl | binary | tooLarge }
  fileAt(repo, opts) {
    const req = opts || {};
    return this.with(repo, async (top) => {
      const p = this.rel(top, req.path);
      const rev = req.rev ? String(req.rev) : '';
      if (rev && !REV_RE.test(rev)) return { ok: false, error: 'Unknown commit.' };
      const mime = mimeOf(p);
      const limit = mime ? IMAGE_MAX : MAX_VIEW;
      let buf = null;
      if (!rev) {
        try {
          const st = await fsp.stat(path.join(top, p));
          if (st.isDirectory()) return { ok: false, error: 'That is a folder.' };
          if (st.size > limit) return { ok: true, path: p, size: st.size, tooLarge: true };
          buf = await fsp.readFile(path.join(top, p));
        } catch { return { ok: false, error: 'The file is not in the working tree.' }; }
      } else {
        buf = await this.blob(top, `${rev}:${p}`);
        if (buf == null && (req.mode === 'stash' || /^stash@\{\d+\}$/.test(rev))) buf = await this.blob(top, `${rev}^3:${p}`);
        if (buf == null) return { ok: false, error: 'The file is not in that version.' };
        if (buf.length > limit) return { ok: true, path: p, size: buf.length, tooLarge: true };
      }
      const base = { ok: true, path: p, size: buf.length };
      if (mime) return { ...base, image: true, mime, dataUrl: dataUrl(mime, buf) };
      if (buf.subarray(0, 8000).includes(0)) return { ...base, binary: true };
      const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
      return { ...base, text: buf.toString('utf8', bom ? 3 : 0) };
    });
  }

  // History: newest first, `limit` at a time. unpushed: the shas not on the upstream (or on no remote).
  log(repo, opts) {
    const { skip = 0, limit = 100 } = opts || {};
    return this.with(repo, async (top) => {
      const head = await this.run(top, ['rev-parse', '--verify', '-q', 'HEAD']);
      if (head.code !== 0) return { ok: true, commits: [], unpushed: [], more: false };
      const n = Math.max(1, Math.min(500, Number(limit) || 100));
      const r = await this.run(top, ['log', `--format=${LOG_FORMAT}`, `--skip=${Math.max(0, Number(skip) || 0)}`, `--max-count=${n + 1}`, 'HEAD']);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const commits = parseLog(r.stdout);
      const more = commits.length > n;
      let unpushed = [];
      if (!skip) {
        const up = await this.run(top, ['rev-parse', '--verify', '-q', '@{u}']);
        const u = up.code === 0
          ? await this.run(top, ['rev-list', '--max-count=1000', '@{u}..HEAD'])
          : await this.run(top, ['rev-list', '--max-count=1000', 'HEAD', '--not', '--remotes']);
        if (u.code === 0) unpushed = u.stdout.split(/\s+/).filter(Boolean);
      }
      return { ok: true, commits: commits.slice(0, n), unpushed, more };
    });
  }

  // The files one commit changed (against its first parent), its full message, and its line totals
  // (added/removed are null when numstat fails; the header then leaves them out).
  commitFiles(repo, sha) {
    return this.with(repo, async (top) => {
      if (!/^[0-9a-f]{4,64}$/i.test(String(sha))) return { ok: false, error: 'Unknown commit.' };
      const par = await this.run(top, ['rev-list', '--parents', '-n', '1', sha]);
      if (par.code !== 0) return { ok: false, error: errText(par) };
      const parents = par.stdout.trim().split(/\s+/).slice(1);
      const diffArgs = (fmt) => (parents.length
        ? ['diff', ...fmt, '-M', `${sha}^`, sha]
        : ['diff-tree', '--root', '-r', ...fmt, '-M', '--no-commit-id', sha]);
      const [r, num] = await Promise.all([
        this.run(top, diffArgs(['--name-status', '-z'])),
        this.run(top, diffArgs(['--numstat'])),
      ]);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const body = await this.run(top, ['log', '-1', '--format=%B', sha]);
      const stat = num.code === 0 ? sumNumstat(num.stdout) : { added: null, removed: null };
      return { ok: true, files: parseNameStatus(r.stdout), message: body.stdout.replace(/\s+$/, ''), parents, added: stat.added, removed: stat.removed };
    });
  }

  // Local branches (with upstream and ahead/behind), remote branches, and the recently checked-out ones.
  branches(repo) {
    return this.with(repo, async (top) => {
      const fmt = ['%(refname)', '%(refname:short)', '%(upstream:short)', '%(upstream:track)', '%(committerdate:unix)', '%(HEAD)', '%(objectname)'].join('%1f') + '%1e';
      const [r, rl] = await Promise.all([
        this.run(top, ['for-each-ref', `--format=${fmt}`, '--sort=-committerdate', 'refs/heads', 'refs/remotes']),
        this.run(top, ['log', '-g', '--format=%gs', '-n', '300', 'HEAD']),
      ]);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const local = [];
      const remote = [];
      for (const rec of r.stdout.split(RS)) {
        const f = rec.replace(/^\s+/, '').split(US);
        if (f.length < 7) continue;
        const [ref, short, upstream, track, date, head, sha] = f;
        if (ref.startsWith('refs/heads/')) {
          const a = /ahead (\d+)/.exec(track);
          const b = /behind (\d+)/.exec(track);
          local.push({ name: short, upstream: upstream || null, gone: /gone/.test(track), ahead: a ? Number(a[1]) : 0, behind: b ? Number(b[1]) : 0, date: Number(date) * 1000, current: head === '*', sha });
        } else if (ref.startsWith('refs/remotes/') && !ref.endsWith('/HEAD')) {
          const rest = ref.slice('refs/remotes/'.length);
          const i = rest.indexOf('/');
          if (i < 0) continue;
          remote.push({ name: rest, remote: rest.slice(0, i), branch: rest.slice(i + 1), date: Number(date) * 1000, sha });
        }
      }
      const recent = [];
      const names = new Set(local.map((b) => b.name));
      for (const l of rl.stdout.split(/\r?\n/)) {
        const m = /^checkout: moving from .+ to (.+)$/.exec(l.trim());
        if (m && names.has(m[1]) && !recent.includes(m[1])) recent.push(m[1]);
        if (recent.length >= 5) break;
      }
      return { ok: true, local, remote, recent };
    });
  }

  stashList(repo) {
    return this.with(repo, async (top) => {
      const r = await this.run(top, ['stash', 'list', `--format=%gd${US}%H${US}%s${US}%ct${RS}`]);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const list = r.stdout.split(RS).map((x) => x.replace(/^\s+/, '').split(US)).filter((f) => f.length >= 4)
        .map(([ref, sha, message, ct]) => ({ ref, sha, message, date: Number(ct) * 1000 }));
      return { ok: true, list };
    });
  }

  // ref: a stash@{N}, or a stash's sha (stashList's sha).
  stashFiles(repo, ref = 'stash@{0}') {
    return this.with(repo, async (top) => {
      if (!/^stash@\{\d+\}$/.test(ref) && !/^[0-9a-f]{40}$/i.test(ref)) return { ok: false, error: 'Unknown stash.' };
      const r = await this.run(top, ['stash', 'show', '--name-status', '-z', '-M', '--include-untracked', ref]);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      return { ok: true, files: parseNameStatus(r.stdout) };
    });
  }

  // ── Changes
  // Commits exactly the given files (GitHub Desktop's ticked files), with their working-tree content.
  // Staged changes in other files stay staged. With no files and amend, only the message changes.
  // During a merge every file goes in (git refuses a partial commit then).
  // partial: files committed only in part, GitHub Desktop's line selection: [{ path, oldPath, status,
  // untracked, id (diff's diffId), excluded: [k] }] (k as in parseDiff). Their selected lines are staged
  // as a patch (formatPatch) in a temporary index; a file whose diff changed since answers { stale }.
  // coAuthors: ['Name <email>'] (or { name, email }), appended as Co-authored-by trailers.
  commit(repo, opts) {
    const req = opts || {};
    return this.with(repo, async (top) => {
      const summary = String(req.summary || '').trim();
      if (!summary) return { ok: false, error: 'Enter a summary.' };
      const desc = String(req.description || '').replace(/\s+$/, '');
      const co = [];
      for (const c of Array.isArray(req.coAuthors) ? req.coAuthors : []) {
        const a = typeof c === 'string' ? parseCoAuthor(c) : c && c.name && c.email ? parseCoAuthor(`${c.name} <${c.email}>`) : null;
        if (!a) return { ok: false, error: `"${typeof c === 'string' ? c : JSON.stringify(c)}" is not a co-author. Write Name <email> or @username.` };
        co.push(a);
      }
      const message = withCoAuthors(desc ? `${summary}\n\n${desc}` : summary, co);
      const partial = (Array.isArray(req.partial) ? req.partial : []).map((x) => ({
        path: this.rel(top, x && x.path), oldPath: x.oldPath ? this.rel(top, x.oldPath) : null, status: String(x.status || 'M'), untracked: !!x.untracked,
        id: String(x.id || ''), excluded: new Set((Array.isArray(x.excluded) ? x.excluded : []).map(Number)),
      }));
      const inPart = new Set(partial.map((f) => f.path));
      let paths = [...new Set((req.paths || []).map((p) => this.rel(top, p)))].filter((p) => !inPart.has(p));
      const gd = await this.gitDir(top);
      const merging = fs.existsSync(path.join(gd, 'MERGE_HEAD'));
      if (partial.length && merging) return { ok: false, error: 'During a merge every changed line goes into the commit.' };
      // A merge commit may have nothing left to change (the conflicts were resolved to one side).
      if (!paths.length && !partial.length && !req.amend && !merging) return { ok: false, error: 'Select at least one file to commit.' };
      const msgFile = path.join(os.tmpdir(), `cas-commit-${process.pid}-${Date.now()}.txt`);
      await fsp.writeFile(msgFile, message, 'utf8');
      try {
        if (partial.length) return await this.commitPartial(top, gd, { paths, partial, msgFile, amend: !!req.amend });
        // Files on disk are added; missing ones are deletions (git add fails on a path that is in
        // neither the working tree nor the index, e.g. after git rm).
        let onDisk = paths.filter((p) => fs.existsSync(path.join(top, p)));
        let gone = paths.filter((p) => !onDisk.includes(p));
        let skipped = [];
        if (onDisk.length) {
          const addArgs = ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'];
          let add = await this.run(top, addArgs, { input: onDisk.join('\0'), literal: true });
          const ign = add.code !== 0 && !merging ? ignoredPaths(add) : null;
          if (ign) {
            // Files under a gitignored folder (tracked ones git still refuses to add by name) are left
            // out of this commit. git staged them before it gave up, so their index entries go back.
            skipped = paths.filter((p) => underAny(p, ign));
            if (skipped.length) {
              const head = await this.run(top, ['rev-parse', '--verify', '-q', 'HEAD']);
              await this.run(top, head.code === 0
                ? ['reset', '-q', 'HEAD', '--pathspec-from-file=-', '--pathspec-file-nul']
                : ['rm', '--cached', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: skipped.join('\0'), literal: true });
              paths = paths.filter((p) => !skipped.includes(p));
              onDisk = onDisk.filter((p) => !skipped.includes(p));
              gone = gone.filter((p) => !skipped.includes(p));
              if (!paths.length && !req.amend) return { ok: false, skipped, error: `Nothing committed: the selected files are ignored by .gitignore (${ign.join(', ')}).` };
              add = onDisk.length ? await this.run(top, addArgs, { input: onDisk.join('\0'), literal: true }) : { code: 0 };
            }
          }
          if (add.code !== 0) return { ok: false, skipped, error: errText(add) };
        }
        if (gone.length) {
          const rm = await this.run(top, ['rm', '--cached', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: gone.join('\0'), literal: true });
          if (rm.code !== 0) return { ok: false, error: errText(rm) };
        }
        const args = ['commit', '-F', msgFile, '--cleanup=whitespace'];
        if (req.amend) args.push('--amend');
        let input = null;
        if (!merging) {
          args.push('--only');
          if (paths.length) { args.push('--pathspec-from-file=-', '--pathspec-file-nul'); input = paths.join('\0'); }
        }
        const r = await this.run(top, args, { input, literal: true, timeout: NET_MS }); // hooks can be slow
        if (r.code !== 0) return { ok: false, skipped, error: errText(r, 'Commit failed.') };
        const sha = await this.run(top, ['rev-parse', 'HEAD']);
        return { ok: true, sha: sha.stdout.trim(), skipped };
      } finally { fsp.unlink(msgFile).catch(() => {}); }
    }, true);
  }

  // commit() with some files in part. The commit is built in a temporary index (what `commit --only`
  // does inside git): HEAD's tree, the whole files added, each partial file's patch applied with
  // `git apply --cached` as GitHub Desktop's applyPatchToIndex does. Afterwards the real index takes the
  // new HEAD's version of every committed path, so the lines left out show as changes still; staged
  // changes in other files stay staged.
  async commitPartial(top, gd, { paths, partial, msgFile, amend }) {
    const patches = [];
    for (const f of partial) {
      const d = await this.workDiff(top, f, false);
      if (!d.ok) return d;
      if (d.id !== f.id) return { ok: false, stale: f.path, error: `${f.path} changed after its lines were picked. Check the selected lines and commit again.` };
      const patch = formatPatch({ path: f.path, isNew: d.isNew }, d.hunks, (k) => !f.excluded.has(k));
      if (patch) patches.push({ f, patch, isNew: d.isNew });
    }
    if (!paths.length && !patches.length && !amend) return { ok: false, error: 'Select at least one line to commit.' };
    const index = path.join(gd, `cas-index-${process.pid}-${Date.now()}`);
    const env = { GIT_INDEX_FILE: index };
    const step = async (args, o = {}) => {
      const r = await this.run(top, args, { literal: true, ...o, env });
      return r.code === 0 ? null : { ok: false, error: errText(r, o.fail) };
    };
    try {
      const head = await this.run(top, ['rev-parse', '--verify', '-q', 'HEAD']);
      let e = await step(head.code === 0 ? ['read-tree', 'HEAD'] : ['read-tree', '--empty']);
      if (e) return e;
      let onDisk = paths.filter((p) => fs.existsSync(path.join(top, p)));
      let gone = paths.filter((p) => !onDisk.includes(p));
      let skipped = [];
      if (onDisk.length) {
        const addArgs = ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'];
        let add = await this.run(top, addArgs, { input: onDisk.join('\0'), literal: true, env });
        const ign = add.code !== 0 ? ignoredPaths(add) : null;
        if (ign) {
          // As in commit(): files under a gitignored folder stay out. This index is temporary, so it is
          // simply rebuilt from HEAD before the rest are added again.
          skipped = paths.filter((p) => underAny(p, ign));
          if (skipped.length) {
            paths = paths.filter((p) => !skipped.includes(p));
            onDisk = onDisk.filter((p) => !skipped.includes(p));
            gone = gone.filter((p) => !skipped.includes(p));
            if (!paths.length && !patches.length && !amend) return { ok: false, skipped, error: `Nothing committed: the selected files are ignored by .gitignore (${ign.join(', ')}).` };
            if ((e = await step(head.code === 0 ? ['read-tree', 'HEAD'] : ['read-tree', '--empty']))) return e;
            add = onDisk.length ? await this.run(top, addArgs, { input: onDisk.join('\0'), literal: true, env }) : { code: 0 };
          }
        }
        if (add.code !== 0) return { ok: false, skipped, error: errText(add) };
      }
      if (gone.length && (e = await step(['rm', '--cached', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: gone.join('\0') }))) return e;
      for (const { f, patch, isNew } of patches) {
        if (!isNew && f.status === 'R' && f.oldPath && f.oldPath !== f.path) {
          // The rename again, as `git mv` would: the old path out, its HEAD content in under the new name.
          if ((e = await step(['rm', '--cached', '-q', '--ignore-unmatch', '--', f.oldPath]))) return e;
          const ls = await this.run(top, ['ls-tree', 'HEAD', '--', f.oldPath], { literal: true });
          const m = /^(\d+) blob ([0-9a-f]+)\t/.exec(ls.stdout);
          if (!m) return { ok: false, error: `${f.oldPath} is not in the last commit.` };
          if ((e = await step(['update-index', '--add', '--cacheinfo', m[1], m[2], f.path]))) return e;
        }
        if ((e = await step(['apply', '--cached', '--unidiff-zero', '--whitespace=nowarn', '-'], { input: patch, fail: `Could not stage the selected lines of ${f.path}.` }))) return e;
      }
      const args = ['commit', '-F', msgFile, '--cleanup=whitespace'];
      if (amend) args.push('--amend');
      if ((e = await step(args, { timeout: NET_MS, fail: 'Commit failed.' }))) return { ...e, skipped };
      const all = [...new Set([...paths, ...partial.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]))])];
      await this.run(top, ['reset', '-q', 'HEAD', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: all.join('\0'), literal: true });
      const sha = await this.run(top, ['rev-parse', 'HEAD']);
      return { ok: true, sha: sha.stdout.trim(), skipped };
    } finally {
      fsp.unlink(index).catch(() => {});
      fsp.unlink(`${index}.lock`).catch(() => {});
    }
  }

  // Copies the worktree files a Discard is about to reset into one folder, "<repo> discarded <date time>",
  // and moves that folder to the Recycle Bin, so the edits can be got back from there. Only regular files
  // are copied (a submodule or symlink entry is a pointer, and HEAD has it). Throws when the copy or the
  // move fails; the caller then resets nothing. The temporary parent is always removed.
  async backup(top, rels) {
    const have = rels.filter((p) => { try { return fs.lstatSync(path.join(top, p)).isFile(); } catch { return false; } });
    if (!have.length) return;
    const d = new Date();
    const n2 = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${n2(d.getMonth() + 1)}-${n2(d.getDate())} ${n2(d.getHours())}-${n2(d.getMinutes())}-${n2(d.getSeconds())}`;
    const parent = await fsp.mkdtemp(path.join(os.tmpdir(), 'cdt-discard-'));
    const dir = path.join(parent, `${path.basename(top)} discarded ${stamp}`);
    try {
      for (const p of have) {
        const to = path.join(dir, p);
        await fsp.mkdir(path.dirname(to), { recursive: true });
        await fsp.copyFile(path.join(top, p), to);
      }
      await this.trash(dir);
    } finally {
      await fsp.rm(parent, { recursive: true, force: true }).catch(() => {});
    }
  }

  // Throws away changes. Files in HEAD go back to HEAD, after a copy of each goes to the Recycle Bin
  // (backup above); new files go to the Recycle Bin themselves.
  // files: [{ path, oldPath, status, untracked }].
  discard(repo, list) {
    const files = Array.isArray(list) ? list : [];
    return this.with(repo, async (top) => {
      const head = await this.run(top, ['rev-parse', '--verify', '-q', 'HEAD']);
      const born = head.code === 0;
      const restore = [];
      const fresh = [];
      for (const f of files) {
        const p = this.rel(top, f.path);
        if (!born || f.untracked || f.status === 'A') fresh.push(p);
        else if (f.status === 'R') { fresh.push(p); if (f.oldPath) restore.push(this.rel(top, f.oldPath)); }
        else restore.push(p);
      }
      if (restore.length) {
        try { await this.backup(top, restore); } catch (e) {
          return { ok: false, error: `Could not copy the changes to the Recycle Bin, so nothing was discarded: ${e && e.message ? e.message : e}` };
        }
        const r = await this.run(top, ['restore', '--source=HEAD', '--staged', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: restore.join('\0'), literal: true });
        if (r.code !== 0) return { ok: false, error: errText(r) };
      }
      if (fresh.length) {
        await this.run(top, ['rm', '--cached', '-q', '--ignore-unmatch', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: fresh.join('\0'), literal: true });
        for (const p of fresh) {
          const abs = path.join(top, p);
          if (fs.existsSync(abs)) await this.trash(abs);
        }
      }
      return { ok: true };
    }, true);
  }

  // Adds a line to the repository's .gitignore.
  ignore(repo, pattern) {
    return this.with(repo, async (top) => {
      const line = String(pattern || '').trim();
      if (!line || /[\r\n]/.test(line)) return { ok: false, error: 'Nothing to ignore.' };
      const file = path.join(top, '.gitignore');
      let cur = '';
      try { cur = await fsp.readFile(file, 'utf8'); } catch { /* new file */ }
      if (cur.split(/\r?\n/).includes(line)) return { ok: true };
      const nl = cur.includes('\r\n') ? '\r\n' : '\n';
      await fsp.writeFile(file, `${cur}${cur && !cur.endsWith('\n') ? nl : ''}${line}${nl}`, 'utf8');
      return { ok: true };
    }, true);
  }

  // ── Repository settings (GitHub Desktop's Repository settings dialog and Options → Git)
  // What the dialog shows: the primary remote (origin, else the first) or null; the root .gitignore's text
  // (null when there is none); this repository's own user.name / user.email (null when unset, which is
  // Desktop's "Use my global Git config") and the global ones; .git/description for Publish repository.
  settings(repo) {
    return this.with(repo, async (top) => {
      const get = (scope, key) => this.run(top, ['config', scope, '--get', key]).then((r) => (r.code === 0 ? r.stdout.replace(/\r?\n$/, '') : null));
      const [remotes, ln, le, gn, ge, gd] = await Promise.all([
        this.run(top, ['remote', '-v']), get('--local', 'user.name'), get('--local', 'user.email'),
        get('--global', 'user.name'), get('--global', 'user.email'), this.gitDir(top),
      ]);
      const rm = new Map();
      for (const l of remotes.stdout.split(/\r?\n/)) { const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(l.trim()); if (m) rm.set(m[1], m[2]); }
      const name = rm.has('origin') ? 'origin' : [...rm.keys()][0] || null;
      let ignore;
      try { ignore = await readIgnore(top); } catch (e) { return { ok: false, error: `Could not read the root .gitignore: ${e.message}` }; }
      let description = '';
      try { const d = await fsp.readFile(path.join(gd, 'description'), 'utf8'); if (d !== DEFAULT_DESCRIPTION) description = d.trim(); } catch { /* none */ }
      return {
        ok: true, repo: top, remote: name ? { name, url: rm.get(name), web: webUrl(rm.get(name)) } : null, ignore,
        local: { name: ln, email: le }, global: { name: gn || '', email: ge || '' }, description,
      };
    });
  }

  // Saves the dialog, as Desktop's onSubmit: only what changed is sent. req: { remoteUrl (set-url on the
  // primary remote, or add origin when there is none), ignore (the whole .gitignore; '' deletes it),
  // config: { location: 'global' (drop this repository's user.name / user.email) | 'local', name, email } }.
  // Every part is tried; the failures come back together. → { ok, error?, added? }
  saveSettings(repo, req) {
    const r = req || {};
    return this.with(repo, async (top) => {
      const errors = [];
      let added = false;
      if (r.remoteUrl != null) {
        const url = String(r.remoteUrl).trim();
        if (!url || url.startsWith('-') || /\s/.test(url)) errors.push('Enter a remote URL.');
        else {
          const name = await this.remoteOf(top);
          const x = await this.run(top, name ? ['remote', 'set-url', name, url] : ['remote', 'add', 'origin', url]);
          if (x.code !== 0) errors.push(`Failed setting the remote URL: ${errText(x)}`);
          else added = !name;
        }
      }
      if (r.ignore != null) {
        try { await saveIgnore(top, String(r.ignore), (k) => this.run(top, ['config', '--get', k]).then((x) => (x.code === 0 ? x.stdout.trim() : null))); } catch (e) { errors.push(`Failed saving the .gitignore file: ${e.message}`); }
      }
      const c = r.config;
      if (c && c.location === 'global') {
        for (const k of ['user.name', 'user.email']) {
          const x = await this.run(top, ['config', '--local', '--unset-all', k]);
          if (x.code !== 0 && x.code !== 5) errors.push(errText(x)); // 5: it was not set
        }
      } else if (c && c.location === 'local') {
        const bad = idError(c.name, c.email);
        if (bad) errors.push(bad);
        else {
          for (const [k, v] of [['user.name', c.name], ['user.email', c.email]]) {
            if (v == null) continue;
            const x = await this.run(top, ['config', '--local', k, String(v).trim()]);
            if (x.code !== 0) errors.push(errText(x));
          }
        }
      }
      return errors.length ? { ok: false, error: errors.join('\n'), added } : { ok: true, added };
    }, true);
  }

  // The global user.name / user.email (Options → Git, and the Configure Git prompt before a first commit).
  async globalIdentity() {
    const get = (k) => this.run(os.homedir(), ['config', '--global', '--get', k]).then((r) => (r.code === 0 ? r.stdout.replace(/\r?\n$/, '') : ''));
    const [name, email] = await Promise.all([get('user.name'), get('user.email')]);
    return { ok: true, name, email };
  }

  // Sets the global user.name / user.email, as Desktop's Configure Git: an empty or unchanged value is left alone.
  async setGlobalIdentity(req) {
    const r = req || {};
    const bad = idError(r.name, r.email);
    if (bad) return { ok: false, error: bad };
    const cur = await this.globalIdentity();
    for (const [k, v, old] of [['user.name', r.name, cur.name], ['user.email', r.email, cur.email]]) {
      const val = String(v || '').trim();
      if (!val || val === old) continue;
      const x = await this.run(os.homedir(), ['config', '--global', k, val]);
      if (x.code !== 0) return { ok: false, error: errText(x) };
    }
    return { ok: true, ...(await this.globalIdentity()) };
  }

  // Marks a conflicted file resolved (stages it as it is now).
  markResolved(repo, list) {
    const paths = Array.isArray(list) ? list : [];
    return this.with(repo, async (top) => {
      const ps = paths.map((p) => this.rel(top, p));
      const r = await this.run(top, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: ps.join('\0'), literal: true });
      return r.code === 0 ? { ok: true } : { ok: false, error: errText(r) };
    }, true);
  }

  // Abandons a merge, rebase, cherry-pick or revert in progress.
  abort(repo) {
    return this.with(repo, async (top) => {
      const gd = await this.gitDir(top);
      const cmd = opState(gd);
      if (!cmd) {
        // A squash and merge not committed yet: back to HEAD as git merge --abort would (reset --merge).
        if (!fs.existsSync(path.join(gd, 'SQUASH_MSG'))) return { ok: true };
        const s = await this.run(top, ['reset', '--merge', '-q']);
        if (s.code !== 0) return { ok: false, error: errText(s) };
        await fsp.rm(path.join(gd, 'SQUASH_MSG'), { force: true }).catch(() => {});
        return { ok: true };
      }
      const r = await this.run(top, [cmd, '--abort']);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      await fsp.rm(path.join(gd, SQUASH_DIR), { recursive: true, force: true }).catch(() => {});
      return { ok: true };
    }, true);
  }

  // ── Branches
  // Switches branch. A remote branch with no local one gets a local tracking branch.
  // dirty: true when local changes would be overwritten (the page offers to stash them first).
  // detach: name is a commit, checked out on no branch (GitHub Desktop's Checkout commit).
  checkout(repo, name, opts) {
    const { remote = false, detach = false } = opts || {};
    return this.with(repo, async (top) => {
      const n = String(name || '').trim();
      if (!n || n.startsWith('-')) return { ok: false, error: 'Unknown branch.' };
      if (detach) {
        const full = await this.commitOf(top, n);
        if (!full) return { ok: false, error: 'Unknown commit.' };
        const d = await this.run(top, ['switch', '--detach', full]);
        if (d.code === 0) return { ok: true };
        return { ok: false, error: errText(d), dirty: /would be overwritten|commit your changes or stash/i.test(d.stderr) };
      }
      const r = remote
        ? await this.run(top, ['switch', '--track', `${n}`])
        : await this.run(top, ['switch', n]);
      if (r.code === 0) return { ok: true };
      const error = errText(r);
      if (remote && /already exists/.test(error)) {
        const local = n.slice(n.indexOf('/') + 1);
        const r2 = await this.run(top, ['switch', local]);
        if (r2.code === 0) return { ok: true };
        return { ok: false, error: errText(r2), dirty: /would be overwritten/.test(r2.stderr) };
      }
      return { ok: false, error, dirty: /would be overwritten|commit your changes or stash/i.test(r.stderr) };
    }, true);
  }

  createBranch(repo, name, opts) {
    const { from = null, checkout = true } = opts || {};
    return this.with(repo, async (top) => {
      const c = await this.checkRef(top, name);
      if (!c.ok) return c;
      const start = from ? String(from) : null;
      if (start && (start.startsWith('-') || /\s/.test(start))) return { ok: false, error: 'Unknown start point.' };
      const args = checkout ? ['switch', '-c', c.name] : ['branch', c.name];
      if (start) args.push(start);
      const r = await this.run(top, args);
      return r.code === 0 ? { ok: true, name: c.name } : { ok: false, error: errText(r) };
    }, true);
  }

  renameBranch(repo, from, to) {
    return this.with(repo, async (top) => {
      const c = await this.checkRef(top, to);
      if (!c.ok) return c;
      if (!from || String(from).startsWith('-')) return { ok: false, error: 'Unknown branch.' };
      const r = await this.run(top, ['branch', '-m', String(from), c.name]);
      return r.code === 0 ? { ok: true, name: c.name } : { ok: false, error: errText(r) };
    }, true);
  }

  // unmerged: true when git refused because the branch is not merged (the page asks again to force).
  deleteBranch(repo, name, opts) {
    const { force = false } = opts || {};
    return this.with(repo, async (top) => {
      const n = String(name || '');
      if (!n || n.startsWith('-')) return { ok: false, error: 'Unknown branch.' };
      const r = await this.run(top, ['branch', force ? '-D' : '-d', n]);
      if (r.code === 0) return { ok: true };
      return { ok: false, error: errText(r), unmerged: /not fully merged/.test(r.stderr) };
    }, true);
  }

  // Merges a branch into the current one. conflict: true when it stopped on conflicts.
  merge(repo, name) {
    return this.with(repo, async (top) => {
      const n = String(name || '');
      if (!n || n.startsWith('-')) return { ok: false, error: 'Unknown branch.' };
      const r = await this.run(top, ['merge', '--no-edit', n]);
      if (r.code === 0) return { ok: true, upToDate: /Already up to date/i.test(r.stdout) };
      return { ok: false, error: errText(r), conflict: /CONFLICT/.test(r.stdout) };
    }, true);
  }

  // ── Branch against branch: GitHub Desktop's compare, merge previews, squash and merge, rebase, update
  // from the default branch, pull request preview and checkout
  // The full sha a branch (or HEAD, or a remote branch) points at, or null. Names come from the page.
  async refOf(top, name) {
    const n = String(name || '').trim();
    if (!n || n.startsWith('-') || /\s/.test(n)) return null;
    const r = await this.run(top, ['rev-parse', '--verify', '-q', `${n}^{commit}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  }
  async countOf(top, range) {
    const r = await this.run(top, ['rev-list', '--count', ...range]);
    return r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
  }

  // The repository's default branch, as Desktop finds it: what origin's HEAD points at
  // (refs/remotes/origin/HEAD), else main or master on the remote, else a local main or master.
  // → { ok, name, ref (what to merge: origin/main, or the local branch when the remote has none), remote }
  defaultBranch(repo) {
    return this.with(repo, (top) => this.defaultOf(top));
  }
  async defaultOf(top) {
    const remote = await this.remoteOf(top);
    const has = async (ref) => (await this.run(top, ['rev-parse', '--verify', '-q', `${ref}^{commit}`])).code === 0;
    if (remote) {
      const pre = `refs/remotes/${remote}/`;
      const h = await this.run(top, ['symbolic-ref', '-q', `${pre}HEAD`]);
      const to = h.code === 0 ? h.stdout.trim() : '';
      if (to.startsWith(pre) && await has(to)) return { ok: true, name: to.slice(pre.length), ref: `${remote}/${to.slice(pre.length)}`, remote };
      for (const n of ['main', 'master']) if (await has(`${pre}${n}`)) return { ok: true, name: n, ref: `${remote}/${n}`, remote };
    }
    for (const n of ['main', 'master']) if (await has(`refs/heads/${n}`)) return { ok: true, name: n, ref: n, remote: null };
    return { ok: true, name: null, ref: null, remote };
  }

  // Compare to branch (Desktop's History compare): ahead the commits on the current branch that other
  // lacks, behind the ones other has that it lacks, newest first, limit of each (0: the counts only).
  // → { ok, branch, aheadCount, behindCount, ahead: [commit], behind: [commit] }
  compare(repo, other, opts) {
    const { limit = 250 } = opts || {};
    return this.with(repo, async (top) => {
      const o = await this.refOf(top, other);
      if (!o) return { ok: false, error: `There is no branch named ${other}.` };
      const head = await this.refOf(top, 'HEAD');
      if (!head) return { ok: false, error: 'There are no commits yet.' };
      const c = await this.run(top, ['rev-list', '--left-right', '--count', `${o}...${head}`]);
      const m = c.code === 0 && /^(\d+)\s+(\d+)/.exec(c.stdout.trim());
      if (!m) return { ok: false, error: errText(c) };
      const behindCount = Number(m[1]);
      const aheadCount = Number(m[2]);
      const n = Math.max(0, Math.min(1000, Number(limit) || 0));
      const list = async (range) => (n ? parseLog((await this.run(top, ['log', `--format=${LOG_FORMAT}`, `--max-count=${n}`, range])).stdout) : []);
      const [ahead, behind] = await Promise.all([aheadCount ? list(`${o}..${head}`) : [], behindCount ? list(`${head}..${o}`) : []]);
      return { ok: true, branch: String(other), aheadCount, behindCount, ahead, behind };
    });
  }

  // What merging other into the current branch would do, Desktop's merge preview, from git merge-tree
  // (the working tree and the index are not touched). kind: 'clean' (commits: how many come in),
  // 'upToDate', 'conflicts' (files: the conflicted paths) or 'invalid' (no common history).
  mergePreview(repo, other) {
    return this.with(repo, async (top) => {
      const o = await this.refOf(top, other);
      if (!o) return { ok: false, error: `There is no branch named ${other}.` };
      const head = await this.refOf(top, 'HEAD');
      if (!head) return { ok: false, error: 'There are no commits yet.' };
      const none = { commits: 0, conflicts: 0, files: [] };
      if ((await this.run(top, ['merge-base', head, o])).code !== 0) return { ok: true, kind: 'invalid', ...none };
      const commits = await this.countOf(top, [`${head}..${o}`]);
      if (!commits) return { ok: true, kind: 'upToDate', ...none };
      const mt = await this.run(top, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, o]);
      if (mt.code === 0) return { ok: true, kind: 'clean', ...none, commits };
      if (mt.code === 1) {
        const recs = mt.stdout.split('\0');
        const end = recs.indexOf('', 1);
        const files = [...new Set(recs.slice(1, end < 0 ? recs.length : end).filter(Boolean))];
        return { ok: true, kind: 'conflicts', commits, conflicts: files.length, files };
      }
      // An older git without merge-tree --write-tree: Desktop also falls back to clean.
      return { ok: true, kind: 'clean', ...none, commits, unknown: true };
    });
  }

  // Squash and merge into current branch (Desktop's): git merge --squash, the changes staged for one
  // commit whose message (git's SQUASH_MSG) the page puts in the commit box. Refused on a dirty tree, as
  // the commit box would take those changes along. → { ok, upToDate, message } | { conflict } | { dirty }
  squashMerge(repo, name) {
    return this.with(repo, async (top) => {
      const n = String(name || '').trim();
      if (!n || n.startsWith('-')) return { ok: false, error: 'Unknown branch.' };
      const rd = await this.ready(top, 'squash and merge');
      if (rd.error) return rd.error;
      if (rd.s.detached || !rd.s.branch) return { ok: false, error: 'Check out a branch before merging.' };
      if (!(await this.refOf(top, n))) return { ok: false, error: `There is no branch named ${n}.` };
      const r = await this.run(top, ['merge', '--squash', n], { env: { LC_ALL: 'C', LANGUAGE: 'C' } });
      const msgFile = path.join(rd.gd, 'SQUASH_MSG');
      let message = '';
      try { message = fs.readFileSync(msgFile, 'utf8').replace(/^#.*$/gm, '').trim(); } catch { /* none */ }
      if (r.code === 0) {
        if ((await this.run(top, ['diff', '--cached', '--quiet'])).code === 0) {
          await fsp.rm(msgFile, { force: true }).catch(() => {});
          return { ok: true, upToDate: true };
        }
        return { ok: true, message };
      }
      return { ok: false, error: errText(r), conflict: /CONFLICT/.test(r.stdout), message };
    }, true);
  }

  // Rebase current branch (Desktop's): the current branch's own commits replayed on top of base. Refused
  // on a dirty tree, onto itself, or when there is nothing new on base; rewriting commits already on the
  // remote needs force: true (the page warns first, then a force push follows). Conflicts leave it in
  // progress for continueOp / abort. → { ok, sha, undo (HEAD before), branch, base, count, rewrotePushed }
  // | { pushed } | { conflict } | { dirty } | { upToDate }
  rebase(repo, opts) {
    const req = opts || {};
    return this.with(repo, async (top) => {
      const base = String(req.base || '').trim();
      if (!base || base.startsWith('-')) return { ok: false, error: 'Choose a branch.' };
      const rd = await this.ready(top, 'rebase', 'defer');
      if (rd.error) return rd.error;
      const branch = rd.s.branch;
      if (rd.s.detached || !branch) return { ok: false, error: 'Check out a branch before rebasing.' };
      if (base === branch) return { ok: false, error: 'You are not able to rebase this branch onto itself.' };
      const o = await this.refOf(top, base);
      if (!o) return { ok: false, error: 'Unable to start rebase. Check you have chosen a valid branch.' };
      if ((await this.run(top, ['merge-base', 'HEAD', o])).code !== 0) return { ok: false, error: 'Unable to start rebase. Check you have chosen a valid branch.' };
      const behind = await this.countOf(top, [`HEAD..${o}`]);
      if (!behind) return { ok: false, upToDate: true, error: `${branch} is already up to date with ${base}.` };
      const ahead = await this.countOf(top, [`${o}..HEAD`]);
      const up = await this.run(top, ['rev-parse', '--verify', '-q', '@{u}']);
      const unpushed = await this.countOf(top, [`${o}..HEAD`, '--not', ...(up.code === 0 ? ['@{u}'] : ['--remotes'])]);
      const pushed = ahead - unpushed;
      if (pushed > 0 && !req.force) return { ok: false, pushed: true, error: `Some of ${branch}'s commits are already on the remote. Rebasing rewrites them: pushing afterwards needs a force push.` };
      if (rd.dirtyError) return rd.dirtyError;
      await fsp.rm(path.join(rd.gd, SQUASH_DIR), { recursive: true, force: true }).catch(() => {});
      const r = await this.run(top, ['rebase', o], { env: { GIT_EDITOR: ':', LC_ALL: 'C', LANGUAGE: 'C' }, timeout: NET_MS });
      const done = { undo: rd.s.oid, branch, base, count: ahead, rewrotePushed: pushed > 0, upstreamSha: up.code === 0 ? up.stdout.trim() : null };
      if (r.code === 0 && !opState(rd.gd)) {
        const h = await this.run(top, ['rev-parse', 'HEAD']);
        return { ok: true, sha: h.stdout.trim(), ...done };
      }
      if (opState(rd.gd) === 'rebase') return { ok: false, conflict: true, error: errText(r), ...done };
      return { ok: false, error: errText(r) };
    }, true);
  }

  // Preview pull request (Desktop's): what a pull request from the current branch into base would show,
  // GitHub's three-dot compare: the changes from their merge base to HEAD.
  // → { ok, base, head, mergeBase, commits, files, added, removed } | { ok, unrelated: true }
  prPreview(repo, base) {
    return this.with(repo, async (top) => {
      const o = await this.refOf(top, base);
      if (!o) return { ok: false, error: `There is no branch named ${base}.` };
      const head = await this.refOf(top, 'HEAD');
      if (!head) return { ok: false, error: 'There are no commits yet.' };
      const mb = await this.run(top, ['merge-base', head, o]);
      if (mb.code !== 0) return { ok: true, base: String(base), head, mergeBase: null, unrelated: true, commits: 0, files: [], added: 0, removed: 0 };
      const mergeBase = mb.stdout.trim();
      const [commits, ns, num] = await Promise.all([
        this.countOf(top, [`${mergeBase}..${head}`]),
        this.run(top, ['diff', '--name-status', '-z', '-M', mergeBase, head]),
        this.run(top, ['diff', '--numstat', '-M', mergeBase, head]),
      ]);
      if (ns.code !== 0) return { ok: false, error: errText(ns) };
      const { added, removed } = sumNumstat(num.stdout);
      return { ok: true, base: String(base), head, mergeBase, commits, files: parseNameStatus(ns.stdout), added, removed };
    });
  }

  // Checks out a pull request's branch (Desktop's checkoutPullRequest; prFetchSpec says what is fetched).
  // A branch that is already here is switched to; pr/<n> is fast-forwarded to the fork's latest commits
  // when it can be. dirty: true when local changes are in the way (the page offers to stash them).
  // pr: { number, headRef, fork }. → { ok, branch }
  checkoutPR(repo, pr) {
    return this.with(repo, async (top) => {
      const remote = await this.remoteOf(top);
      if (!remote) return { ok: false, error: 'This repository has no remote.' };
      const spec = prFetchSpec(pr || {}, remote);
      if (spec.error) return { ok: false, error: spec.error };
      const f = await this.run(top, ['fetch', remote, spec.refspec], { timeout: NET_MS, key: top.toLowerCase() });
      if (f.code !== 0) return { ok: false, error: errText(f) };
      const fetched = spec.track ? null : (await this.run(top, ['rev-parse', '--verify', '-q', 'FETCH_HEAD^{commit}'])).stdout.trim();
      const local = (await this.run(top, ['rev-parse', '--verify', '-q', `refs/heads/${spec.branch}`])).code === 0;
      const r = local ? await this.run(top, ['switch', spec.branch])
        : spec.track ? await this.run(top, ['switch', '-c', spec.branch, '--track', spec.start])
          : await this.run(top, ['switch', '-c', spec.branch, fetched]);
      if (r.code !== 0) return { ok: false, error: errText(r), dirty: /would be overwritten|commit your changes or stash/i.test(r.stderr) };
      if (local && fetched) await this.run(top, ['merge', '--ff-only', '-q', fetched]);
      return { ok: true, branch: spec.branch };
    }, true);
  }

  // ── Remote
  async remoteOf(top) {
    const r = await this.run(top, ['remote']);
    const list = r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    return list.includes('origin') ? 'origin' : list[0] || null;
  }

  fetch(repo, { onProgress } = {}) {
    return this.with(repo, async (top) => {
      if (!(await this.remoteOf(top))) return { ok: false, error: 'This repository has no remote.' };
      const r = await this.run(top, ['fetch', '--all', '--prune', '--progress'], { timeout: NET_MS, onProgress, key: top.toLowerCase() });
      return r.code === 0 ? { ok: true } : { ok: false, error: errText(r) };
    }, true);
  }

  // Fetches every repository in paths, four at a time, for "Fetch origin" fetching all known repositories.
  // exclude: the repository the page fetches itself. Folders that are gone, are not repositories or have
  // no remote are skipped. → { ok, fetched: [repo], failed: [{ repo, error }], canceled }
  async fetchMany(paths, opts) {
    const { exclude } = opts || {};
    const run = { canceled: false, keys: new Set() };
    this.many = this.many || new Set();
    this.many.add(run);
    try {
      const skip = exclude ? await this.top(exclude) : null;
      const tops = new Map();
      for (const t of await Promise.all((Array.isArray(paths) ? paths : []).filter(Boolean).map((p) => this.top(p)))) {
        if (t.ok && !(skip && skip.ok && skip.repo.toLowerCase() === t.repo.toLowerCase())) tops.set(t.repo.toLowerCase(), t.repo);
      }
      const todo = [];
      for (const repo of tops.values()) if (await this.remoteOf(repo)) todo.push(repo);
      const fetched = [];
      const failed = [];
      const worker = async () => {
        while (todo.length && !run.canceled) {
          const repo = todo.shift();
          run.keys.add(repo.toLowerCase());
          const r = await this.fetch(repo);
          run.keys.delete(repo.toLowerCase());
          if (r.ok) fetched.push(repo);
          else if (r.error !== 'Canceled.') failed.push({ repo, error: r.error });
        }
      };
      await Promise.all([1, 2, 3, 4].map(worker));
      return { ok: true, fetched, failed, canceled: run.canceled };
    } catch (e) { return { ok: false, error: e.message }; } finally { this.many.delete(run); }
  }

  // Fast-forwards every repository in paths to its upstream, four at a time, for "Pull all repositories".
  // Never merges or rebases: a repository that is dirty, detached, mid-merge, has no upstream, is up to
  // date or has diverged is skipped with the reason.
  // → { ok, pulled: [{ repo, commits }], skipped: [{ repo, reason }], failed: [{ repo, error }], canceled }
  async pullMany(paths, opts) {
    const { exclude } = opts || {};
    const run = { canceled: false, keys: new Set() };
    this.many = this.many || new Set();
    this.many.add(run);
    const pulled = [];
    const skipped = [];
    const failed = [];
    const first = (r) => errText(r).split('\n')[0];
    try {
      const skip = exclude ? await this.top(exclude) : null;
      const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
      const todo = [];
      const list = (Array.isArray(paths) ? paths : []).filter(Boolean);
      const tops = await Promise.all(list.map((p) => this.top(p)));
      tops.forEach((t, i) => {
        if (!t.ok) {
          if (t.notRepo || /does not exist|not a folder/.test(t.error)) { if (!skipped.some((s) => same(s.repo, String(list[i])))) skipped.push({ repo: String(list[i]), reason: 'not a repository' }); }
          else failed.push({ repo: String(list[i]), error: t.error });
        } else if (!(skip && skip.ok && same(skip.repo, t.repo)) && !todo.some((r) => same(r, t.repo))) todo.push(t.repo);
      });
      const one = async (repo) => {
        const st = await this.run(repo, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=no']);
        if (st.code !== 0) return { error: first(st) };
        const s = parseStatusV2(st.stdout);
        if (s.detached) return { reason: 'detached HEAD' };
        const state = opState(await this.gitDir(repo));
        if (state) return { reason: `${state} in progress` };
        if (!s.upstream) return { reason: 'no upstream' };
        if (s.files.length) return { reason: 'uncommitted changes' };
        run.keys.add(repo.toLowerCase());
        const f = await this.run(repo, ['fetch', '--all', '--prune', '--quiet'], { timeout: NET_MS, key: repo.toLowerCase() });
        run.keys.delete(repo.toLowerCase());
        if (f.canceled || run.canceled) return { canceled: true };
        if (f.code !== 0) return { error: first(f) };
        const ab = await this.run(repo, ['rev-list', '--left-right', '--count', '@{upstream}...HEAD']);
        const m = ab.code === 0 && /^(\d+)\s+(\d+)/.exec(ab.stdout.trim());
        if (!m) return { error: ab.code === 0 ? 'Could not count commits behind the upstream.' : first(ab) };
        const behind = Number(m[1]);
        const ahead = Number(m[2]);
        if (!behind) return { reason: 'up to date' };
        if (ahead) return { reason: 'diverged' };
        const mg = await this.run(repo, ['merge', '--ff-only', '--quiet', '@{u}']);
        if (mg.code !== 0) return { error: first(mg) };
        return { commits: behind };
      };
      const worker = async () => {
        while (todo.length && !run.canceled) {
          const repo = todo.shift();
          let r;
          try { r = await this.queue(repo, () => one(repo)); } catch (e) { r = { error: e.message }; }
          if (r.canceled) continue;
          if (r.error) failed.push({ repo, error: r.error });
          else if (r.reason) skipped.push({ repo, reason: r.reason });
          else pulled.push({ repo, commits: r.commits });
        }
      };
      await Promise.all([1, 2, 3, 4].map(worker));
      return { ok: true, pulled, skipped, failed, canceled: run.canceled };
    } catch (e) { return { ok: false, error: e.message }; } finally { this.many.delete(run); }
  }

  // Stops every fetchMany and pullMany: the running fetches are killed and the queued ones never start.
  cancelMany() {
    for (const run of this.many || []) {
      run.canceled = true;
      for (const k of run.keys) { const c = this.running.get(k); if (c) { c._canceled = true; c.kill(); } }
    }
    return { ok: true };
  }

  // Pull merges unless the user's own git config says rebase (GitHub Desktop's default too).
  pull(repo, { onProgress } = {}) {
    return this.with(repo, async (top) => {
      const cfg = await this.run(top, ['config', '--get', 'pull.rebase']);
      const args = ['pull', '--progress'];
      if (!cfg.stdout.trim()) args.push('--no-rebase');
      // English output, so the CONFLICT check holds whatever language git is installed in.
      const r = await this.run(top, args, { env: { LC_ALL: 'C', LANGUAGE: 'C' }, timeout: NET_MS, onProgress, key: top.toLowerCase() });
      if (r.code === 0) return { ok: true };
      return { ok: false, error: errText(r), conflict: /CONFLICT/.test(r.stdout) || !!opState(await this.gitDir(top)) };
    }, true);
  }

  // Push; a branch with no upstream is published (push -u <remote> <branch>).
  // tags: tag names to push along (GitHub Desktop's tagsToPush: the tags made here and not pushed yet).
  // force: --force-with-lease, after a squash / reorder / amend rewrote commits already on the remote.
  // force: a force push, only ever with an explicit lease — lease is the sha the upstream branch had when
  // the history was rewritten here, so the push fails if anyone pushed since (a bare --force-with-lease
  // would compare with the remote-tracking ref, which every Fetch moves to whatever is there now).
  push(repo, { onProgress, tags, force, lease } = {}) {
    return this.with(repo, async (top) => {
      const st = parseStatusV2((await this.run(top, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=no'])).stdout);
      if (st.detached || !st.branch) return { ok: false, error: 'Check out a branch before pushing.' };
      if (!st.oid) return { ok: false, error: 'Make a commit before pushing.' };
      const tagList = [];
      for (const t of Array.isArray(tags) ? tags : []) {
        const ok = await this.run(top, ['check-ref-format', `refs/tags/${String(t)}`]);
        if (ok.code === 0 && !String(t).startsWith('-')) tagList.push(String(t));
      }
      const args = ['push', '--progress'];
      if (!st.upstream) {
        const remote = await this.remoteOf(top);
        if (!remote) return { ok: false, error: 'This repository has no remote. Add one with: git remote add origin <url>' };
        args.push('--set-upstream', remote, st.branch, ...tagList.map((t) => `refs/tags/${t}`));
      } else {
        if (force && !/^[0-9a-f]{40}$/i.test(String(lease || ''))) return { ok: false, error: 'A force push needs the commit the remote branch was at. Fetch, then try again.' };
        const [rm, mg] = force || tagList.length ? await Promise.all([
          this.run(top, ['config', '--get', `branch.${st.branch}.remote`]),
          this.run(top, ['config', '--get', `branch.${st.branch}.merge`]),
        ]) : [];
        const merge = (mg && mg.stdout.trim()) || `refs/heads/${st.branch}`;
        if (force) args.push(`--force-with-lease=${merge}:${String(lease).toLowerCase()}`);
        if (tagList.length) {
          // Naming tags means naming the branch too: its remote and the branch it merges with there.
          const remote = rm.stdout.trim() || (await this.remoteOf(top));
          args.push('--', remote, `refs/heads/${st.branch}:${merge}`, ...tagList.map((t) => `refs/tags/${t}`));
        }
      }
      const r = await this.run(top, args, { timeout: NET_MS, onProgress, key: top.toLowerCase() });
      if (r.code === 0) return { ok: true, published: !st.upstream, tags: tagList };
      const error = errText(r);
      return { ok: false, error, rejected: /rejected|fetch first|non-fast-forward/i.test(error) };
    }, true);
  }

  // The git half of Publish repository (GitHub Desktop's _publishRepository), once the repository exists on
  // GitHub: adds origin, pushes the default branch first when another branch is checked out, then the
  // current branch with its upstream, and sets origin/HEAD from the remote (remote set-head -a). An unborn
  // or detached HEAD is not pushed. → { ok, pushed: [branch], error? }
  async publishTo(repo, url, { onProgress } = {}) {
    const u = String(url || '').trim();
    if (!u || u.startsWith('-') || /\s/.test(u)) return { ok: false, error: 'GitHub gave no clone URL.' };
    const prep = await this.with(repo, async (top) => {
      if (await this.remoteOf(top)) return { ok: false, error: 'This repository already has a remote.' };
      const add = await this.run(top, ['remote', 'add', 'origin', u]);
      if (add.code !== 0) return { ok: false, error: errText(add) };
      const st = parseStatusV2((await this.run(top, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=no'])).stdout);
      const valid = !!(st.oid && st.branch && !st.detached);
      const init = await this.run(top, ['config', '--global', '--get', 'init.defaultBranch']); // Desktop reads the global one only
      const def = init.stdout.trim() || 'main';
      const other = valid && def !== st.branch && (await this.run(top, ['rev-parse', '--verify', '-q', `refs/heads/${def}`])).code === 0;
      return { ok: true, top, branch: valid ? st.branch : null, def: other ? def : null };
    }, true);
    if (!prep.ok) return prep;
    const pushed = [];
    if (prep.def) {
      const d = await this.queue(prep.top, () => this.run(prep.top, ['push', '--progress', '--set-upstream', 'origin', `refs/heads/${prep.def}:refs/heads/${prep.def}`], { timeout: NET_MS, onProgress, key: prep.top.toLowerCase() }));
      if (d.code !== 0) return { ok: false, error: errText(d), pushed };
      pushed.push(prep.def);
    }
    if (prep.branch) {
      const p = await this.push(prep.top, { onProgress });
      if (!p.ok) return { ok: false, error: p.error, pushed };
      pushed.push(prep.branch);
    }
    if (pushed.length) await this.queue(prep.top, () => this.run(prep.top, ['remote', 'set-head', 'origin', '-a'], { timeout: NET_MS }));
    return { ok: true, pushed };
  }

  // Stops the fetch / pull / push / clone running for that repository.
  cancel(repo) {
    const c = this.running.get(String(repo || '').toLowerCase()) || this.running.get(path.resolve(String(repo || '')).toLowerCase());
    if (!c) return { ok: false, error: 'Nothing is running.' };
    c._canceled = true;
    c.kill();
    return { ok: true };
  }

  // Clones into parent\name (name defaults to the repository's name in the URL).
  async clone(url, parent, name, { onProgress } = {}) {
    try {
      const u = String(url || '').trim();
      if (!u || u.startsWith('-') || /\s/.test(u)) return { ok: false, error: 'Enter a repository URL.' };
      let dir;
      try { dir = fs.realpathSync.native(path.resolve(String(parent || ''))); } catch { return { ok: false, error: 'Choose a folder to clone into.' }; }
      const guess = u.replace(/[\\/]+$/, '').replace(/\.git$/, '').split(/[\\/:]/).pop();
      const n = String(name || guess || '').trim();
      if (!n || /[\\/:*?"<>|]/.test(n) || n === '.' || n === '..') return { ok: false, error: 'Enter a folder name.' };
      const dest = path.join(dir, n);
      if (fs.existsSync(dest) && fs.readdirSync(dest).length) return { ok: false, error: `${dest} already exists and is not empty.` };
      const r = await this.run(dir, ['clone', '--progress', '--', u, dest], { timeout: NET_MS, onProgress, key: dest.toLowerCase() });
      return r.code === 0 ? { ok: true, repo: dest } : { ok: false, error: errText(r) };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // git init in a folder that is not already a repository's top level.
  async init(dir) {
    try {
      let d;
      try { d = fs.realpathSync.native(path.resolve(String(dir || ''))); } catch { return { ok: false, error: 'That folder does not exist.' }; }
      const t = await this.top(d);
      if (t.ok && t.repo.toLowerCase() === d.toLowerCase()) return { ok: true, repo: t.repo, existed: true };
      const r = await this.run(d, ['init']);
      return r.code === 0 ? { ok: true, repo: d } : { ok: false, error: errText(r) };
    } catch (e) { return { ok: false, error: e.message }; }
  }

  // ── Stash
  // → { ok, sha }: sha names the new stash (none: there was nothing to stash, so no sha). Pop and drop
  // take that sha, never a stash@{N}, which shifts whenever another stash is pushed on top.
  stash(repo, message) {
    return this.with(repo, async (top) => {
      const args = ['stash', 'push', '--include-untracked'];
      if (message) args.push('-m', String(message).slice(0, 200));
      const before = (await this.run(top, ['rev-parse', '--verify', '-q', 'refs/stash'])).stdout.trim();
      const r = await this.run(top, args);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const after = (await this.run(top, ['rev-parse', '--verify', '-q', 'refs/stash'])).stdout.trim();
      if (!after || after === before) return { ok: true, none: true };
      return { ok: true, none: false, sha: after };
    }, true);
  }

  // The stash@{N} that sha is now (git's pop and drop refuse a bare sha: "not a stash reference"), or
  // null when no stash has that sha any more. Run inside the repository lock.
  async stashIndex(top, sha) {
    if (!/^[0-9a-f]{40}$/i.test(String(sha || ''))) return null;
    const r = await this.run(top, ['stash', 'list', '--format=%H']);
    if (r.code !== 0) return null;
    const i = r.stdout.split(/\s+/).filter(Boolean).findIndex((h) => h.toLowerCase() === String(sha).toLowerCase());
    return i < 0 ? null : `stash@{${i}}`;
  }

  stashPop(repo, sha) {
    return this.with(repo, async (top) => {
      const ref = await this.stashIndex(top, sha);
      if (!ref) return { ok: false, error: 'That stash no longer exists.' };
      const r = await this.run(top, ['stash', 'pop', ref]);
      if (r.code === 0) return { ok: true };
      return { ok: false, error: errText(r), conflict: /CONFLICT/.test(r.stdout) };
    }, true);
  }

  stashDrop(repo, sha) {
    return this.with(repo, async (top) => {
      const ref = await this.stashIndex(top, sha);
      if (!ref) return { ok: false, error: 'That stash no longer exists.' };
      const r = await this.run(top, ['stash', 'drop', ref]);
      return r.code === 0 ? { ok: true } : { ok: false, error: errText(r) };
    }, true);
  }

  // ── History actions
  // Undo the last commit: its changes stay in the working tree and the message comes back for editing.
  // Refused once the commit is on a remote.
  undoLastCommit(repo) {
    return this.with(repo, async (top) => {
      const head = await this.run(top, ['rev-parse', '--verify', '-q', 'HEAD']);
      if (head.code !== 0) return { ok: false, error: 'There is no commit to undo.' };
      const on = await this.run(top, ['branch', '-r', '--contains', 'HEAD']);
      if (on.stdout.trim()) return { ok: false, error: 'That commit is already pushed. Revert it instead.' };
      const gd = await this.gitDir(top);
      if (fs.existsSync(path.join(gd, 'MERGE_HEAD'))) return { ok: false, error: 'Finish or abort the merge first.' };
      const msg = await this.run(top, ['log', '-1', '--format=%B', 'HEAD']);
      const par = await this.run(top, ['rev-list', '--parents', '-n', '1', 'HEAD']);
      const hasParent = par.stdout.trim().split(/\s+/).length > 1;
      const r = hasParent ? await this.run(top, ['reset', '--soft', 'HEAD~1']) : await this.run(top, ['update-ref', '-d', 'HEAD']);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      const text = msg.stdout.replace(/\s+$/, '');
      const nl = text.indexOf('\n');
      return { ok: true, summary: nl < 0 ? text : text.slice(0, nl), description: nl < 0 ? '' : text.slice(nl + 1).replace(/^\s*\n/, '') };
    }, true);
  }

  revert(repo, sha) {
    return this.with(repo, async (top) => {
      if (!/^[0-9a-f]{4,64}$/i.test(String(sha))) return { ok: false, error: 'Unknown commit.' };
      const par = await this.run(top, ['rev-list', '--parents', '-n', '1', sha]);
      const args = ['revert', '--no-edit'];
      if (par.stdout.trim().split(/\s+/).length > 2) args.push('-m', '1');
      args.push(sha);
      const r = await this.run(top, args);
      if (r.code === 0) return { ok: true };
      return { ok: false, error: errText(r), conflict: /CONFLICT/.test(r.stdout) };
    }, true);
  }

  // Reset to commit, GitHub Desktop's mixed reset: the branch moves to sha and everything after it stays
  // in the working tree as uncommitted changes.
  resetTo(repo, sha) {
    return this.with(repo, async (top) => {
      const s = await this.ready(top, 'reset', true);
      if (s.error) return s.error;
      const full = await this.commitOf(top, sha);
      if (!full) return { ok: false, error: 'Unknown commit.' };
      const up = await this.run(top, ['rev-parse', '--verify', '-q', '@{u}']);
      const r = await this.run(top, ['reset', '-q', full]);
      return r.code === 0 ? { ok: true, sha: full, upstreamSha: up.code === 0 ? up.stdout.trim() : null } : { ok: false, error: errText(r) };
    }, true);
  }

  // A tag on a commit, annotated with an empty message as GitHub Desktop makes them (so a push can
  // carry it along). → { ok, name }
  createTag(repo, name, sha) {
    return this.with(repo, async (top) => {
      const n = String(name || '').trim();
      if (!n) return { ok: false, error: 'Enter a tag name.' };
      const c = await this.run(top, ['check-ref-format', `refs/tags/${n}`]);
      if (c.code !== 0 || n.startsWith('-')) return { ok: false, error: `"${n}" is not a valid tag name.` };
      const full = await this.commitOf(top, sha);
      if (!full) return { ok: false, error: 'Unknown commit.' };
      const ex = await this.run(top, ['rev-parse', '--verify', '-q', `refs/tags/${n}`]);
      if (ex.code === 0) return { ok: false, error: `A tag named ${n} already exists.` };
      const r = await this.run(top, ['tag', '-a', '-m', '', n, full]);
      return r.code === 0 ? { ok: true, name: n } : { ok: false, error: errText(r) };
    }, true);
  }

  // Deletes a tag on this computer (a copy already pushed stays on the remote).
  deleteTag(repo, name) {
    return this.with(repo, async (top) => {
      const n = String(name || '').trim();
      if (!n || n.startsWith('-')) return { ok: false, error: 'Unknown tag.' };
      const r = await this.run(top, ['tag', '-d', n]);
      return r.code === 0 ? { ok: true } : { ok: false, error: errText(r) };
    }, true);
  }

  // ── History rewrites: GitHub Desktop's cherry-pick, squash and reorder
  // The full sha of a commit the page names, or null.
  async commitOf(top, sha) {
    const s = String(sha || '');
    if (!/^[0-9a-f]{4,64}$/i.test(s)) return null;
    const r = await this.run(top, ['rev-parse', '--verify', '-q', `${s}^{commit}`]);
    return r.code === 0 ? r.stdout.trim() : null;
  }

  // What every history operation checks first, as Desktop does: a commit to work on, nothing in progress,
  // and (unless allowDirty) a clean working tree, refused with Desktop's "Unable to <op> when changes are
  // present on your branch." and dirty: true, so the page can offer to stash the changes and go on.
  // → { s (parseStatusV2), gd } or { error: answer }
  // allowDirty 'defer': changes in the working tree do not fail here but come back as dirtyError, for the
  // caller to return after its own checks. A rewrite asks about pushed commits first, so the offer to
  // stash comes last and nothing is stashed before every question has been answered.
  async ready(top, op, allowDirty) {
    const st = await this.run(top, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']);
    if (st.code !== 0) return { error: { ok: false, error: errText(st) } };
    const s = parseStatusV2(st.stdout);
    const gd = await this.gitDir(top);
    const state = opState(gd);
    if (state) return { error: { ok: false, error: `Finish or abort the ${state} in progress first.` } };
    if (!s.oid) return { error: { ok: false, error: 'There are no commits yet.' } };
    const dirty = s.files.length ? { ok: false, dirty: true, files: s.files.slice(0, 50).map((f) => f.path), error: `Unable to ${op} when changes are present on your branch.` } : null;
    if (dirty && !allowDirty) return { error: dirty };
    return { s, gd, dirtyError: allowDirty === 'defer' ? dirty : null };
  }

  // The commits a rewrite of shas replays: from the oldest of them (Desktop's lastRetainedCommitRef is
  // its parent; null for the first commit, rebased with --root) to HEAD, oldest first. pushed: the ones
  // already on the upstream (or on any remote when there is none), which only a force push replaces.
  async rewriteRange(top, shas) {
    const full = [];
    for (const x of shas) {
      const f = await this.commitOf(top, x);
      if (!f) return { error: { ok: false, error: 'Unknown commit.' } };
      const anc = await this.run(top, ['merge-base', '--is-ancestor', f, 'HEAD']);
      if (anc.code !== 0) return { error: { ok: false, error: `${f.slice(0, 7)} is not on the current branch.` } };
      if (!full.includes(f)) full.push(f);
    }
    let oldest = null;
    let most = -1;
    for (const f of full) {
      const n = Number((await this.run(top, ['rev-list', '--count', `${f}..HEAD`])).stdout.trim()) || 0;
      if (n > most) { most = n; oldest = f; }
    }
    const par = await this.run(top, ['rev-list', '--parents', '-n', '1', oldest]);
    const parents = par.stdout.trim().split(/\s+/).slice(1);
    if (parents.length > 1) return { error: { ok: false, error: 'Merge commits cannot be squashed or reordered.' } };
    const base = parents[0] || null;
    const spec = base ? `${base}..HEAD` : 'HEAD';
    const lg = await this.run(top, ['log', '--reverse', '--topo-order', `--format=%H${US}%P${US}%s${RS}`, spec]);
    if (lg.code !== 0) return { error: { ok: false, error: errText(lg) } };
    const commits = lg.stdout.split(RS).map((x) => x.replace(/^\s+/, '').split(US)).filter((f) => f.length >= 3)
      .map(([sha, p, summary]) => ({ sha, parents: p ? p.split(' ') : [], summary }));
    if (commits.some((c) => c.parents.length > 1)) return { error: { ok: false, error: 'The commits since then include a merge commit: squash and reorder only work on a straight line of commits.' } };
    const up = await this.run(top, ['rev-parse', '--verify', '-q', '@{u}']);
    const un = await this.run(top, ['rev-list', spec, '--not', ...(up.code === 0 ? ['@{u}'] : ['--remotes'])]);
    const unpushed = new Set(un.stdout.split(/\s+/).filter(Boolean));
    const pushed = commits.filter((c) => !unpushed.has(c.sha)).map((c) => c.sha);
    return { base, commits, pushed, full, upstream: up.code === 0 ? up.stdout.trim() : null };
  }

  // Runs a rebase with a todo list written beforehand, GitHub Desktop's rebaseInteractive: the sequence
  // editor copies the list over git's own, so nothing opens. message: the squash's message, put in by an
  // editor script only where git asks for a squash's combined message (a conflicted pick resumed later
  // keeps its own). The files stay under the git folder until the rebase ends, for continueOp.
  // → { ok, sha } | { ok: false, conflict, error }
  async rebaseWith(top, gd, base, todo, message) {
    const dir = path.join(gd, SQUASH_DIR);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    await fsp.mkdir(dir, { recursive: true });
    const todoFile = path.join(dir, 'todo');
    await fsp.writeFile(todoFile, todo, 'utf8');
    if (message != null) {
      await fsp.writeFile(path.join(dir, 'message'), message, 'utf8');
      await fsp.writeFile(path.join(dir, 'editor.sh'),
        `#!/bin/sh\nif grep -q '^# This is a combination of' "$1"; then cat ${shPath(path.join(dir, 'message'))} > "$1"; fi\nexit 0\n`, 'utf8');
    }
    const env = { GIT_SEQUENCE_EDITOR: `cat ${shPath(todoFile)} >`, GIT_EDITOR: this.rewriteEditor(gd), LC_ALL: 'C', LANGUAGE: 'C' };
    const r = await this.run(top, ['rebase', '-i', base || '--root'], { env, timeout: NET_MS });
    if (r.code === 0) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      const h = await this.run(top, ['rev-parse', 'HEAD']);
      return { ok: true, sha: h.stdout.trim() };
    }
    if (opState(gd) === 'rebase') return { ok: false, conflict: true, error: errText(r) };
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    return { ok: false, error: errText(r) };
  }
  // The editor a rewrite runs git with: the squash's message script while one is pending, else none (:).
  rewriteEditor(gd) {
    const sh = path.join(gd, SQUASH_DIR, 'editor.sh');
    return fs.existsSync(sh) ? `sh ${shPath(sh)}` : ':';
  }

  // Squash: toSquash (shas) folded into onto, with one new message (summary, description, coAuthors as in
  // commit()). Refused on a dirty tree; commits already pushed need force: true (the page warns first,
  // as Desktop does). → { ok, sha, undo (HEAD before), branch, count } | { pushed } | { conflict } | { dirty }
  squash(repo, opts) {
    const req = opts || {};
    return this.with(repo, async (top) => {
      const summary = String(req.summary || '').trim();
      if (!summary) return { ok: false, error: 'Enter a summary.' };
      const co = [];
      for (const c of Array.isArray(req.coAuthors) ? req.coAuthors : []) {
        const a = typeof c === 'string' ? parseCoAuthor(c) : c && c.name && c.email ? parseCoAuthor(`${c.name} <${c.email}>`) : null;
        if (!a) return { ok: false, error: `"${typeof c === 'string' ? c : JSON.stringify(c)}" is not a co-author. Write Name <email> or @username.` };
        co.push(a);
      }
      const desc = String(req.description || '').replace(/\s+$/, '');
      const message = withCoAuthors(desc ? `${summary}\n\n${desc}` : summary, co);
      const rd = await this.ready(top, 'squash', 'defer');
      if (rd.error) return rd.error;
      if (rd.s.detached || !rd.s.branch) return { ok: false, error: 'Check out a branch before squashing.' };
      const list = Array.isArray(req.shas) ? req.shas : [];
      const onto = await this.commitOf(top, req.onto);
      if (!onto) return { ok: false, error: 'Unknown commit.' };
      const rng = await this.rewriteRange(top, [...list, onto]);
      if (rng.error) return rng.error;
      const toSquash = rng.full.filter((s) => s !== onto);
      if (!toSquash.length) return { ok: false, error: 'Choose at least one other commit to squash.' };
      if (rng.pushed.length && !req.force) return { ok: false, pushed: true, error: 'Some of these commits are already on the remote. Squashing them rewrites history there: pushing afterwards needs a force push.' };
      if (rd.dirtyError) return rd.dirtyError;
      let todo;
      try { todo = squashTodo(rng.commits, toSquash, onto); } catch (e) { return { ok: false, error: e.message }; }
      const r = await this.rebaseWith(top, rd.gd, rng.base, todo, message);
      return { ...r, undo: rd.s.oid, branch: rd.s.branch, count: toSquash.length + 1, rewrotePushed: rng.pushed.length > 0, upstreamSha: rng.upstream };
    }, true);
  }

  // Reorder: shas moved to just before beforeSha in history (in a newest-first list: right below it);
  // beforeSha null moves them to the top. Same checks as squash. → as squash, or { ok, noop } when
  // nothing would move.
  reorder(repo, opts) {
    const req = opts || {};
    return this.with(repo, async (top) => {
      const rd = await this.ready(top, 'reorder', 'defer');
      if (rd.error) return rd.error;
      if (rd.s.detached || !rd.s.branch) return { ok: false, error: 'Check out a branch before reordering.' };
      const list = Array.isArray(req.shas) ? req.shas : [];
      if (!list.length) return { ok: false, error: 'Choose commits to move.' };
      const before = req.before ? await this.commitOf(top, req.before) : null;
      if (req.before && !before) return { ok: false, error: 'Unknown commit.' };
      const rng = await this.rewriteRange(top, before ? [...list, before] : list);
      if (rng.error) return rng.error;
      const toMove = rng.full.filter((s) => s !== before);
      let todo;
      try { todo = reorderTodo(rng.commits, toMove, before); } catch (e) { return { ok: false, error: e.message }; }
      const same = rng.commits.map((c) => `pick ${c.sha} ${c.summary || ''}`.trimEnd()).join('\n');
      if (todo.trimEnd() === same) return rd.dirtyError || { ok: true, noop: true };
      if (rng.pushed.length && !req.force) return { ok: false, pushed: true, error: 'Some of these commits are already on the remote. Reordering them rewrites history there: pushing afterwards needs a force push.' };
      if (rd.dirtyError) return rd.dirtyError;
      const r = await this.rebaseWith(top, rd.gd, rng.base, todo, null);
      return { ...r, undo: rd.s.oid, branch: rd.s.branch, count: toMove.length, rewrotePushed: rng.pushed.length > 0, upstreamSha: rng.upstream };
    }, true);
  }

  // Cherry-pick: copies shas (oldest first) onto branch. As GitHub Desktop does, it switches to that
  // branch first and stays there; conflicts stop it there with the cherry-pick in progress (continueOp,
  // abort). → { ok, sha, from (the branch it came from), to, undo (to's tip before), count } |
  // { ok: false, conflict, from, to, undo, count } | { dirty }
  cherryPick(repo, opts) {
    const req = opts || {};
    return this.with(repo, async (top) => {
      const to = String(req.branch || '').trim();
      if (!to || to.startsWith('-')) return { ok: false, error: 'Choose a branch.' };
      const rd = await this.ready(top, 'cherry-pick');
      if (rd.error) return rd.error;
      if (rd.s.branch === to) return { ok: false, error: `The commits are on ${to} already: choose another branch.` };
      const tip = await this.run(top, ['rev-parse', '--verify', '-q', `refs/heads/${to}`]);
      if (tip.code !== 0) return { ok: false, error: `There is no branch named ${to}.` };
      const shas = [];
      for (const x of Array.isArray(req.shas) ? req.shas : []) {
        const f = await this.commitOf(top, x);
        if (!f) return { ok: false, error: 'Unknown commit.' };
        if (!shas.includes(f)) shas.push(f);
      }
      if (!shas.length) return { ok: false, error: 'Choose commits to cherry-pick.' };
      const from = rd.s.branch || null;
      const base = { from, to, undo: tip.stdout.trim(), count: shas.length };
      const sw = await this.run(top, ['switch', to]);
      if (sw.code !== 0) return { ok: false, error: errText(sw) };
      const r = await this.run(top, ['cherry-pick', '--empty=keep', '-m', '1', ...shas], { env: { GIT_EDITOR: ':' }, timeout: NET_MS });
      if (r.code === 0) {
        const h = await this.run(top, ['rev-parse', 'HEAD']);
        return { ok: true, sha: h.stdout.trim(), ...base };
      }
      if (opState(rd.gd) === 'cherry-pick') return { ok: false, conflict: true, error: errText(r), ...base };
      // It never started: back to where it was.
      await this.run(top, ['switch', from || rd.s.oid, ...(from ? [] : ['--detach'])]);
      return { ok: false, error: errText(r) };
    }, true);
  }

  // Goes on with the rebase or cherry-pick (or revert) stopped on conflicts once they are resolved, as
  // Desktop's continueRebase / continueCherryPick: tracked changes are staged; with nothing left to commit
  // a rebase skips the commit and a cherry-pick keeps it empty. → { ok, sha, done } | { conflict }
  continueOp(repo) {
    return this.with(repo, async (top) => {
      const gd = await this.gitDir(top);
      const state = opState(gd);
      if (!state) return { ok: true, done: true };
      if (state === 'merge') return { ok: false, error: 'Commit to finish the merge.' };
      const st = parseStatusV2((await this.run(top, ['status', '--porcelain=v2', '-z', '--untracked-files=no'])).stdout);
      if (st.files.some((f) => f.conflicted)) return { ok: false, error: 'Resolve every conflicted file first.' };
      const add = await this.run(top, ['add', '-u']);
      if (add.code !== 0) return { ok: false, error: errText(add) };
      const nothing = (await this.run(top, ['diff', '--cached', '--quiet'])).code === 0;
      const env = { GIT_EDITOR: state === 'rebase' ? this.rewriteEditor(gd) : ':', LC_ALL: 'C', LANGUAGE: 'C' };
      let r;
      if (state === 'rebase') r = await this.run(top, ['rebase', nothing ? '--skip' : '--continue'], { env, timeout: NET_MS });
      else {
        const pending = fs.existsSync(path.join(gd, state === 'revert' ? 'REVERT_HEAD' : 'CHERRY_PICK_HEAD'));
        if (pending && nothing) {
          r = await this.run(top, ['commit', '--allow-empty', '--no-edit', '--cleanup=strip'], { env, timeout: NET_MS });
          if (r.code === 0 && opState(gd)) r = await this.run(top, [state, '--continue'], { env, timeout: NET_MS });
        } else r = await this.run(top, [state, '--continue'], { env, timeout: NET_MS });
      }
      const left = opState(gd);
      if (!left) await fsp.rm(path.join(gd, SQUASH_DIR), { recursive: true, force: true }).catch(() => {});
      const h = await this.run(top, ['rev-parse', 'HEAD']);
      if (r.code === 0 && !left) return { ok: true, done: true, sha: h.stdout.trim() };
      if (left) return { ok: false, conflict: true, error: errText(r, `The ${left} stopped again.`) };
      return { ok: false, error: errText(r) };
    }, true);
  }

  // Undo of a squash, reorder or cherry-pick (Desktop's undoMultiCommitOperation): branch goes back to
  // sha with a hard reset, then to back (the branch a cherry-pick came from). Refused when the working
  // tree has changes (they would be lost), when another branch is checked out, or when the branch moved
  // on from head since.
  undoRewrite(repo, opts) {
    const req = opts || {};
    return this.with(repo, async (top) => {
      const rd = await this.ready(top, 'undo', true);
      if (rd.error) return rd.error;
      if (rd.s.files.length) return { ok: false, error: 'Undo would lose the changes in your working tree. Commit or stash them first.' };
      if (!req.branch || rd.s.branch !== req.branch) return { ok: false, error: `You are no longer on ${req.branch || 'that branch'}: undo is not available.` };
      if (req.head && rd.s.oid !== req.head) return { ok: false, error: `${req.branch} has changed since: undo is not available.` };
      const to = await this.commitOf(top, req.sha);
      if (!to) return { ok: false, error: 'Unknown commit.' };
      const r = await this.run(top, ['reset', '--hard', '-q', to]);
      if (r.code !== 0) return { ok: false, error: errText(r) };
      if (req.back && req.back !== req.branch) {
        const b = await this.run(top, ['switch', String(req.back)]);
        if (b.code !== 0) return { ok: true, error: errText(b) };
      }
      return { ok: true };
    }, true);
  }
}
// ─────────────────────────────────────────────────────────

module.exports = { Git, parseStatusV2, badgeOf, parseLog, parseNameStatus, sumNumstat, parseDiff, formatPatch, parseCoAuthor, withCoAuthors, webUrl, errText, squashTodo, reorderTodo, opState, prFetchSpec, sanitizedRepoName };
