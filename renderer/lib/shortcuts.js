// Keyboard shortcuts: how a binding such as 'Ctrl+Shift+F' is written, matched against a keydown and
// turned into a Monaco keybinding. Pure: the page keeps the table of what each shortcut does (app.js,
// Shortcuts section) and runs it from both the document's keydown handler and the Monaco editor, so a key
// does the same thing wherever focus is. A classic <script> that sets window.Shortcuts, and a module for
// the tests.
//
// Letters match on the character typed (e.key), so they follow the keyboard layout as before; digits and
// punctuation match on the physical key (e.code), since Shift changes their character ('%' for Shift+5).
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.Shortcuts = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PUNCT = { '`': 'Backquote', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '\\': 'Backslash' };

  // 'Ctrl+Shift+F' -> { ctrl, shift, alt, key: 'f' } for a letter, { …, code: 'Digit5' | 'Backquote' } otherwise.
  function parse(spec) {
    const parts = String(spec).split('+');
    // 'Ctrl++' would split into an empty last part; no binding here uses it.
    const last = parts.pop();
    const mods = new Set(parts.map((m) => m.toLowerCase()));
    for (const m of mods) if (!['ctrl', 'shift', 'alt'].includes(m)) throw new Error(`Unknown modifier in ${spec}`);
    const b = { spec: String(spec), ctrl: mods.has('ctrl'), shift: mods.has('shift'), alt: mods.has('alt') };
    if (/^[a-z]$/i.test(last)) b.key = last.toLowerCase();
    else if (/^[0-9]$/.test(last)) b.code = `Digit${last}`;
    else if (PUNCT[last]) b.code = PUNCT[last];
    else throw new Error(`Unknown key in ${spec}`);
    return b;
  }

  // Whether keydown e is binding b: every modifier exactly as written, Meta never.
  function matches(b, e) {
    if (!!e.ctrlKey !== b.ctrl || !!e.shiftKey !== b.shift || !!e.altKey !== b.alt || e.metaKey) return false;
    return b.key ? String(e.key || '').toLowerCase() === b.key : e.code === b.code;
  }

  // The first entry of table (each { keys, inTerm?, when?(ctx) }) that keydown e runs, or null. ctx.inTerm:
  // a terminal has focus, where only entries marked inTerm apply (every other key belongs to the shell).
  // Each entry's parsed binding is cached on it.
  function find(table, e, ctx = {}) {
    for (const s of table) {
      if (!s.binding) s.binding = parse(s.keys);
      if (!matches(s.binding, e)) continue;
      if (ctx.inTerm && !s.inTerm) continue;
      if (s.when && !s.when(ctx)) continue;
      return s;
    }
    return null;
  }

  // The Monaco keybinding (KeyMod | KeyCode) for binding b; monaco is the loaded `monaco` namespace.
  function monacoKey(b, monaco) {
    const { KeyMod, KeyCode } = monaco;
    const code = b.key ? `Key${b.key.toUpperCase()}` : b.code;
    if (KeyCode[code] == null) throw new Error(`Monaco has no key ${code}`);
    return (b.ctrl ? KeyMod.CtrlCmd : 0) | (b.shift ? KeyMod.Shift : 0) | (b.alt ? KeyMod.Alt : 0) | KeyCode[code];
  }

  return { parse, matches, find, monacoKey };
});
