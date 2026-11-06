# UX polish audit — My Agent Centre renderer (2026-11-06)

Goal: "calm and consistent" — same spacing/radius/buttons everywhere, labelled icon buttons, nothing jarring. Not a redesign.
Audit of `renderer/index.html`, `styles.css`, `app.js`, `github.js`, `ui.js`, `office*.js`. Accent swatches (new) skipped.

Grouped into four bundles for approval. Row numbers are the audit's ranking.

## Bundle A — Readability (text contrast and size)

| # | area | file:line | finding | fix | effort |
|---|---|---|---|---|---|
| 3 | Low-contrast `--faint` text (≈3.2:1 on `--bg`) | styles.css:107, 207, 218, 264, 319, 414, 416, 492, 552, 584, 685, 702, 777, 791, 796, 882, 913, 922, 959, 1027, 1124, 1135 | Labels, hints, timestamps the user must read are `--faint`. | Switch those selectors to `var(--muted)`; keep `--faint` for decoration. | S |
| 4 | Empty-state hints in `--faint` | styles.css:613, 828, 862, 948 | Instructions are the lowest-contrast text in the app. | `color: var(--muted)` on the four `:empty::before` rules. | S |
| 8 | Readable text below 12px | styles.css:702 (11), 827 (11.5), 947, 417 (11.5), 589, 1009 (11), 1048, 1228 (11), 1300, 264 | Type scale has 10/10.5/11/11.5 steps used for content. | 12px minimum for content; 11px only for uppercase labels and badges. | M |
| 9 | Tiny badges | styles.css:293, 832 (`.flag` 10), 274 (`.src` 10.5), 798, 928, 1303 (10.5), 394, 444 | 10–10.5px on coloured pills. | Badges 11px. | S |
| 10 | Seven section-label styles | styles.css:127, 218, 338, 492, 503, 882, 1042 | Mixed 10.5–12px, .04–.08em, muted/faint/text. | One shared rule: 11px, 600, .06em, uppercase, `--muted`. | S |

## Bundle B — Keyboard and focus

| # | area | file:line | finding | fix | effort |
|---|---|---|---|---|---|
| 1 | Global focus ring misses role=button divs and `span.x` | styles.css:69; index.html:17-18; app.js:645, 731, 3751, 5808 | `#usageMeter`, `#mcpMeter`, tab/terminal close spans get no ring. | Add `[tabindex]:focus-visible, [role="button"]:focus-visible` to the line-69 selector. | S |
| 2 | Sessions pop-up search has no focus state | styles.css:250 | `outline: none`, no `:focus-within`. | `.sm-search:focus-within { border-color: var(--brand) }` (same as `.sr-box` at 993). | S |
| 5 | Close/remove only on hover | styles.css:1203-1205, 1418-1419, 299, 303 | `visibility: hidden`/`display: none` until `:hover`, no focus path. | Add `:focus-within` / `:focus-visible` twins next to each `:hover` rule. | S |
| 6 | Repo-list remove not keyboard-reachable | github.js:1310 | `role="button"` without `tabindex` or key handler. | `tabindex: '0'` + Enter/Space handler like other `.x` spans. | S |
| 7 | Office close button unnamed | office.js:304-305 | `title` only; read as "×". | `aria-label="Close"`. | S |
| 20 | Lists and 3D office show no focus until a row is selected | styles.css:1018/1022, 1049/1055, 1264/1268, 1293/1297, 361 | `outline: none` on containers. | `:focus-visible { box-shadow: inset 0 0 0 1px var(--list-focus) }`. | S |

## Bundle C — Control consistency (radius, heights, hover, rows)

| # | area | file:line | finding | fix | effort |
|---|---|---|---|---|---|
| 11 | Radius off the 8/6/50%/99 scale | 2px: 753, 1030, 1070 · 3px: 354, 899, 987–1006, 1130 · 4px: 141, 150, 473, 514, 541, 716, 1203, 1322, 1418 · 5px: 163, 274, 305, 527 · 7px: 417, 420, 956 · 10px: 333, 479, 667, 711, 769, 792, 887, 902, 941, 955, 1577 · 12px: 345, 385, 838, 846, 1534 · 14px: 434 · 16px: 313, 594 · 999: 1549 | Radius changes control to control. | Small controls → 6px; cards/popovers/composer → `var(--radius)`; add `--radius-lg: 12px` for sheets/plan page; 999 → 99. | M |
| 12 | `.btn` in four heights | styles.css:48 (32), 56 (26), 223 (34), 1403 (24), 1306 (24) | Same button type, four heights. | `.path-form` → 32; history head + filter → 26 (`.sm`). | S |
| 13 | Hover treatments differ | styles.css:62, 225, 741, 1323, 53 vs 699 | Borders vs background vs brightness 1.08/1.1. | `background: var(--surface-2)` on hover everywhere; one brightness (1.08). | S |
| 14 | Segmented buttons: three sizes, no hover | styles.css:228-231, 1327, 863 | 4/10 · 2/9 · 3/9 padding, 12–12.5px. | One size `3px 10px` 12.5px; add `:not(.on):hover`. | S |
| 15 | Composer bar: mixed heights/shapes | styles.css:688 (26, r6), 691 (24, r6), 740 (24, r99), 673 (24) | 26 vs 24 high, square vs round side by side. | All 26px, radius 6 (keep round Agents pill only if it is a status). | S |
| 16 | Icon buttons: eight sizes, four radii | styles.css:163, 1015, 1046, 1036, 59, 141, 305, 1418, 211 | 16/18/20/22/24/32 with r4/5/6/8. | Two sizes: 24 toolbar, 20 in-row, both radius 6. | M |
| 17 | Three tab indicator styles | styles.css:140, 287, 1258, 1256, 1376, 1410 | GitHub tabs use 2px bold underline; heights 30/32/34. | `.gh-vtab` → 1px underline, no bold; one height 32. | S |
| 18 | Menu/list row padding drifts | styles.css:202, 718, 713, 255, 793, 581 | 7/9 · 7/8 · 6/14 · 7/10 · 5/8 with r6/r8. | `padding: 6px 10px; border-radius: 6px` for all; `.log-row` stays compact. | M |
| 19 | Pills/tags can wrap | styles.css:320, 207, 928, 407, 1525 | No `white-space: nowrap`. | Add `nowrap` to `.pill`, `.tag`, `.badge`. | S |

## Bundle D — Tokens and copy

| # | area | file:line | finding | fix | effort |
|---|---|---|---|---|---|
| 21 | Hardcoded hex in CSS | styles.css:1185, 1149, 1146, 294, 798, 833, 378, 407, 1447, 1525, 735, 739, 1492-1493, 1359, 1267, 1296, 1374, 1268, 1297, 1491, 819 | Raw values repeat tokens. | `var(--surface)`, `--bg`, `--surface-2`, `--brand-ink`, `--info`; add `--warn-ink: #1b1b1b`; drop redundant fallbacks. | S |
| 22 | Hardcoded hex in JS | app.js casTheme (editor), 5583-5585 (`TERM_THEME`) | Token colours copied as strings. | Read once via `getComputedStyle(root).getPropertyValue('--bg')` etc. (accent already wired). | S |
| 23 | Empty states with no next step | app.js:308, 1641, 1609, 3531, 3604, 3615, 3954; styles.css:364; github.js:1844, 972 | Say what is missing, not what to do. | Add one action clause each ("…Start one with +", "Send a message below", "Connect a device, then ↻"). | S |
| 24 | Composer placeholder | app.js:2343 | "Ctrl+L to focus or unfocus Claude" describes a shortcut, not what to type. | "Message Claude… (Ctrl+L)". | S |
| 25 | Small jarring details | app.js:3837 (aria-label replaces visible text), app.js:2062 + styles.css:670 (mic does nothing), emoji beside SVG icons index.html:168, app.js:3844/3873/1182, mixed ✕/× glyphs, inline `style` index.html:132 app.js:6123/6134/6148 | Mismatches that add up. | aria-label only on glyph-only buttons; hide mic; SVG or text instead of emoji; one dismiss glyph (×); `.menu-note` class. | S–M |

## Already fine
- Every static icon-only button in `index.html` has `aria-label`/`title`; JS-built ones too except office close (#7).
- `.ex-tools` and `.known-x` already reveal on `:focus-within`.
- Composer textarea, `.sr-input`, `.ex-input` replace the outline with a border/`:focus-within` style.
