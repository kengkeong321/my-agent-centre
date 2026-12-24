// Dev Tool — the GitHub tab (moved out of app.js).
// One fixed tab ("github" in S.ui.tabs), opened from its activity-bar icon. It shows one repository
// at a time: the one picked in the toolbar's repository menu (remembered), or until then the
// Explorer folder's repository. Toolbar: repository, branch, and one Fetch / Pull / Push / Publish
// button. Left: Changes (tick the files to commit, then the commit box) or History. Right: for Changes
// git's own diff with line selection (partial commits, ghLines), for History and the stash Monaco's
// diff editor; pictures side by side (ghImages); File shows the whole file at that version
// (ghViewFile). History selects several commits (Ctrl / Shift), filters, and drags them: onto a branch
// to cherry-pick, onto a commit to squash, between two to reorder (ghDragWire), each with Undo.
// All git runs in the main process (git.rs); every write re-reads the status.
//
// A classic <script> loaded before app.js; it defines window.GitHubTab. app.js calls it once, where the
// tab's section used to be, with what the tab uses from the page; the tab hands back what the page calls
// and the window.__dt.github hooks. Menus, sheets and the banner come from ui.js; the pure rules (sync
// button, partial commits, History filter and drags, names) from lib/git-rules.js.
window.GitHubTab = function install(app) {
  'use strict';
  const { $, el } = UI;
  const closeCtx = UI.closeCtx;
  const confirmSheet = UI.confirm;
  const {
    setText, toggle, store, normPath, baseName, showTitle, timeAgo, ago, A, S, editorTab, shown,
    renderTabstrip, X, explorerRoot, scheduleGit, langFor, ensureMonaco, openFile, termOpen, closeMenus, makeResizer,
  } = app;

  const GH = 'github';
  const G = {
    repo: store.get('gh.repo', null), // picked in the repository menu; null follows the Explorer
    repos: store.get('gh.repos', []), // the repository menu's list, most recent first
    cur: null, // the repository on screen
    info: null, infoError: null, live: false, seq: 0, timer: null, poll: null, polling: null, wantLog: false, wantAb: false, wired: false,
    busy: null, progress: '', msg: null, msgTimer: null,
    view: store.get('gh.view', 'changes') === 'history' ? 'history' : 'changes',
    unchecked: new Set(), // changed files left out of the next commit (everything else goes in)
    sel: null, // the Changes list's selection: { kind: 'file', path } | { kind: 'stash', sha }
    log: null, // { commits, unpushed: Set, more, loading }
    commit: null, // the History selection: { sha, files, message, file }
    stash: null, // the stash on screen: { sha, files, message, file }
    stashes: [], // every stash, newest first: { sha, message, date }
    stashPick: new Set(), // shas ticked for Combine
    undo: null, // sha of the commit made here last, offered for Undo while it is HEAD and unpushed
    // History selection and operations (GitHub Desktop's): hsel the selected shas (Ctrl / Shift click),
    // hanchor where a Shift range starts, hfilter the filter box, drag the commits being dragged,
    // rewrite the last squash / reorder / cherry-pick for the Undo banner, pending one stopped on conflicts.
    hsel: new Set(), hanchor: null, hfilter: '', drag: null, rewrite: null, pending: null,
    // Branch work (GitHub Desktop's): cmp History's Compare to branch { branch, tab, ahead, behind, counts,
    // preview, loading }; prv Preview pull request in the right column { base, bases, r, file, loading };
    // ci the current commit's checks { key, data, at, loading }; defBranch the default branch { repo, name,
    // ref }; prs the branch menu's pull requests { full, r, loading }; prChecks their checks by head sha.
    cmp: null, prv: null, ci: null, defBranch: null, prs: null, prChecks: new Map(), brTab: 'branches',
    de: null, models: null, diffKey: null,
    // Line selection (GitHub Desktop's partial commits): path → { id (the diff's diffId), total, ex: Set
    // of the change lines left out }. A file with no entry goes in whole; all lines out moves it to unchecked.
    lines: new Map(),
    dv: null, // the Changes diff on screen in #ghPane: { key, path, r, ha, hb, selectable, f }
    fileView: false, fe: null, fm: null, // View file: on, its Monaco editor, its model { key, model }
    coOn: false, // the commit box's co-author field is open
    split: store.get('gh.split', true), ws: store.get('gh.ws', false),
    av: new Map(), avWant: new Set(), avTimer: null, avOn: store.get('gh.avatars', true), // profile pictures by email
  };
  const GH_ST = { A: 'Added', M: 'Modified', D: 'Deleted', R: 'Renamed', C: 'Conflicted' };
  const GH_POLL_MS = 2000; // status re-read while the tab is up (window focused or not)
  const GH_AB_MS = 10000; // other repositories' picker badges re-checked at most this often while the picker is open

  // ── Profile pictures: looked up by commit email in the main process (avatars.rs), which hands back
  // data: URLs. Until one arrives (or when there is none) a coloured circle shows the initials. Pictures
  // are filled into every matching circle in place, so lists are not rebuilt and keep their scroll.
  const GH_AV_COLORS = ['#d97757', '#4daafc', '#3fb950', '#d29922', '#bc8cff', '#f778ba', '#39c5cf', '#e3b341'];
  const ghLogin = GitRules.login;
  const ghAvHas = (e) => { const v = G.av.get(e); return typeof v === 'string' && v.startsWith('data:'); };
  function ghAv(email, name, size) {
    const e = String(email || '').trim().toLowerCase();
    const span = el('span', {
      class: 'gh-av', 'data-email': e, 'data-name': name || '', 'aria-hidden': 'true',
      title: name ? `${name}${e ? ` <${e}>` : ''}` : e, style: `width:${size}px;height:${size}px;font-size:${Math.max(9, Math.round(size * 0.42))}px`,
    });
    ghAvFill(span);
    ghAvNeed(e);
    return span;
  }
  function ghAvFill(span) {
    const e = span.dataset.email;
    if (G.avOn && ghAvHas(e)) {
      const v = G.av.get(e);
      const img = span.querySelector('img');
      if (img && img.getAttribute('src') === v) return;
      span.style.background = '';
      span.replaceChildren(el('img', { src: v, alt: '' }));
      return;
    }
    const n = String(span.dataset.name || e || '?').trim();
    const parts = n.replace(/@.*$/, '').split(/[\s._+-]+/).filter(Boolean);
    const ini = parts.length ? (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase() : '?';
    let h = 0;
    for (const ch of e || n) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    span.style.background = GH_AV_COLORS[h % GH_AV_COLORS.length];
    if (span.textContent !== ini || span.firstElementChild) span.replaceChildren(ini);
  }
  function ghAvNeed(e) {
    if (!G.avOn || !e || !e.includes('@') || G.av.has(e)) return;
    G.av.set(e, 'pending');
    G.avWant.add(e);
    clearTimeout(G.avTimer);
    G.avTimer = setTimeout(ghAvFetch, 60);
  }
  async function ghAvFetch() {
    const list = [...G.avWant];
    G.avWant.clear();
    if (!list.length || !G.avOn) { for (const e of list) G.av.delete(e); return; }
    let r = null;
    try { r = await window.stage.git.avatars(list); } catch { /* answered below as no picture */ }
    const map = r && r.ok ? r.map || {} : {};
    for (const e of list) G.av.set(e, map[e] || null);
    ghAvPaint();
  }
  const ghAvPaint = () => { for (const s of document.querySelectorAll('.gh-av[data-email]')) ghAvFill(s); };
  // The ⋯ menu's switch: off shows initials only and asks GitHub for nothing.
  function ghAvToggle() {
    G.avOn = !G.avOn;
    store.set('gh.avatars', G.avOn);
    if (G.avOn) {
      for (const [k, v] of [...G.av]) if (v !== 'pending' && !ghAvHas(k)) G.av.delete(k); // try the misses again
      for (const s of document.querySelectorAll('.gh-av[data-email]')) ghAvNeed(s.dataset.email);
    }
    ghAvPaint();
    ghSay(G.avOn ? 'Profile pictures on.' : 'Profile pictures off: nothing is sent to GitHub.');
  }
  // Who commits here (the repository's git user.name / user.email): toolbar and commit box.
  function ghRenderMe() {
    const i = G.info;
    const has = !!(i && (i.userEmail || i.userName));
    const login = has ? ghLogin(i.userEmail) : null;
    const sig = JSON.stringify([has, i && i.userEmail, i && i.userName]);
    const me = $('#ghMe');
    const small = $('#ghMeSmall');
    if (me.dataset.sig === sig) return;
    me.dataset.sig = sig;
    me.hidden = !has;
    small.hidden = !has;
    if (!has) { me.replaceChildren(); small.replaceChildren(); return; }
    const who = `${i.userName || '(no user.name)'} <${i.userEmail || 'no user.email'}>`;
    me.title = `Committing as ${who}`;
    me.dataset.login = login || '';
    me.replaceChildren(ghAv(i.userEmail, i.userName, 26));
    small.title = `Committing as ${who}`;
    small.replaceChildren(ghAv(i.userEmail, i.userName, 22));
  }
  const GH_STATE = { merge: 'Merge', rebase: 'Rebase', 'cherry-pick': 'Cherry-pick', revert: 'Revert', squash: 'Squash and merge' };
  // The operation in progress, with a squash and merge waiting for its commit as 'squash' (git keeps no
  // MERGE_HEAD for it, so git.rs reports it apart from state).
  const ghOpState = () => GitRules.opState(G.info);
  const ghAbs = (rel) => `${G.cur}\\${String(rel).replace(/\//g, '\\')}`;
  const ghDirOf = GitRules.dirOf;
  const ghIncluded = () => (G.info ? G.info.files.filter((f) => !G.unchecked.has(f.path)) : []);
  // The commit box's text is kept per repository (and across restarts) until it is committed.
  function ghSaveDraft() {
    if (!G.cur) return;
    const all = store.get('gh.draft', {});
    const v = { s: $('#ghSummary').value, d: $('#ghDesc').value, c: $('#ghCoAuthors').value, co: G.coOn };
    if (v.s || v.d || v.c || v.co) all[normPath(G.cur)] = v; else delete all[normPath(G.cur)];
    store.set('gh.draft', all);
  }
  function ghLoadDraft() {
    const v = (G.cur && store.get('gh.draft', {})[normPath(G.cur)]) || {};
    $('#ghSummary').value = v.s || '';
    $('#ghDesc').value = v.d || '';
    $('#ghCoAuthors').value = v.c || '';
    ghCoShow(!!v.co, true);
  }
  // The commit box's "Add co-authors" toggle, as GitHub Desktop has it: a field for @username or
  // Name <email>; each one becomes a Co-authored-by trailer.
  function ghCoShow(on, quiet) {
    G.coOn = !!on;
    $('#ghCoAuthors').hidden = !G.coOn;
    $('#ghCoBtn').setAttribute('aria-pressed', String(G.coOn));
    $('#ghCoBtn').title = G.coOn ? 'Remove co-authors' : 'Add co-authors';
    toggle($('#ghCoBtn'), 'on', G.coOn);
    if (quiet) return;
    if (G.coOn) $('#ghCoAuthors').focus();
    ghSaveDraft();
  }
  // The co-authors as Name <email>; @username (or a bare username) is looked up on GitHub for the
  // account's noreply address. Throws with the message to show when one cannot be used.
  async function ghCoAuthorList() {
    if (!G.coOn) return [];
    return ghCoResolve($('#ghCoAuthors').value);
  }
  async function ghCoResolve(text) {
    const out = [];
    for (const s of String(text || '').split(/[,;\n]+/).map((x) => x.trim()).filter(Boolean)) {
      if (/^@?[a-z0-9][a-z0-9-]{0,38}$/i.test(s)) {
        const u = await window.stage.github.user(s);
        if (!u || !u.ok) throw new Error((u && u.error) || `Could not look up ${s} on GitHub.`);
        out.push(`${u.name} <${u.email}>`);
      } else out.push(s);
    }
    return out;
  }
  // VS Code is optional: its items are left out when it is not installed.
  let ghVs = true;
  const ghVsFound = (s) => { ghVs = !s || !!s.found; };
  window.stage.vscode.status().then(ghVsFound).catch(() => {});
  window.stage.vscode.onStatus(ghVsFound);
  const ghOpenVs = (p) => window.stage.explorer.openVs(p).then((r) => { if (!r || !r.ok) ghSay((r && r.error) || 'Could not open VS Code.', true); });
  const ghBytes = GitRules.bytes;

  // ── The window
  // The activity bar's GitHub icon: the GitHub view in its own window (opened by windows.rs),
  // starting on this window's Explorer folder. A second press brings the open window to the front.
  function openGithubWindow() {
    if (A.solo) return;
    window.stage.github.open({ project: explorerRoot() || '' });
  }
  // Not the GitHub window: the GitHub view is never on screen here (a main window's Explorer branch chip).
  const ghAway = () => !A.gh;
  // Called from renderShell: in the GitHub window, starts reading and polling once the view is up.
  function ghSync() {
    const on = A.gh && !!S.ui && editorTab() === 'github';
    if (on === G.live) return;
    G.live = on;
    clearInterval(G.poll);
    G.poll = null;
    if (!on) return;
    ghWire();
    ghRefresh();
    G.poll = setInterval(() => {
      if (G.polling || !GitRules.liveTick({ live: G.live, busy: !!G.busy, hidden: document.hidden })) return;
      ghPoll();
    }, GH_POLL_MS);
  }
  // One read in flight: a slow repository never stacks them, and a poll never throws away (and so restarts)
  // the first read of a repository just picked.
  function ghPoll() {
    const p = ghRefresh().finally(() => { if (G.polling === p) G.polling = null; });
    G.polling = p;
  }
  function ghSchedule(ms = 400) {
    clearTimeout(G.timer);
    G.timer = setTimeout(() => { if (G.live) ghRefresh(); }, ms);
  }

  // ── Reading
  // The repository to show when none was picked: the Explorer folder's.
  async function ghAutoRepo() {
    if (X.git.repo) return X.git.repo;
    const root = explorerRoot();
    if (!root) return null;
    const t = await window.stage.git.top(root);
    return t.ok ? t.repo : null;
  }
  function ghReset(repo) {
    G.cur = repo || null;
    showTitle('repo'); // the GitHub window's title names the repository
    G.info = null;
    G.infoError = null;
    G.unchecked.clear();
    G.sel = null;
    G.log = null;
    G.commit = null;
    G.stash = null;
    G.stashes = [];
    G.stashPick.clear();
    G.undo = null;
    G.hsel.clear();
    G.hanchor = null;
    G.rewrite = null;
    G.pending = (G.cur && store.get('gh.pending', {})[normPath(G.cur)]) || null; // a squash / cherry-pick stopped on conflicts
    G.drag = null;
    G.cmp = null;
    G.prv = null;
    G.ci = null;
    G.defBranch = null;
    G.diffKey = null;
    G.lines.clear();
    G.dv = null;
    $('#ghAmend').checked = false;
    ghLoadDraft();
    $('#tabs').dataset.sig = '';
  }
  // Puts another repository on screen. Its name shows at once, with skeletons until its status arrives:
  // the old repository never stays up while git reads the new one.
  function ghSwitch(repo) {
    if (normPath(repo) === normPath(G.cur) && (repo || !G.cur)) return;
    ghReset(repo);
    renderTabstrip(editorTab());
    ghRender();
    ghShowSelection();
  }
  // A repository is on screen and its first status has not arrived yet.
  const ghLoading = () => !!G.cur && !G.info && !G.infoError;
  // Re-reads the status (and the history's first page when log is set) and redraws.
  async function ghRefresh(opts = {}) {
    const seq = ++G.seq;
    // A newer read replaces this one (a poll tick can land during a write's refresh), so what this one
    // was asked for carries over to whichever read succeeds.
    if (opts.log) G.wantLog = true;
    if (opts.ab) G.wantAb = true;
    const repo = G.repo || await ghAutoRepo();
    if (seq !== G.seq) return;
    ghSwitch(repo);
    if (!repo) { ghRender(); ghShowSelection(); return; }
    const r = await window.stage.git.info(repo);
    if (seq !== G.seq) return;
    if (!r.ok) { G.info = null; G.infoError = r.error; ghRender(); return; }
    const sl = r.stash ? await window.stage.git.stashList(repo) : null;
    if (seq !== G.seq) return;
    const wantLog = G.wantLog;
    const wantAb = G.wantAb;
    G.wantLog = false;
    G.wantAb = false;
    const wasState = G.info && (G.info.state || (G.info.squash ? 'squash' : null));
    G.info = r;
    G.infoError = null;
    if (G.pending && !r.state) ghPendingSet(null);
    if (!G.defBranch || G.defBranch.repo !== G.cur) ghDefLoad();
    ghCiNeed();
    const paths = new Set(r.files.map((f) => f.path));
    for (const p of G.unchecked) if (!paths.has(p)) G.unchecked.delete(p);
    for (const p of G.lines.keys()) if (!paths.has(p)) G.lines.delete(p);
    if (G.sel && G.sel.kind === 'file' && !paths.has(G.sel.path)) G.sel = null;
    if (!sl || sl.ok) G.stashes = sl ? sl.list : []; // a list that could not be read keeps the last one
    const shas = new Set(G.stashes.map((x) => x.sha));
    for (const s of G.stashPick) if (!shas.has(s)) G.stashPick.delete(s);
    if (G.sel && G.sel.kind === 'stash' && !shas.has(G.sel.sha)) { G.sel = null; G.stash = null; }
    if (!G.sel && r.files.length) G.sel = { kind: 'file', path: r.files[0].path };
    // A merge that stopped on conflicts brings its message for the commit box, as git would.
    if ((r.state === 'merge' || r.state === 'revert' || r.squash) && !wasState && r.mergeMsg && !$('#ghSummary').value.trim()) {
      const [first, ...rest] = r.mergeMsg.split('\n');
      $('#ghSummary').value = first;
      $('#ghDesc').value = rest.join('\n').trim();
      ghSaveDraft();
    }
    if (wantLog) { G.log = null; G.stash = G.sel && G.sel.kind === 'stash' ? null : G.stash; }
    if (wantLog && G.cmp && !G.cmp.loading) ghCompareStart(G.cmp.branch, true); // the branches moved: count again
    ghRender();
    if (G.view === 'history' && !G.log) ghLoadLog();
    else ghShowSelection();
    ghPickerLive(wantAb); // the repository menu, when open, follows the status too
  }

  async function ghLoadLog() {
    if (!G.cur) return;
    if (!G.log) G.log = { commits: [], unpushed: new Set(), more: true, loading: false };
    const L = G.log;
    if (L.loading || !L.more) return;
    L.loading = true;
    const first = !L.commits.length;
    const r = await window.stage.git.log(G.cur, { skip: L.commits.length, limit: 100 });
    if (G.log !== L) return;
    L.loading = false;
    if (!r.ok) { L.more = false; ghSay(r.error, true); ghRenderHistory(); return; }
    if (first) L.unpushed = new Set(r.unpushed);
    L.commits.push(...r.commits);
    L.more = r.more;
    if (first && !G.cmp) { // while comparing, the selection is among the compared commits
      const keep = G.commit && L.commits.find((c) => c.sha === G.commit.sha);
      if (keep) { G.commit.files = null; ghSelectCommit(G.commit.sha, G.commit.file); }
      else if (L.commits.length) ghSelectCommit(L.commits[0].sha);
      else { G.commit = null; ghRenderRight(); ghShowSelection(); }
    }
    ghRenderHistory();
  }

  async function ghSelectCommit(sha, file) {
    G.commit = { sha, files: null, message: '', file: file || null };
    G.hsel = new Set([sha]);
    G.hanchor = sha;
    ghRenderHistory();
    ghRenderRight();
    ghShowSelection();
    const r = await window.stage.git.commitFiles(G.cur, sha);
    if (!G.commit || G.commit.sha !== sha) return;
    if (!r.ok) { ghSay(r.error, true); return; }
    G.commit.files = r.files;
    G.commit.message = r.message;
    G.commit.added = r.added;
    G.commit.removed = r.removed;
    if (!r.files.find((f) => f.path === G.commit.file)) G.commit.file = r.files[0] ? r.files[0].path : null;
    ghRenderRight();
    ghShowSelection();
  }

  async function ghLoadStash() {
    // The selected stash, by its sha: view, Restore and Discard all act on that one stash even if another
    // is pushed on top meanwhile (stash@{N} would then name another one).
    const sha = G.sel.sha;
    const s = G.stashes.find((x) => x.sha === sha);
    const st = { sha, files: null, file: null, message: s ? s.message : '', date: s ? s.date : 0 };
    G.stash = st;
    ghRenderRight();
    const f = await window.stage.git.stashFiles(G.cur, st.sha);
    if (G.stash !== st) return;
    if (!f.ok) { ghSay(f.error, true); return; }
    st.files = f.files;
    st.file = f.files[0] ? f.files[0].path : null;
    ghRenderRight();
    ghShowSelection();
  }

  // ── Selection and the diff
  function ghSelect(sel) {
    ghLeavePreview();
    G.sel = sel;
    if (sel.kind !== 'stash' || (G.stash && G.stash.sha !== sel.sha)) G.stash = null;
    ghRenderFiles();
    ghRenderRight();
    ghShowSelection();
  }
  function ghSetView(v) {
    ghLeavePreview();
    G.view = v === 'history' ? 'history' : 'changes';
    store.set('gh.view', G.view);
    ghRender();
    if (G.view === 'history' && !G.log) ghLoadLog(); else ghShowSelection();
  }

  // Shows what the selection points at: a changed file, the stash's file, or the commit's file. With
  // File on (G.fileView) it shows that file whole, at that version, instead of its diff.
  function ghShowSelection() {
    ghHeadControls();
    if (!G.cur) { setText($('#ghDiffPath'), ''); ghDiffMsg(''); return; }
    const show = (req) => (G.fileView ? ghViewFile(req) : ghDiff(req));
    if (G.prv) { ghPreviewShow(show); return; }
    if (G.view === 'history') {
      if (G.hsel.size > 1) { setText($('#ghDiffPath'), ''); ghMultiMsg(); return; }
      const c = G.commit;
      if (!c && G.cmp) { setText($('#ghDiffPath'), ''); if (G.cmp.loading) { ghDiffSkel(); return; } ghDiffMsg('No commits', null, G.cmp.loading ? '' : G.cmp.tab === 'behind' ? `${G.info && G.info.branch ? G.info.branch : 'This branch'} has every commit of ${G.cmp.branch}.` : `${G.info && G.info.branch ? G.info.branch : 'This branch'} has no commits that ${G.cmp.branch} lacks.`); return; }
      if (!c && (ghLoading() || (G.log && G.log.loading))) { setText($('#ghDiffPath'), ''); ghDiffSkel(); return; }
      if (!c) { setText($('#ghDiffPath'), ''); ghDiffMsg(G.log && !G.log.loading ? 'No commits yet.' : ''); return; }
      if (!c.files) { ghDiffSkel(); return; }
      const f = c.files.find((x) => x.path === c.file);
      if (!f) { setText($('#ghDiffPath'), ''); ghDiffMsg('No files changed in this commit.'); return; }
      show({ mode: 'commit', sha: c.sha, path: f.path, oldPath: f.oldPath, status: f.status });
      return;
    }
    const s = G.sel;
    if (s && s.kind === 'stash') {
      if (!G.stash) { ghLoadStash(); ghDiffSkel(); return; }
      const f = G.stash.files && G.stash.files.find((x) => x.path === G.stash.file);
      if (!f) { if (G.stash.files) ghDiffMsg('The stash has no files.'); else ghDiffSkel(); return; }
      show({ mode: 'stash', sha: G.stash.sha, path: f.path, oldPath: f.oldPath, status: f.status });
      return;
    }
    const f = s && G.info && G.info.files.find((x) => x.path === s.path);
    if (!f) { setText($('#ghDiffPath'), ''); ghNoChanges(); return; }
    // lines: git's hunks come back too, for the line selection (ghLines).
    show({ path: f.path, oldPath: f.oldPath, status: f.status, untracked: f.untracked, lines: true, ws: G.ws });
  }
  // The diff head's Diff / File switch; whitespace and Split / Unified only mean something for a diff.
  function ghHeadControls() {
    toggle($('#ghShowDiff'), 'on', !G.fileView);
    toggle($('#ghShowFile'), 'on', G.fileView);
    const rf = ghResolvable();
    if ($('#ghResolve').hidden !== !rf) $('#ghResolve').hidden = !rf;
    if ($('#ghWsWrap').hidden !== G.fileView) $('#ghWsWrap').hidden = G.fileView;
    if ($('#ghSplitSeg').hidden !== G.fileView) $('#ghSplitSeg').hidden = G.fileView;
  }
  // The selected change when it is a conflicted file the main window's editor can open, else null.
  function ghResolvable() {
    const s = G.sel;
    if (A.gh || G.prv || G.view === 'history' || !s || s.kind === 'stash' || !G.info) return null;
    const f = G.info.files.find((x) => x.path === s.path);
    return GitRules.resolvable(f) ? f : null;
  }
  function ghResolveInEditor() {
    const f = ghResolvable();
    if (f) openFile(ghAbs(f.path), { pin: true, focus: true });
  }
  // Double-click on a conflicted file: the GitHub tab opens it in this window's editor (Resolve in
  // editor); the GitHub window asks a main window to open it and come to the front, staying open behind.
  async function ghOpenConflict(f) {
    if (!A.gh) { ghSelect({ kind: 'file', path: f.path }); ghResolveInEditor(); return; }
    try {
      // The path stays relative: main resolves it under the repository's real path and refuses anything outside.
      const r = await window.stage.github.openFile({ project: G.cur, path: f.path });
      if (!r || !r.ok) ghSay((r && r.error) || 'Could not open the file in the main window.', true);
    } catch (e) { ghSay(`Could not open the file in the main window: ${e.message}`, true); }
  }
  function ghSetFileView(v) {
    G.fileView = !!v;
    ghShowSelection();
  }
  // The right side with nothing changed, as GitHub Desktop has it: the next useful step.
  function ghNoChanges() {
    const i = G.info;
    if (ghLoading()) { ghDiffSkel(); return; }
    if (!i) { ghDiffMsg(G.infoError || ''); return; }
    const acts = [];
    // No remote: Desktop's "Publish your repository to GitHub" (only once there is a commit to push).
    const lone = !i.remote && !!i.oid;
    if (lone) acts.push({ label: 'Publish repository', primary: true, run: () => ghPublish() });
    else if (i.remote && i.branch && !i.upstream && i.oid) acts.push({ label: `Publish ${i.branch}`, primary: true, run: () => ghNet('push') });
    else if (i.ahead) acts.push({ label: `Push ${i.ahead} commit${i.ahead === 1 ? '' : 's'} to ${i.remote}`, primary: true, run: () => ghNet('push') });
    else if (i.behind) acts.push({ label: `Pull ${i.behind} commit${i.behind === 1 ? '' : 's'} from ${i.remote}`, primary: true, run: () => ghNet('pull') });
    if (ghVs) acts.push({ label: 'Open in Visual Studio Code', run: () => ghOpenVs(G.cur) });
    acts.push({ label: 'Show in Explorer', run: () => window.stage.folders.open(G.cur) });
    if (!A.gh) acts.push({ label: 'Open in terminal', run: () => termOpen(null, G.cur) }); // the GitHub window has no terminal
    ghDiffMsg('No local changes', acts, lone
      ? 'There are no uncommitted changes in this repository. It is currently only available on your local machine: by publishing it on GitHub you can share it, and collaborate with others.'
      : 'There are no uncommitted changes in this repository.');
  }
  // One of the right column's views at a time: 'diff' (Monaco's diff editor: History and the stash),
  // 'pane' (the Changes diff with line selection, or pictures), 'file' (View file), 'msg' (a message).
  function ghPaneShow(which) {
    const ids = { diff: '#ghDiffHost', msg: '#ghDiffMsg', pane: '#ghPane', file: '#ghFileHost' };
    for (const [k, s] of Object.entries(ids)) { const e = $(s); if (e.hidden !== (k !== which)) e.hidden = k !== which; }
    if (which !== 'pane') { G.dv = null; $('#ghPane').dataset.sig = ''; }
  }
  // key: what a button's action closes over, when the labels alone do not show it.
  function ghDiffMsg(text, actions, sub, key) {
    G.diffKey = null;
    ghPaneShow('msg');
    const m = $('#ghDiffMsg');
    // The poll: same message, same buttons. Rebuilding them would lose focus and any click spanning a tick.
    const sig = JSON.stringify([text, sub, key, !!G.busy, (actions || []).map((a) => [a.label, !!a.primary])]);
    if (m.dataset.sig === sig) return;
    m.dataset.sig = sig;
    m.classList.remove('gh-diffmsg-skel');
    m.replaceChildren(...[ // replaceChildren would write a null out as the word "null"
      text ? el('p', { class: 'gh-dm-t', text }) : null,
      sub ? el('p', { class: 'muted small', text: sub }) : null,
      actions && actions.length ? el('div', { class: 'row' }, ...actions.map((a) => el('button', { class: `btn sm${a.primary ? ' primary' : ''}`, disabled: !!G.busy, onclick: a.run }, a.label))) : null].filter(Boolean));
  }
  // The diff pane while a commit, stash or branch comparison loads: code-line bars from the top left.
  function ghDiffSkel() {
    G.diffKey = null;
    ghPaneShow('msg');
    const m = $('#ghDiffMsg');
    if (m.dataset.sig === 'skel') return;
    m.dataset.sig = 'skel';
    m.classList.add('gh-diffmsg-skel');
    m.replaceChildren(UI.skeleton('diff'));
  }
  function ghDiffEditor(m) {
    if (G.de) return G.de;
    G.de = m.editor.createDiffEditor($('#ghDiffHost'), {
      theme: 'dt', readOnly: true, originalEditable: false, automaticLayout: true, renderSideBySide: G.split, ignoreTrimWhitespace: G.ws,
      useInlineViewWhenSpaceIsLimited: false, fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace', fontSize: 13,
      minimap: { enabled: false }, scrollBeyondLastLine: false, renderOverviewRuler: true, renderMarginRevertIcon: false,
      hideUnchangedRegions: { enabled: true, contextLineCount: 3, minimumLineCount: 5, revealLineCount: 20 },
    });
    return G.de;
  }
  async function ghDiff(req) {
    const key = JSON.stringify([G.cur, req]);
    G.diffKey = key;
    setText($('#ghDiffPath'), req.oldPath && req.oldPath !== req.path ? `${req.oldPath} → ${req.path}` : req.path);
    const r = await window.stage.git.diff(G.cur, req);
    if (G.diffKey !== key) return;
    if (!r.ok) { ghDiffMsg(r.error); return; }
    if (r.image) { ghImages(key, r); return; }
    if (r.binary) { ghDiffMsg('Binary file', null, 'The changes in a binary file are not shown.'); return; }
    if (r.tooLarge) { ghDiffMsg('File too large', null, FileTypes.imageMime(req.path) ? 'Pictures over 20 MB are not shown.' : 'Files over 2 MB are not shown.'); return; }
    let m;
    try { m = await ensureMonaco(); } catch (e) { ghDiffMsg(`Could not load the diff view: ${e.message}`); return; }
    if (G.diffKey !== key) return;
    if (r.hunks) { await ghLines(m, key, req, r); return; }
    const de = ghDiffEditor(m);
    const lang = langFor(req.path);
    const cur = G.models;
    if (cur && cur.path === req.path && cur.lang === lang) {
      if (cur.ra !== r.original) { cur.a.setValue(r.original); cur.ra = r.original; }
      if (cur.rb !== r.modified) { cur.b.setValue(r.modified); cur.rb = r.modified; }
      cur.key = key;
    } else {
      const a = m.editor.createModel(r.original, lang);
      const b = m.editor.createModel(r.modified, lang);
      de.setModel({ original: a, modified: b });
      if (cur) { cur.a.dispose(); cur.b.dispose(); }
      G.models = { a, b, ra: r.original, rb: r.modified, path: req.path, lang, key };
    }
    ghPaneShow('diff');
  }

  // ── The Changes diff with line selection (GitHub Desktop's partial commits)
  // Drawn from git's own hunks (git.rs diff with lines: true), so what is picked here is exactly
  // what commit() stages: click a line's gutter to leave it out or put it back (drag over gutters for a
  // run of lines), click the bar at the left of a hunk to switch the whole hunk. Colours come from
  // Monaco's colorize() of both whole files, so a line is coloured in its full context.
  const GH_MAX_ROWS = 20000;
  async function ghLines(m, key, req, r) {
    const p = req.path;
    const e = G.lines.get(p);
    if (e && e.id !== r.diffId) G.lines.delete(p); // the file changed since: the whole of it goes in again
    const sig = JSON.stringify([r.diffId, !!r.ws, r.hunks.length]);
    const pane = $('#ghPane');
    if (G.dv && G.dv.key === key && G.dv.sig === sig && !pane.hidden) { G.dv.r = r; ghLinesPaint(); ghRenderFiles(); ghRenderCommitBox(); return; }
    let ha = null;
    let hb = null;
    const lang = langFor(p);
    if (lang !== 'plaintext' && r.original.length + r.modified.length < 512 * 1024) {
      try {
        if (!G.themed) { m.editor.setTheme('dt'); G.themed = true; } // colorize's classes take the theme's colours
        const lf = (s) => s.replace(/\r\n?/g, '\n');
        const [x, y] = await Promise.all([r.original ? m.editor.colorize(lf(r.original), lang, { tabSize: 4 }) : '', r.modified ? m.editor.colorize(lf(r.modified), lang, { tabSize: 4 }) : '']);
        ha = String(x).split(/<br\s*\/?>/);
        hb = String(y).split(/<br\s*\/?>/);
      } catch { ha = null; hb = null; }
      if (G.diffKey !== key) return;
    }
    const f = G.info && G.info.files.find((x) => x.path === p);
    const selectable = !r.ws && G.view === 'changes' && !!f && !f.conflicted && !(G.info && G.info.state);
    const keep = G.dv && G.dv.path === p ? pane.scrollTop : 0;
    G.dv = { key, sig, path: p, r, ha, hb, selectable };
    ghLinesDraw();
    pane.scrollTop = keep;
    ghRenderFiles();
    ghRenderCommitBox();
  }
  function ghLinesDraw() {
    const d = G.dv;
    if (!d) return;
    const pane = $('#ghPane');
    const r = d.r;
    if (!r.hunks.length) {
      ghDiffMsg(r.ws ? 'Only whitespace changed' : 'No changes to the content', null, r.ws ? 'Turn off Hide whitespace to see the changes.' : 'Only the file\'s mode or attributes changed.');
      return;
    }
    let maxNo = 0;
    for (const h of r.hunks) maxNo = Math.max(maxNo, h.oldStart + h.oldCount, h.newStart + h.newCount);
    const kind = (l) => (l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx');
    const code = (l, side) => {
      if (!l) return el('span', { class: 'gh-dc none' });
      const c = el('span', { class: `gh-dc ${kind(l)}` });
      const arr = side === 'a' ? d.ha : d.hb;
      const no = side === 'a' ? l.o : l.n;
      const html = arr && no != null ? arr[no - 1] : null;
      if (html != null && GitRules.isColorLine(html)) c.innerHTML = html; else c.textContent = l.text.replace(/\r$/, '');
      if (l.noEol) c.append(el('span', { class: 'gh-noeol', title: 'No newline at end of file', text: '⊘' }));
      return c;
    };
    const gut = (l, nums) => el('span', { class: `gh-dg ${l ? kind(l) : 'none'}`, 'data-k': d.selectable && l && l.t !== ' ' ? String(l.k) : null },
      ...nums.map((n) => el('span', { class: 'gh-dn', text: n == null ? '' : String(n) })));
    const rows = [];
    let count = 0;
    r.hunks.forEach((h, hi) => {
      if (count > GH_MAX_ROWS) return;
      const hh = () => el('span', { class: 'gh-dhh', 'data-h': String(hi), title: d.selectable ? 'Include or leave out this whole hunk' : null });
      rows.push(el('div', { class: 'gh-dl gh-dhead', 'data-h': String(hi) }, hh(),
        el('span', { class: 'gh-dc hdr', text: `@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@${h.title ? ` ${h.title}` : ''}` })));
      if (!G.split) {
        for (const l of h.lines) { rows.push(el('div', { class: 'gh-dl', 'data-h': String(hi) }, hh(), gut(l, [l.o, l.n]), code(l, l.t === '-' ? 'a' : 'b'))); count++; }
        return;
      }
      // Split: context on both sides; a run of deletions sits beside the additions that follow it.
      const row = (a, b) => { rows.push(el('div', { class: 'gh-dl', 'data-h': String(hi) }, hh(), gut(a, [a && a.o]), code(a, 'a'), gut(b, [b && b.n]), code(b, 'b'))); count++; };
      const L = h.lines;
      let i = 0;
      while (i < L.length) {
        if (L[i].t === ' ') { row(L[i], L[i]); i++; continue; }
        const dels = [];
        const adds = [];
        while (i < L.length && L[i].t === '-') dels.push(L[i++]);
        while (i < L.length && L[i].t === '+') adds.push(L[i++]);
        for (let j = 0; j < Math.max(dels.length, adds.length); j++) row(dels[j] || null, adds[j] || null);
      }
    });
    const note = r.ws ? el('div', { class: 'gh-dnote', text: 'Whitespace changes are hidden, so lines cannot be picked. Turn off Hide whitespace to choose lines.' })
      : !d.selectable ? el('div', { class: 'gh-dnote', text: 'Lines cannot be picked while a conflict or an operation is in progress: the whole file goes in.' }) : null;
    const table = el('div', { class: `gh-dtable${G.split ? ' split' : ''}${d.selectable ? '' : ' ro'}`, style: `--gh-nw:${String(maxNo).length + 1}ch` }, ...rows);
    pane.replaceChildren(...[note, table, count > GH_MAX_ROWS ? el('div', { class: 'gh-dnote', text: `Only the first ${GH_MAX_ROWS} lines are shown.` }) : null].filter(Boolean));
    pane.dataset.sig = '';
    ghPaneShow('pane');
    ghLinesPaint();
  }
  // Whether change line k of file p goes into the next commit (G.unchecked and G.lines: lib/git-rules.js).
  const ghLineOn = (p, k) => GitRules.lineOn(G, p, k);
  // The gutters' on / off and each hunk bar's all / some, from the selection.
  function ghLinesPaint() {
    const d = G.dv;
    if (!d || !d.selectable) return;
    const pane = $('#ghPane');
    const on = (k) => ghLineOn(d.path, k);
    for (const g of pane.querySelectorAll('.gh-dg[data-k]')) toggle(g, 'on', on(Number(g.dataset.k)));
    const bars = new Map();
    for (const b of pane.querySelectorAll('.gh-dhh[data-h]')) { const k = b.dataset.h; if (!bars.has(k)) bars.set(k, []); bars.get(k).push(b); }
    d.r.hunks.forEach((h, hi) => {
      const st = GitRules.hunkState(G, d.path, h);
      for (const b of bars.get(String(hi)) || []) { toggle(b, 'on', st === 'on'); toggle(b, 'some', st === 'some'); }
    });
  }
  // Puts change lines ks of the diff on screen into the next commit (on) or leaves them out.
  function ghLinesSet(ks, on) {
    const d = G.dv;
    if (!d || !d.selectable || G.busy || !ks.length) return;
    GitRules.setLines(G, { path: d.path, total: d.r.changes, diffId: d.r.diffId }, ks, on);
    ghLinesPaint();
    ghRenderFiles();
    ghRenderCommitBox();
  }
  function ghHunkToggle(hi) {
    if (!G.dv) return;
    const [ks, on] = GitRules.hunkToggle(G, G.dv.path, G.dv.r.hunks[hi]);
    if (ks.length) ghLinesSet(ks, on);
  }
  // Mouse on the Changes diff: press on a gutter to switch that line, keep the button down and move over
  // other gutters to give them the same state; hover a hunk bar to see the hunk, click it to switch it.
  function ghLinesWire() {
    const pane = $('#ghPane');
    let drag = null;
    pane.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || !G.dv || !G.dv.selectable) return;
      const g = e.target.closest('.gh-dg[data-k]');
      const bar = !g && e.target.closest('.gh-dhh[data-h]');
      if (bar) { e.preventDefault(); ghHunkToggle(Number(bar.dataset.h)); return; }
      if (!g) return;
      e.preventDefault();
      const k = Number(g.dataset.k);
      drag = { on: !ghLineOn(G.dv.path, k), done: new Set([k]) };
      ghLinesSet([k], drag.on);
    });
    pane.addEventListener('mouseover', (e) => {
      const bar = e.target.closest('.gh-dhh[data-h]');
      for (const x of pane.querySelectorAll('.gh-dl.hov')) if (!bar || x.dataset.h !== bar.dataset.h) x.classList.remove('hov');
      if (bar && G.dv && G.dv.selectable) for (const x of pane.querySelectorAll(`.gh-dl[data-h="${bar.dataset.h}"]`)) x.classList.add('hov');
      if (!drag || !G.dv) return;
      const g = e.target.closest('.gh-dg[data-k]');
      if (!g) return;
      const k = Number(g.dataset.k);
      if (drag.done.has(k)) return;
      drag.done.add(k);
      ghLinesSet([k], drag.on);
    });
    pane.addEventListener('mouseleave', () => { for (const x of pane.querySelectorAll('.gh-dl.hov')) x.classList.remove('hov'); });
    window.addEventListener('mouseup', () => { drag = null; });
  }

  // ── Pictures: GitHub Desktop's 2-up image diff (before on the left, after on the right, with sizes)
  function ghImgSide(img, label, cls, before) {
    if (!img) return null;
    const pct = before && before.size ? Math.round(((img.size - before.size) / before.size) * 100) : 0;
    const size = `Size: ${ghBytes(img.size)}${pct ? ` (${pct > 0 ? '+' : ''}${pct}%)` : ''}`;
    const meta = el('div', { class: 'gh-imgmeta', text: size });
    const im = el('img', { src: img.dataUrl, alt: label || '', draggable: 'false' });
    im.addEventListener('load', () => setText(meta, `W: ${im.naturalWidth}px | H: ${im.naturalHeight}px | ${size}`));
    return el('div', { class: `gh-imgside${cls ? ` ${cls}` : ''}` }, label ? el('div', { class: 'gh-imglbl', text: label }) : null, el('div', { class: 'gh-imgbox' }, im), meta);
  }
  function ghImages(key, r) {
    const pane = $('#ghPane');
    const sig = JSON.stringify([key, r.before && r.before.size, r.after && r.after.size, r.before && r.before.dataUrl.length, r.after && r.after.dataUrl.length]);
    if (pane.dataset.sig === sig && !pane.hidden) return; // the poll: nothing changed, keep the pictures
    ghPaneShow('pane');
    G.dv = null;
    pane.replaceChildren(el('div', { class: 'gh-img2' }, ghImgSide(r.before, 'Deleted', 'del'), ghImgSide(r.after, 'Added', 'add', r.before)));
    pane.dataset.sig = sig;
  }

  // ── View file: the whole file at the selection's version, read-only (Monaco), or the picture
  // Working tree for Changes, the commit for History, the stash for the stash; a deleted file shows
  // its last version (the parent's, or HEAD's).
  async function ghViewFile(req) {
    let rev = req.mode === 'commit' || req.mode === 'stash' || req.mode === 'range' ? req.sha : '';
    let p = req.path;
    let note = '';
    if (req.status === 'D') { rev = req.mode === 'range' ? req.base : rev ? `${rev}^` : 'HEAD'; p = req.oldPath || req.path; note = ' (deleted: its last version)'; }
    const key = JSON.stringify([G.cur, 'file', rev, p]);
    G.diffKey = key;
    const at = !rev ? '' : /^[0-9a-f]+\^?$/i.test(rev) ? ` @ ${rev.slice(0, 7)}${rev.endsWith('^') ? '^' : ''}` : ` @ ${rev}`;
    setText($('#ghDiffPath'), `${p}${at}${note}`);
    const r = await window.stage.git.fileAt(G.cur, { rev, path: p });
    if (G.diffKey !== key) return;
    if (!r.ok) { ghDiffMsg(r.error); return; }
    if (r.tooLarge) { ghDiffMsg('File too large', null, `This file is ${ghBytes(r.size)}, too large to show here.`); return; }
    if (r.binary) { ghDiffMsg('Binary file', null, `${ghBytes(r.size)} of binary content is not shown.`); return; }
    if (r.image) {
      const pane = $('#ghPane');
      const sig = JSON.stringify([key, r.size, r.dataUrl.length]);
      if (pane.dataset.sig === sig && !pane.hidden) return;
      ghPaneShow('pane');
      pane.replaceChildren(el('div', { class: 'gh-img2' }, ghImgSide({ dataUrl: r.dataUrl, size: r.size }, null, null)));
      pane.dataset.sig = sig;
      return;
    }
    let m;
    try { m = await ensureMonaco(); } catch (e) { ghDiffMsg(`Could not load the file view: ${e.message}`); return; }
    if (G.diffKey !== key) return;
    if (!G.fe) {
      G.fe = m.editor.create($('#ghFileHost'), {
        model: null, theme: 'dt', readOnly: true, domReadOnly: true, automaticLayout: true, minimap: { enabled: false }, scrollBeyondLastLine: false,
        fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace', fontSize: 13, renderLineHighlight: 'none', padding: { top: 6 },
      });
    }
    const lang = langFor(p);
    if (G.fm && G.fm.key === key && G.fm.lang === lang) {
      if (G.fm.text !== r.text) { G.fm.model.setValue(r.text); G.fm.text = r.text; }
    } else {
      const model = m.editor.createModel(r.text, lang);
      G.fe.setModel(model);
      if (G.fm) G.fm.model.dispose();
      G.fm = { key, lang, model, text: r.text };
    }
    ghPaneShow('file');
  }

  // ── Drawing
  function ghRender() {
    ghRenderBar();
    ghRenderStrips();
    const has = !!G.cur && !G.infoError;
    $('#ghMain').hidden = !has;
    $('#ghEmpty').hidden = has;
    if (!has) {
      $('#ghEmptyText').replaceChildren(el('b', { text: G.cur ? baseName(G.cur) : 'No repository' }), G.infoError ? el('span', { class: 'gh-err-inline', text: ` — ${G.infoError}` }) : '');
      return;
    }
    for (const b of document.querySelectorAll('.gh-vtab[data-gh-view]')) { const on = b.dataset.ghView === G.view; toggle(b, 'on', on); b.setAttribute('aria-selected', String(on)); }
    const n = G.info ? G.info.files.length : 0;
    setText($('#ghChangesCount'), n ? String(n) : '');
    $('#ghChanges').hidden = G.view !== 'changes';
    $('#ghHistory').hidden = G.view !== 'history';
    ghRenderFiles();
    ghRenderCommitBox();
    if (G.view === 'history') ghRenderHistory();
    ghRenderRight();
  }

  // The sync button's label, line and action (lib/git-rules.js syncState).
  function ghSyncState() {
    return GitRules.syncState({ info: G.info, busy: G.busy, tagsPending: G.info ? ghTagsPending() : [], forceHas: ghForceHas, ago: timeAgo });
  }
  // One skeleton bar in place of a label that is still loading; setText writes over it.
  const ghBarSkel = (e, width) => { if (!e.querySelector('.sk-bar')) e.replaceChildren(el('i', { class: 'sk-bar', style: `width:${width}px`, 'aria-hidden': 'true' })); };
  function ghRenderBar() {
    const i = G.info;
    setText($('#ghRepoName'), G.cur ? baseName(G.cur) : 'No repository');
    $('#ghRepoBtn').title = G.cur || 'Choose a repository';
    const det = !!(i && i.detached);
    setText($('#ghBranchK'), det ? 'Detached HEAD' : 'Current branch');
    if (ghLoading()) ghBarSkel($('#ghBranchName'), 90);
    else setText($('#ghBranchName'), !i ? '—' : det ? `On ${String(i.oid || '').slice(0, 7)}` : i.branch || '—');
    $('#ghBranchBtn').disabled = !i;
    $('#ghBranchBtn').title = det ? 'You are on no branch (detached HEAD): commits made here belong to no branch. Choose a branch to switch back.'
      : i && i.upstream ? `${i.branch} → ${i.upstream}` : '';
    const s = ghSyncState();
    setText($('#ghSyncLabel'), s.label);
    setText($('#ghSyncSub'), s.sub);
    const btn = $('#ghSyncBtn');
    btn.disabled = !!s.disabled || (!!G.busy && !s.cancel);
    btn.title = s.title || '';
    toggle(btn, 'busy', !!s.cancel);
    const counts = $('#ghSyncCounts');
    const parts = [];
    if (s.behind) parts.push(`↓ ${s.behind}`);
    if (s.ahead) parts.push(`↑ ${s.ahead}`);
    setText(counts, parts.join(' '));
    counts.hidden = !parts.length;
    const pa = $('#ghPullAllBtn');
    const pulling = G.busy === 'pull-all';
    setText($('#ghPullAllLabel'), pulling ? 'Pulling all…' : 'Pull all');
    setText($('#ghPullAllSub'), pulling ? 'Click to cancel' : 'Repositories behind');
    pa.disabled = !!G.busy && !pulling;
    toggle(pa, 'busy', pulling);
    $('#ghMore').disabled = !G.cur;
    ghRenderMe();
    ghRenderCi();
  }
  function ghRenderStrips() {
    const p = $('#ghProgress');
    p.hidden = !G.busy;
    if (G.busy) setText($('#ghProgressText'), G.progress || `${{ commit: 'Committing', checkout: 'Switching branch', fetch: 'Fetching', pull: 'Pulling', 'pull-all': 'Pulling all repositories', push: 'Pushing', clone: 'Cloning', merge: 'Merging', stash: 'Stashing', discard: 'Discarding changes', revert: 'Reverting', undo: 'Undoing', squash: 'Squashing', reorder: 'Reordering', 'cherry-pick': 'Cherry-picking', continue: 'Continuing', reset: 'Resetting', tag: 'Tagging', rebase: 'Rebasing' }[G.busy] || 'Working'}…`);
    const m = $('#ghMsg');
    m.hidden = !G.msg;
    if (G.msg) {
      // The same text and label keep the drawn button, so it runs whatever act is current when clicked.
      const sig = JSON.stringify([G.msg.text, G.msg.err, G.msg.act && G.msg.act.label, !!G.busy]);
      if (m.dataset.sig !== sig) {
        m.dataset.sig = sig;
        toggle(m, 'err', !!G.msg.err);
        toggle(m, 'ok', !G.msg.err);
        m.replaceChildren(...[el('span', { class: 'grow gh-msg-text', text: G.msg.text }),
          G.msg.act ? el('button', { class: 'btn sm', disabled: !!G.busy, onclick: () => { if (G.msg && G.msg.act) G.msg.act.run(); } }, G.msg.act.label) : null,
          el('button', { class: 'icon-sm', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: () => ghSay(null), text: '×' })].filter(Boolean));
      }
    }
    const c = $('#ghConflict');
    const i = G.info;
    const st = ghOpState();
    c.hidden = !st;
    if (st) {
      const sig = JSON.stringify([st, i.conflicted, !!G.busy]);
      if (c.dataset.sig !== sig) {
        c.dataset.sig = sig;
        const what = GH_STATE[st] || 'Operation';
        const cont = (st === 'rebase' || st === 'cherry-pick') && !i.conflicted;
        const text = i.conflicted
          ? `${what} in progress: ${i.conflicted} conflicted file${i.conflicted === 1 ? '' : 's'}. ${A.gh ? 'Double-click each one to open it in the main window, accept the Current, Incoming or Both changes, then right-click it and choose Mark as resolved.' : 'Double-click each one (or select it and choose Resolve in editor) to accept the Current, Incoming or Both changes, then Mark as Resolved.'}`
          : cont ? `${what} in progress. Every conflict is resolved: continue to finish.`
            : st === 'squash' ? `${what} in progress. The changes are staged: commit them to finish.` : `${what} in progress. Every conflict is resolved: commit to finish.`;
        c.replaceChildren(...[el('span', { class: 'grow', text }),
          cont ? el('button', { class: 'btn sm primary', disabled: !!G.busy, onclick: ghContinue }, `Continue ${what.toLowerCase()}`) : null,
          el('button', { class: 'btn sm', disabled: !!G.busy, onclick: ghAbort }, `Abort ${what.toLowerCase()}`)].filter(Boolean));
      }
    }
  }
  // A message under the toolbar: errors stay until dismissed, other notes go after a few seconds.
  // act: { label, run }, a button on the message (which then stays until dismissed).
  function ghSay(text, err, act) {
    if (ghAway()) { UI.banner(text ? String(text) : '', { key: 'git', severity: err ? 'error' : 'info', clearAfter: err ? 0 : 5000 }); return; }
    clearTimeout(G.msgTimer);
    G.msg = text ? { text: String(text), err: !!err, act: act || null } : null;
    if (G.msg && !err && !act) G.msgTimer = setTimeout(() => { G.msg = null; ghRenderStrips(); }, 5000);
    ghRenderStrips();
  }

  // One row in a file list: the changed files (with a tick box), a commit's or a stash's files.
  function ghFileRow(f, o) {
    const name = baseName(f.path);
    const dir = f.path.slice(0, f.path.length - name.length);
    const merging = !!(G.info && G.info.state === 'merge');
    return el('div', {
      class: `gh-file${o.selected ? ' sel' : ''}${f.conflicted ? ' conflict' : ''}`, role: 'option', 'aria-selected': String(!!o.selected), 'data-path': f.path,
      title: `${f.oldPath ? `${f.oldPath} → ${f.path}` : f.path} · ${GH_ST[f.status] || f.status}`,
      onclick: (e) => { if (!e.target.closest('input')) o.onSelect(); },
      ondblclick: o.onOpen ? (e) => { if (!e.target.closest('input')) o.onOpen(); } : null,
      oncontextmenu: o.menu ? (e) => { e.preventDefault(); e.stopPropagation(); o.onSelect(); o.menu(e); } : null,
    },
    o.checkbox ? ghFileCheck(f, merging) : null,
    el('span', { class: 'gh-path' },
      f.oldPath ? el('span', { class: 'gh-dir', text: `${f.oldPath} → ` }) : null,
      el('span', { class: 'gh-dir', text: dir }), el('span', { class: 'gh-name', text: name })),
    el('span', { class: `gh-st s-${f.status}`, 'aria-label': GH_ST[f.status] || f.status, text: f.status }));
  }
  // A changed file's tick box: ticked (all of it goes in), clear (none), or mixed when only some of
  // its lines are picked (GitHub Desktop's partial selection). Clicking a mixed box puts it all back in.
  function ghFileCheck(f, merging) {
    const part = G.lines.has(f.path);
    const cb = el('input', {
      type: 'checkbox', checked: !G.unchecked.has(f.path), disabled: merging || !!G.busy, 'aria-label': `Include ${f.path} in the commit`,
      'aria-checked': part ? 'mixed' : null,
      onchange: (e) => {
        G.lines.delete(f.path);
        if (part || e.target.checked) G.unchecked.delete(f.path); else G.unchecked.add(f.path);
        ghRenderFiles();
        ghRenderCommitBox();
        ghLinesPaint();
      },
    });
    cb.indeterminate = part;
    return cb;
  }
  function ghRenderFiles() {
    const box = $('#ghFiles');
    const i = G.info;
    const files = i ? i.files : [];
    const merging = !!(i && i.state === 'merge');
    const loading = ghLoading();
    if (loading) ghBarSkel($('#ghCount'), 100);
    else setText($('#ghCount'), files.length === 1 ? '1 changed file' : `${files.length} changed files`);
    const all = $('#ghAll');
    const n = files.filter((f) => !G.unchecked.has(f.path)).length;
    const part = files.some((f) => G.lines.has(f.path));
    all.checked = files.length > 0 && n === files.length && !part;
    all.indeterminate = (n > 0 && n < files.length) || part;
    all.disabled = !files.length || merging || !!G.busy;
    const sig = JSON.stringify([files.map((f) => [f.path, f.oldPath, f.status, f.conflicted]), [...G.unchecked], [...G.lines.keys()], G.sel, G.stashes, [...G.stashPick], merging, !!G.busy, !!G.prv, loading]);
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    if (loading) { box.replaceChildren(UI.skeleton('repos')); return; }
    const rows = files.map((f) => ghFileRow(f, {
      checkbox: true, selected: !!(G.sel && G.sel.kind === 'file' && G.sel.path === f.path),
      onSelect: () => ghSelect({ kind: 'file', path: f.path }), menu: (e) => ghFileMenu(e, f),
      onOpen: GitRules.resolvable(f, G.prv) ? () => ghOpenConflict(f) : null,
    }));
    if (i && G.stashes.length) rows.push(ghStashHead(), ...G.stashes.map(ghStashRow));
    if (!rows.length) rows.push(el('div', { class: 'gh-none', text: i ? 'No local changes' : '' }));
    box.replaceChildren(...rows);
    const s = box.querySelector('.gh-file.sel');
    if (s) s.scrollIntoView({ block: 'nearest' });
  }
  // The stashes under the changed files: a heading, then one row per stash, newest first. With two or more,
  // each has a tick box and the heading's Combine makes the ticked ones into one.
  function ghStashHead() {
    const n = G.stashes.length;
    const k = G.stashPick.size;
    return el('div', { class: 'gh-stashhead', role: 'presentation' },
      el('span', { class: 'grow', text: 'Stashed changes' }), n > 1 ? el('span', { class: 'gh-n', text: String(n) }) : null,
      n > 1 ? el('button', {
        class: 'btn sm', disabled: k < 2 || !!G.busy, title: k < 2 ? 'Tick two or more stashes to combine them into one' : `Combine the ${k} ticked stashes into one`, onclick: ghStashCombine,
      }, k > 1 ? `Combine ${k}…` : 'Combine…') : null);
  }
  function ghStashRow(s) {
    const on = !!(G.sel && G.sel.kind === 'stash' && G.sel.sha === s.sha);
    const { name } = GitRules.stashLabel(s.message);
    return el('div', {
      class: `gh-file gh-stashrow${on ? ' sel' : ''}`, role: 'option', 'aria-selected': String(on), 'data-stash': s.sha,
      title: `${s.message} · ${new Date(s.date).toLocaleString()}`, onclick: (e) => { if (!e.target.closest('input')) ghSelect({ kind: 'stash', sha: s.sha }); },
    },
    G.stashes.length > 1 ? el('input', { type: 'checkbox', checked: G.stashPick.has(s.sha), disabled: !!G.busy, 'aria-label': `Pick ${name} to combine`, onchange: () => ghStashTick(s.sha) }) : null,
    el('span', { class: 'gh-path' }, el('span', { class: 'gh-name', text: name })),
    el('span', { class: 'gh-stashago', text: timeAgo(s.date) }));
  }
  function ghStashTick(sha) {
    if (!G.stashPick.delete(sha)) G.stashPick.add(sha);
    ghRenderFiles();
  }
  function ghRenderCommitBox() {
    const i = G.info;
    const merging = !!(i && i.state === 'merge');
    const n = ghIncluded().length;
    const amend = $('#ghAmend').checked;
    const summary = $('#ghSummary').value.trim();
    const btn = $('#ghCommit');
    const branch = i ? i.branch || 'HEAD' : '';
    const label = !i ? ['Commit'] : merging ? ['Commit merge'] : amend ? ['Amend last commit'] : [`Commit ${n ? `${n} file${n === 1 ? '' : 's'} ` : ''}to `, el('b', { text: branch })];
    const sig = JSON.stringify([merging, amend, n, branch]);
    if (btn.dataset.sig !== sig) { btn.dataset.sig = sig; btn.replaceChildren(...label); }
    const midOp = !!(i && (i.state === 'rebase' || i.state === 'cherry-pick'));
    const squashing = !!(i && i.squash && i.conflicted); // a squash and merge with conflicts left
    btn.disabled = !i || !!G.busy || !summary || midOp || squashing || (merging ? i.conflicted > 0 : !n && !amend);
    btn.title = midOp ? `Finish the ${GH_STATE[i.state].toLowerCase()} with Continue in the bar above` : !summary ? 'Enter a summary first' : (merging || squashing) && i.conflicted ? 'Resolve every conflict first' : !n && !amend ? 'Tick at least one file' : 'Ctrl+Enter';
    $('#ghAmend').disabled = !i || !i.oid || merging || !!G.busy;
    $('#ghSummary').disabled = !i;
    $('#ghDesc').disabled = !i;
    $('#ghCoAuthors').disabled = !i;
    $('#ghCoBtn').disabled = !i;
    const u = $('#ghUndo');
    const show = !!(G.undo && i && !i.state && i.oid === G.undo.sha && (!i.upstream || i.ahead > 0));
    u.hidden = !show;
    if (show) {
      const sig2 = JSON.stringify([G.undo, !!G.busy]);
      if (u.dataset.sig !== sig2) {
        u.dataset.sig = sig2;
        u.replaceChildren(el('span', { class: 'grow', text: `Committed: ${G.undo.summary}` }), el('button', { class: 'btn sm', disabled: !!G.busy, onclick: ghUndo }, 'Undo'));
      }
    }
  }
  function ghRenderHistory() {
    const box = $('#ghCommits');
    const L = G.log;
    const C = G.cmp;
    ghRenderCompare();
    const sig = JSON.stringify([L ? L.commits.length : -1, L && L.more, L && L.loading, L ? [...L.unpushed].length : 0, G.commit && G.commit.sha, L && L.commits[0] && L.commits[0].sha,
      [...G.hsel], G.hfilter, !!G.busy, L ? L.commits.map((c) => c.refs.join(',')).join('|') : '',
      C ? [C.branch, C.tab, C.loading, C.ahead.map((c) => c.sha).join(), C.behind.map((c) => c.sha).join()] : null]);
    if (box.dataset.sig === sig) return;
    box.dataset.sig = sig;
    if (C && C.loading) { box.replaceChildren(UI.skeleton('commits')); return; }
    if (!L && !C) { box.replaceChildren(UI.skeleton('commits')); return; }
    const unpushed = (sha) => !C && L.unpushed.has(sha);
    const rows = ghVisibleCommits().map((c) => {
      const on = G.hsel.has(c.sha);
      const refs = c.refs.map((r) => r.replace(/^HEAD -> /, '')).filter((r) => r && r !== 'HEAD');
      const tags = refs.filter((r) => r.startsWith('tag: ')).map((r) => r.slice(5));
      const branches = refs.filter((r) => !r.startsWith('tag: '));
      return el('div', {
        class: `gh-crow${on ? ' sel' : ''}`, role: 'option', 'aria-selected': String(on), 'data-sha': c.sha, draggable: G.busy || C ? 'false' : 'true',
        title: `${c.summary}\n${c.author} · ${new Date(c.date).toLocaleString()}`,
        onclick: (e) => ghCommitClick(e, c.sha),
        oncontextmenu: (e) => { e.preventDefault(); e.stopPropagation(); if (!on) ghSelectCommit(c.sha); if (C) ghCompareMenu(e, c); else ghCommitMenu(e, c, ghLogIdx(c.sha)); },
      },
      ghAv(c.email, c.author, 22),
      el('div', { class: 'gh-c-body' },
        el('div', { class: 'gh-c-sum' }, el('span', { class: 'grow gh-c-text', text: c.summary || '(no message)' }), unpushed(c.sha) ? el('span', { class: 'gh-up', title: 'Not pushed yet', text: '↑' }) : null),
        el('div', { class: 'gh-c-meta' }, el('span', { class: 'gh-c-who', text: `${c.author} · ${timeAgo(c.date)}` }),
          ...branches.slice(0, 3).map((r) => el('span', { class: 'gh-ref', text: r })),
          ...tags.slice(0, 4).map((t) => el('span', { class: 'gh-ref gh-tag', title: `Tag ${t}${ghTagsPending().includes(t) ? ' (not pushed yet)' : ''}`, text: t })))));
    });
    if (C) {
      if (!rows.length) {
        const other = (C.tab === 'behind' ? C.ahead : C.behind).length; // point across only when the other tab has something
        rows.push(el('div', { class: 'gh-none', text: G.hfilter.trim() && C[C.tab].length ? 'No commits match.' : other ? 'No commits here — see the other tab.' : 'No commits.' }));
      }
    } else if (L.loading) rows.push(UI.skeleton('commits', rows.length ? 3 : 8)); // more commits load under the ones shown
    else if (!L.commits.length) rows.push(el('div', { class: 'gh-none', text: 'No commits yet.' }));
    else if (G.hfilter.trim()) {
      if (!rows.length) rows.push(el('div', { class: 'gh-none', text: 'No commits match.' }));
      if (L.more) rows.push(el('div', { class: 'gh-more-row' }, el('button', { class: 'btn sm', onclick: ghLoadLog }, 'Search older commits')));
    }
    box.replaceChildren(...rows);
  }
  // The right side's header (the commit or the stash) and its file list.
  function ghRenderRight() {
    const info = $('#ghInfo');
    const cf = $('#ghCFiles');
    let head = null;
    let files = null;
    let cur = null;
    let pick = null;
    let menu = null;
    let sig = null;
    if (G.prv) {
      // Preview pull request (Desktop's "Open a pull request"): the base to merge into, what goes in, and
      // the changed files of the branch since it left the base.
      const P = G.prv;
      const r = P.r && P.r.ok ? P.r : null;
      const i = G.info || {};
      sig = JSON.stringify(['p', P.base, P.bases, P.loading, r && [r.head, r.mergeBase, r.commits, r.added, r.removed], r && r.files.map((f) => f.path), P.file, !!G.busy, i.upstream, i.branch]);
      const n = r ? r.commits : 0;
      const base = el('select', { class: 'gh-pr-base', 'aria-label': 'Base branch', onchange: (e) => ghPreviewPR(e.target.value) },
        P.base ? null : el('option', { value: '', text: 'Choose a base branch' }),
        ...P.bases.map((b) => el('option', { value: b, selected: b === P.base, text: b.replace(/^[^/]+\//, '') })));
      const canCreate = !!(i.webUrl && i.branch && i.upstream && r && n > 0);
      head = [el('div', { class: 'gh-i-top' }, el('div', { class: 'gh-i-main' },
        el('div', { class: 'gh-i-sum', text: 'Open a pull request' }),
        el('div', { class: 'gh-i-meta gh-pr-merge' }, el('span', {}, 'Merge ', el('b', { text: `${n} commit${n === 1 ? '' : 's'}` }), ' into '), base,
          el('span', {}, ' from ', el('b', { text: i.branch || 'HEAD' }), '.')),
        r ? el('div', { class: 'gh-i-meta' }, el('span', { class: 'gh-pr-add', text: `${r.added} added line${r.added === 1 ? '' : 's'}` }), el('span', { class: 'gh-pr-del', text: `${r.removed} removed line${r.removed === 1 ? '' : 's'}` }),
          el('span', { text: `${r.files.length} changed file${r.files.length === 1 ? '' : 's'}` })) : null,
        el('div', { class: 'gh-i-acts' },
          el('button', {
            class: 'btn sm primary', disabled: !canCreate, onclick: () => ghCreatePR(P.base),
            title: !i.webUrl ? 'This repository has no GitHub remote.' : !i.upstream ? 'Publish the branch first: a pull request needs it on GitHub.' : 'Create pull request on GitHub.',
          }, 'Create pull request'),
          el('button', { class: 'btn sm', onclick: () => { ghLeavePreview(); ghRenderRight(); ghShowSelection(); } }, 'Cancel'))))];
      files = r && n > 0 ? r.files : null;
      cur = P.file;
      pick = (f) => { P.file = f.path; ghRenderRight(); ghShowSelection(); };
      menu = () => null;
    } else if (G.view === 'history' && G.commit && G.hsel.size <= 1) {
      const c = G.commit;
      const lc = ghFindCommit(c.sha);
      const text = c.message || (lc ? lc.summary : '');
      const nl = text.indexOf('\n');
      const sum = nl < 0 ? text : text.slice(0, nl);
      const body = nl < 0 ? '' : text.slice(nl + 1).trim();
      sig = JSON.stringify(['c', c.sha, text, c.files && c.files.map((f) => f.path), c.file, !!lc, c.added, c.removed]);
      const stat = c.files && c.added != null && c.removed != null;
      head = [el('div', { class: 'gh-i-top' },
        lc ? ghAv(lc.email, lc.author, 32) : null,
        el('div', { class: 'gh-i-main' },
          el('div', { class: 'gh-i-sum', text: sum }),
          body ? el('pre', { class: 'gh-i-body', text: body }) : null,
          el('div', { class: 'gh-i-meta' },
            lc ? el('span', { text: `${lc.author} <${lc.email}> · ${new Date(lc.date).toLocaleString()}` }) : null,
            el('button', { class: 'gh-sha', title: 'Copy the full SHA', onclick: () => { window.stage.copy(c.sha); ghSay('SHA copied.'); } }, c.sha.slice(0, 7)),
            c.files ? el('span', { text: `${c.files.length} changed file${c.files.length === 1 ? '' : 's'}` }) : null,
            stat ? el('span', { class: 'gh-i-stat', title: `${c.added.toLocaleString()} added line${c.added === 1 ? '' : 's'}, ${c.removed.toLocaleString()} removed line${c.removed === 1 ? '' : 's'}` },
              el('span', { class: 'gh-pr-add', text: `+${c.added.toLocaleString()}` }), ' ',
              el('span', { class: 'gh-pr-del', text: `−${c.removed.toLocaleString()}` })) : null)))];
      files = c.files || [];
      cur = c.file;
      pick = (f) => { c.file = f.path; ghRenderRight(); ghShowSelection(); };
      menu = (f) => (e) => ghPathMenu(e, f);
    } else if (G.view === 'changes' && G.sel && G.sel.kind === 'stash' && G.stash) {
      const s = G.stash;
      const label = GitRules.stashLabel(s.message);
      sig = JSON.stringify(['s', s.sha, s.message, s.files && s.files.map((f) => f.path), s.file, !!G.busy]);
      head = [
        el('div', { class: 'gh-i-sum', text: label.name }),
        el('div', { class: 'gh-i-meta' }, el('span', { text: `Stashed${label.branch ? ` on ${label.branch}` : ''}${s.date ? ` · ${new Date(s.date).toLocaleString()}` : ''}` }),
          s.files ? el('span', { text: `${s.files.length} changed file${s.files.length === 1 ? '' : 's'}` }) : null),
        el('div', { class: 'gh-i-acts' },
          el('button', { class: 'btn sm primary', disabled: !!G.busy, onclick: ghStashRestore }, 'Restore'),
          el('button', { class: 'btn sm', disabled: !!G.busy, onclick: ghStashDiscard }, 'Discard')),
      ];
      files = s.files || [];
      cur = s.file;
      pick = (f) => { s.file = f.path; ghRenderRight(); ghShowSelection(); };
      menu = (f) => (e) => ghPathMenu(e, f);
    }
    if (info.hidden !== !head) info.hidden = !head;
    if (cf.hidden !== !files) cf.hidden = !files;
    if (!head) { info.dataset.sig = ''; return; }
    if (info.dataset.sig === sig) return;
    info.dataset.sig = sig;
    info.replaceChildren(...head);
    cf.replaceChildren(...(files || []).map((f) => ghFileRow(f, { selected: f.path === cur, onSelect: () => pick(f), menu: menu(f) })));
  }

  // ── Menus and small sheets
  const ghMenu = (e, items, cls, opts) => UI.menu(e, items, { ...opts, cls: `gh-m${cls ? ` ${cls}` : ''}` });
  const ghClamp = UI.clamp;
  // A drop-down under a toolbar button: a filter box, a list, and a footer.
  // dock: an element the drop-down covers exactly instead (GitHub Desktop's repository list over the sidebar).
  // above: open over the button instead of under it (the Explorer's branch bar at the panel bottom).
  function ghDrop(btn, { title, placeholder, headExtra, foot, dock, above }) {
    closeCtx();
    closeMenus();
    const r = btn.getBoundingClientRect();
    const d = dock && dock.getBoundingClientRect();
    const docked = d && d.width > 0 && d.height > 0;
    const filter = el('input', { type: 'search', class: 'gh-drop-filter', placeholder: placeholder || 'Filter', 'aria-label': placeholder || 'Filter', spellcheck: 'false' });
    const list = el('div', { class: 'gh-drop-list' }, UI.skeleton('menu'));
    const style = docked
      ? `left:${Math.round(d.left)}px;top:${Math.round(d.top)}px;width:${Math.round(d.width)}px;height:${Math.round(d.height)}px`
      : `left:${Math.round(r.left)}px;top:${Math.round(r.bottom + 4)}px`;
    const m = el('div', { class: `menu ctx gh-m gh-drop${docked ? ' gh-docked' : ''}`, 'data-for': btn.id, role: 'dialog', 'aria-label': title || 'Menu', style },
      title ? el('div', { class: 'menu-section', text: title }) : null,
      el('div', { class: 'gh-drop-head' }, filter, headExtra || null), list, foot ? el('div', { class: 'gh-drop-foot' }, ...foot) : null);
    document.body.append(m);
    // A click anywhere in it closes the ⋯ menu over it (capture: tabs and buttons stop propagation); the
    // ⋯ button toggles that menu itself.
    m.addEventListener('click', (e) => { if (!e.target.closest('.gh-drop-more')) UI.closeChildCtx(); }, true);
    if (docked) window.addEventListener('resize', () => m.remove(), { once: true }); // the sidebar it covers moved
    else {
      // Pinned by its bottom edge, so the branch list filling in later grows it upward, not over the bar.
      if (above) Object.assign(m.style, { top: 'auto', bottom: `${Math.round(window.innerHeight - r.top + 4)}px`, maxHeight: `${Math.max(120, Math.round(r.top - 8))}px` });
      ghClamp(m);
    }
    filter.focus();
    filter.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); const first = list.querySelector('.menu-item:not([disabled])'); if (first) first.click(); }
      if (e.key === 'ArrowDown') { e.preventDefault(); const first = list.querySelector('.menu-item:not([disabled])'); if (first) first.focus(); }
    });
    list.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const items = [...list.querySelectorAll('.menu-item:not([disabled])')];
      const k = items.indexOf(document.activeElement);
      const n = e.key === 'ArrowDown' ? Math.min(items.length - 1, k + 1) : k - 1;
      if (n < 0) filter.focus(); else items[n].focus();
    });
    return { m, filter, list };
  }
  // A one-line text question; resolves with the text, or null on Cancel / Escape.
  const ghAsk = (o) => UI.ask({ cls: 'gh-sheet', ...o });

  // Right-click on a changed file.
  function ghFileMenu(e, f) {
    const abs = ghAbs(f.path);
    const name = baseName(f.path);
    const ext = name.lastIndexOf('.') > 0 ? name.slice(name.lastIndexOf('.')) : '';
    const n = ghIncluded().length;
    ghMenu(e, [
      f.conflicted ? { label: 'Mark as resolved', disabled: !!G.busy, run: () => ghOp('resolve', () => window.stage.git.markResolved(G.cur, [f.path])) } : null,
      f.conflicted ? '-' : null,
      { label: 'Discard changes…', danger: true, disabled: !!G.busy, run: () => ghDiscard([f]) },
      n > 1 ? { label: `Discard ${n} ticked changes…`, danger: true, disabled: !!G.busy, run: () => ghDiscard(ghIncluded()) } : null,
      '-',
      { label: 'Ignore file (add to .gitignore)', disabled: !f.untracked || !!G.busy, run: () => ghIgnore(f.path) },
      ext ? { label: `Ignore all ${ext} files (add to .gitignore)`, disabled: !f.untracked || !!G.busy, run: () => ghIgnore(`*${ext}`) } : null,
      ...ghFolderIgnoreItems(f.path),
      '-',
      { label: 'Copy file path', run: () => window.stage.copy(abs) },
      { label: 'Copy relative file path', run: () => window.stage.copy(f.path) },
      { label: 'Show in Explorer', disabled: f.status === 'D', run: () => window.stage.explorer.reveal(abs) },
      A.gh ? null : { label: 'Open in editor', disabled: f.status === 'D', run: () => openFile(abs, { pin: true, focus: true }) },
      ghVs ? { label: 'Open in Visual Studio Code', disabled: f.status === 'D', run: () => ghOpenVs(abs) } : null,
      G.fileView ? { label: 'Show the changes', run: () => ghSetFileView(false) } : { label: f.status === 'D' ? 'View file (its last version)' : 'View file', run: () => ghSetFileView(true) },
    ]);
  }
  // "Ignore folder" items, one per parent folder of a repo-relative path, deepest first.
  // Patterns are anchored to the repo root (/a/b/) and git's special characters are escaped.
  function ghFolderIgnoreItems(rel) {
    const parts = String(rel || '').split('/').slice(0, -1);
    if (!parts.length) return [];
    const esc = (s) => s.replace(/[\\*?[\]]/g, '\\$&').replace(/^[#!]/, '\\$&').replace(/ $/, '\\ ');
    const items = [];
    for (let i = parts.length; i >= 1; i--) {
      const folder = parts.slice(0, i).join('/');
      items.push({ label: `Ignore folder ${folder}/ (add to .gitignore)`, disabled: !!G.busy, run: () => ghIgnore(`/${parts.slice(0, i).map(esc).join('/')}/`) });
    }
    return [{ section: 'Ignore folder' }, ...items];
  }
  // Right-click on a file of a commit or the stash. View file shows it at that commit (or in the stash);
  // the editors open the working-tree copy.
  function ghPathMenu(e, f) {
    const abs = ghAbs(f.path);
    const at = G.view === 'history' ? 'at this commit' : 'in the stash';
    ghMenu(e, [
      G.fileView ? { label: 'Show the changes', run: () => ghSetFileView(false) } : { label: f.status === 'D' ? 'View file (before it was deleted)' : `View file ${at}`, run: () => ghSetFileView(true) },
      '-',
      { label: 'Copy file path', run: () => window.stage.copy(abs) },
      { label: 'Copy relative file path', run: () => window.stage.copy(f.path) },
      { label: 'Show in Explorer', run: () => window.stage.explorer.reveal(abs) },
      A.gh ? null : { label: 'Open in editor', run: () => openFile(abs, { pin: true, focus: true }) },
      ghVs ? { label: 'Open in Visual Studio Code', run: () => ghOpenVs(abs) } : null,
      ...(f.path.includes('/') ? ['-', ...ghFolderIgnoreItems(f.path)] : []),
    ]);
  }
  // Right-click on a commit in History.
  function ghCommitMenu(e, c, idx) {
    const L = G.log;
    const i = G.info;
    const busy = !!G.busy;
    const mid = !!(i && i.state);
    if (G.hsel.size > 1 && G.hsel.has(c.sha)) {
      const shas = ghSelShas();
      const n = shas.length;
      ghMenu(e, [
        { label: `Cherry-pick ${n} commits…`, disabled: busy || mid, run: () => ghBranchMenu('cherry', shas) },
        { label: `Squash ${n} commits…`, disabled: busy || mid || !(i && i.branch), run: () => ghSquashStart(shas.slice(0, -1), shas[n - 1]) },
        '-',
        { label: 'Copy SHAs', run: () => window.stage.copy(shas.join('\n')) },
      ]);
      return;
    }
    const canUndo = idx === 0 && L && L.unpushed.has(c.sha) && !mid;
    const isHead = !!(i && i.oid === c.sha);
    const tags = c.refs.filter((r) => r.startsWith('tag: ')).map((r) => r.slice(5));
    ghMenu(e, [
      { label: 'Undo commit…', disabled: !canUndo || busy, run: ghUndo },
      { label: 'Reset to commit…', disabled: isHead || busy || mid, run: () => ghResetTo(c) },
      { label: 'Checkout commit', disabled: (isHead && i.detached) || busy || mid, run: () => ghCheckoutCommit(c) },
      { label: 'Revert changes in commit', disabled: busy, run: () => ghRevert(c) },
      '-',
      { label: 'Create branch from commit…', disabled: busy, run: () => ghNewBranch(c.sha) },
      { label: 'Create tag…', disabled: busy, run: () => ghCreateTag(c) },
      ...tags.map((t) => ({ label: `Delete tag ${t}…`, disabled: busy, run: () => ghDeleteTag(t) })),
      '-',
      { label: 'Cherry-pick commit…', disabled: busy || mid, run: () => ghBranchMenu('cherry', [c.sha]) },
      '-',
      { label: 'Copy SHA', run: () => window.stage.copy(c.sha) },
      { label: 'Copy summary', run: () => window.stage.copy(c.summary) },
      tags.length ? { label: tags.length === 1 ? `Copy tag ${tags[0]}` : 'Copy tags', run: () => window.stage.copy(tags.join('\n')) } : null,
      G.info && G.info.webUrl ? { label: 'View on GitHub', run: () => window.open(`${G.info.webUrl}/commit/${c.sha}`) } : null,
    ]);
  }
  // The ⋯ beside the changed-file count.
  function ghChangesMenu(e) {
    const i = G.info;
    const n = i ? i.files.length : 0;
    ghMenu(e, [
      { label: 'Stash all changes', disabled: !n || !!G.busy || !!(i && i.state), run: () => ghOp('stash', () => window.stage.git.stash(G.cur)) },
      { label: 'Discard all changes…', danger: true, disabled: !n || !!G.busy, run: () => ghDiscard(i.files) },
      '-',
      { label: 'Include all', disabled: !n, run: () => { G.unchecked.clear(); G.lines.clear(); ghRender(); ghLinesPaint(); } },
      { label: 'Exclude all', disabled: !n, run: () => { for (const f of i.files) G.unchecked.add(f.path); G.lines.clear(); ghRender(); ghLinesPaint(); } },
    ]);
  }
  // The ⋯ at the right end of the toolbar.
  function ghMoreMenu(e) {
    const i = G.info;
    ghMenu(e, [
      i && i.webUrl ? { label: 'View on GitHub', run: () => window.open(i.webUrl) } : null,
      i && i.webUrl && i.branch && i.upstream ? { label: 'View branch on GitHub', run: () => window.open(`${i.webUrl}/tree/${i.branch.split('/').map(encodeURIComponent).join('/')}`) } : null,
      i && i.webUrl ? '-' : null,
      { section: 'Branch' },
      ...ghBranchActions(),
      '-',
      { section: 'Repository' },
      i && !i.remote ? { label: 'Publish repository…', disabled: !!G.busy, run: () => ghPublish() } : null,
      { label: 'Repository settings…', disabled: !G.cur, run: () => ghSettings() },
      '-',
      ghVs ? { label: 'Open in Visual Studio Code', run: () => ghOpenVs(G.cur) } : null,
      { label: 'Show in Explorer', run: () => window.stage.folders.open(G.cur) },
      A.gh ? null : { label: 'Open in terminal', run: () => termOpen(null, G.cur) },
      { label: 'Copy repository path', run: () => window.stage.copy(G.cur) },
      '-',
      { label: i && i.remote ? `Fetch ${i.remote}` : 'Fetch', disabled: !i || !i.remote || !!G.busy, run: () => ghNet('fetch') },
      { label: 'Refresh', run: () => ghRefresh({ log: true }) },
      '-',
      { label: `${G.avOn ? '✓ ' : ''}Show profile pictures`, run: ghAvToggle },
      { label: 'Options…', run: () => ghIdentity() },
    ], 'gh-more');
  }

  // ── Repository menu
  // Commits to pull / push per repository, from each one's last fetch: normPath → { behind, ahead }.
  const GAB = {};
  // The repository menu while it is open: its list, its draw, the paths it shows, the badge signature of
  // the last draw and when the other repositories were last re-checked. ghPickerLive keeps it current.
  let GP = null;
  function ghAbLoad(paths) {
    const list = [...new Set(paths.filter(Boolean))];
    if (!list.length) return Promise.resolve();
    return window.stage.git.aheadBehind(list).then((r) => {
      if (!r || !r.ok) return;
      for (const p of list) delete GAB[normPath(p)]; // a repository with nothing to report has no entry
      for (const [p, v] of Object.entries(r.map)) GAB[normPath(p)] = v;
    }).catch(() => {});
  }
  // GitHub Desktop's blue dot on a repository row with uncommitted changes, or null.
  function ghDot(p) {
    const cur = G.info && normPath(p) === normPath(G.cur);
    const on = cur ? G.info.files.length > 0 : !!(GAB[normPath(p)] && GAB[normPath(p)].changed);
    return on ? el('span', { class: 'gh-dot', title: 'Uncommitted changes', 'aria-label': 'Uncommitted changes' }) : null;
  }
  // The orange dot on a repository row with at least one stash, or null. Sits after the blue dot.
  function ghStashDot(p) {
    const cur = G.info && normPath(p) === normPath(G.cur);
    const on = cur ? G.info.stash > 0 : !!(GAB[normPath(p)] && GAB[normPath(p)].stashed);
    return on ? el('span', { class: 'gh-dot stash', title: 'Stashed changes', 'aria-label': 'Stashed changes' }) : null;
  }
  // The ↓ / ↑ pill on a repository row, or null when it is in step with its upstream.
  function ghAb(p) {
    const cur = G.info && normPath(p) === normPath(G.cur);
    const v = cur ? G.info : GAB[normPath(p)];
    if (!v || (!v.behind && !v.ahead)) return null;
    const t = [v.behind ? `↓ ${v.behind}` : '', v.ahead ? `↑ ${v.ahead}` : ''].filter(Boolean).join(' ');
    const tip = [v.behind ? `${v.behind} commit${v.behind === 1 ? '' : 's'} to pull` : '', v.ahead ? `${v.ahead} commit${v.ahead === 1 ? '' : 's'} to push` : ''].filter(Boolean).join(', ');
    return el('span', { class: 'gh-counts', title: tip, text: t });
  }
  // Whether a local clone is a private GitHub repository, when the account's list is loaded.
  function ghPrivate(p) {
    if (!GR.data) return false;
    const n = normPath(p);
    for (const g of GR.data.groups) for (const r of g.repos) { const l = GR.local[r.fullName.toLowerCase()]; if (l && normPath(l) === n) return !!r.private; }
    return false;
  }
  // The badge inputs of the menu's rows (GitRules.badgeSig): the open repository's from its status, as
  // ghAb / ghDot / ghStashDot draw them, the others' from GAB.
  function ghPickerSig(paths) {
    return GitRules.badgeSig(paths.filter(Boolean).map((p) => {
      const cur = G.info && normPath(p) === normPath(G.cur);
      const v = cur ? { behind: G.info.behind, ahead: G.info.ahead, changed: G.info.files.length > 0, stashed: G.info.stash > 0 } : GAB[normPath(p)];
      return { path: normPath(p), ...v };
    }));
  }
  // After every status read: redraws the open menu in place when a pill or dot would change (the open
  // repository's read G.info, so a redraw is enough), and re-checks the other repositories' at most every
  // GH_AB_MS, or now after a write (force). No timer of its own: once the menu is gone there is nothing to do.
  function ghPickerLive(force) {
    if (!GP) return;
    if (!GP.list.isConnected) { GP = null; return; }
    if (ghPickerSig(GP.paths()) !== GP.sig) GP.draw();
    const now = Date.now();
    if (!force && now - GP.at < GH_AB_MS) return;
    GP.at = now;
    ghAbLoad(GP.paths()).then(() => { if (GP && GP.list.isConnected && ghPickerSig(GP.paths()) !== GP.sig) GP.draw(); });
  }
  async function ghRepoMenu() {
    if (!G.wired) ghWire();
    const add = el('button', {
      class: 'btn sm', 'aria-haspopup': 'true',
      onclick: (e) => {
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        ghMenu({ clientX: r.left, clientY: r.bottom + 2 }, [
          { label: 'Clone repository…', run: () => ghClone() },
          { label: 'Create new repository…', run: () => ghCreateRepo() },
          { label: 'Add existing repository…', run: () => ghAddRepo() },
        ]);
      },
    }, 'Add ▾');
    // Desktop's Repository menu entry for the open repository.
    const settings = el('button', { class: 'btn sm', title: G.cur ? `Repository settings for ${baseName(G.cur)}` : 'No repository open', disabled: !G.cur, onclick: (e) => { e.stopPropagation(); closeCtx(); ghSettings(); } }, 'Settings');
    const { list, filter } = ghDrop($('#ghRepoBtn'), { placeholder: 'Filter', headExtra: el('span', { class: 'gh-drop-btns' }, add, settings), dock: $('#ghLeft') });
    const auto = await ghAutoRepo();
    if (!list.isConnected) return;
    const draw = () => {
      if (!list.isConnected) return;
      const q = filter.value.trim().toLowerCase();
      const seen = new Set();
      const rows = [];
      const row = (p, tag, removable) => el('button', {
        class: `menu-item gh-repo${normPath(p) === normPath(G.cur) ? ' active' : ''}`, role: 'menuitem', title: p,
        onclick: () => { closeCtx(); ghSetRepo(p, tag === 'explorer'); },
      },
      el('span', { class: `ic ${ghPrivate(p) ? 'lock' : 'repo'}` }),
      el('span', { class: 'grow', text: baseName(p) }),
      tag === 'explorer' ? el('span', { class: 'tag', text: 'Explorer folder' }) : null,
      ghAb(p), ghDot(p), ghStashDot(p),
      removable ? el('span', {
        class: 'gh-x', role: 'button', tabindex: '0', title: 'Remove from this list', 'aria-label': `Remove ${baseName(p)} from this list`, text: '×',
        onclick: (e) => { e.stopPropagation(); ghForget(p); draw(); },
        onkeydown: (e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault(); e.stopPropagation();
          // Focus moves to a neighbouring row first: draw() restores focus by row title, and this row is going.
          const all = [...list.querySelectorAll('.menu-item')], i = all.indexOf(e.currentTarget.closest('.menu-item'));
          const next = all[i + 1] || all[i - 1];
          if (next) next.focus();
          ghForget(p); draw();
        },
      }) : null);
      const match = (p) => !q || p.toLowerCase().includes(q);
      if (auto && match(auto)) { rows.push(el('div', { class: 'menu-section', text: 'Explorer folder' }), row(auto, 'explorer', false)); seen.add(normPath(auto)); }
      const rest = G.repos.filter((p) => !seen.has(normPath(p)) && match(p));
      if (rest.length) rows.push(el('div', { class: 'menu-section', text: 'Recent' }), ...rest.map((p) => row(p, null, true)));
      const remote = ghRemoteRows(q, draw);
      if (!rows.length && !remote.some((r) => r.classList.contains('gh-repo'))) rows.push(el('div', { class: 'gh-none', text: q ? 'No repositories match.' : 'No repositories yet. Add one, clone one, or create one.' }));
      const focused = document.activeElement && list.contains(document.activeElement) ? document.activeElement.title : null; // keyboard navigation survives a redraw
      list.replaceChildren(...rows, ...remote);
      if (focused) { const b = [...list.querySelectorAll('.menu-item')].find((x) => x.title === focused); if (b) b.focus(); }
      if (GP && GP.list === list) GP.sig = ghPickerSig(GP.paths());
    };
    GP = { list, draw, paths: () => [auto, ...G.repos, ...Object.values(GR.local)], sig: null, at: Date.now() }; // ghPickerLive keeps the open menu current
    filter.addEventListener('input', draw);
    draw();
    ghAbLoad([auto, ...G.repos]).then(draw);
    ghRemoteLoad(false, [auto, ...G.repos]).then(() => { draw(); return ghAbLoad(Object.values(GR.local)); }).then(draw);
  }

  // ── All of the GitHub account's repositories (github_repos.rs), below Recent in the repository menu.
  // The token stays in the main process; here are only names, URLs and which ones are cloned on this PC.
  const GR = { accounts: null, login: store.get('gh.account', null), data: null, local: {}, loading: false, error: null };
  // Loads Git Credential Manager's accounts (once), then the chosen account's repositories and the local
  // clones that match them. paths: local repositories the menu already knows.
  function ghRemoteLoad(force, paths) {
    if (!GR.loading) GR.promise = ghRemoteFetch(force, paths); // a menu opened meanwhile waits for the same load
    return GR.promise;
  }
  async function ghRemoteFetch(force, paths) {
    GR.loading = true;
    GR.error = null;
    try {
      if (!GR.accounts || force) {
        const a = await window.stage.github.accounts();
        GR.accounts = (a && a.accounts) || [];
        if (!GR.login || !GR.accounts.some((x) => x.toLowerCase() === String(GR.login).toLowerCase())) GR.login = (a && a.current) || null;
      }
      if (!GR.login) { GR.data = null; GR.error = 'No GitHub account is signed in to Git Credential Manager on this PC. Push or fetch once with git to sign in.'; return; }
      const [r, m] = await Promise.all([
        window.stage.github.repos({ login: GR.login, force: !!force }),
        window.stage.github.localMap({ paths: [...new Set([G.cur, ...(paths || []), ...G.repos].filter(Boolean))], cloneDir: store.get('gh.cloneDir', null) }),
      ]);
      if (m && m.ok) GR.local = m.map || {};
      if (r && r.ok) GR.data = r; else { GR.data = null; GR.error = (r && r.error) || 'Could not load GitHub repositories.'; }
    } catch (e) { GR.error = e.message; } finally { GR.loading = false; }
  }
  // The toolbar profile picture's menu: the GitHub profile and the Git Credential Manager account switch.
  async function ghMeMenu() {
    if (!GR.accounts) {
      try { const a = await window.stage.github.accounts(); GR.accounts = (a && a.accounts) || []; if (!GR.login) GR.login = (a && a.current) || null; } catch { GR.accounts = []; }
    }
    const me = $('#ghMe');
    const l = me.dataset.login;
    const r = me.getBoundingClientRect();
    const cur = String(GR.login || '').toLowerCase();
    ghMenu({ clientX: r.left, clientY: r.bottom + 2 }, [
      { section: me.title },
      l ? { label: `View github.com/${l}`, run: () => window.open(`https://github.com/${encodeURIComponent(l)}`) } : null,
      GR.accounts.length ? '-' : null,
      GR.accounts.length ? { section: 'Switch account' } : null,
      ...GR.accounts.map((a) => ({
        label: `${a.toLowerCase() === cur ? '✓ ' : ''}${a}`,
        run: () => { GR.login = a; GR.data = null; store.set('gh.account', a); ghRemoteLoad(true); },
      })),
    ], 'gh-more gh-me-menu');
  }
  // The account bar and one section per owner, filtered by q. redraw: the menu's draw, after a reload.
  function ghRemoteRows(q, redraw) {
    const reload = (force) => { ghRemoteLoad(force).then(redraw); redraw(); };
    const out = [];
    const acct = el('div', { class: 'gh-acct' },
      el('span', { class: 'grow' }, GR.login ? el('span', {}, 'GitHub: ', el('b', { text: GR.login })) : el('span', { text: 'GitHub' })),
      el('button', { class: 'btn sm', title: 'Load the list again from GitHub', disabled: GR.loading, onclick: (e) => { e.stopPropagation(); reload(true); } }, 'Refresh'));
    out.push(acct);
    if (GR.loading && !GR.data) { out.push(UI.skeleton('repos')); return out; }
    if (GR.error) out.push(el('div', { class: 'gh-remote-msg', text: GR.error }));
    if (!GR.data) return out;
    for (const g of GR.data.groups) {
      // Only repositories already cloned on this PC; "Clone repository…" in the footer clones new ones.
      const repos = g.repos.filter((r) => GR.local[r.fullName.toLowerCase()] && (!q || r.fullName.toLowerCase().includes(q)));
      if (!repos.length) continue;
      out.push(el('div', { class: 'menu-section', text: g.owner }));
      for (const r of repos) {
        const local = GR.local[r.fullName.toLowerCase()];
        out.push(el('button', {
          class: `menu-item gh-repo${normPath(local) === normPath(G.cur) ? ' active' : ''}`, role: 'menuitem',
          title: `${r.fullName}\n${local}`,
          onclick: () => { closeCtx(); ghSetRepo(local); },
        },
        el('span', { class: `ic ${r.private ? 'lock' : 'repo'}`, 'aria-label': r.private ? 'Private' : 'Public' }),
        el('span', { class: 'grow', text: r.name }), ghAb(local), ghDot(local), ghStashDot(local)));
      }
    }
    return out;
  }
  // follow: the Explorer folder's repository was chosen, so the tab follows the Explorer again.
  function ghSetRepo(p, follow) {
    ghPin(follow ? null : p);
    ghSay(null);
    if (p) ghSwitch(p); // now, not after the Explorer folder's repository is looked up again
    ghPoll();
  }
  // Pins a repository (null: follow the Explorer folder) and moves it to the front of Recent.
  function ghPin(p) {
    G.repo = p || null;
    store.set('gh.repo', G.repo);
    if (G.repo) { G.repos = [G.repo, ...G.repos.filter((x) => normPath(x) !== normPath(G.repo))].slice(0, 30); store.set('gh.repos', G.repos); }
  }
  // The GitHub icon was pressed in a folder window: show that folder's repository. A folder that is
  // not in a git repository leaves the current one on screen.
  async function ghOpenFor(p) {
    if (!p) return;
    const t = await window.stage.git.top(p);
    if (!t || !t.ok) return;
    if (G.repo && normPath(G.repo) === normPath(t.repo)) return;
    if (G.live) ghSetRepo(t.repo);
    else ghPin(t.repo); // ghSync's first refresh reads it
  }
  function ghForget(p) {
    G.repos = G.repos.filter((x) => normPath(x) !== normPath(p));
    store.set('gh.repos', G.repos);
    if (G.repo && normPath(G.repo) === normPath(p)) { G.repo = null; store.set('gh.repo', null); ghRefresh(); }
  }
  async function ghAddRepo() {
    const r = await window.stage.folders.pick(G.cur || explorerRoot());
    if (!r) return;
    if (!r.ok) { ghSay(r.error, true); return; }
    const t = await window.stage.git.top(r.path);
    if (t.ok) { ghSetRepo(t.repo); return; }
    if (!t.notRepo) { ghSay(t.error, true); return; }
    const v = await confirmSheet({
      title: 'Not a git repository', text: `${r.path} is not a git repository. Create one there?`,
      buttons: [{ label: 'Create repository', value: 'init', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (v) ghInitAt(r.path);
  }
  async function ghCreateRepo() {
    const r = await window.stage.folders.pick(G.cur ? ghDirOf(G.cur) : explorerRoot());
    if (!r) return;
    if (!r.ok) { ghSay(r.error, true); return; }
    ghInitAt(r.path);
  }
  async function ghInitAt(dir) {
    const r = await window.stage.git.init(dir);
    if (!r.ok) { ghSay(r.error, true); return; }
    ghSetRepo(r.repo);
    ghSay(r.existed ? `${baseName(r.repo)} is already a repository.` : `Created a repository in ${r.repo}.`);
  }
  // Clone by URL into a chosen folder. prefill { url, name }: a GitHub repository picked in the repository menu.
  function ghCloneSheet(prefill) {
    return UI.sheet({ title: 'Clone a repository', cls: 'gh-sheet', build: (finish) => {
      let parent = store.get('gh.cloneDir', null) || (G.cur ? ghDirOf(G.cur) : '');
      let named = false;
      const url = el('input', { type: 'text', class: 'gh-ask', placeholder: 'https://github.com/owner/repo.git or git@github.com:owner/repo.git', spellcheck: 'false', 'aria-label': 'Repository URL' });
      const name = el('input', { type: 'text', class: 'gh-ask', placeholder: 'Folder name', spellcheck: 'false', 'aria-label': 'Folder name' });
      const where = el('span', { class: 'gh-clone-where grow', text: parent || 'No folder chosen' });
      const err = el('div', { class: 'form-error' });
      const guess = () => { if (!named) name.value = url.value.trim().replace(/[\\/]+$/, '').replace(/\.git$/, '').split(/[\\/:]/).pop() || ''; };
      url.addEventListener('input', guess);
      name.addEventListener('input', () => { named = !!name.value; });
      const choose = el('button', { class: 'btn sm', onclick: async () => { const r = await window.stage.folders.pick(parent || undefined); if (r && r.ok) { parent = r.path; where.textContent = parent; } } }, 'Choose…');
      const go = el('button', {
        class: 'btn primary', onclick: () => {
          const u = url.value.trim();
          if (!u) { err.textContent = 'Enter the repository URL.'; return; }
          if (!parent) { err.textContent = 'Choose the folder to clone into.'; return; }
          if (!name.value.trim()) { err.textContent = 'Enter a folder name.'; return; }
          store.set('gh.cloneDir', parent);
          finish({ url: u, parent, name: name.value.trim() });
        },
      }, 'Clone');
      for (const i of [url, name]) i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go.click(); } });
      if (prefill && prefill.url) { url.value = prefill.url; if (prefill.name) { name.value = prefill.name; named = true; } else guess(); }
      return {
        body: [
          el('label', { class: 'gh-field' }, el('span', { class: 'small muted', text: 'Repository URL' }), url),
          el('div', { class: 'gh-field' }, el('span', { class: 'small muted', text: 'Clone into' }), el('div', { class: 'gh-clone-row' }, where, choose)),
          el('label', { class: 'gh-field' }, el('span', { class: 'small muted', text: 'Folder name' }), name),
          err,
        ],
        buttons: [go, el('button', { class: 'btn', onclick: () => finish(null) }, 'Cancel')],
        focus: prefill && prefill.url ? go : url,
      };
    } });
  }
  async function ghClone(prefill) {
    const v = await ghCloneSheet(prefill);
    if (v) ghCloneRun(v);
  }
  // v: what the clone sheet answered. Retry clones the same again without asking.
  async function ghCloneRun(v) {
    const r = await ghOp('clone', () => window.stage.git.clone(v), { any: true, retry: () => ghCloneRun(v) });
    if (r && r.ok) { ghSetRepo(r.repo); ghSay(`Cloned into ${r.repo}.`); }
  }

  // ── Repository settings, Options and Publish repository (GitHub Desktop's dialogs)
  // A sheet with Save / Cancel; resolves through finish. body: its content; onSave() → true closes it.
  const ghSheet = (title, cls, body, okLabel, onSave) => UI.form(title, `gh-sheet ${cls}`, body, okLabel, onSave);
  const ghField = (label, input) => el('label', { class: 'gh-field' }, el('span', { class: 'small muted', text: label }), input);
  const ghNameBad = GitRules.nameBad; // a name made only of characters git refuses
  // After the remote changes (settings or publish): what came from the old remote goes (ghReset keeps it,
  // since the repository itself stays the same).
  function ghRemoteChanged() {
    G.defBranch = null;
    G.ci = null;
    G.prs = null;
    G.prChecks.clear();
  }

  // Repository settings: Remote (the primary remote's URL: set-url, or add origin when there is none, beside
  // Desktop's Publish call to action), Ignored files (the root .gitignore, saved whole; empty deletes it) and
  // Git config (Use my global Git config, or a local one for this repository with the global values as
  // placeholders). Save sends only what changed (git.rs saveSettings); a failure keeps the dialog open.
  // Desktop's Fork behavior tab is left out: this tab never asks GitHub whether a repository is a fork.
  async function ghSettings(tab) {
    if (!G.cur) return;
    const repo = G.cur;
    const st = await window.stage.git.settings(repo);
    if (!st || !st.ok) { ghSay((st && st.error) || 'Could not read the repository settings.', true); return; }
    // Remote
    const url = el('input', { type: 'text', class: 'gh-ask', value: st.remote ? st.remote.url : '', placeholder: 'Remote URL', spellcheck: 'false', 'data-gh-set': 'url' });
    const remote = el('div', { class: 'gh-set-pane', 'data-pane': 'remote' },
      st.remote ? null : el('div', { class: 'gh-set-cta' },
        el('p', { class: 'small', text: 'Publish your repository to GitHub.' }),
        el('button', { class: 'btn sm primary', disabled: !!G.busy, onclick: () => { document.querySelector('.gh-settings').closest('.overlay')._cancel(); ghPublish(); } }, 'Publish')),
      ghField(st.remote ? `Primary remote repository (${st.remote.name}) URL` : 'Or add a remote (origin) by its URL', url));
    // Ignored files
    const ign = el('textarea', { class: 'gh-ask gh-ignore', placeholder: 'Ignored files', spellcheck: 'false', 'aria-label': 'Ignored files', 'data-gh-set': 'ignore' });
    ign.value = st.ignore || '';
    const ignore = el('div', { class: 'gh-set-pane', 'data-pane': 'ignore' },
      el('p', { class: 'small muted' }, 'Editing ', el('code', { text: '.gitignore' }), '. This file specifies intentionally untracked files that Git should ignore. Files already tracked by Git are not affected. ',
        el('a', { href: '#', onclick: (e) => { e.preventDefault(); window.open('https://git-scm.com/docs/gitignore'); } }, 'Learn more about gitignore files')),
      ign);
    // Git config
    const hadLocal = st.local.name !== null || st.local.email !== null;
    let loc = hadLocal ? 'local' : 'global';
    const mine = { name: st.local.name || '', email: st.local.email || '' };
    const name = el('input', { type: 'text', class: 'gh-ask', spellcheck: 'false', 'data-gh-set': 'name' });
    const email = el('input', { type: 'text', class: 'gh-ask', spellcheck: 'false', 'data-gh-set': 'email' });
    const nameErr = el('div', { class: 'form-error' });
    const paint = () => {
      const g = loc === 'global';
      name.disabled = g;
      email.disabled = g;
      name.value = g ? st.global.name : mine.name;
      email.value = g ? st.global.email : mine.email;
      name.placeholder = g ? 'Not set in your global Git config' : st.global.name || 'Your Name';
      email.placeholder = g ? 'Not set in your global Git config' : st.global.email || 'your-email@example.com';
      nameErr.textContent = g ? '' : ghNameBad(name.value) || '';
    };
    name.addEventListener('input', () => { mine.name = name.value; nameErr.textContent = ghNameBad(name.value) || ''; });
    email.addEventListener('input', () => { mine.email = email.value; });
    const radio = (v, label) => el('label', { class: 'gh-check' },
      el('input', { type: 'radio', name: 'gh-cfg-loc', value: v, checked: loc === v, 'data-gh-set': `loc-${v}`, onchange: () => { loc = v; paint(); } }), label);
    const config = el('div', { class: 'gh-set-pane', 'data-pane': 'config' },
      el('p', { class: 'small', text: 'For this repository I wish to' }),
      el('div', { class: 'gh-set-radios', role: 'radiogroup' }, radio('global', 'Use my global Git config'), radio('local', 'Use a local Git config')),
      ghField('Name', name), nameErr, ghField('Email', email));
    paint();
    const panes = { remote, ignore, config };
    const tabs = el('div', { class: 'gh-vtabs gh-set-tabs', role: 'tablist' });
    const setTab = (t) => {
      for (const [k, p] of Object.entries(panes)) p.hidden = k !== t;
      for (const b of tabs.children) { const on = b.dataset.setTab === t; toggle(b, 'on', on); b.setAttribute('aria-selected', String(on)); }
    };
    for (const [k, label] of [['remote', 'Remote'], ['ignore', 'Ignored files'], ['config', 'Git config']]) {
      tabs.append(el('button', { class: 'gh-vtab', role: 'tab', 'data-set-tab': k, onclick: () => setTab(k) }, label));
    }
    setTab(panes[tab] ? tab : 'remote');
    let req = null;
    const saved = await ghSheet('Repository settings', 'gh-settings', [tabs, remote, ignore, config], 'Save', async () => {
      req = {};
      const u = url.value.trim();
      if (st.remote ? u !== st.remote.url : !!u) {
        if (!u) return 'Enter a remote URL.';
        req.remoteUrl = u;
      }
      if (ign.value !== (st.ignore || '')) req.ignore = ign.value;
      if (loc === 'global' && hadLocal) req.config = { location: 'global' };
      if (loc === 'local') {
        if (ghNameBad(mine.name)) { setTab('config'); return ghNameBad(mine.name); }
        // An empty field takes the global value it shows, as Desktop's fields start from it.
        const n = mine.name.trim() || st.global.name;
        const e = mine.email.trim() || st.global.email;
        const c = { location: 'local', name: n && n !== st.local.name ? n : null, email: e && e !== st.local.email ? e : null };
        if (c.name != null || c.email != null) req.config = c;
      }
      if (!Object.keys(req).length) return true;
      const r = await window.stage.git.saveSettings(repo, req);
      if (req.remoteUrl && normPath(repo) === normPath(G.cur)) ghRemoteChanged();
      if (r && r.ok) return true;
      ghRefresh({ log: true });
      return (r && r.error) || 'Could not save the settings.';
    });
    if (!saved || !req || !Object.keys(req).length) return;
    if (normPath(repo) !== normPath(G.cur)) return;
    ghSay('Repository settings saved.');
    $('#ghFiles').dataset.sig = '';
    await ghRefresh({ log: true });
  }

  // The global Git identity: Options → Git, and Desktop's Configure Git when a commit is about to be made
  // with no name or email (configure: true; then both are needed). Empty fields start from the GitHub
  // account's name and noreply address, as Desktop's "Use my GitHub account name and email address".
  // Resolves true when saved.
  async function ghIdentity({ configure = false } = {}) {
    const cur = await window.stage.git.globalIdentity().catch(() => null);
    const has = { name: (cur && cur.name) || '', email: (cur && cur.email) || '' };
    const name = el('input', { type: 'text', class: 'gh-ask', value: has.name, placeholder: 'Your Name', spellcheck: 'false', 'data-gh-set': 'gname' });
    const email = el('input', { type: 'text', class: 'gh-ask', value: has.email, placeholder: 'your-email@example.com', spellcheck: 'false', 'data-gh-set': 'gemail' });
    const note = el('p', { class: 'small muted' });
    if (!has.name || !has.email) {
      (async () => {
        if (!GR.accounts) { try { const a = await window.stage.github.accounts(); GR.accounts = (a && a.accounts) || []; if (!GR.login) GR.login = (a && a.current) || null; } catch { GR.accounts = []; } }
        if (!GR.login) return;
        const u = await window.stage.github.user(GR.login).catch(() => null);
        if (!u || !u.ok || !name.isConnected) return;
        let used = false;
        if (!name.value.trim()) { name.value = u.name; used = true; }
        if (!email.value.trim()) { email.value = u.email; used = true; }
        if (used) note.textContent = `Filled in from your GitHub account ${u.login}; the email is its private noreply address.`;
      })();
    }
    const text = configure ? 'This is used to identify the commits you create. Anyone will be able to see this information if you publish commits.'
      : 'Git: the name and email on the commits you create, in every repository that has no local Git config of its own.';
    return ghSheet(configure ? 'Configure Git' : 'Options', configure ? 'gh-identity gh-configure' : 'gh-identity', [el('p', { text }), ghField('Name', name), ghField('Email', email), note], 'Save', async () => {
      const n = name.value.trim();
      const e = email.value.trim();
      if (ghNameBad(n)) return ghNameBad(n);
      if (configure && (!n || !e)) return 'Enter your name and email.';
      const r = await window.stage.git.setGlobalIdentity({ name: n, email: e });
      if (!r || !r.ok) return (r && r.error) || 'Could not save your Git identity.';
      ghRefresh();
      return true;
    });
  }

  // GitHub Desktop's sanitizedRepositoryName (git.rs has the same): emoji and anything but letters,
  // digits, _ . - become '-'.
  const ghRepoName = GitRules.repoName;
  // Publish repository: a repository with no remote goes to GitHub (github_repos.rs publish): the
  // account (when there are several), Name (the folder's, sanitized as Desktop does), Description (from
  // .git/description), Keep this code private, and the account's organizations. GitHub creates it, then
  // origin is added, the branch pushed with its upstream and origin/HEAD set. A failure keeps the dialog open.
  async function ghPublish() {
    const i = G.info;
    if (!G.cur || !i || i.remote || G.busy) return;
    const repo = G.cur;
    if (!GR.accounts) { try { const a = await window.stage.github.accounts(); GR.accounts = (a && a.accounts) || []; if (!GR.login) GR.login = (a && a.current) || null; } catch { GR.accounts = []; } }
    const st = await window.stage.git.settings(repo).catch(() => null);
    let login = GR.login;
    const acct = el('select', { 'data-gh-set': 'account' }, ...(GR.accounts || []).map((a) => el('option', { value: a, selected: a === login }, a)));
    acct.addEventListener('change', () => { login = acct.value; loadOrgs(); });
    const name = el('input', { type: 'text', class: 'gh-ask', value: baseName(repo), spellcheck: 'false', 'data-gh-set': 'pname' });
    const warn = el('div', { class: 'gh-op-prev warn small', hidden: true });
    const showWarn = () => { const s = ghRepoName(name.value.trim()); warn.hidden = s === name.value.trim() || !s; warn.textContent = `Will be created as ${s}`; };
    name.addEventListener('input', showWarn);
    const desc = el('input', { type: 'text', class: 'gh-ask', value: (st && st.ok && st.description) || '', spellcheck: 'false', 'data-gh-set': 'pdesc' });
    const priv = el('input', { type: 'checkbox', checked: true, 'data-gh-set': 'private' });
    const org = el('select', { 'data-gh-set': 'org' }, el('option', { value: '' }, 'None'));
    const orgField = ghField('Organization', org);
    orgField.hidden = true;
    let orgSeq = 0;
    const loadOrgs = async () => {
      const n = ++orgSeq;
      orgField.hidden = true;
      org.replaceChildren(el('option', { value: '' }, 'None'));
      if (!login) return;
      const r = await window.stage.github.orgs({ login }).catch(() => null);
      if (n !== orgSeq || !r || !r.ok || !r.orgs.length) return;
      org.append(...r.orgs.map((o) => el('option', { value: o }, o)));
      orgField.hidden = false;
    };
    const body = login
      ? [(GR.accounts || []).length > 1 ? ghField('Account', acct) : null, ghField('Name', name), warn, ghField('Description', desc),
        el('label', { class: 'gh-check' }, priv, 'Keep this code private'), orgField]
      : [el('p', { text: 'No GitHub account is signed in to Git Credential Manager on this PC. Push or fetch once with git to sign in, then publish.' })];
    if (login) loadOrgs();
    let out = null;
    const ok = await ghSheet('Publish repository', 'gh-publish', body, 'Publish repository', async () => {
      if (!login) return 'Sign in to GitHub first.';
      const n = ghRepoName(name.value.trim());
      if (!n) return 'Enter a name for the repository.';
      const sheet = document.querySelector('.gh-publish');
      for (const x of sheet.querySelectorAll('input, select')) x.disabled = true;
      const r = await ghOp('push', () => window.stage.github.publish({ repo, name: n, description: desc.value.trim(), private: priv.checked, org: org.value || null, login }), { quiet: () => true });
      for (const x of sheet.querySelectorAll('input, select')) x.disabled = false;
      if (!r) return 'Another operation is running. Try again when it finishes.';
      out = r;
      if (r.ok || r.created) { ghRemoteChanged(); return true; } // created: origin is there now, so the dialog has nothing left to do
      return r.error || 'Could not publish the repository.';
    });
    if (!ok || !out) return;
    const view = out.htmlUrl ? { label: 'View on GitHub', run: () => window.open(out.htmlUrl) } : null;
    if (out.ok) ghSay(`Published ${out.fullName} to GitHub.`, false, view);
    else ghSay(out.error, true, view);
    ghRefresh({ log: true });
  }

  // ── Branch menu
  // mode 'switch': the branches and, for a repository on GitHub, its open pull requests (GitHub Desktop's
  // Branches / Pull requests tabs). mode 'merge' / 'squash' / 'rebase': Desktop's merge, squash and merge,
  // and rebase dialogs: pick a branch, read the preview of what happens, then start it with the button
  // below. mode 'compare': the branch History compares with. mode 'cherry': pick the branch to copy shas
  // to (GitHub Desktop's cherry-pick branch list); a commit dragged onto the branch button opens it too,
  // and dropping on a branch copies the commits there.
  // at: the Explorer's branch bar (ghBranchMenuAt) in a main window, where the GitHub view is not
  // on screen: the same switch list above the bar, without the pull requests tab, the merge button, the
  // branch actions and the row menu, which all work on the GitHub view.
  async function ghBranchMenu(mode = 'switch', shas, at) {
    if (!G.cur || !G.info) return;
    const i = G.info;
    const pick = mode === 'merge' || mode === 'squash' || mode === 'rebase';
    const compare = mode === 'compare';
    const cherry = mode === 'cherry';
    const plain = !pick && !compare && !cherry;
    const ex = !!at && plain;
    const n = cherry ? (shas || []).length : 0;
    const curName = i.branch || '';
    const titles = {
      merge: `Merge into ${curName}`, squash: `Squash and merge into ${curName}`, rebase: `Rebase ${curName}`,
      compare: 'Select branch to compare', cherry: `Cherry-pick ${n} commit${n === 1 ? '' : 's'} to a branch`,
    };
    // Picking modes: the preview line and the buttons (merge: Desktop's merge options, squash first in its mode).
    const prev = el('div', { class: 'gh-op-prev small' }, 'Choose a branch.');
    const go = el('button', { class: 'btn sm primary', disabled: true }, mode === 'rebase' ? 'Start rebase' : mode === 'squash' ? 'Squash and merge' : 'Create a merge commit');
    const alt = mode === 'merge' || mode === 'squash' ? el('button', { class: 'btn sm', disabled: true }, mode === 'squash' ? 'Create a merge commit' : 'Squash and merge') : null;
    const more = el('button', {
      class: 'btn sm gh-drop-more', title: 'Branch actions', 'aria-label': 'Branch actions', 'aria-haspopup': 'true',
      // Over the branch menu, which stays open under it; a second click closes it.
      onclick: (e) => {
        e.stopPropagation();
        if (UI.closeChildCtx()) return;
        const b = e.currentTarget.getBoundingClientRect();
        ghMenu({ clientX: b.left, clientY: b.bottom + 2 }, ghBranchActions(), 'gh-more', { child: true });
      },
    }, '⋯');
    const mergeBtn = el('button', { class: 'btn sm grow', onclick: (e) => { e.stopPropagation(); ghBranchMenu('merge'); } }, `Choose a branch to merge into ${curName}…`);
    const foot = pick ? [el('div', { class: 'gh-op-foot' }, prev, el('div', { class: 'row' }, go, alt))]
      : plain && curName && !ex ? [mergeBtn, more] : null;
    const newBtn = plain ? el('button', { class: 'btn sm', onclick: () => { closeCtx(); ghNewBranch(); } }, 'New branch') : null;
    const cmpBtn = $('#ghCompareBtn');
    const anchor = ex ? at : compare && cmpBtn.offsetParent ? cmpBtn : $('#ghBranchBtn'); // History's Compare button when it shows
    const { m, list, filter } = ghDrop(anchor, { title: titles[mode] || null, placeholder: 'Filter branches', headExtra: newBtn, foot, above: ex });
    if (cherry) m.dataset.cherry = '1';
    m.dataset.mode = mode;
    // Branches / Pull requests tabs (a repository on GitHub only).
    const full = plain && !ex ? ghFull() : null;
    let tab = full ? G.brTab : 'branches';
    let draw = () => {};
    if (full) {
      const tabBtn = (t, label) => el('button', { class: 'gh-vtab', role: 'tab', 'data-br-tab': t, onclick: (e) => { e.stopPropagation(); setTab(t); } }, label);
      const tabs = el('div', { class: 'gh-vtabs gh-drop-tabs', role: 'tablist' }, tabBtn('branches', 'Branches'), tabBtn('prs', 'Pull requests'));
      m.insertBefore(tabs, m.firstChild);
      const setTab = (t) => {
        tab = t === 'prs' ? 'prs' : 'branches';
        G.brTab = tab;
        for (const b of tabs.children) { const on = b.dataset.brTab === tab; toggle(b, 'on', on); b.setAttribute('aria-selected', String(on)); }
        filter.placeholder = tab === 'prs' ? 'Filter pull requests' : 'Filter branches';
        filter.setAttribute('aria-label', filter.placeholder);
        filter.value = '';
        if (newBtn) newBtn.hidden = tab === 'prs';
        const f = m.querySelector('.gh-drop-foot');
        if (f) f.hidden = tab === 'prs';
        if (tab === 'prs') ghPRLoad(false).then(() => draw());
        draw();
      };
      m.ghSetTab = setTab;
      setTab(tab);
    }
    const r = await window.stage.git.branches(G.cur);
    if (!list.isConnected) return;
    if (!r.ok) { list.replaceChildren(el('div', { class: 'gh-none', text: r.error })); return; }
    const locals = new Set(r.local.map((b) => b.name));
    // Picking: the chosen branch and its preview (Desktop's merge-tree / rebase checks).
    let sel = null;
    let seq = 0;
    const choose = async (name) => {
      sel = name;
      draw();
      const my = ++seq;
      go.disabled = true;
      go.title = '';
      if (alt) alt.disabled = true;
      toggle(prev, 'warn', false);
      if (mode === 'rebase') {
        prev.replaceChildren('Checking for ability to rebase automatically…');
        const c = await window.stage.git.compare(G.cur, name, { limit: 0 });
        if (my !== seq || !m.isConnected) return;
        if (!c.ok) { prev.replaceChildren('Unable to start rebase. Check you have chosen a valid branch.'); return; }
        if (c.behindCount > 0 && c.aheadCount <= 0) prev.replaceChildren('This will fast-forward ', ghB(curName), ' by ', ghB(ghN(c.behindCount, 'commit')), ' to match ', ghB(name));
        else if (c.behindCount > 0) prev.replaceChildren('This will update ', ghB(curName), ' by applying its ', ghB(ghN(c.aheadCount, 'commit')), ' on top of ', ghB(name));
        else prev.replaceChildren(ghB(curName), ' is already up to date with ', ghB(name));
        go.disabled = !(c.behindCount > 0) || !!G.busy;
        if (!(c.behindCount > 0)) go.title = 'The current branch is already up to date with the selected branch.';
        return;
      }
      prev.replaceChildren('Checking for ability to merge automatically…');
      const p = await window.stage.git.mergePreview(G.cur, name);
      if (my !== seq || !m.isConnected) return;
      prev.replaceChildren(...ghMergeText(p, name, curName));
      toggle(prev, 'warn', !!(p && p.kind === 'conflicts'));
      const can = !!(p && p.ok && (p.kind === 'conflicts' || (p.kind === 'clean' && p.commits > 0)));
      go.disabled = !can || !!G.busy;
      if (alt) alt.disabled = go.disabled;
    };
    const start = (squash) => {
      if (!sel) return;
      const name = sel;
      closeCtx();
      if (mode === 'rebase') ghRebase(name);
      else if (squash) ghSquashMerge(name);
      else ghMerge(name);
    };
    go.addEventListener('click', () => start(mode === 'squash'));
    if (alt) alt.addEventListener('click', () => start(mode !== 'squash'));
    draw = () => {
      if (!list.isConnected) return;
      const q = filter.value.trim().toLowerCase();
      if (tab === 'prs') { list.replaceChildren(...ghPRRows(q, draw)); return; }
      const match = (x) => !q || x.toLowerCase().includes(q);
      const drop = cherry && !G.busy;
      const row = (b, remote) => el('button', {
        class: `menu-item gh-br${b.current ? ' active' : ''}${pick && sel === b.name ? ' picked' : ''}`, role: 'menuitem', disabled: !plain && b.current, 'data-branch': b.name,
        'aria-pressed': pick ? String(sel === b.name) : null,
        title: remote ? `${b.name} (on ${b.remote})` : b.upstream ? `${b.name} → ${b.upstream}${b.gone ? ' (gone)' : ''}` : b.name,
        onclick: (e) => {
          // The list is drawn again at once: the click must not reach the document's close-on-outside-click.
          if (pick) { e.stopPropagation(); choose(b.name); return; }
          closeCtx();
          if (compare) ghCompareStart(b.name); else if (cherry) ghCherryPick(shas, b.name); else if (!b.current) ghCheckout(b.name, remote);
        },
        ondblclick: pick ? () => { if (sel === b.name && !go.disabled) go.click(); } : null,
        oncontextmenu: remote || !plain || ex ? null : (e) => { e.preventDefault(); e.stopPropagation(); ghBranchCtx(e, b); },
        ondragover: drop && !b.current ? (e) => { if (!G.drag) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; e.currentTarget.classList.add('drop-onto'); } : null,
        ondragleave: drop ? (e) => e.currentTarget.classList.remove('drop-onto') : null,
        ondrop: drop && !b.current ? (e) => { if (!G.drag) return; e.preventDefault(); const d = G.drag.shas; ghDragEnd(); closeCtx(); ghCherryPick(d, b.name); } : null,
      },
      el('span', { class: 'gh-br-ic', text: b.current ? '✓' : '' }),
      el('span', { class: 'lbl', text: b.name }),
      b.ahead || b.behind ? el('span', { class: 'gh-ab', text: `${b.behind ? `↓${b.behind}` : ''}${b.ahead ? `↑${b.ahead}` : ''}` }) : null,
      el('span', { class: 'sub', text: b.date ? ago(b.date) : '' }));
      const rows = [];
      const cur = r.local.find((b) => b.current);
      const recent = r.recent.map((x) => r.local.find((b) => b.name === x)).filter((b) => b && !b.current && match(b.name));
      const rs = new Set(recent.map((b) => b.name));
      const other = r.local.filter((b) => !b.current && !rs.has(b.name) && match(b.name));
      const remote = cherry ? [] : r.remote.filter((b) => !locals.has(b.branch) && match(b.name));
      if (plain && cur && match(cur.name)) rows.push(el('div', { class: 'menu-section', text: 'Current branch' }), row(cur, false));
      if (recent.length) rows.push(el('div', { class: 'menu-section', text: 'Recent branches' }), ...recent.map((b) => row(b, false)));
      if (other.length) rows.push(el('div', { class: 'menu-section', text: plain ? 'Other branches' : 'Branches' }), ...other.map((b) => row(b, false)));
      if (remote.length) rows.push(el('div', { class: 'menu-section', text: 'Remote branches' }), ...remote.map((b) => row(b, true)));
      if (!rows.length) rows.push(el('div', { class: 'gh-none', text: q ? 'No branches match.' : plain ? 'No other branches. Create one with New branch.' : 'No other branches.' }));
      list.replaceChildren(...rows);
      const p = list.querySelector('.gh-br.picked');
      if (p) p.scrollIntoView({ block: 'nearest' });
    };
    filter.addEventListener('input', draw);
    draw();
    // Desktop starts on the default branch, unless that is the current one.
    if (pick) {
      const d = await ghDefLoad();
      if (!m.isConnected || sel) return;
      const name = d && d.name && d.name !== curName ? (locals.has(d.name) ? d.name : d.ref) : null;
      if (name && (locals.has(name) || r.remote.some((b) => b.name === name))) choose(name);
    }
  }
  function ghBranchCtx(e, b) {
    const i = G.info;
    ghMenu(e, [
      { label: 'Rename…', disabled: !!G.busy, run: () => ghRenameBranch(b) },
      { label: 'Delete…', danger: true, disabled: b.current || !!G.busy, run: () => ghDeleteBranch(b) },
      '-',
      { label: `Merge into ${i && i.branch ? i.branch : 'current branch'}`, disabled: b.current || !!G.busy || !(i && i.branch), run: () => ghMerge(b.name) },
      { label: 'Create branch from here…', disabled: !!G.busy, run: () => ghNewBranch(b.name) },
      { label: 'Copy branch name', run: () => window.stage.copy(b.name) },
    ]);
  }

  // The Explorer's branch bar (app.js): the branch menu for repo, above the bar. Only a main
  // window calls it; there the GitHub view is never on screen, so the menu works on G.cur / G.info read
  // here, and ghOp / ghSay report through the banner instead of the GitHub view (ghAway).
  async function ghBranchMenuAt(repo, at) {
    if (!repo || !ghAway() || G.busy) return;
    const r = await window.stage.git.info(repo);
    if (!r.ok) { ghSay(r.error, true); return; }
    G.cur = r.repo;
    G.info = r;
    ghBranchMenu('switch', null, at);
  }

  // ── Writes
  // Runs one write: marks the tab busy, shows git's error, and re-reads the status afterwards.
  // opts.log also reloads History; opts.quiet(r) keeps an expected failure for the caller to handle;
  // opts.retry runs from a Retry button on the error (not when r.noRetry: trying again cannot help).
  async function ghOp(name, fn, opts = {}) {
    if (G.busy || (!G.cur && !opts.any)) return null;
    G.busy = name;
    G.progress = '';
    ghSay(null);
    if (!ghAway()) ghRender();
    let r;
    try { r = await fn(); } catch (e) { r = { ok: false, error: e.message }; }
    G.busy = null;
    G.progress = '';
    if (opts.after && r) opts.after(r);
    if (r && !r.ok && r.error !== 'Canceled.' && !(opts.quiet && opts.quiet(r))) ghSay(r.error, true, opts.retry && !r.noRetry ? { label: 'Retry', run: opts.retry } : null);
    if (r && r.error === 'Canceled.') ghSay('Canceled.');
    if (ghAway()) G.info = null; // the chip's menu reads it again next time
    else {
      $('#ghFiles').dataset.sig = '';
      await ghRefresh({ log: opts.log !== false, ab: true }); // the menu's other repositories re-check now too
    }
    if (shown('explorer')) scheduleGit(200);
    return r;
  }
  // git's refusal to commit without an identity ("Please tell me who you are", "empty ident name").
  const GH_NO_ID = /tell me who you are|Author identity unknown|empty ident name|unable to auto-detect email/i;
  async function ghCommit() {
    const i = G.info;
    if (!i || G.busy) return;
    const merging = i.state === 'merge';
    const amend = $('#ghAmend').checked;
    const files = merging ? i.files : ghIncluded();
    // Files with only some lines picked go as partial (staged as a patch in git.rs), the rest whole.
    const whole = [];
    const partial = [];
    for (const f of files) {
      const e = !merging && G.lines.get(f.path);
      if (e && e.ex.size) partial.push({ path: f.path, oldPath: f.oldPath, status: f.status, untracked: f.untracked, id: e.id, excluded: [...e.ex] });
      else whole.push(f);
    }
    const paths = whole.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
    let coAuthors;
    try { coAuthors = await ghCoAuthorList(); } catch (e) { ghSay(e.message, true); return; }
    if (amend && i.upstream && !i.ahead) {
      const v = await confirmSheet({
        title: 'Amend a pushed commit?', text: 'The last commit is already on the remote. Amending it rewrites history: pushing afterwards needs a force push, which this tab does not do.',
        buttons: [{ label: 'Amend anyway', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
      });
      if (!v) return;
    }
    // No name or email for git (none here, none global): Desktop's Configure Git first, then the commit.
    if ($('#ghSummary').value.trim() && (!i.userName || !i.userEmail)) {
      if (!(await ghIdentity({ configure: true }))) return;
      await ghRefresh();
      if (!G.info || G.busy) return;
    }
    const summary = $('#ghSummary').value;
    const r = await ghOp('commit', () => window.stage.git.commit(G.cur, { summary, description: $('#ghDesc').value, amend, paths, partial, coAuthors }), { quiet: (x) => GH_NO_ID.test(x.error || '') });
    if (r && !r.ok && GH_NO_ID.test(r.error || '')) { // git found no identity after all (e.g. an empty user.name)
      if (await ghIdentity({ configure: true })) { await ghRefresh(); ghCommit(); }
      return;
    }
    // Files under a gitignored folder were left out of the commit (git.rs): they stay listed, unticked.
    const skipped = (r && Array.isArray(r.skipped)) ? r.skipped : [];
    const untickSkipped = () => {
      if (!skipped.length) return;
      for (const p of skipped) G.unchecked.add(p);
      for (const f of (G.info && G.info.files) || []) if (f.oldPath && skipped.includes(f.oldPath)) G.unchecked.add(f.path);
    };
    if (r && r.ok) {
      $('#ghSummary').value = '';
      $('#ghDesc').value = '';
      $('#ghCoAuthors').value = '';
      $('#ghAmend').checked = false;
      ghCoShow(false, true);
      ghSaveDraft();
      G.unchecked.clear();
      G.lines.clear();
      untickSkipped();
      G.undo = { sha: r.sha, summary: summary.trim() };
      if (skipped.length) ghSay(`Committed. Skipped ${skipped.length} file${skipped.length === 1 ? '' : 's'} ignored by .gitignore: ${skipped.join(', ')}`);
      ghRender();
      ghLinesPaint();
    } else if (r && skipped.length) {
      untickSkipped();
      ghRender();
    } else if (r && r.stale && G.info && G.info.files.some((f) => f.path === r.stale)) {
      ghSelect({ kind: 'file', path: r.stale }); // show it again: its new diff resets the picked lines
    }
  }
  async function ghAmendToggle() {
    const on = $('#ghAmend').checked;
    if (on && !$('#ghSummary').value.trim() && G.cur) { // start from the last commit's message, as GitHub Desktop does
      const r = await window.stage.git.log(G.cur, { limit: 1 });
      const c = r.ok && r.commits[0];
      if (c && $('#ghAmend').checked && !$('#ghSummary').value.trim()) { $('#ghSummary').value = c.summary; $('#ghDesc').value = c.body || ''; ghSaveDraft(); }
    }
    ghRenderCommitBox();
  }
  async function ghDiscard(files) {
    if (!files.length) return;
    const one = files.length === 1;
    const v = await confirmSheet({
      title: one ? 'Discard changes?' : `Discard ${files.length} changes?`,
      text: `${one ? `Your changes to ${files[0].path} are thrown away.` : 'Your changes to these files are thrown away.'} A copy of each changed file goes to the Recycle Bin first, and new files go there too.`,
      buttons: [{ label: 'Discard changes', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    ghOp('discard', () => window.stage.git.discard(G.cur, files.map((f) => ({ path: f.path, oldPath: f.oldPath, status: f.status, untracked: f.untracked }))), { log: false });
  }
  const ghIgnore = (pattern) => ghOp('ignore', () => window.stage.git.ignore(G.cur, pattern), { log: false });
  async function ghAbort() {
    const what = (GH_STATE[ghOpState()] || 'operation').toLowerCase();
    const v = await confirmSheet({
      title: `Abort the ${what}?`, text: `Everything goes back to how it was before the ${what} started. Conflict fixes made so far are lost.`,
      buttons: [{ label: `Abort ${what}`, value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    // The pending op and the typed commit message are only let go once the abort worked: a failed or
    // refused abort (or a busy tab) leaves both as they were.
    const p = G.pending;
    const r = await ghOp('abort', async () => {
      const a = await window.stage.git.abort(G.cur);
      if (!a.ok) return a;
      ghPendingSet(null);
      if (!p || p.kind !== 'cherry-pick' || !p.back) return a;
      return window.stage.git.checkout(G.cur, p.back);
    });
    if (!r || !r.ok) return;
    $('#ghSummary').value = '';
    $('#ghDesc').value = '';
    ghSaveDraft();
    ghRenderCommitBox();
  }
  // Fetch / pull / push (push publishes a branch with no upstream). The button cancels while one runs.
  async function ghNet(op) {
    if (op === 'publish') { ghPublish(); return; }
    if (op === 'fetch') { await ghFetchAll(); ghDefLoad(true); ghCiNeed(true); return; }
    const force = op === 'force-push';
    const branch = G.info && G.info.branch;
    if (force) {
      const v = await confirmSheet({
        title: 'Are you sure you want to force push?',
        text: `A force push will rewrite history on ${(G.info && G.info.upstream) || 'the remote'}. Any collaborators working on this branch will need to reset their own local branch to match the history of the remote.`,
        buttons: [{ label: 'I\'m sure', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
      });
      if (!v) return;
    }
    const push = force || op === 'push';
    const tags = push ? ghTagsPending() : [];
    // Retry pushes only what this push was for: the message can outlive a switch made outside the tab.
    const from = G.cur;
    const retry = push ? () => {
      if (G.cur === from && G.info && G.info.branch === branch) ghNet(op);
      else ghSay('The repository or branch changed since that push. Press Push to push this one.', true);
    } : null;
    // A plain push the remote rejects for having commits we lack pulls them in and pushes again,
    // unless this branch was rewritten here (then only Force push is right) or the pull stops.
    let pulled = false;
    const r = await ghOp(push ? 'push' : op, async () => {
      if (!push) return window.stage.git[op](G.cur);
      const repo = G.cur;
      // The lease: the upstream sha saved when the branch was rewritten here. A mark saved before leases
      // were kept has none; it falls back to the remote-tracking sha as it is now, named explicitly.
      let lease = force ? ghForceLease(branch) : null;
      if (force && !lease) {
        const br = await window.stage.git.branches(repo);
        const cur = br && br.ok ? (br.local || []).find((b) => b.current) : null;
        const up = cur && cur.upstream ? (br.remote || []).find((b) => b.name === cur.upstream) : null;
        lease = up ? up.sha : null;
        if (!lease) return { ok: false, noRetry: true, error: 'Unable to tell which commit the remote branch is at. Fetch, then try again.' };
      }
      const p1 = await window.stage.git.push(repo, { tags, force, lease });
      if (p1.ok || !p1.rejected || force || (branch && ghForceHas(branch))) return p1;
      G.busy = 'pull'; G.progress = ''; ghRender();
      const pl = await window.stage.git.pull(repo);
      if (!pl.ok) return { ...pl, pullFailed: true };
      pulled = true;
      G.busy = 'push'; G.progress = ''; ghRender();
      return window.stage.git.push(repo, { tags, force, lease });
    }, { quiet: (x) => x.rejected || x.conflict, retry });
    if (!r) return;
    if (r.ok && push) { ghTagsDone(r.tags || []); if (force && branch) ghForceClear(branch); ghRender(); ghCiNeed(true); if (pulled) ghSay('Pulled the remote\'s new commits, then pushed.'); }
    if (r.rejected && force) ghSay('The force push was refused: the remote branch changed since it was rewritten here, so someone else may have pushed. Fetch and look at their commits before trying again.', true);
    else if (r.rejected && branch && ghForceHas(branch) && !force) ghSay('The push was rejected: this branch was rewritten here. Use Force push to replace the remote\'s history.', true);
    else if (r.rejected) ghSay('The push was rejected again: the remote moved while pulling.', true, { label: 'Retry', run: retry });
    else if (r.conflict && r.pullFailed) { ghSetView('changes'); ghSay('Pulled before pushing, but the merge has conflicts. Resolve them, commit, then push.', true); }
    else if (r.conflict) ghSetView('changes');
    else if (r.ok && r.published) ghSay(`Published ${G.info && G.info.branch ? G.info.branch : 'the branch'}.`);
  }
  // Every local repository the repository menu lists: the Explorer folder's, Recent, and the GitHub account's clones.
  async function ghKnownRepos() {
    const paths = [await ghAutoRepo(), ...G.repos];
    await ghRemoteLoad(false, paths);
    return [...new Set([...paths, ...Object.values(GR.local)].filter(Boolean))];
  }
  // Fetch fetches the open repository and, alongside it, every other repository the menu lists,
  // so the menu's ↓ / ↑ pills are current. The button shows the open repository's progress and
  // cancels all of them.
  async function ghFetchAll() {
    let others = [];
    let many = null;
    G.fetchCanceled = false;
    const r = await ghOp('fetch', async () => {
      const repo = G.cur;
      const rest = ghKnownRepos().then((list) => {
        others = list;
        return G.fetchCanceled ? null : window.stage.git.fetchMany(list, { exclude: repo });
      }).catch(() => null);
      const [cur, m] = await Promise.all([window.stage.git.fetch(repo), rest]);
      many = m;
      return cur;
    });
    if (!r || !many || !many.ok) return;
    await ghAbLoad(others);
    if (!r.ok || many.canceled) return;
    if (many.failed.length) {
      const names = many.failed.map((f) => baseName(f.repo)).join(', ');
      ghSay(`Could not fetch ${names}: ${many.failed[0].error}`, true);
    } else if (many.fetched.length) ghSay(`Fetched ${many.fetched.length + 1} repositories.`);
  }
  // Commits to pull in a listed repository as of its last fetch: the open repository's from G.info, the rest from GAB.
  function ghBehind(p) {
    const v = G.info && normPath(p) === normPath(G.cur) ? G.info : GAB[normPath(p)];
    return (v && v.behind) || 0;
  }
  // Pull all: fast-forwards only the listed repositories that show ↓ (behind their remote as of their
  // last fetch); every other repository is left alone. Repositories with uncommitted changes, a merge
  // in progress, no upstream or diverged history are still skipped (git.rs pullMany), so nothing
  // here can start a merge or lose work.
  async function ghPullAll() {
    if (G.busy === 'pull-all') { G.pullAllCanceled = true; window.stage.git.cancelMany(); return; }
    if (G.busy) return;
    G.pullAllCanceled = false;
    let list = [];
    let none = false;
    const r = await ghOp('pull-all', async () => {
      const known = await ghKnownRepos();
      await ghAbLoad(known);
      if (G.pullAllCanceled) return { ok: false, error: 'Canceled.' };
      list = known.filter((p) => ghBehind(p) > 0);
      if (!list.length) { none = true; return { ok: true, pulled: [], skipped: [], failed: [], canceled: false }; }
      G.progress = `Pulling ${list.length} ${list.length === 1 ? 'repository' : 'repositories'}…`;
      setText($('#ghProgressText'), G.progress);
      return window.stage.git.pullMany(list);
    }, { any: true });
    if (!r || !r.ok) return;
    if (none) { ghSay('Nothing to pull. Fetch first to check the remotes for new commits.'); return; }
    await ghAbLoad(list);
    if (r.canceled) { ghSay('Canceled.'); return; }
    const names = (xs) => xs.map((x) => baseName(x.repo)).join(', ');
    const notable = r.skipped.filter((s) => s.reason !== 'up to date' && s.reason !== 'no upstream' && s.reason !== 'not a repository');
    const parts = [r.pulled.length ? `Pulled ${r.pulled.length} (${r.pulled.map((p) => `${baseName(p.repo)} ↓ ${p.commits}`).join(', ')})` : 'Nothing to pull'];
    if (notable.length) parts.push(`skipped ${notable.map((s) => `${baseName(s.repo)}: ${s.reason}`).join(', ')}`);
    if (r.failed.length) parts.push(`failed ${names(r.failed)}: ${r.failed[0].error}`);
    ghSay(`${parts.join('; ')}.`, !!r.failed.length);
  }
  function ghSyncClick() {
    if (G.busy === 'fetch') { G.fetchCanceled = true; window.stage.git.cancel(G.cur); window.stage.git.cancelMany(); return; }
    if (G.busy === 'pull' || G.busy === 'push') { window.stage.git.cancel(G.cur); return; }
    const s = ghSyncState();
    if (s.action) ghNet(s.action);
  }
  async function ghCheckout(name, remote) {
    const r = await ghOp('checkout', () => window.stage.git.checkout(G.cur, name, { remote }), { quiet: (x) => x.dirty });
    if (!r || r.ok || !r.dirty) return;
    const v = await confirmSheet({
      title: 'Switch branch?', text: `Your changes would be overwritten by switching to ${name}. Stash them first? You get them back from Stashed changes in the Changes list.`,
      buttons: [{ label: 'Stash and switch', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    await ghOp('checkout', async () => {
      const s = await window.stage.git.stash(G.cur);
      if (!s.ok) return s;
      return window.stage.git.checkout(G.cur, name, { remote });
    });
  }
  async function ghNewBranch(from) {
    const name = await ghAsk({
      title: from ? `New branch from ${/^[0-9a-f]{40}$/i.test(from) ? from.slice(0, 7) : from}` : `New branch from ${G.info && G.info.branch ? G.info.branch : 'here'}`,
      placeholder: 'feature/my-change', ok: 'Create branch',
    });
    if (!name) return;
    ghOp('branch', () => window.stage.git.createBranch(G.cur, name.replace(/\s+/g, '-'), { from: from || null }));
  }
  async function ghRenameBranch(b) {
    const name = await ghAsk({ title: `Rename ${b.name}`, value: b.name, ok: 'Rename' });
    if (!name || name === b.name) return;
    ghOp('branch', () => window.stage.git.renameBranch(G.cur, b.name, name.replace(/\s+/g, '-')));
  }
  async function ghDeleteBranch(b) {
    const v = await confirmSheet({
      title: `Delete ${b.name}?`, text: 'The branch is deleted on this computer only; a copy on the remote stays.',
      buttons: [{ label: 'Delete', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    const r = await ghOp('branch', () => window.stage.git.deleteBranch(G.cur, b.name), { quiet: (x) => x.unmerged });
    if (!r || r.ok || !r.unmerged) return;
    const f = await confirmSheet({
      title: `${b.name} is not merged`, text: 'Its commits are on no other branch. Deleting it anyway loses them.',
      buttons: [{ label: 'Delete anyway', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (f) ghOp('branch', () => window.stage.git.deleteBranch(G.cur, b.name, { force: true }));
  }
  async function ghMerge(name) {
    const r = await ghOp('merge', () => window.stage.git.merge(G.cur, name), { quiet: (x) => x.conflict });
    if (!r) return;
    if (r.conflict) ghSetView('changes');
    else if (r.ok) ghSay(r.upToDate ? `Already up to date with ${name}.` : `Merged ${name} into ${G.info && G.info.branch ? G.info.branch : 'the current branch'}.`);
    return r;
  }
  async function ghUndo() {
    const v = await confirmSheet({
      title: 'Undo the last commit?', text: 'Its changes stay in your working files and its message goes back into the commit box.',
      buttons: [{ label: 'Undo commit', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    const r = await ghOp('undo', () => window.stage.git.undo(G.cur));
    if (r && r.ok) {
      G.undo = null;
      $('#ghSummary').value = r.summary || '';
      $('#ghDesc').value = r.description || '';
      ghSaveDraft();
      ghSetView('changes');
      ghRenderCommitBox();
    }
  }
  async function ghRevert(c) {
    const r = await ghOp('revert', () => window.stage.git.revert(G.cur, c.sha), { quiet: (x) => x.conflict });
    if (r && r.conflict) ghSetView('changes');
  }
  async function ghStashRestore() {
    const sha = G.stash && G.stash.sha;
    if (!sha) return;
    const r = await ghOp('stash', () => window.stage.git.stashPop(G.cur, sha), { log: false, quiet: (x) => x.conflict });
    if (r && r.conflict) ghSay('Restoring the stash hit conflicts. Resolve them; the stash is kept until you discard it.', true);
    if (r && r.ok) { G.sel = null; G.stash = null; ghRefresh(); }
  }
  async function ghStashDiscard() {
    const sha = G.stash && G.stash.sha;
    if (!sha) return;
    const v = await confirmSheet({
      title: 'Discard the stash?', text: `The changes in “${GitRules.stashLabel(G.stash.message).name}” are deleted for good.`,
      buttons: [{ label: 'Discard stash', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    const r = await ghOp('stash', () => window.stage.git.stashDrop(G.cur, sha), { log: false });
    if (r && r.ok) { G.sel = null; G.stash = null; ghRefresh(); }
  }

  // Combine: the ticked stashes become one, under the name asked for here (their own names to start with).
  async function ghStashCombine() {
    const picked = G.stashes.filter((s) => G.stashPick.has(s.sha));
    if (picked.length < 2 || G.busy) return;
    const repo = G.cur;
    const name = await ghAsk({
      title: `Combine ${picked.length} stashes into one?`, text: 'The new stash holds all their changes and takes their place. Your files are not touched. Name:',
      value: picked.map((s) => GitRules.stashLabel(s.message).name).join(' + ').slice(0, 200), ok: 'Combine',
    });
    if (!name || G.cur !== repo) return;
    const r = await ghOp('stash', () => window.stage.git.stashCombine(repo, picked.map((s) => s.sha), name), { log: false });
    if (!r || !r.ok || G.cur !== repo) return;
    G.stashPick.clear();
    if (G.stashes.some((s) => s.sha === r.sha)) ghSelect({ kind: 'stash', sha: r.sha }); else ghRenderFiles();
    ghSay(r.error || `${picked.length} stashes combined into one.`, !!r.error);
  }

  // ── History operations: GitHub Desktop's multi-select, cherry-pick, squash, reorder, reset, tags
  // The selection: G.hsel holds the selected shas (Ctrl+click adds or removes one, Shift+click takes the
  // run from the anchor); G.commit is the one whose diff shows. Lists are newest first.
  const ghLogIdx = (sha) => (G.log ? G.log.commits.findIndex((c) => c.sha === sha) : -1);
  const ghSelShas = () => (G.log ? G.log.commits.filter((c) => G.hsel.has(c.sha)).map((c) => c.sha) : []);
  // The commits the filter box lets through: summary, author (name or email) or the start of the SHA.
  // While comparing (G.cmp) they are the Behind or Ahead tab's commits instead of the branch's history.
  function ghVisibleCommits() {
    return GitRules.visibleCommits(G.cmp ? G.cmp[G.cmp.tab] || [] : G.log ? G.log.commits : null, G.hfilter);
  }
  function ghCommitClick(e, sha) {
    ghLeavePreview();
    if (G.cmp) { ghSelectCommit(sha); return; } // Compare lists select one commit at a time
    if ((e.ctrlKey || e.metaKey) && G.commit) {
      if (G.hsel.has(sha)) { if (G.hsel.size > 1) G.hsel.delete(sha); } else G.hsel.add(sha);
      G.hanchor = sha;
      ghHistSelChanged();
      return;
    }
    if (e.shiftKey && G.hanchor) {
      const vis = ghVisibleCommits();
      const a = vis.findIndex((c) => c.sha === G.hanchor);
      const b = vis.findIndex((c) => c.sha === sha);
      if (a >= 0 && b >= 0) {
        G.hsel = new Set(vis.slice(Math.min(a, b), Math.max(a, b) + 1).map((c) => c.sha));
        ghHistSelChanged();
        return;
      }
    }
    ghSelectCommit(sha);
  }
  function ghHistSelChanged() {
    if (G.hsel.size === 1) { const [only] = G.hsel; const anchor = G.hanchor; ghSelectCommit(only); G.hanchor = anchor; return; }
    ghRenderHistory();
    ghRenderRight();
    ghShowSelection();
  }
  // The right side with several commits selected: what can be done with them.
  function ghMultiMsg() {
    const shas = ghSelShas();
    const n = shas.length;
    const i = G.info;
    const mid = !!(i && i.state);
    ghDiffMsg(`${n} commits selected`, [
      !mid && i && i.branch ? { label: `Squash ${n} commits…`, run: () => ghSquashStart(shas.slice(0, -1), shas[n - 1]) } : null,
      !mid ? { label: `Cherry-pick ${n} commits…`, run: () => ghBranchMenu('cherry', shas) } : null,
    ].filter(Boolean), 'Drag them onto a branch in the branch menu to cherry-pick them, onto another commit to squash them into it, or between two commits to move them there.', shas.join(' '));
  }

  // Per repository, kept across restarts: the tags made here and not pushed yet (Desktop's tagsToPush),
  // and the branches whose pushed commits a squash / reorder / reset rewrote (Desktop's force-push list).
  const ghRepoList = (key) => (G.cur && store.get(key, {})[normPath(G.cur)]) || [];
  function ghRepoListSet(key, list) {
    if (!G.cur) return;
    const all = store.get(key, {});
    if (list.length) all[normPath(G.cur)] = list; else delete all[normPath(G.cur)];
    store.set(key, all);
  }
  const ghTagsPending = () => ghRepoList('gh.tagsToPush');
  const ghTagsAdd = (t) => ghRepoListSet('gh.tagsToPush', [...new Set([...ghTagsPending(), t])]);
  const ghTagsDone = (ts) => ghRepoListSet('gh.tagsToPush', ghTagsPending().filter((t) => !ts.includes(t)));
  // gh.forcePush entries are { b: branch, sha: the upstream's sha when it was rewritten } — the lease a
  // force push checks against. Entries saved before that are bare branch names (no sha).
  const ghForceName = (x) => (typeof x === 'string' ? x : x && x.b);
  const ghForceEntry = (b) => (b ? ghRepoList('gh.forcePush').find((x) => ghForceName(x) === b) : null);
  const ghForceHas = (b) => !!ghForceEntry(b);
  const ghForceLease = (b) => { const e = ghForceEntry(b); return e && typeof e === 'object' ? e.sha || null : null; };
  const ghForceMark = (b, sha) => {
    if (!b) return;
    const prev = ghForceLease(b);
    ghRepoListSet('gh.forcePush', [...ghRepoList('gh.forcePush').filter((x) => ghForceName(x) !== b), { b, sha: sha || prev || null }]);
    ghRenderBar();
  };
  const ghForceClear = (b) => ghRepoListSet('gh.forcePush', ghRepoList('gh.forcePush').filter((x) => ghForceName(x) !== b));
  // The squash / reorder / cherry-pick stopped on conflicts, kept per repository (across restarts) for
  // Continue's Undo banner and Abort's return to the branch a cherry-pick came from.
  function ghPendingSet(u) {
    G.pending = u || null;
    if (!G.cur) return;
    const all = store.get('gh.pending', {});
    if (u) all[normPath(G.cur)] = u; else delete all[normPath(G.cur)];
    store.set('gh.pending', all);
  }
  // After an operation that made commits: History shows that one (the log reloads in ghOp's refresh).
  const ghSelectAfter = (sha) => { if (sha) { G.commit = { sha, files: null, message: '', file: null }; G.hsel = new Set([sha]); G.hanchor = sha; } };

  // A commit message to edit (the squash's): summary, description and co-authors, prefilled.
  // Resolves { summary, description, coAuthors: [Name <email>] } or null on Cancel.
  function ghMessageSheet({ title, ok, summary = '', description = '', coAuthors = '' }) {
    return UI.sheet({ title, cls: 'gh-sheet', build: (finish) => {
      const sum = el('input', { type: 'text', class: 'gh-ask', value: summary, placeholder: 'Summary (required)', 'aria-label': 'Summary', spellcheck: 'true', autocomplete: 'off' });
      const desc = el('textarea', { class: 'gh-ask', placeholder: 'Description', 'aria-label': 'Description', rows: '7', spellcheck: 'true' });
      desc.value = description;
      const co = el('input', { type: 'text', class: 'gh-ask', value: coAuthors, placeholder: '@username or Name <email>, comma-separated', 'aria-label': 'Co-authors', spellcheck: 'false' });
      const err = el('div', { class: 'form-error' });
      const go = el('button', {
        class: 'btn primary', onclick: async () => {
          if (!sum.value.trim()) { err.textContent = 'Enter a summary.'; return; }
          let list;
          go.disabled = true;
          try { list = await ghCoResolve(co.value); } catch (e) { err.textContent = e.message; go.disabled = false; return; }
          finish({ summary: sum.value.trim(), description: desc.value, coAuthors: list });
        },
      }, ok);
      for (const x of [sum, co]) x.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go.click(); } });
      desc.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); go.click(); } });
      return {
        body: [
          el('label', { class: 'gh-field' }, el('span', { class: 'small muted', text: 'Summary' }), sum),
          el('label', { class: 'gh-field' }, el('span', { class: 'small muted', text: 'Description' }), desc),
          el('label', { class: 'gh-field' }, el('span', { class: 'small muted', text: 'Co-authors' }), co),
          err,
        ],
        buttons: [go, el('button', { class: 'btn', onclick: () => finish(null) }, 'Cancel')],
        focus: sum,
        onOpen: () => sum.select(),
      };
    } });
  }

  // Squash, Desktop's: shas folded into onto, at onto's place. The message box comes prefilled with their
  // messages combined: onto's summary, then onto's description and every other commit's message, oldest
  // first; their Co-authored-by trailers go to the co-author field (git.rs puts them back once).
  async function ghSquashStart(shas, onto) {
    if (G.busy || !G.log) return;
    const all = [...new Set([...shas, onto])];
    const list = all.map((s) => G.log.commits.find((c) => c.sha === s)).filter(Boolean).sort((a, b) => ghLogIdx(b.sha) - ghLogIdx(a.sha));
    const target = list.find((c) => c.sha === onto);
    if (!target || list.length < 2) return;
    const co = [];
    const strip = (body) => String(body || '').split('\n').filter((l) => {
      const m = /^co-authored-by:\s*(.+)$/i.exec(l.trim());
      if (!m) return true;
      if (!co.some((x) => x.toLowerCase() === m[1].trim().toLowerCase())) co.push(m[1].trim());
      return false;
    }).join('\n').trim();
    const parts = [strip(target.body), ...list.filter((c) => c !== target).map((c) => [c.summary, strip(c.body)].filter(Boolean).join('\n\n'))];
    const n = list.length;
    const v = await ghMessageSheet({ title: `Squash ${n} commits`, ok: `Squash ${n} commits`, summary: target.summary, description: parts.filter(Boolean).join('\n\n'), coAuthors: co.join(', ') });
    if (!v) return;
    await ghRewrite('squash', { shas: all.filter((s) => s !== onto), onto, summary: v.summary, description: v.description, coAuthors: v.coAuthors });
  }
  // Reorder: shas moved to just below beforeSha in the list (null: to the top).
  function ghReorder(shas, beforeSha) {
    if (G.busy || !shas.length) return null;
    return ghRewrite('reorder', { shas, before: beforeSha || null });
  }
  // Cherry-pick shas (any order: they go oldest first) onto branch.
  function ghCherryPick(shas, branch) {
    if (G.busy || !shas || !shas.length) return null;
    const ordered = [...shas].sort((a, b) => ghLogIdx(b) - ghLogIdx(a));
    return ghRewrite('cherry-pick', { shas: ordered, branch });
  }
  // Runs a squash / reorder / cherry-pick as Desktop does: changes in the working tree are refused with
  // the offer to stash them and go on; rewriting pushed commits asks first (then a force push follows);
  // conflicts leave it in progress for Continue / Abort; success shows the Undo banner.
  async function ghRewrite(kind, args) {
    const method = kind === 'cherry-pick' ? 'cherryPick' : kind;
    const call = () => window.stage.git[method](G.cur, args);
    const opts = { quiet: (x) => x.dirty || x.pushed || x.conflict, after: (x) => { if (x.ok) ghSelectAfter(x.sha); } };
    // git.js reports pushed commits before changes in the working tree, so the force question comes
    // first and the stash is only made once every question has been answered (a Cancel leaves no stash).
    let r = await ghOp(kind, call, opts);
    if (r && r.pushed) {
      const v = await confirmSheet({
        title: `Are you sure you want to ${kind}?`,
        text: `At the end of the ${kind} you can force push the branch to update the upstream branch. Force pushing will alter the history on the remote and potentially cause problems for others collaborating on this branch.${kind === 'rebase' ? ` Are you sure you want to rebase ${(G.info && G.info.branch) || 'this branch'} onto ${args.base}?` : ''}`,
        buttons: [{ label: `Begin ${kind}`, value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
      });
      if (!v) return null;
      args.force = true;
      r = await ghOp(kind, call, opts);
    }
    if (r && r.dirty) {
      const v = await confirmSheet({
        title: 'Error', text: `${r.error} You can stash your changes now and recover them afterwards.`,
        buttons: [{ label: 'Stash changes and continue', value: 'y', cls: 'primary' }, { label: 'Close', value: null }],
      });
      if (!v) return null;
      r = await ghOp(kind, async () => { const s = await window.stage.git.stash(G.cur); return s.ok ? call() : s; }, opts);
    }
    if (!r) return null;
    const u = { kind, branch: kind === 'cherry-pick' ? r.to : r.branch, sha: r.undo, back: r.from || null, count: r.count, rewrotePushed: !!r.rewrotePushed, upstream: r.upstreamSha || null, base: r.base || null };
    if (r.conflict) {
      ghPendingSet(u);
      ghSetView('changes');
      ghSay(`The ${kind} stopped on conflicts. Resolve them, then choose Continue in the bar above (or Abort).`, true);
      return r;
    }
    if (r.ok && !r.noop) ghRewriteDone({ ...u, head: r.sha });
    return r;
  }
  // The banner after a squash, reorder or cherry-pick, with its Undo (Desktop's success banners).
  function ghRewriteDone(u) {
    if (u.rewrotePushed) ghForceMark(u.branch, u.upstream);
    // A rebase has no Undo in Desktop: its banner only says what happened (a force push follows when the
    // branch was published).
    if (u.kind === 'rebase') { G.rewrite = null; ghSay(`Successfully rebased ${u.branch} onto ${u.base || 'the base branch'}.`); return; }
    G.rewrite = u;
    const n = u.count;
    const text = u.kind === 'squash' ? `Successfully squashed ${n} commits.`
      : u.kind === 'reorder' ? `Successfully reordered ${n} commit${n === 1 ? '' : 's'}.`
        : `Successfully copied ${n} commit${n === 1 ? '' : 's'} to ${u.branch}.`;
    ghSay(text, false, { label: 'Undo', run: ghUndoRewrite });
  }
  async function ghUndoRewrite() {
    const u = G.rewrite;
    if (!u || G.busy) return;
    const r = await ghOp('undo', () => window.stage.git.undoRewrite(G.cur, { branch: u.branch, sha: u.sha, head: u.head, back: u.back }),
      { after: (x) => { if (x.ok && u.kind !== 'cherry-pick') ghSelectAfter(u.sha); } });
    if (!r || !r.ok) return;
    G.rewrite = null;
    const n = u.count;
    const text = u.kind === 'squash' ? `Squash of ${n} commits undone.` : u.kind === 'reorder' ? 'Reorder undone.'
      : `Cherry-pick undone. Removed the ${n} copied commit${n === 1 ? '' : 's'} from ${u.branch}.`;
    ghSay(r.error ? `${text} ${r.error}` : text, !!r.error);
  }
  // Continue a rebase (squash / reorder) or cherry-pick whose conflicts are resolved.
  async function ghContinue() {
    const p = G.pending;
    const r = await ghOp('continue', () => window.stage.git.continueOp(G.cur), { quiet: (x) => x.conflict, after: (x) => { if (x.ok) ghSelectAfter(x.sha); } });
    if (!r) return;
    if (r.conflict) { ghSay('It stopped on conflicts again. Resolve them, then continue.', true); return; }
    if (!r.ok) return;
    ghPendingSet(null);
    if (p) ghRewriteDone({ ...p, head: r.sha });
    else ghSay('Done.');
  }

  // Reset to commit (Desktop's, a mixed reset): later commits are undone, their changes stay.
  async function ghResetTo(c) {
    const L = G.log;
    const i = G.info;
    const k = ghLogIdx(c.sha);
    if (!L || k < 0) return;
    const later = L.commits.slice(0, k);
    const pushed = !!(i && i.upstream) && later.some((x) => !L.unpushed.has(x.sha));
    const v = await confirmSheet({
      title: 'Reset to commit?',
      text: `${i && i.branch ? i.branch : 'HEAD'} goes back to ${c.short} (${c.summary}). The ${later.length} commit${later.length === 1 ? '' : 's'} after it ${later.length === 1 ? 'is' : 'are'} undone and ${later.length === 1 ? 'its' : 'their'} changes stay in your working files as uncommitted changes.${pushed ? ' Some of them are already on the remote: pushing afterwards needs a force push.' : ''}`,
      buttons: [{ label: 'Reset', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    const branch = i && i.branch;
    const r = await ghOp('reset', () => window.stage.git.resetTo(G.cur, c.sha), { after: (x) => { if (x.ok) ghSelectAfter(c.sha); } });
    if (r && r.ok) {
      if (pushed) ghForceMark(branch, r.upstreamSha);
      ghSay(`Reset to ${c.short}. The changes of the later commits are in Changes.`);
    }
  }
  // Checkout commit: the commit on no branch (detached HEAD), with the offer to stash in the way changes.
  async function ghCheckoutCommit(c) {
    const r = await ghOp('checkout', () => window.stage.git.checkout(G.cur, c.sha, { detach: true }), { quiet: (x) => x.dirty, after: (x) => { if (x.ok) ghSelectAfter(c.sha); } });
    if (r && r.ok) { ghSay(`Checked out ${c.short}. You are on no branch (detached HEAD): choose a branch to switch back.`); return; }
    if (!r || !r.dirty) return;
    const v = await confirmSheet({
      title: 'Check out the commit?', text: `Your changes would be overwritten by checking out ${c.short}. Stash them first? You get them back from Stashed changes in the Changes list.`,
      buttons: [{ label: 'Stash and check out', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    await ghOp('checkout', async () => {
      const s = await window.stage.git.stash(G.cur);
      return s.ok ? window.stage.git.checkout(G.cur, c.sha, { detach: true }) : s;
    }, { after: (x) => { if (x.ok) ghSelectAfter(c.sha); } });
  }
  // Tags: made annotated (git.rs), pushed with the next push, shown as pills on their commits.
  async function ghCreateTag(c) {
    const name = await ghAsk({
      title: 'Create a tag', text: `On ${c.short}: ${c.summary}`, placeholder: 'v1.0.0', ok: 'Create tag',
      check: (x) => (/\s/.test(x) ? 'A tag name cannot contain spaces.' : null),
    });
    if (!name) return;
    const r = await ghOp('tag', () => window.stage.git.createTag(G.cur, name, c.sha), { after: (x) => { if (x.ok) ghSelectAfter(c.sha); } });
    if (r && r.ok) {
      ghTagsAdd(r.name);
      ghRender();
      ghSay(G.info && G.info.remote ? `Created tag ${r.name}. It goes to ${G.info.remote} with the next push.` : `Created tag ${r.name}.`);
    }
  }
  async function ghDeleteTag(t) {
    const local = ghTagsPending().includes(t);
    const v = await confirmSheet({
      title: 'Delete tag?', text: `Are you sure you want to delete the tag ${t}?${local ? '' : ' It is deleted on this computer only: a copy already pushed stays on the remote.'}`,
      buttons: [{ label: 'Delete', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
    });
    if (!v) return;
    const keep = G.commit && G.commit.sha;
    const r = await ghOp('tag', () => window.stage.git.deleteTag(G.cur, t), { after: (x) => { if (x.ok) ghSelectAfter(keep); } });
    if (r && r.ok) { ghTagsDone([t]); ghRender(); ghSay(`Deleted tag ${t}.`); }
  }

  // ── Drag and drop in History, as GitHub Desktop: a commit (or the selection it belongs to) dropped onto
  // another commit squashes into it, between two commits moves there (a line shows where), onto a branch
  // in the branch menu (which opens when the drag reaches the branch button) cherry-picks it there.
  function ghDragEnd() {
    G.drag = null;
    for (const x of document.querySelectorAll('.gh-crow.dragging, .gh-crow.drop-before, .gh-crow.drop-after, .gh-crow.drop-onto, .gh-br.drop-onto')) x.classList.remove('dragging', 'drop-before', 'drop-after', 'drop-onto');
  }
  // Where a drag over row would land: 'onto' (squash) in its middle, 'before' / 'after' near its top or
  // bottom edge (reorder). Reorder is off while the list is filtered (neighbours are not the real ones).
  function ghDropZone(e, row) {
    const d = G.drag;
    if (!d || !row || !row.dataset.sha) return null;
    const r = row.getBoundingClientRect();
    return GitRules.dropZone({
      y: (e.clientY - r.top) / Math.max(1, r.height),
      self: d.shas.includes(row.dataset.sha),
      onBranch: !!(G.info && G.info.branch) && !(G.info && G.info.state),
      filtered: !!G.hfilter.trim(),
    });
  }
  // The sha a reorder drop lands before (the commit just above the line), skipping the dragged ones.
  const ghDropBefore = (row, zone) => GitRules.dropBefore(G.log.commits, ghLogIdx(row.dataset.sha), zone, G.drag.shas);
  function ghDragWire() {
    const box = $('#ghCommits');
    box.addEventListener('dragstart', (e) => {
      const row = e.target.closest && e.target.closest('.gh-crow');
      if (!row || G.busy) { e.preventDefault(); return; }
      const sha = row.dataset.sha;
      const shas = G.hsel.has(sha) ? ghSelShas() : [sha];
      G.drag = { shas };
      try { e.dataTransfer.setData('text/plain', shas.join('\n')); e.dataTransfer.effectAllowed = 'copyMove'; } catch { /* a synthetic drag */ }
      for (const x of box.querySelectorAll('.gh-crow')) if (shas.includes(x.dataset.sha)) x.classList.add('dragging');
    });
    box.addEventListener('dragover', (e) => {
      if (!G.drag) return;
      const row = e.target.closest && e.target.closest('.gh-crow');
      const zone = ghDropZone(e, row);
      for (const x of box.querySelectorAll('.drop-before, .drop-after, .drop-onto')) if (x !== row || !x.classList.contains(`drop-${zone}`)) x.classList.remove('drop-before', 'drop-after', 'drop-onto');
      if (!zone) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      row.classList.add(`drop-${zone}`);
    });
    box.addEventListener('dragleave', (e) => {
      if (!box.contains(e.relatedTarget)) for (const x of box.querySelectorAll('.drop-before, .drop-after, .drop-onto')) x.classList.remove('drop-before', 'drop-after', 'drop-onto');
    });
    box.addEventListener('drop', (e) => {
      if (!G.drag) return;
      const row = e.target.closest && e.target.closest('.gh-crow');
      const zone = ghDropZone(e, row);
      if (!zone) return;
      e.preventDefault();
      const shas = G.drag.shas;
      const before = zone === 'onto' ? null : ghDropBefore(row, zone);
      ghDragEnd();
      if (zone === 'onto') ghSquashStart(shas, row.dataset.sha);
      else ghReorder(shas, before);
    });
    box.addEventListener('dragend', () => {
      const m = document.querySelector('.gh-drop[data-cherry="1"]');
      if (m && G.drag) closeCtx(); // dragged to the branch menu and let go elsewhere
      ghDragEnd();
    });
    // The branch button opens the branch menu as a commit is dragged onto it.
    const btn = $('#ghBranchBtn');
    const open = (e) => {
      if (!G.drag || G.busy) return;
      e.preventDefault();
      if (!document.querySelector('.gh-drop[data-for="ghBranchBtn"]')) ghBranchMenu('cherry', G.drag.shas);
    };
    btn.addEventListener('dragenter', open);
    btn.addEventListener('dragover', open);
  }

  // ── Branch work, as GitHub Desktop's Branch menu: update from the default branch, compare to branch,
  // merge / squash and merge / rebase with their previews, pull requests, CI checks, preview pull request
  // The open repository on GitHub as owner/name (from its remote), or null for anything else.
  const ghFull = () => GitRules.fullName(G.info && G.info.webUrl);
  const ghB = (t) => el('b', { text: t });
  const ghN = GitRules.plural;
  // The default branch (git.rs defaultBranch: origin's HEAD, else main / master), once per repository.
  async function ghDefLoad(force) {
    const repo = G.cur;
    if (!repo) return null;
    if (!force && G.defBranch && G.defBranch.repo === repo) return G.defBranch;
    const r = await window.stage.git.defaultBranch(repo);
    if (G.cur !== repo) return null;
    G.defBranch = { repo, name: r && r.ok ? r.name : null, ref: r && r.ok ? r.ref : null };
    return G.defBranch;
  }
  function ghLeavePreview() { G.prv = null; }
  // A commit on screen: in the history, or among the compared ones.
  const ghFindCommit = (sha) => (G.log && G.log.commits.find((x) => x.sha === sha)) || (G.cmp && [...G.cmp.behind, ...G.cmp.ahead].find((x) => x.sha === sha)) || null;
  // Desktop's Branch menu items, for the branch menu's ⋯ and the toolbar's ⋯.
  function ghBranchActions() {
    const i = G.info;
    const busy = !!G.busy;
    const mid = !!ghOpState();
    const b = i && i.branch;
    const d = G.defBranch && G.defBranch.repo === G.cur ? G.defBranch : null;
    return [
      { label: d && d.name ? `Update from ${d.name}` : 'Update from default branch', disabled: busy || mid || !b || !d || !d.ref || d.name === b, run: ghUpdateFromDefault },
      { label: 'Compare to branch', disabled: !i || !i.oid, run: () => ghBranchMenu('compare') },
      { label: 'Merge into current branch…', disabled: busy || mid || !b, run: () => ghBranchMenu('merge') },
      { label: 'Squash and merge into current branch…', disabled: busy || mid || !b, run: () => ghBranchMenu('squash') },
      { label: 'Rebase current branch…', disabled: busy || mid || !b, run: () => ghBranchMenu('rebase') },
      '-',
      { label: 'Preview pull request', disabled: busy || !b || !(i && i.oid), run: () => ghPreviewPR() },
      { label: 'Create pull request', disabled: !b || !(i && i.webUrl && i.upstream), run: () => ghCreatePR() },
    ];
  }
  // Desktop's merge preview sentence (mergePreview's answer), as nodes.
  const ghMergeText = (p, from, into) => GitRules.mergeText(p, from, into).map((x) => (typeof x === 'string' ? x : ghB(x.b)));

  // Update from <default branch>: merges origin's default branch into the current branch.
  async function ghUpdateFromDefault() {
    const d = await ghDefLoad();
    if (!d || !d.ref) { ghSay('Could not find a default branch to update from.', true); return; }
    await ghMerge(d.ref);
  }
  // Squash and merge into current branch: the branch's changes staged as one, git's message in the commit
  // box; a dirty tree is refused with the offer to stash, as Desktop's operations do.
  async function ghSquashMerge(name) {
    const call = () => window.stage.git.squashMerge(G.cur, name);
    let r = await ghOp('merge', call, { quiet: (x) => x.dirty || x.conflict });
    if (r && r.dirty) {
      const v = await confirmSheet({
        title: 'Error', text: `${r.error} You can stash your changes now and recover them afterwards.`,
        buttons: [{ label: 'Stash changes and continue', value: 'y', cls: 'primary' }, { label: 'Close', value: null }],
      });
      if (!v) return;
      r = await ghOp('merge', async () => { const s = await window.stage.git.stash(G.cur); return s.ok ? call() : s; }, { quiet: (x) => x.conflict });
    }
    if (!r) return;
    const into = G.info && G.info.branch ? G.info.branch : 'the current branch';
    const fill = (msg) => {
      if (!msg) return;
      const [first, ...rest] = msg.split('\n');
      $('#ghSummary').value = first;
      $('#ghDesc').value = rest.join('\n').trim();
      ghSaveDraft();
      ghRenderCommitBox();
    };
    if (r.ok && r.upToDate) { ghSay(`${into} is already up to date with ${name}.`); return; }
    if (!r.ok && !r.conflict) return;
    ghSetView('changes');
    fill(r.message);
    if (r.conflict) ghSay(`Squashing ${name} into ${into} stopped on conflicts. Resolve them, then commit.`, true);
    else ghSay(`The commits of ${name} are staged as one change. Check the message, then commit to finish the squash and merge.`);
  }
  // Rebase current branch onto base: through ghRewrite, which refuses a dirty tree (offering to stash),
  // warns before rewriting commits already pushed (a force push follows), and leaves conflicts for Continue.
  function ghRebase(base) {
    if (G.busy || !base) return null;
    return ghRewrite('rebase', { base });
  }

  // ── Compare to branch: History lists the commits ahead of and behind another branch (Desktop's
  // Behind / Ahead tabs), with "Merge into <current>" and its preview under Behind.
  async function ghCompareStart(name, keep) {
    if (!G.cur || !name) return;
    ghLeavePreview();
    if (G.view !== 'history') { G.view = 'history'; store.set('gh.view', G.view); }
    const prev = G.cmp;
    const C = { branch: name, tab: keep && prev && prev.branch === name ? prev.tab : null, loading: true, ahead: [], behind: [], aheadCount: 0, behindCount: 0, preview: null };
    if (keep && prev && prev.branch === name) Object.assign(C, { ahead: prev.ahead, behind: prev.behind, aheadCount: prev.aheadCount, behindCount: prev.behindCount, preview: prev.preview, loading: false, reloading: true });
    G.cmp = C;
    ghRender();
    const [c, p] = await Promise.all([window.stage.git.compare(G.cur, name), window.stage.git.mergePreview(G.cur, name)]);
    if (G.cmp !== C) return;
    C.loading = false;
    C.reloading = false;
    if (!c.ok) { G.cmp = null; ghSay(c.error, true); ghRender(); ghShowSelection(); return; }
    Object.assign(C, { ahead: c.ahead, behind: c.behind, aheadCount: c.aheadCount, behindCount: c.behindCount, preview: p && p.ok ? p : null });
    if (!C.tab) C.tab = c.behindCount || !c.aheadCount ? 'behind' : 'ahead';
    const list = C[C.tab];
    if (keep && G.commit && list.some((x) => x.sha === G.commit.sha)) { ghRenderHistory(); ghRenderRight(); return; }
    if (list[0]) ghSelectCommit(list[0].sha);
    else { G.commit = null; G.hsel.clear(); ghRenderHistory(); ghRenderRight(); ghShowSelection(); }
  }
  function ghCompareTab(t) {
    const C = G.cmp;
    if (!C || C.loading || (t !== 'ahead' && t !== 'behind')) return;
    C.tab = t;
    if (C[t][0]) ghSelectCommit(C[t][0].sha);
    else { G.commit = null; G.hsel.clear(); ghRenderHistory(); ghRenderRight(); ghShowSelection(); }
  }
  function ghCompareExit() {
    if (!G.cmp) return;
    G.cmp = null;
    const first = G.log && G.log.commits[0];
    if (first) ghSelectCommit(first.sha);
    else { G.commit = null; ghRender(); if (!G.log) ghLoadLog(); }
  }
  function ghCompareMenu(e, c) {
    ghMenu(e, [
      { label: 'Copy SHA', run: () => window.stage.copy(c.sha) },
      { label: 'Copy summary', run: () => window.stage.copy(c.summary) },
      G.info && G.info.webUrl ? { label: 'View on GitHub', run: () => window.open(`${G.info.webUrl}/commit/${c.sha}`) } : null,
    ]);
  }
  // The compare bar over the list (branch, × and the two tabs) and the merge call to action under it.
  function ghRenderCompare() {
    const bar = $('#ghCmp');
    const foot = $('#ghCmpFoot');
    const C = G.cmp;
    const i = G.info;
    const cur = i && i.branch;
    const showFoot = !!(C && !C.loading && C.tab === 'behind' && C.behindCount > 0 && cur);
    if (bar.hidden !== !C) bar.hidden = !C;
    if (foot.hidden !== !showFoot) foot.hidden = !showFoot;
    $('#ghCompareBtn').hidden = !!C;
    if (!C) { bar.dataset.sig = ''; foot.dataset.sig = ''; return; }
    const sig = JSON.stringify([C.branch, C.tab, C.loading, C.aheadCount, C.behindCount]);
    if (bar.dataset.sig !== sig) {
      bar.dataset.sig = sig;
      const tab = (t, label) => el('button', { class: `gh-vtab${C.tab === t ? ' on' : ''}`, role: 'tab', 'aria-selected': String(C.tab === t), 'data-cmp-tab': t, disabled: C.loading, onclick: () => ghCompareTab(t) }, label);
      bar.replaceChildren(
        el('div', { class: 'gh-cmp-top' }, el('span', { class: 'grow gh-cmp-name' }, 'Compare with ', ghB(C.branch)),
          el('button', { class: 'icon-sm', title: 'Stop comparing', 'aria-label': 'Stop comparing', onclick: ghCompareExit, text: '×' })),
        el('div', { class: 'gh-vtabs gh-cmp-tabs', role: 'tablist' }, tab('behind', `Behind (${C.loading ? '…' : C.behindCount})`), tab('ahead', `Ahead (${C.loading ? '…' : C.aheadCount})`)));
    }
    if (!showFoot) return;
    const p = C.preview;
    const can = !!p && (p.kind === 'conflicts' || (p.kind === 'clean' && p.commits > 0));
    const fsig = JSON.stringify([C.branch, p && [p.kind, p.commits, p.conflicts], !!G.busy, cur, !!ghOpState()]);
    if (foot.dataset.sig === fsig) return;
    foot.dataset.sig = fsig;
    const text = el('div', { class: `gh-op-prev small${p && p.kind === 'conflicts' ? ' warn' : ''}` }, ...(p ? ghMergeText(p, C.branch, cur) : ['Checking for ability to merge automatically…']));
    foot.replaceChildren(
      el('button', {
        class: 'btn primary gh-commit-btn', disabled: !can || !!G.busy || !!ghOpState(),
        onclick: async () => { const name = C.branch; const r = await ghMerge(name); if (r && (r.ok || r.conflict)) ghCompareExit(); },
      }, 'Merge into ', ghB(cur)),
      text);
  }

  // ── Preview pull request: the current branch against a base branch on the remote, in the right column
  // (Desktop's "Open a pull request" dialog), with the commit's diff view for each file.
  async function ghPreviewPR(base) {
    const i = G.info;
    if (!G.cur || !i || !i.branch) return;
    const [d, br] = await Promise.all([ghDefLoad(), window.stage.git.branches(G.cur)]);
    if (!G.info || G.info.branch !== i.branch) return;
    const bases = br && br.ok ? br.remote.map((x) => x.name) : []; // Desktop: pull requests go into remote branches
    const want = base || (G.prv && G.prv.base) || (d && d.ref);
    const pick = bases.includes(want) ? want : null;
    const P = { base: pick, bases, r: null, file: null, loading: !!pick };
    G.prv = P;
    ghRenderRight();
    ghShowSelection();
    if (!pick) return;
    const r = await window.stage.git.prPreview(G.cur, pick);
    if (G.prv !== P) return;
    P.r = r;
    P.loading = false;
    P.file = r && r.ok && r.files[0] ? r.files[0].path : null;
    ghRenderRight();
    ghShowSelection();
  }
  // The right column's diff for the preview: its file, or Desktop's no-changes text.
  function ghPreviewShow(show) {
    const P = G.prv;
    const i = G.info || {};
    const cur = i.branch || 'HEAD';
    const base = P.base ? P.base.replace(/^[^/]+\//, '') : '';
    setText($('#ghDiffPath'), '');
    if (!P.base) { ghDiffMsg('Could not find a default branch to compare against.', null, 'Select a base branch above.'); return; }
    if (P.loading) { ghDiffSkel(); return; }
    const r = P.r;
    if (!r || !r.ok) { ghDiffMsg((r && r.error) || 'Could not compare the branches.'); return; }
    if (r.unrelated) { ghDiffMsg('There are no changes.', null, `${base} and ${cur} are entirely different commit histories.`); return; }
    if (!r.commits) { ghDiffMsg('There are no changes.', null, `${base} is up to date with all commits from ${cur}.`); return; }
    const f = r.files.find((x) => x.path === P.file);
    if (!f) { ghDiffMsg('No files changed.'); return; }
    show({ mode: 'range', base: r.mergeBase, sha: r.head, path: f.path, oldPath: f.oldPath, status: f.status });
  }
  // Create pull request: GitHub's compare page for the branch, against base (a remote branch) or the default branch.
  async function ghCreatePR(base) {
    const i = G.info;
    if (!i || !i.webUrl || !i.branch) return;
    const d = base ? null : await ghDefLoad();
    const into = base ? base.replace(/^[^/]+\//, '') : d && d.name && d.name !== i.branch ? d.name : null;
    const enc = (b) => b.split('/').map(encodeURIComponent).join('/');
    window.open(into ? `${i.webUrl}/compare/${enc(into)}...${enc(i.branch)}?expand=1` : `${i.webUrl}/pull/new/${enc(i.branch)}`);
  }

  // ── Pull requests: the branch menu's second tab (github_repos.rs pulls), with each one's CI status.
  function ghPRLoad(force) {
    const full = ghFull();
    if (!full) return Promise.resolve(null);
    const have = G.prs && G.prs.full === full ? G.prs : null;
    if (have && have.loading) return have.p;
    const P = have || { full, r: null };
    P.loading = true;
    G.prs = P;
    P.p = window.stage.github.pulls({ repo: full, login: GR.login, force: !!force })
      .then((r) => { P.r = r; }, (e) => { P.r = { ok: false, error: e.message }; })
      .then(() => { P.loading = false; return P; });
    return P.p;
  }
  // Each listed pull request's checks (cached and rate-limited in the main process). redraw: after each.
  function ghPRChecks(full, pulls, redraw) {
    let t = null;
    for (const pr of pulls.slice(0, 30)) {
      if (!pr.headSha || G.prChecks.has(pr.headSha)) continue;
      G.prChecks.set(pr.headSha, null);
      window.stage.github.checks({ repo: full, ref: pr.headSha, login: GR.login }).then((r) => {
        G.prChecks.set(pr.headSha, r && r.ok ? r : { ok: false });
        if (!r || !r.ok || r.state === 'pending') setTimeout(() => G.prChecks.delete(pr.headSha), 60 * 1000); // asked again next time
        clearTimeout(t);
        t = setTimeout(redraw, 120);
      });
    }
  }
  // The pull request tab's rows, filtered by q (title, number, author or branch).
  function ghPRRows(q, redraw) {
    const full = ghFull();
    const P = G.prs && G.prs.full === full ? G.prs : null;
    const out = [el('div', { class: 'gh-acct' }, el('span', { class: 'grow' }, 'Pull requests in ', ghB(full)),
      el('button', { class: 'btn sm', title: 'Refresh the list of pull requests', 'aria-label': 'Refresh the list of pull requests', disabled: !!(P && P.loading), onclick: (e) => { e.stopPropagation(); G.prChecks.clear(); ghPRLoad(true).then(redraw); redraw(); } }, 'Refresh'))];
    const none = (title, sub, link) => el('div', { class: 'gh-pr-none' }, el('p', { class: 'gh-dm-t', text: title }), sub ? el('p', { class: 'muted small' }, ...sub) : null, link || null);
    if (!P || (P.loading && !P.r)) { out.push(UI.skeleton('prs')); return out; }
    const r = P.r;
    if (!r.ok && r.signedOut) {
      out.push(none('You are not signed in to GitHub', [r.error]));
      return out;
    }
    if (!r.ok) { out.push(el('div', { class: 'gh-remote-msg', text: r.error })); return out; }
    const match = (pr) => !q || pr.title.toLowerCase().includes(q) || `#${pr.number}`.includes(q) || String(pr.number) === q || pr.author.toLowerCase().includes(q) || pr.headRef.toLowerCase().includes(q);
    const list = r.pulls.filter(match);
    if (!list.length) {
      if (q) { out.push(none('Sorry, I can\'t find that pull request!')); return out; }
      const i = G.info;
      const d = G.defBranch && G.defBranch.repo === G.cur ? G.defBranch : null;
      const onDefault = !!(i && d && i.branch === d.name);
      const link = (label, run) => el('button', { class: 'gh-link', onclick: () => { closeCtx(); run(); } }, label);
      out.push(none('You\'re all set!', ['No open pull requests in ', ghB(full)],
        el('p', { class: 'muted small' }, 'Would you like to ', onDefault ? link('create a new branch', () => ghNewBranch()) : link('create a pull request', () => ghCreatePR()),
          onDefault ? ' and get going on your next project?' : ' from the current branch?')));
      return out;
    }
    ghPRChecks(full, list, redraw);
    for (const pr of list) {
      const c = G.prChecks.get(pr.headSha);
      const branch = pr.fork && pr.headRepo ? `${pr.headRepo.split('/')[0]}:${pr.headRef}` : pr.headRef;
      const sub = `#${pr.number} opened ${timeAgo(pr.created)} by ${pr.author}${pr.draft ? ' • Draft' : ''}`;
      out.push(el('button', {
        class: `menu-item gh-pr${pr.draft ? ' draft' : ''}${G.info && G.info.branch === (pr.fork ? `pr/${pr.number}` : pr.headRef) ? ' active' : ''}`, role: 'menuitem', 'data-pr': String(pr.number),
        title: `${pr.title}\n${sub}\n${branch}${pr.fork ? ' (fork: checked out as pr/' + pr.number + ')' : ''}`,
        onclick: () => { closeCtx(); ghCheckoutPR(pr); },
      },
      el('span', { class: `gh-pr-ic${pr.draft ? ' draft' : ''}`, 'aria-hidden': 'true', html: GH_PR_SVG }),
      el('span', { class: 'gh-pr-txt' }, el('span', { class: 'gh-pr-t', text: pr.title }), el('span', { class: 'gh-pr-s' }, el('span', { text: sub }), el('span', { class: 'gh-ref', text: branch }))),
      c && c.ok && c.state ? ghCiIcon(c.state, null, c.title) : null));
    }
    return out;
  }
  const GH_PR_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"><circle cx="4" cy="3.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><circle cx="12" cy="12.5" r="1.5"/><path d="M4 5v6M12 11V6.5a2 2 0 0 0-2-2H7.5M9 3 7.5 4.5 9 6"/></svg>';
  // Checking out a pull request (git.rs checkoutPR): its branch, or pr/<n> for a fork's.
  async function ghCheckoutPR(pr) {
    const req = { number: pr.number, headRef: pr.headRef, fork: pr.fork };
    const call = () => window.stage.git.checkoutPR(G.cur, req);
    let r = await ghOp('checkout', call, { quiet: (x) => x.dirty });
    if (r && r.dirty) {
      const v = await confirmSheet({
        title: 'Switch branch?', text: `Your changes would be overwritten by checking out pull request #${pr.number}. Stash them first? You get them back from Stashed changes in the Changes list.`,
        buttons: [{ label: 'Stash and switch', value: 'y', cls: 'primary' }, { label: 'Cancel', value: null }],
      });
      if (!v) return;
      r = await ghOp('checkout', async () => { const s = await window.stage.git.stash(G.cur); return s.ok ? call() : s; });
    }
    if (r && r.ok) ghSay(`Checked out pull request #${pr.number} on ${r.branch}.`);
  }

  // ── CI checks of the current commit: an icon beside the branch button, Desktop's checks popover on click.
  // Asked only for a published branch whose commit is on GitHub; again after a minute while pending, after
  // five once finished, and right after a push or fetch (the main process caches and spaces the asks).
  function ghCiNeed(force) {
    const i = G.info;
    const full = ghFull();
    const key = i && full && i.oid && i.upstream && !i.detached && !i.ahead ? `${full}@${i.oid}` : null;
    if (!key) { if (G.ci) { G.ci = null; ghRenderCi(); } return; }
    const have = G.ci && G.ci.key === key ? G.ci : null;
    if (have && have.loading) return;
    const age = have ? Date.now() - have.at : Infinity;
    const pending = !!(have && have.data && have.data.ok && have.data.state === 'pending');
    if (!force && have && age < (pending ? 60 * 1000 : 5 * 60 * 1000)) return;
    const C = have || { key, data: null, at: 0 };
    C.loading = true;
    G.ci = C;
    window.stage.github.checks({ repo: full, ref: i.oid, login: GR.login, force: !!force })
      .then((r) => { C.data = r; }, (e) => { C.data = { ok: false, error: e.message }; })
      .then(() => {
        C.loading = false;
        C.at = Date.now();
        if (G.ci !== C) return;
        ghRenderCi();
        if (document.querySelector('.gh-ci-pop')) ghCiPopover(true);
      });
  }
  // A check state's icon: ✓ success, ✗ failure, ● pending (neutral and skipped runs are grey ✓).
  function ghCiIcon(state, conclusion, title) {
    const grey = conclusion === 'neutral' || conclusion === 'skipped';
    const svg = state === 'success' ? '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg>'
      : state === 'failure' ? '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>'
        : '<svg viewBox="0 0 16 16" fill="currentColor"><circle cx="8" cy="8" r="3.5"/></svg>';
    return el('span', { class: `gh-ci-ic ${grey ? 'neutral' : state}`, title: title || null, 'aria-label': title || state, html: svg });
  }
  function ghRenderCi() {
    const btn = $('#ghCi');
    const d = G.ci && G.ci.data;
    const show = !!(d && d.ok && d.state);
    if (btn.hidden !== !show) btn.hidden = !show;
    if (!show) { btn.dataset.sig = ''; return; }
    const sig = JSON.stringify([d.state, d.title, d.summary]);
    if (btn.dataset.sig === sig) return;
    btn.dataset.sig = sig;
    btn.title = `${d.title}${d.summary ? `: ${d.summary}` : ''}`;
    btn.setAttribute('aria-label', btn.title);
    btn.replaceChildren(ghCiIcon(d.state));
  }
  // Desktop's checks popover: the summary, then each check with its state, description and link.
  function ghCiPopover(redraw) {
    const C = G.ci;
    const d = C && C.data;
    const old = document.querySelector('.gh-ci-pop');
    if (!d || !d.ok || !d.state) { if (old) old.remove(); return; }
    if (redraw && !old) return;
    if (!redraw) { closeCtx(); closeMenus(); }
    const r = $('#ghCi').getBoundingClientRect();
    const i = G.info || {};
    const list = el('div', { class: 'gh-drop-list' }, ...d.checks.map((c) => el('button', {
      class: 'menu-item gh-ci-row', role: 'menuitem', title: c.url || 'No link for this check', disabled: !c.url,
      onclick: () => { closeCtx(); window.open(c.url); },
    }, ghCiIcon(c.state, c.conclusion), el('span', { class: 'gh-pr-txt' }, el('span', { class: 'gh-pr-t', text: c.name }), el('span', { class: 'gh-pr-s', text: c.sub || `${c.description}${c.app ? ` · ${c.app}` : ''}` })))));
    const m = el('div', { class: 'menu ctx gh-m gh-drop gh-ci-pop', 'data-for': 'ghCi', role: 'dialog', 'aria-label': 'Checks', style: old ? old.getAttribute('style') : `left:${Math.round(r.left)}px;top:${Math.round(r.bottom + 4)}px` },
      el('div', { class: 'gh-ci-head' }, ghCiIcon(d.state), el('div', { class: 'grow' }, el('div', { class: 'gh-i-sum', text: d.title }), el('div', { class: 'muted small', text: d.summary }))),
      list,
      i.webUrl && i.oid ? el('div', { class: 'gh-drop-foot' }, el('button', { class: 'btn sm', onclick: () => { closeCtx(); window.open(`${i.webUrl}/commit/${i.oid}/checks`); } }, 'View checks on GitHub'),
        el('button', { class: 'btn sm', disabled: !!C.loading, onclick: (e) => { e.stopPropagation(); ghCiNeed(true); } }, 'Refresh')) : null);
    if (old) old.replaceWith(m); else document.body.append(m);
    if (!old) ghClamp(m);
  }

  // ── Keyboard in the file lists
  function ghListKeys(e, box, onMove) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return false;
    const rows = [...box.querySelectorAll('.gh-file[data-path], .gh-crow, .gh-stashrow')];
    if (!rows.length) return false;
    const i = rows.findIndex((r) => r.classList.contains('sel'));
    const j = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : e.key === 'ArrowDown' ? Math.min(rows.length - 1, i + 1) : Math.max(0, i - 1);
    e.preventDefault();
    if (j !== i) onMove(rows[j]);
    return true;
  }

  function ghWire() {
    if (G.wired) return;
    G.wired = true;
    const stop = (fn) => (e) => { e.stopPropagation(); fn(e); };
    $('#ghRepoBtn').addEventListener('click', stop(() => { if (document.querySelector('.gh-drop[data-for="ghRepoBtn"]')) closeCtx(); else ghRepoMenu(); }));
    $('#ghBranchBtn').addEventListener('click', stop(() => ghBranchMenu()));
    $('#ghCi').addEventListener('click', stop(() => { if (document.querySelector('.gh-ci-pop')) closeCtx(); else ghCiPopover(); }));
    $('#ghCompareBtn').addEventListener('click', stop(() => { if (document.querySelector('.gh-drop[data-mode="compare"]')) closeCtx(); else ghBranchMenu('compare'); }));
    $('#ghSyncBtn').addEventListener('click', ghSyncClick);
    $('#ghPullAllBtn').addEventListener('click', ghPullAll);
    $('#ghMore').addEventListener('click', stop(() => { const r = $('#ghMore').getBoundingClientRect(); ghMoreMenu({ clientX: r.right - 230, clientY: r.bottom + 4 }); }));
    $('#ghChangesMore').addEventListener('click', stop(() => { const r = $('#ghChangesMore').getBoundingClientRect(); ghChangesMenu({ clientX: r.left, clientY: r.bottom + 4 }); }));
    for (const b of document.querySelectorAll('.gh-vtab[data-gh-view]')) b.addEventListener('click', () => ghSetView(b.dataset.ghView));
    $('#ghAll').addEventListener('change', (e) => {
      if (!G.info) return;
      if (e.target.checked) G.unchecked.clear(); else for (const f of G.info.files) G.unchecked.add(f.path);
      G.lines.clear();
      ghRenderFiles();
      ghRenderCommitBox();
      ghLinesPaint();
    });
    for (const id of ['#ghSummary', '#ghDesc', '#ghCoAuthors']) $(id).addEventListener('input', () => { ghSaveDraft(); ghRenderCommitBox(); });
    $('#ghCoBtn').addEventListener('click', () => ghCoShow(!G.coOn));
    $('#ghCoAuthors').addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); if (!$('#ghCommit').disabled) ghCommit(); } });
    $('#ghShowDiff').addEventListener('click', () => ghSetFileView(false));
    $('#ghShowFile').addEventListener('click', () => ghSetFileView(true));
    $('#ghResolve').addEventListener('click', ghResolveInEditor);
    ghLinesWire();
    $('#ghAmend').addEventListener('change', ghAmendToggle);
    $('#ghCommit').addEventListener('click', ghCommit);
    for (const id of ['#ghSummary', '#ghDesc']) $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); if (!$('#ghCommit').disabled) ghCommit(); } });
    $('#ghFiles').addEventListener('keydown', (e) => {
      if (e.target.closest('button, input')) return; // Combine and the tick boxes have their own keys
      if (e.key === ' ' && G.sel && G.sel.kind === 'stash') {
        e.preventDefault();
        if (G.stashes.length > 1 && !G.busy) ghStashTick(G.sel.sha);
        return;
      }
      if (e.key === ' ' && G.sel && G.sel.kind === 'file' && !(G.info && G.info.state === 'merge')) {
        e.preventDefault();
        const p = G.sel.path;
        const part = G.lines.delete(p); // a file with some lines picked goes back in whole, as its mixed box does
        if (part || G.unchecked.has(p)) G.unchecked.delete(p); else G.unchecked.add(p);
        ghRenderFiles();
        ghRenderCommitBox();
        ghLinesPaint();
        return;
      }
      ghListKeys(e, $('#ghFiles'), (row) => ghSelect(row.dataset.stash ? { kind: 'stash', sha: row.dataset.stash } : { kind: 'file', path: row.dataset.path }));
    });
    $('#ghCommits').addEventListener('keydown', (e) => ghListKeys(e, $('#ghCommits'), (row) => { ghLeavePreview(); ghSelectCommit(row.dataset.sha); row.scrollIntoView({ block: 'nearest' }); }));
    $('#ghCFiles').addEventListener('keydown', (e) => ghListKeys(e, $('#ghCFiles'), (row) => { const t = G.view === 'history' ? G.commit : G.stash; if (t) { t.file = row.dataset.path; ghRenderRight(); ghShowSelection(); } }));
    $('#ghHistFilter').addEventListener('input', (e) => { G.hfilter = e.target.value; ghRenderHistory(); });
    $('#ghHistFilter').addEventListener('keydown', (e) => { if (e.key === 'Escape' && e.target.value) { e.stopPropagation(); e.target.value = ''; G.hfilter = ''; ghRenderHistory(); } });
    ghDragWire();
    $('#ghCommits').addEventListener('scroll', () => {
      const b = $('#ghCommits');
      if (G.log && G.log.more && !G.log.loading && b.scrollTop + b.clientHeight > b.scrollHeight - 300) ghLoadLog();
    });
    const seg = () => { toggle($('#ghSplit'), 'on', G.split); toggle($('#ghUnified'), 'on', !G.split); $('#ghWs').checked = G.ws; };
    seg();
    const setSplit = (v) => {
      G.split = v;
      store.set('gh.split', v);
      seg();
      if (G.de) G.de.updateOptions({ renderSideBySide: v });
      if (G.dv) { const pane = $('#ghPane'); const top = pane.scrollTop; ghLinesDraw(); pane.scrollTop = top; }
    };
    $('#ghSplit').addEventListener('click', () => setSplit(true));
    $('#ghUnified').addEventListener('click', () => setSplit(false));
    $('#ghWs').addEventListener('change', (e) => {
      G.ws = e.target.checked;
      store.set('gh.ws', G.ws);
      if (G.de) G.de.updateOptions({ ignoreTrimWhitespace: G.ws });
      if (G.view === 'changes') ghShowSelection(); // the Changes diff is git's: ask again with or without -w
    });
    $('#ghMe').addEventListener('click', stop(() => { if (document.querySelector('.gh-me-menu')) closeCtx(); else ghMeMenu(); }));
    $('#ghEmptyAdd').addEventListener('click', ghAddRepo);
    $('#ghEmptyClone').addEventListener('click', () => ghClone());
    $('#ghEmptyInit').addEventListener('click', ghCreateRepo);
    window.stage.git.onProgress((p) => {
      if (!G.busy || !p || !p.line) return;
      G.progress = p.line;
      setText($('#ghProgressText'), p.line);
    });
    window.addEventListener('focus', () => { if (G.live && !G.busy) ghSchedule(150); });
    makeResizer($('#ghResizer'), '--gh-left-w', 'ghLeftW', (ev) => ev.clientX - $('#ghLeft').getBoundingClientRect().left, () => 220, () => Math.max(260, window.innerWidth * 0.55));
  }

  return {
    GH, G, openGithubWindow, ghSync, ghSchedule, ghOpenFor, ghBranchMenuAt,
    // window.__dt.github (devScreenshot / DT_SCRIPT): drives the tab headlessly.
    dt: {
      open: openGithubWindow, refresh: ghRefresh, setRepo: ghSetRepo, view: ghSetView,
      select: (p) => ghSelect({ kind: 'file', path: p }), commit: ghCommit, branchMenu: ghBranchMenu, repoMenu: ghRepoMenu,
      remote: () => ({ login: GR.login, accounts: GR.accounts, loading: GR.loading, error: GR.error, owners: GR.data ? GR.data.groups.map((g) => `${g.owner}:${g.repos.length}`) : null, cloned: Object.keys(GR.local).length }),
      state: () => ({
        repo: G.cur, pinned: G.repo, branch: G.info && G.info.branch, files: G.info ? G.info.files.map((f) => `${f.status} ${f.path}`) : null, view: G.view, sel: G.sel, busy: G.busy, msg: G.msg, error: G.infoError, commits: G.log ? G.log.commits.length : null, commit: G.commit && G.commit.sha, diff: G.models ? G.models.path : null, diffShown: !$('#ghDiffHost').hidden,
        pane: ['ghDiffHost', 'ghPane', 'ghFileHost', 'ghDiffMsg'].find((id) => !document.getElementById(id).hidden) || null, path: $('#ghDiffPath').textContent,
        lines: G.dv ? { path: G.dv.path, changes: G.dv.r.changes, hunks: G.dv.r.hunks.length, selectable: G.dv.selectable, ws: !!G.dv.r.ws, rows: $('#ghPane').querySelectorAll('.gh-dl').length } : null,
        partial: Object.fromEntries([...G.lines].map(([p, e]) => [p, [...e.ex].sort((a, b) => a - b)])), unchecked: [...G.unchecked], fileView: G.fileView, coOn: G.coOn,
        hsel: G.log ? G.log.commits.map((c, k) => (G.hsel.has(c.sha) ? k : -1)).filter((k) => k >= 0) : [], shown: $('#ghCommits').querySelectorAll('.gh-crow').length,
        rewrite: G.rewrite, pending: G.pending, state: G.info && G.info.state, detached: !!(G.info && G.info.detached), branchLabel: $('#ghBranchBtn').textContent.replace(/\s+/g, ' ').trim(),
        sync: $('#ghSyncLabel').textContent, tagsToPush: ghTagsPending(), subjects: G.log ? G.log.commits.map((c) => c.summary) : null,
        commitLabel: $('#ghCommit').textContent, images: [...$('#ghPane').querySelectorAll('.gh-imgside')].map((s) => s.textContent),
      }),
      // Line selection, View file and co-authors for the headless check.
      line: (k, on) => ghLinesSet([k], on == null ? !(G.dv && ghLineOn(G.dv.path, k)) : !!on), hunk: (h) => ghHunkToggle(h),
      fileView: (v) => ghSetFileView(v), split: (v) => $(v ? '#ghSplit' : '#ghUnified').click(), ws: (v) => { if ($('#ghWs').checked !== !!v) $('#ghWs').click(); },
      coAuthors: (text) => { ghCoShow(true, true); $('#ghCoAuthors').value = text; ghSaveDraft(); },
      summary: (text) => { $('#ghSummary').value = text; ghSaveDraft(); ghRenderCommitBox(); },
      pickFile: (p) => { const t = G.view === 'history' ? G.commit : G.stash; if (t) { t.file = p; ghRenderRight(); ghShowSelection(); } },
      selectCommit: (i) => { const c = G.log && G.log.commits[i || 0]; if (c) ghSelectCommit(c.sha); },
      // History operations: click(i, { ctrl, shift }) as a mouse click; menu(i) the row's context menu;
      // filter(text); squash / reorder / cherryPick by list index (newest first).
      click: (i, mods) => { const c = G.log && G.log.commits[i]; if (c) ghCommitClick({ ctrlKey: !!(mods && mods.ctrl), shiftKey: !!(mods && mods.shift) }, c.sha); },
      menu: (i) => { const row = $('#ghCommits').querySelectorAll('.gh-crow')[i]; if (row) { const r = row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: r.left + 40, clientY: r.top + 10 })); } },
      filter: (text) => { $('#ghHistFilter').value = text; G.hfilter = text; ghRenderHistory(); },
      squash: (idxs, onto) => ghSquashStart(idxs.map((k) => G.log.commits[k].sha), G.log.commits[onto].sha),
      reorder: (idxs, before) => ghReorder(idxs.map((k) => G.log.commits[k].sha), before == null ? null : G.log.commits[before].sha),
      cherryPick: (idxs, branch) => ghCherryPick(idxs.map((k) => G.log.commits[k].sha), branch),
      continue: () => ghContinue(), undoRewrite: () => ghUndoRewrite(),
      stash: (k) => { const s = G.stashes[k || 0]; if (s) ghSelect({ kind: 'stash', sha: s.sha }); },
      // Branch work: the branch menu's picking modes (pick(name) chooses a row, start() its primary button),
      // compare, rebase / squash and merge / update from the default branch, pull requests and checks.
      pick: (name) => { const b = document.querySelector(`.gh-drop [data-branch="${CSS.escape(name)}"]`); if (b) b.click(); return !!b; },
      start: () => { const b = document.querySelector('.gh-drop .gh-op-foot .btn.primary'); if (b && !b.disabled) { b.click(); return true; } return false; },
      preview: () => { const p = document.querySelector('.gh-drop .gh-op-prev'); return p ? p.textContent : null; },
      brTab: (t) => { const m = document.querySelector('.gh-drop[data-mode="switch"]'); if (m && m.ghSetTab) m.ghSetTab(t); },
      compare: (name) => ghCompareStart(name), compareTab: (t) => ghCompareTab(t), compareExit: () => ghCompareExit(),
      rebase: (base) => ghRebase(base), squashMerge: (name) => ghSquashMerge(name), updateFromDefault: () => ghUpdateFromDefault(),
      previewPR: (base) => ghPreviewPR(base), ciPopover: () => ghCiPopover(), moreMenu: () => $('#ghMore').click(),
      // Repository settings, Options and Publish repository: open them; sheet() reads the open one.
      settings: (tab) => ghSettings(tab), identity: (configure) => ghIdentity({ configure: !!configure }), publish: () => ghPublish(),
      sheet: () => {
        const s = document.querySelector('.gh-settings, .gh-identity, .gh-publish');
        if (!s) return null;
        const v = {};
        for (const x of s.querySelectorAll('[data-gh-set]')) v[x.dataset.ghSet] = x.type === 'checkbox' || x.type === 'radio' ? x.checked : x.value;
        const tab = s.querySelector('.gh-vtab.on');
        return { title: s.querySelector('header').textContent, tab: tab ? tab.dataset.setTab : null, values: v, error: [...s.querySelectorAll('.form-error')].map((e) => e.textContent).filter(Boolean).join(' | '), text: s.textContent };
      },
      branch: () => ({
        defBranch: G.defBranch, brTab: G.brTab,
        cmp: G.cmp && { branch: G.cmp.branch, tab: G.cmp.tab, loading: G.cmp.loading, ahead: G.cmp.aheadCount, behind: G.cmp.behindCount, preview: G.cmp.preview && G.cmp.preview.kind, shown: $('#ghCommits').querySelectorAll('.gh-crow').length, foot: $('#ghCmpFoot').hidden ? null : $('#ghCmpFoot').textContent },
        prv: G.prv && { base: G.prv.base, loading: G.prv.loading, commits: G.prv.r && G.prv.r.commits, files: G.prv.r && G.prv.r.files && G.prv.r.files.map((f) => f.path), file: G.prv.file, info: $('#ghInfo').textContent },
        ci: G.ci && { key: G.ci.key, loading: G.ci.loading, state: G.ci.data && G.ci.data.state, ok: G.ci.data && G.ci.data.ok, title: G.ci.data && G.ci.data.title, n: G.ci.data && G.ci.data.checks ? G.ci.data.checks.length : null, error: G.ci.data && G.ci.data.error },
        prs: G.prs && { full: G.prs.full, loading: G.prs.loading, ok: G.prs.r && G.prs.r.ok, signedOut: G.prs.r && G.prs.r.signedOut, n: G.prs.r && G.prs.r.pulls ? G.prs.r.pulls.length : null, error: G.prs.r && G.prs.r.error },
        squash: !!(G.info && G.info.squash), summary: $('#ghSummary').value, strip: $('#ghConflict').hidden ? null : $('#ghConflict').textContent,
      }),
    },
  };
};
