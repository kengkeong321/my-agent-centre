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

  // Put the accent on the page: null (or an invalid value) clears the overrides so the stylesheet's own
  // --brand shows again. Returns the colour that was applied, or null.
  const VARS = ['--brand', '--brand-ink', '--accent-ink'];
  function apply(hex, root) {
    const el = root || (typeof document !== 'undefined' ? document.documentElement : null);
    if (!el) return null;
    const n = normalize(hex);
    if (!n || n === DEFAULT) { for (const v of VARS) el.style.removeProperty(v); return null; }
    const ink = inkFor(n);
    el.style.setProperty('--brand', n);
    el.style.setProperty('--brand-ink', ink);
    el.style.setProperty('--accent-ink', ink);
    return n;
  }

  return { DEFAULT, PRESETS, normalize, luminance, contrast, inkFor, apply };
});
