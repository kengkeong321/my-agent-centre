// Accent colour (renderer/lib/theme.js): presets, the normal form, readable ink, and the page tokens.
const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT, PRESETS, normalize, contrast, inkFor, apply } = require('../renderer/lib/theme');

// A stand-in for document.documentElement: only the style API apply() uses.
function fakeRoot() {
  const vars = new Map();
  return {
    vars,
    style: {
      setProperty: (k, v) => vars.set(k, v),
      removeProperty: (k) => vars.delete(k),
      getPropertyValue: (k) => vars.get(k) || '',
    },
  };
}

test('presets: coral first, every entry a normalized hex with a label', () => {
  assert.equal(DEFAULT, '#d97757');
  assert.equal(PRESETS[0].hex, DEFAULT);
  for (const p of PRESETS) {
    assert.equal(normalize(p.hex), p.hex);
    assert.ok(p.label);
  }
  assert.equal(new Set(PRESETS.map((p) => p.hex)).size, PRESETS.length);
});

test('normalize: six- and three-digit forms, any case; anything else is null', () => {
  assert.equal(normalize('#ABC123'), '#abc123');
  assert.equal(normalize(' #d97757 '), '#d97757');
  assert.equal(normalize('#Fa0'), '#ffaa00');
  assert.equal(normalize('red'), null);
  assert.equal(normalize('#ggg'), null);
  assert.equal(normalize('d97757'), null);
  assert.equal(normalize(''), null);
  assert.equal(normalize(null), null);
  assert.equal(normalize(42), null);
});

test('inkFor: white on deep colours, dark on light ones (the brighter presets read better with dark ink)', () => {
  assert.equal(inkFor('#0078d4'), '#ffffff');
  assert.equal(inkFor('#8b2500'), '#ffffff');
  assert.equal(inkFor('#4daafc'), '#1f1f1f');
  assert.equal(inkFor('#d29922'), '#1f1f1f');
  assert.equal(inkFor('#ffff00'), '#1f1f1f');
  assert.equal(inkFor('#000000'), '#ffffff');
});

test('contrast: symmetric, 21 for black on white, and the chosen ink always wins', () => {
  assert.equal(Math.round(contrast('#000000', '#ffffff')), 21);
  assert.equal(contrast('#d97757', '#1f1f1f'), contrast('#1f1f1f', '#d97757'));
  for (const p of PRESETS) {
    const ink = inkFor(p.hex);
    const other = ink === '#ffffff' ? '#1f1f1f' : '#ffffff';
    assert.ok(contrast(p.hex, ink) >= contrast(p.hex, other), p.hex);
  }
});

test('apply: sets the three tokens and the matching ink', () => {
  const root = fakeRoot();
  assert.equal(apply('#D29922', root), '#d29922');
  assert.equal(root.vars.get('--brand'), '#d29922');
  assert.equal(root.vars.get('--brand-ink'), '#1f1f1f');
  assert.equal(root.vars.get('--accent-ink'), '#1f1f1f');
});

test('apply: null, an invalid value or the default clears every override', () => {
  for (const back of [null, 'nope', DEFAULT, '#D97757']) {
    const root = fakeRoot();
    apply('#4daafc', root);
    assert.equal(root.vars.size, 3);
    assert.equal(apply(back, root), null);
    assert.equal(root.vars.size, 0, String(back));
  }
});

test('apply: no document and no root is a no-op', () => {
  assert.equal(apply('#4daafc', null), null);
});
