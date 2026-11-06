// Accent colour (renderer/lib/theme.js): presets, the normal form, readable ink, and the page tokens.
const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT, PRESETS, MIN_CONTRAST, normalize, contrast, inkFor, readable, apply } = require('../renderer/lib/theme');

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

test('readable: presets pass untouched, a too-dark accent is lifted to 3:1 on the dark background, hue kept', () => {
  for (const p of PRESETS) assert.equal(readable(p.hex), p.hex);
  assert.equal(readable(null), null);
  assert.equal(readable('nope'), null);
  for (const dark of ['#1f1f1f', '#000000', '#2a2a2a', '#4b0000', '#001a33']) {
    const out = readable(dark);
    assert.match(out, /^#[0-9a-f]{6}$/);
    assert.ok(contrast(out, '#1f1f1f') >= MIN_CONTRAST, `${dark} -> ${out}`);
    assert.equal(readable(out), out); // stable: lifting again changes nothing
  }
  const red = readable('#4b0000');
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(red.slice(i, i + 2), 16));
  assert.ok(r > g && r > b, `still red: ${red}`);
});

test('apply: a too-dark accent lands on the page already lifted', () => {
  const root = fakeRoot();
  const applied = apply('#1a1a1a', root);
  assert.ok(applied && contrast(applied, '#1f1f1f') >= MIN_CONTRAST);
  assert.equal(root.vars.get('--brand'), applied);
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
