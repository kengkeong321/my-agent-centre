// GitHub tab rules: what the sync button offers, which change lines go into a commit, what the History
// filter and a commit drag do, and the small text rules (names, sizes, the merge preview sentence). Pure:
// every input is passed in (the repository status from git.rs, the tab's selection), so the same
// file serves the page (a classic <script> that sets window.GitRules) and the tests (require). It never
// touches the DOM, window.stage, localStorage or github.js state; github.js keeps thin adapters. Needs
// lib/file-types.js loaded first (window.FileTypes): sizes use its one format.
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory(require('./file-types'));
  else root.GitRules = factory(root.FileTypes);
})(typeof self !== 'undefined' ? self : this, function (FileTypes) {
  'use strict';

  // ───── Text ────────────────────────────────────────────────────
  // A GitHub noreply address -> its login ('123+octo@users.noreply.github.com' -> 'octo'), else null.
  const login = (email) => { const m = /^(?:\d+\+)?([a-z0-9][a-z0-9-]{0,38})@users\.noreply\.github\.com$/i.exec(String(email || '').trim()); return m ? m[1] : null; };
  // The folder of a Windows path; a bare name is its own folder.
  const dirOf = (p) => { const s = String(p || ''); const i = s.lastIndexOf('\\'); return i > 0 ? s.slice(0, i) : s; };
  const bytes = FileTypes.fmtBytes;
  // A repository name GitHub accepts: emoji and anything but letters, digits, '.', '-' and '_' become '-'.
  const repoName = (s) => String(s || '').replace(/\ud83c[\udf00-\udfff]|\ud83d[\udc00-\ude4f]|\ud83d[\ude80-\udeff]/g, '-').replace(/[^\w.-]/g, '-');
  // git refuses a name made only of these (Desktop's identifier-rules).
  const CRUD = /^[\x00-\x20.,:;<>"\\']+$/;
  const nameBad = (n) => (n.trim() && CRUD.test(n) ? 'Name is invalid, it consists only of disallowed characters.' : null);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many || `${one}s`}`;
  // The repository on GitHub as owner/name from its web URL, or null for anything else.
  const fullName = (webUrl) => { const m = webUrl && /^https:\/\/github\.com\/([^/]+\/[^/]+)$/i.exec(webUrl); return m ? m[1] : null; };
  // ─────────────────────────────────────────────────────────

  // ───── Status ────────────────────────────────────────────────────
  // The operation in progress, with a squash and merge waiting for its commit as 'squash' (git keeps no
  // MERGE_HEAD for it, so git.rs reports it apart from state).
  const opState = (info) => (info ? info.state || (info.squash ? 'squash' : null) : null);
  // A changed file the editor can resolve: conflicted, and still on disk (a delete-side conflict has no
  // text to merge). Not while a pull request preview stands in for the working tree.
  const resolvable = (f, preview) => !!(f && f.conflicted && f.status !== 'D' && !preview);

  // The toolbar's one sync button, as GitHub Desktop: Publish repository, Publish branch, Force push, Pull,
  // Push or Fetch, with the line under it. ctx: { info (git.rs status), busy ('fetch' | 'pull' |
  // 'push' while one runs), tagsPending: tags to push, forceHas: whether rewritten commits on this branch
  // need a force push, ago(ts) -> 'just now' / '5m ago' }.
  function syncState({ info: i, busy, tagsPending = [], forceHas = () => false, ago = () => '' }) {
    const remote = (i && i.remote) || 'origin';
    if (busy === 'fetch' || busy === 'pull' || busy === 'push') {
      return { label: `${{ fetch: 'Fetching', pull: 'Pulling', push: 'Pushing' }[busy]} ${remote}…`, sub: 'Click to cancel', cancel: true };
    }
    if (!i) return { label: 'Fetch origin', sub: '', disabled: true };
    const sub = i.lastFetched ? `Last fetched ${ago(i.lastFetched)}` : 'Never fetched';
    // No remote at all: Desktop's Publish repository (a remote that is not on GitHub syncs as usual below).
    if (!i.remote) return { label: 'Publish repository', sub: 'Publish this repository to GitHub', action: 'publish' };
    if (i.detached) return { label: `Fetch ${remote}`, sub, action: 'fetch' };
    if (!i.upstream) return { label: 'Publish branch', sub: `Push ${i.branch} to ${remote}`, action: 'push', disabled: !i.oid, title: i.oid ? '' : 'Make a commit first.' };
    if (i.ahead && i.behind && forceHas(i.branch)) return { label: `Force push ${remote}`, sub, action: 'force-push', ahead: i.ahead, behind: i.behind, title: 'A squash, reorder or reset rewrote commits that are on the remote: a force push replaces them there.' };
    if (i.behind) return { label: `Pull ${remote}`, sub, action: 'pull', ahead: i.ahead, behind: i.behind };
    const tags = tagsPending.length;
    if (i.ahead || tags) return { label: `Push ${remote}`, sub, action: 'push', ahead: i.ahead, title: tags ? `Also pushes ${tags} tag${tags === 1 ? '' : 's'}: ${tagsPending.join(', ')}` : '' };
    return { label: `Fetch ${remote}`, sub, action: 'fetch' };
  }
  // ─────────────────────────────────────────────────────────

  // ───── Partial commits ────────────────────────────────────────────────────
  // sel: { unchecked: Set of paths left out whole, lines: Map path -> { id, total, ex: Set of change-line
  // indexes left out } }. A file with no entry in either goes in whole.
  function lineOn(sel, p, k) {
    if (sel.unchecked.has(p)) return false;
    const e = sel.lines.get(p);
    return !(e && e.ex.has(k));
  }
  // Puts change lines ks of diff d ({ path, total, diffId }) into the next commit (on) or leaves them out.
  // Every line in: the file goes in whole; every line out: the whole file is left out.
  function setLines(sel, d, ks, on) {
    const p = d.path;
    let e = sel.lines.get(p);
    if (sel.unchecked.has(p)) {
      sel.unchecked.delete(p);
      e = { id: d.diffId, total: d.total, ex: new Set([...Array(d.total).keys()]) };
      sel.lines.set(p, e);
    }
    if (!e) { e = { id: d.diffId, total: d.total, ex: new Set() }; sel.lines.set(p, e); }
    for (const k of ks) { if (on) e.ex.delete(k); else e.ex.add(k); }
    if (!e.ex.size) sel.lines.delete(p);
    else if (e.ex.size >= d.total) { sel.lines.delete(p); sel.unchecked.add(p); }
  }
  // A hunk's change-line indexes (context lines are not selectable).
  const hunkKeys = (h) => (h ? h.lines.filter((l) => l.t !== ' ').map((l) => l.k) : []);
  // Clicking a hunk bar: all its lines in, unless they all are already, then all out. Returns [ks, on].
  function hunkToggle(sel, p, h) {
    const ks = hunkKeys(h);
    return [ks, !ks.every((k) => lineOn(sel, p, k))];
  }
  // A hunk bar's look: 'on' when every change line is in, 'some' when some are, null when none.
  function hunkState(sel, p, h) {
    const ks = hunkKeys(h);
    const n = ks.filter((k) => lineOn(sel, p, k)).length;
    return n > 0 && n === ks.length ? 'on' : n > 0 ? 'some' : null;
  }
  // ─────────────────────────────────────────────────────────

  // ───── History ────────────────────────────────────────────────────
  // The commits the filter box lets through: summary, author (name or email) or the start of the SHA.
  function visibleCommits(list, filter) {
    if (!list) return [];
    const q = String(filter || '').trim().toLowerCase();
    if (!q) return list;
    return list.filter((c) => c.summary.toLowerCase().includes(q) || c.author.toLowerCase().includes(q) || c.email.toLowerCase().includes(q) || c.sha.startsWith(q));
  }
  // Where a commit drag over a row lands: 'onto' (squash) in its middle, 'before' / 'after' near its top or
  // bottom edge (reorder). y: the pointer's height in the row, 0…1; self: the row is being dragged;
  // onBranch: a branch is checked out with no operation in progress; filtered: the History filter is on,
  // so neighbours are not the real ones and reorder is off.
  function dropZone({ y, self, onBranch, filtered }) {
    if (!onBranch) return null;
    if (y > 0.25 && y < 0.75) return self ? null : 'onto';
    if (filtered) return self ? null : 'onto';
    return y <= 0.25 ? 'before' : 'after';
  }
  // The sha a reorder drop lands before (the commit just above the line), skipping the dragged ones.
  // commits: newest first; idx: the row's index; dragged: the dragged shas. null: the top of the list.
  function dropBefore(commits, idx, zone, dragged) {
    let k = idx - (zone === 'before' ? 1 : 0);
    while (k >= 0 && dragged.includes(commits[k].sha)) k--;
    return k >= 0 ? commits[k].sha : null;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Branches ────────────────────────────────────────────────────
  // Desktop's merge preview sentence for git.rs mergePreview's answer p: strings, and { b } for the
  // parts shown bold.
  function mergeText(p, from, into) {
    const b = (t) => ({ b: t });
    if (!p || !p.ok) return [(p && p.error) || 'Could not check the merge.'];
    if (p.kind === 'invalid') return ['Unable to merge unrelated histories in this repository'];
    if (p.kind === 'upToDate') return [b(into), ' is already up to date with ', b(from)];
    if (p.kind === 'conflicts') return ['There will be ', b(plural(p.conflicts, 'conflicted file')), ' when merging ', b(from), ' into ', b(into)];
    return ['This will merge ', b(plural(p.commits, 'commit')), ' from ', b(from), ' into ', b(into)];
  }
  // ─────────────────────────────────────────────────────────

  // ───── Live ────────────────────────────────────────────────────
  // Whether a poll tick re-reads the status: the tab is up, no write is running, and the window is not
  // hidden (minimised or fully covered). Focus is not asked for, so edits made in another editor show.
  const liveTick = ({ live, busy, hidden }) => !!live && !busy && !hidden;
  // The repository menu's badges as one string, row for row (path, ↓, ↑, blue dot, stash dot), so the
  // open menu is redrawn only when one of them would change. A missing field counts as 0 / off.
  const badgeSig = (entries) => (entries || []).map((e) => `${e.path}|${e.behind || 0}|${e.ahead || 0}|${e.changed ? 1 : 0}|${e.stashed ? 1 : 0}`).join('\n');
  // ─────────────────────────────────────────────────────────

  // ───── Stashes ────────────────────────────────────────────────────
  // git's stash message as { name, branch }: 'On main: Fix login' was named; 'WIP on main: 1a2b3c4 Subject'
  // was not, and says the commit it was made on.
  function stashLabel(message) {
    const m = /^(WIP on|On) (.+?): ([\s\S]*)$/.exec(String(message || ''));
    if (!m) return { name: String(message || '') || 'Unnamed stash', branch: '' };
    return { name: m[1] === 'On' && m[3] ? m[3] : `Unnamed, after ${m[3].replace(/^[0-9a-f]{4,40} /, '')}`, branch: m[2] };
  }
  // ─────────────────────────────────────────────────────────

  // A line of Monaco colorize() output goes into innerHTML only when its markup is nothing but spans: the
  // file's text must be escaped and no other tag present. Anything else is shown as plain text.
  function isColorLine(html) {
    return !/[<>]/.test(String(html).replace(/<span(?: (?:class|style)="[^"<>]*")*>|<\/span>/g, ''));
  }

  return {
    login, dirOf, bytes, repoName, nameBad, plural, fullName, isColorLine,
    opState, resolvable, syncState,
    lineOn, setLines, hunkKeys, hunkToggle, hunkState,
    visibleCommits, dropZone, dropBefore,
    mergeText,
    liveTick, badgeSig, stashLabel,
  };
});
