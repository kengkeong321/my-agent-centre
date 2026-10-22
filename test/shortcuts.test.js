// Keyboard shortcut rules (renderer/lib/shortcuts.js): how a binding is written, matched against a keydown,
// picked from the page's table, and turned into the Monaco keybinding that runs the same entry.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const K = require('../renderer/lib/shortcuts');

const key = (k, mods = {}, code) => ({ key: k, code: code || (/^[a-z]$/i.test(k) ? `Key${k.toUpperCase()}` : ''), ctrlKey: !!mods.ctrl, shiftKey: !!mods.shift, altKey: !!mods.alt, metaKey: !!mods.meta });

test('parse: letters by character, digits and punctuation by physical key', () => {
  assert.deepEqual(K.parse('Ctrl+Shift+F'), { spec: 'Ctrl+Shift+F', ctrl: true, shift: true, alt: false, key: 'f' });
  assert.deepEqual(K.parse('Ctrl+`'), { spec: 'Ctrl+`', ctrl: true, shift: false, alt: false, code: 'Backquote' });
  assert.equal(K.parse('Ctrl+Shift+5').code, 'Digit5');
  assert.throws(() => K.parse('Cmd+K'), /Unknown modifier/);
  assert.throws(() => K.parse('Ctrl+F13'), /Unknown key/);
});

test('matches: every modifier exactly, Meta never', () => {
  const b = K.parse('Ctrl+L');
  assert.equal(K.matches(b, key('l', { ctrl: true })), true);
  assert.equal(K.matches(b, key('L', { ctrl: true })), true, 'Caps Lock');
  assert.equal(K.matches(b, key('l', { ctrl: true, shift: true })), false);
  assert.equal(K.matches(b, key('l', { ctrl: true, alt: true })), false, 'AltGr');
  assert.equal(K.matches(b, key('l', { ctrl: true, meta: true })), false);
  assert.equal(K.matches(b, key('l')), false);
  // Shift+5 types '%', Shift+` types '~': matched on the key, not the character.
  assert.equal(K.matches(K.parse('Ctrl+Shift+5'), key('%', { ctrl: true, shift: true }, 'Digit5')), true);
  assert.equal(K.matches(K.parse('Ctrl+Shift+`'), key('~', { ctrl: true, shift: true }, 'Backquote')), true);
  assert.equal(K.matches(K.parse('Ctrl+`'), key('~', { ctrl: true, shift: true }, 'Backquote')), false);
});

test('find: first matching entry; a terminal keeps every key not marked inTerm; when() gates', () => {
  let solo = false;
  const table = [
    { keys: 'Ctrl+J', inTerm: true, id: 'panel' },
    { keys: 'Ctrl+Shift+F', when: () => !solo, id: 'search' },
    { keys: 'Ctrl+Shift+5', inTerm: true, when: (ctx) => !!ctx.inTerm, id: 'split' },
  ];
  assert.equal(K.find(table, key('j', { ctrl: true })).id, 'panel');
  assert.equal(K.find(table, key('j', { ctrl: true }), { inTerm: true }).id, 'panel');
  assert.equal(K.find(table, key('f', { ctrl: true, shift: true })).id, 'search');
  assert.equal(K.find(table, key('f', { ctrl: true, shift: true }), { inTerm: true }), null, 'the shell gets it');
  solo = true;
  assert.equal(K.find(table, key('f', { ctrl: true, shift: true })), null);
  assert.equal(K.find(table, key('%', { ctrl: true, shift: true }, 'Digit5')), null);
  assert.equal(K.find(table, key('%', { ctrl: true, shift: true }, 'Digit5'), { inTerm: true }).id, 'split');
  assert.ok(table[0].binding, 'parsed binding cached on the entry');
});

test('monacoKey: the same binding as a Monaco KeyMod | KeyCode', () => {
  const monaco = { KeyMod: { CtrlCmd: 2048, Shift: 1024, Alt: 512 }, KeyCode: { KeyF: 36, KeyL: 42, Digit5: 26, Backquote: 91 } };
  assert.equal(K.monacoKey(K.parse('Ctrl+Shift+F'), monaco), 2048 | 1024 | 36);
  assert.equal(K.monacoKey(K.parse('Ctrl+L'), monaco), 2048 | 42);
  assert.equal(K.monacoKey(K.parse('Ctrl+`'), monaco), 2048 | 91);
  assert.equal(K.monacoKey(K.parse('Ctrl+Shift+5'), monaco), 2048 | 1024 | 26);
  assert.throws(() => K.monacoKey(K.parse('Ctrl+Q'), monaco), /no key KeyQ/);
});

test("the page's table parses, has no duplicate bindings, and every key exists in the pinned Monaco", () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'app.js'), 'utf8');
  const block = /const SHORTCUTS = \[([\s\S]*?)\n  \];/.exec(src);
  assert.ok(block, 'SHORTCUTS table in app.js');
  const specs = [...block[1].matchAll(/keys: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(specs.length >= 10);
  assert.equal(new Set(specs).size, specs.length, 'one entry per binding');
  // KeyCode names from monaco-editor 0.52.2's editor API.
  const api = fs.readFileSync(path.join(__dirname, '..', 'node_modules', 'monaco-editor', 'min', 'vs', 'editor', 'editor.main.js'), 'utf8');
  for (const spec of specs) {
    const b = K.parse(spec);
    const code = b.key ? `Key${b.key.toUpperCase()}` : b.code;
    assert.ok(api.includes(`${code}=`) || api.includes(`"${code}"`) || api.includes(`.${code}]`), `Monaco KeyCode ${code} (${spec})`);
  }
  // The old per-key branches are gone: the document handler and Monaco both go through the table.
  assert.equal(/E\.editor\.addCommand\(/.test(src), false);
  assert.ok(src.includes('Shortcuts.find(SHORTCUTS, e, { inTerm })'));
});
