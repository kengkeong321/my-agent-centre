// Accent colour: the swatches in Settings, the saved colour's normal form, the ink that stays readable on
// it, and how it lands on the page (the --brand tokens in styles.css, which every accent-coloured rule reads).
// Pure logic, so the same file serves the page (a classic <script> that sets window.Theme) and the tests
// (require, module.exports).
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.Theme = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // The default (Claude coral, the --brand value in styles.css) first; the rest are colours the app already
  // uses for states and avatars, so a picked accent matches the rest of the palette.
  const DEFAULT = '#d97757';
  const PRESETS = [
    { hex: DEFAULT, label: 'Claude coral' },
    { hex: '#4daafc', label: 'Blue' },
    { hex: '#3fb950', label: 'Green' },
    { hex: '#d29922', label: 'Amber' },
    { hex: '#bc8cff', label: 'Purple' },
    { hex: '#f778ba', label: 'Pink' },
    { hex: '#39c5cf', label: 'Teal' },
    { hex: '#f14c4c', label: 'Red' },
  ];

  // '#RGB' or '#RRGGBB' in any case → '#rrggbb'; anything else → null.
  function normalize(hex) {
    if (typeof hex !== 'string') return null;
    const s = hex.trim();
    if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
    if (/^#[0-9a-f]{3}$/i.test(s)) return '#' + [...s.slice(1)].map((c) => c + c).join('').toLowerCase();
    return null;
  }

  // WCAG relative luminance, 0 (black) to 1 (white).
  function luminance(hex) {
    const n = normalize(hex);
    if (!n) return 0;
    const ch = (i) => {
      const c = parseInt(n.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5);
  }

  // WCAG contrast ratio between two colours, 1 to 21.
  function contrast(a, b) {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  }

  // Text on an accent-coloured surface: white where it reads better, the app's dark background otherwise
  // (light accents such as amber would lose white text).
  const DARK_INK = '#1f1f1f';
  const LIGHT_INK = '#ffffff';
  function inkFor(hex) {
    return contrast(hex, LIGHT_INK) >= contrast(hex, DARK_INK) ? LIGHT_INK : DARK_INK;
  }

  // The accent is also the focus ring, the editor caret and the mode text, so it must stand out from the
  // app's dark surfaces: an accent darker than this (WCAG 1.4.11's 3:1 for UI parts, against --bg) is
  // lifted in lightness until it does. Presets all pass untouched; only the native picker can go darker.
  const MIN_CONTRAST = 3;
  function readable(hex) {
    const n = normalize(hex);
    if (!n || contrast(n, DARK_INK) >= MIN_CONTRAST) return n;
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(n.slice(i, i + 2), 16) / 255);
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let l = (max + min) / 2;
    const d = max - min;
    const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    let h = 0;
    if (d !== 0) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h = (h * 60 + 360) % 360;
    }
    const toHex = (ll) => {
      const c = (1 - Math.abs(2 * ll - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = ll - c / 2;
      const [r1, g1, b1] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
      return '#' + [r1, g1, b1].map((v) => Math.round((v + m) * 255).toString(16).padStart(2, '0')).join('');
    };
    let out = n;
    for (let i = 0; i < 50 && contrast(out, DARK_INK) < MIN_CONTRAST; i++) { l = Math.min(1, l + 0.02); out = toHex(l); }
    return out;
  }

  // Put the accent on the page: null (or an invalid value) clears the overrides so the stylesheet's own
  // --brand shows again. Returns the colour that was applied, or null.
  const VARS = ['--brand', '--brand-ink', '--accent-ink'];
  function apply(hex, root) {
    const el = root || (typeof document !== 'undefined' ? document.documentElement : null);
    if (!el) return null;
    const n = readable(hex);
    if (!n || n === DEFAULT) { for (const v of VARS) el.style.removeProperty(v); return null; }
    const ink = inkFor(n);
    el.style.setProperty('--brand', n);
    el.style.setProperty('--brand-ink', ink);
    el.style.setProperty('--accent-ink', ink);
    return n;
  }

  return { DEFAULT, PRESETS, MIN_CONTRAST, normalize, luminance, contrast, inkFor, readable, apply };
});
