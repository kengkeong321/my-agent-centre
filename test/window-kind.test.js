// Window kinds (renderer/lib/window-kind.js): what the page is, read from its query string, and the
// per-kind facts app.js branches on — title, body class, panels, fixed layouts, persistence.
const test = require('node:test');
const assert = require('node:assert/strict');
const WindowKind = require('../renderer/lib/window-kind');

const SOLO = { side: 'explorer', sideOpen: false, dock: 'activity', docks: [], dockOpen: false, file: null, preview: null };

test('fromSearch: the primary main window', () => {
  for (const q of ['', '?', undefined, null]) {
    const k = WindowKind.fromSearch(q);
    assert.equal(k.id, 'main');
    assert.equal(k.project, null);
    assert.equal(k.session, null);
    assert.equal(k.newSession, false);
  }
});

test('fromSearch: a folder window, with ?new=1 and ?session=', () => {
  const k = WindowKind.fromSearch('?project=C%3A%5Crepo%5Capp&new=1&session=vscode%7Cabc');
  assert.equal(k.id, 'folder');
  assert.equal(k.project, 'C:\\repo\\app');
  assert.equal(k.newSession, true);
  assert.equal(k.session, 'vscode|abc');
  assert.equal(k.open, null);
  assert.equal(WindowKind.fromSearch('?project=C%3A%5Crepo&open=C%3A%5Crepo%5Ca.js').open, 'C:\\repo\\a.js');
  assert.equal(WindowKind.fromSearch('?project=C%3A%5Crepo&new=0').newSession, false);
  // An empty ?project= is no folder: that is the primary window.
  assert.equal(WindowKind.fromSearch('?project=').id, 'main');
});

test('fromSearch: the Agents window, with and without a session and folder', () => {
  const k = WindowKind.fromSearch('?view=agents&session=cli%7Cs1&project=D%3A%5Cwork');
  assert.equal(k.id, 'agents');
  assert.equal(k.session, 'cli|s1');
  assert.equal(k.project, 'D:\\work');
  // The app passes empty strings for a missing key / folder.
  const e = WindowKind.fromSearch('?view=agents&session=&project=');
  assert.equal(e.id, 'agents');
  assert.equal(e.session, null);
  assert.equal(e.project, null);
});

test('fromSearch: the GitHub window', () => {
  const k = WindowKind.fromSearch('?view=github&project=C%3A%5Crepo');
  assert.equal(k.id, 'github');
  assert.equal(k.project, 'C:\\repo');
  assert.equal(WindowKind.fromSearch('?view=github&project=').project, null);
});

test('solo is true only for the Agents and GitHub windows', () => {
  const solo = Object.fromEntries(['', '?project=C%3A%5Ca', '?view=agents', '?view=github', '?view=other']
    .map((q) => { const k = WindowKind.fromSearch(q); return [q, [k.id, k.solo]]; }));
  assert.deepEqual(solo, {
    '': ['main', false],
    '?project=C%3A%5Ca': ['folder', false],
    '?view=agents': ['agents', true],
    '?view=github': ['github', true],
    '?view=other': ['main', false],
  });
});

test('the description is frozen', () => {
  const k = WindowKind.fromSearch('?view=agents');
  assert.ok(Object.isFrozen(k));
  assert.ok(Object.isFrozen(k.panels));
  assert.throws(() => { 'use strict'; k.solo = false; }, TypeError);
});

test('title: main and folder windows name their folder first, with an em dash', () => {
  for (const q of ['', '?project=C%3A%5Crepo']) {
    const k = WindowKind.fromSearch(q);
    assert.equal(k.title({ project: 'C:\\Users\\bantu\\bantupanduv2' }), 'bantupanduv2 \u2014 Dev Tool');
    assert.equal(k.title({ project: 'C:/Users/bantu/repo/' }), 'repo \u2014 Dev Tool');
    assert.equal(k.title({ project: null }), 'Dev Tool');
    assert.equal(k.title({}), 'Dev Tool');
  }
});

test('title: the Agents window names the selected session, with a middle dot', () => {
  const k = WindowKind.fromSearch('?view=agents');
  assert.equal(k.title({ sessionTitle: 'Fix the login bug' }), 'Agents \u00b7 Fix the login bug');
  assert.equal(k.title({ sessionTitle: 'Untitled session' }), 'Agents \u00b7 Untitled session');
  // A selected session with no title of its own still reads as untitled; no session is just "Agents".
  assert.equal(k.title({ sessionTitle: '' }), 'Agents \u00b7 Untitled session');
  assert.equal(k.title({ sessionTitle: null }), 'Agents');
  assert.equal(k.title({ project: 'C:\\repo' }), 'Agents');
});

test('title: the GitHub window names the repository folder, with a middle dot', () => {
  const k = WindowKind.fromSearch('?view=github');
  assert.equal(k.title({ repo: 'C:\\Users\\bantu\\myInsurAPI' }), 'GitHub \u00b7 myInsurAPI');
  assert.equal(k.title({ repo: null }), 'GitHub');
  assert.equal(k.title({ project: 'C:\\repo' }), 'GitHub');
});

test('titleFollows: the change that sets each kind\'s title', () => {
  const f = (q) => WindowKind.fromSearch(q).titleFollows;
  assert.equal(f(''), 'project');
  assert.equal(f('?project=C%3A%5Ca'), 'project');
  assert.equal(f('?view=agents'), 'session');
  assert.equal(f('?view=github'), 'repo');
});

test('layouts: main windows restore theirs; Agents and GitHub have a fixed one', () => {
  assert.equal(WindowKind.fromSearch('').layout, null);
  assert.equal(WindowKind.fromSearch('?project=C%3A%5Ca').layout, null);
  const agents = WindowKind.fromSearch('?view=agents');
  const github = WindowKind.fromSearch('?view=github');
  assert.deepEqual(agents.layout(), { ...SOLO, tab: 'agents', tabs: [] });
  assert.deepEqual(github.layout(), { ...SOLO, tab: 'github', tabs: ['github'] });
  // A fresh object each time: the page mutates the layout it is given.
  const a = agents.layout();
  a.tabs.push('x');
  assert.deepEqual(agents.layout().tabs, []);
  assert.notEqual(github.layout().tabs, github.layout().tabs);
});

test('per-kind facts: body class, panels, persistence, title bar', () => {
  const facts = (q) => {
    const k = WindowKind.fromSearch(q);
    return [k.bodyClass, { ...k.panels }, k.persistsShell, k.remembersFolder, k.reportsProject, k.titleBar];
  };
  assert.deepEqual(facts(''), [null, { agents: false, github: false, terminal: true }, true, true, true, true]);
  assert.deepEqual(facts('?project=C%3A%5Ca'), [null, { agents: false, github: false, terminal: true }, true, false, true, true]);
  assert.deepEqual(facts('?view=agents'), ['agents-window', { agents: true, github: false, terminal: false }, false, false, false, false]);
  assert.deepEqual(facts('?view=github'), ['github-window', { agents: false, github: true, terminal: false }, false, false, false, false]);
});

test('fromSearch: a window reopened at launch carries its saved filter and chat', () => {
  const k = WindowKind.fromSearch('?restore=1&filter=C%3A%5Crepo&session=sdk%7Cabc&sessionFolder=C%3A%5Crepo%5Capp');
  assert.equal(k.id, 'main');
  assert.equal(k.restore, true);
  assert.equal(k.filter, 'C:\\repo');
  assert.equal(k.session, 'sdk|abc');
  assert.equal(k.sessionFolder, 'C:\\repo\\app');
  assert.equal(k.newIn, null);
  const f = WindowKind.fromSearch('?restore=1&project=C%3A%5Cb&newIn=C%3A%5Cb');
  assert.equal(f.id, 'folder');
  assert.equal(f.newIn, 'C:\\b');
  const plain = WindowKind.fromSearch('');
  assert.deepEqual([plain.restore, plain.filter, plain.sessionFolder, plain.newIn], [false, null, null, null]);
});

test('reloadSearch: Ctrl+R reopens the chat shown now, not the one the window launched with', () => {
  // Launched on an old session, now on a New session screen: the reload carries newIn, no session.
  const launched = '?restore=1&filter=C%3A%5Crepo&session=sdk%7Cold&sessionFolder=C%3A%5Crepo';
  const s = WindowKind.reloadSearch(launched, { filter: 'C:\\repo', chat: { session: null, sessionFolder: null, newIn: 'C:\\repo' } });
  const k = WindowKind.fromSearch(s);
  assert.deepEqual([k.id, k.restore, k.filter, k.session, k.sessionFolder, k.newIn], ['main', true, 'C:\\repo', null, null, 'C:\\repo']);
  // On a session now: that session, and the filter follows the folder the window is on.
  const t = WindowKind.fromSearch(WindowKind.reloadSearch('', { filter: 'C:\\b', chat: { session: 'sdk|new', sessionFolder: 'C:\\b\\app', newIn: null } }));
  assert.deepEqual([t.restore, t.filter, t.session, t.sessionFolder, t.newIn], [true, 'C:\\b', 'sdk|new', 'C:\\b\\app', null]);
  // Folder window: keeps its folder, drops one-shot opening asks (new, open) and the launch session.
  const f = WindowKind.fromSearch(WindowKind.reloadSearch('?project=C%3A%5Cb&new=1&open=C%3A%5Cb%5Cx.txt&session=sdk%7Cold', { filter: 'C:\\b', chat: { newIn: 'C:\\b' } }));
  assert.deepEqual([f.id, f.project, f.restore, f.newSession, f.open, f.session, f.filter, f.newIn], ['folder', 'C:\\b', true, false, null, null, null, 'C:\\b']);
});
