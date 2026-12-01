// Chat graphs: a ```chart block in a finished assistant reply, drawn as an SVG chart in the chat (app.js
// upgrades the code block; ```mermaid diagrams are drawn there by mermaid). The block is JSON:
//   { "type": "bar" | "line" | "pie" | "scatter", "title"?, "xLabel"?, "yLabel"?,
//     "labels": [ ... ], "series": [ { "name", "data": [ ... ] } ] }
// bar / line: one number (or null) per label. pie: one series, one value per label. scatter: no labels,
// data is [[x, y], ...]. Pure: text in, an SVG string out, so the same file serves the page (a classic
// <script> that sets window.ChatGraphs) and the tests (require). Every text the reply supplies is escaped;
// the hover tooltip reads data-tip (JSON) and app.js puts it in the page with textContent.
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.ChatGraphs = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ───── Rules ────────────────────────────────────────────────────
  const TYPES = Object.freeze(['bar', 'line', 'pie', 'scatter']);
  const MAX_SERIES = 8; // the categorical palette's slots; a ninth would need a generated hue
  const MAX_SCATTER = 3; // all-pairs colour separation holds for the first three slots only
  const MAX_LABELS = 200;
  const MAX_POINTS = 2000;
  const MAX_SLICES = 8; // a pie folds the smallest slices past this into "Other"
  // Dark categorical palette (dataviz reference instance), validated against the chat surface #1f1f1f:
  // lightness band, chroma floor, adjacent CVD ΔE ≥ 10.1, normal-vision ΔE ≥ 21.1, contrast ≥ 3:1.
  // Fixed order, never cycled: a series keeps its colour by position.
  const SERIES = Object.freeze(['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263']);
  const DEFAULT_THEME = Object.freeze({
    bg: '#1f1f1f', text: '#cccccc', muted: '#9d9d9d', grid: '#303030', axis: '#474747', other: '#6e6e6e',
    font: '"Segoe UI Variable Text","Segoe UI",system-ui,sans-serif', series: SERIES,
  });
  // ─────────────────────────────────────────────────────────

  // ───── Helpers ────────────────────────────────────────────────────
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const str = (v) => (v == null ? '' : String(v));
  const r1 = (n) => Math.round(n * 10) / 10;
  const trim = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
  const textW = (s, px) => s.length * px * 0.56; // rough width of a Segoe UI string at px size

  // Commas, at most `dp` decimals, no trailing zeros.
  function full(v, dp = 4) {
    if (!num(v)) return '—';
    const neg = v < 0;
    const [i, f] = Math.abs(v).toFixed(dp).replace(/\.?0+$/, '').split('.');
    return `${neg ? '-' : ''}${i.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${f ? `.${f}` : ''}`;
  }
  // Axis ticks: in full under 10,000, compact (10K, 2.5M, 1B) from there.
  function compact(v) {
    const a = Math.abs(v);
    for (const [from, d, u] of [[1e9, 1e9, 'B'], [1e6, 1e6, 'M'], [1e4, 1e3, 'K']]) if (a >= from) return `${full(v / d, 1)}${u}`;
    return full(v, 2);
  }

  function niceStep(raw) {
    const p = 10 ** Math.floor(Math.log10(raw));
    const f = raw / p;
    return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
  }
  // Round tick values covering [lo, hi], about `count` of them.
  function ticks(lo, hi, count = 5) {
    if (lo === hi) { if (lo === 0) hi = 1; else if (lo > 0) lo = 0; else hi = 0; }
    const step = niceStep((hi - lo) / (count - 1));
    const a = Math.floor(lo / step) * step;
    const b = Math.ceil(hi / step) * step;
    const dp = Math.max(0, -Math.floor(Math.log10(step)) + 1);
    const out = [];
    for (let t = a; t <= b + step / 2; t += step) out.push(Number(t.toFixed(dp)));
    return out;
  }

  // A bar from baseline y0 to y1: 4px rounded at the data end, square at the baseline.
  function barPath(x, y0, y1, w) {
    const h = Math.abs(y1 - y0);
    const r = Math.min(4, w / 2, h);
    const e = y1; // the data end
    if (y1 < y0) {
      return `M${r1(x)},${r1(y0)}V${r1(e + r)}Q${r1(x)},${r1(e)} ${r1(x + r)},${r1(e)}H${r1(x + w - r)}Q${r1(x + w)},${r1(e)} ${r1(x + w)},${r1(e + r)}V${r1(y0)}Z`;
    }
    return `M${r1(x)},${r1(y0)}V${r1(e - r)}Q${r1(x)},${r1(e)} ${r1(x + r)},${r1(e)}H${r1(x + w - r)}Q${r1(x + w)},${r1(e)} ${r1(x + w)},${r1(e - r)}V${r1(y0)}Z`;
  }

  const tipAttr = (title, rows) => ` data-tip="${esc(JSON.stringify({ t: title, rows }))}"`;
  // ─────────────────────────────────────────────────────────

  // ───── Parse ────────────────────────────────────────────────────
  // { ok: true, spec } with a cleaned spec, or { ok: false, error } saying what is wrong.
  function parseChart(text) {
    let o;
    try { o = JSON.parse(String(text)); } catch (e) { return { ok: false, error: `Chart JSON is not valid: ${e.message}` }; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return { ok: false, error: 'Chart JSON must be an object.' };
    const type = str(o.type).toLowerCase();
    if (!TYPES.includes(type)) return { ok: false, error: `Chart type must be one of ${TYPES.join(', ')}.` };
    if (!Array.isArray(o.series) || !o.series.length) return { ok: false, error: 'Chart needs a "series" list.' };
    const spec = { type, title: trim(str(o.title).trim(), 120), xLabel: trim(str(o.xLabel).trim(), 60), yLabel: trim(str(o.yLabel).trim(), 60) };
    const series = o.series.map((s, i) => ({ name: trim(str(s && s.name).trim() || `Series ${i + 1}`, 60), data: s && s.data }));
    if (type === 'scatter') {
      if (series.length > MAX_SCATTER) return { ok: false, error: `A scatter chart takes at most ${MAX_SCATTER} series.` };
      let n = 0;
      for (const s of series) {
        if (!Array.isArray(s.data)) return { ok: false, error: `Series "${s.name}" needs a "data" list of [x, y] pairs.` };
        s.data = s.data.filter((p) => Array.isArray(p) && num(p[0]) && num(p[1])).map((p) => [p[0], p[1]]);
        n += s.data.length;
      }
      if (!n) return { ok: false, error: 'Scatter data has no [x, y] number pairs.' };
      if (n > MAX_POINTS) return { ok: false, error: `A chart takes at most ${MAX_POINTS} points.` };
      return { ok: true, spec: { ...spec, labels: [], series } };
    }
    if (!Array.isArray(o.labels) || !o.labels.length) return { ok: false, error: 'Chart needs a "labels" list.' };
    if (o.labels.length > MAX_LABELS) return { ok: false, error: `A chart takes at most ${MAX_LABELS} labels.` };
    const labels = o.labels.map((l) => trim(str(l).trim(), 60));
    if (type === 'pie' && series.length !== 1) return { ok: false, error: 'A pie chart takes exactly one series.' };
    if (series.length > MAX_SERIES) return { ok: false, error: `A chart takes at most ${MAX_SERIES} series.` };
    for (const s of series) {
      if (!Array.isArray(s.data) || s.data.length !== labels.length) return { ok: false, error: `Series "${s.name}" needs one value per label (${labels.length}).` };
      s.data = s.data.map((v) => (num(v) ? v : null));
    }
    if (labels.length * series.length > MAX_POINTS) return { ok: false, error: `A chart takes at most ${MAX_POINTS} points.` };
    if (!series.some((s) => s.data.some(num))) return { ok: false, error: 'Chart data has no numbers.' };
    if (type === 'pie') {
      if (series[0].data.some((v) => v != null && v < 0)) return { ok: false, error: 'Pie values cannot be negative.' };
      if (!(series[0].data.reduce((a, v) => a + (v || 0), 0) > 0)) return { ok: false, error: 'Pie values add up to zero.' };
    }
    return { ok: true, spec: { ...spec, labels, series } };
  }
  // ─────────────────────────────────────────────────────────

  // ───── Draw ────────────────────────────────────────────────────
  const W = 640;
  const PLOT_H = 240;

  // Title, then the legend (two or more series, or a pie's slices), wrapped to the width.
  // Returns { svg, h }: the markup and the height used from the top.
  function header(spec, th, items, kind) {
    let y = 4;
    let out = '';
    if (spec.title) { out += `<text x="0" y="${y + 13}" font-size="13" font-weight="600" fill="${th.text}">${esc(spec.title)}</text>`; y += 24; }
    if (items.length) {
      let x = 0;
      let rowY = y;
      for (const it of items) {
        const w = 18 + textW(it.name, 11) + 14;
        if (x > 0 && x + w > W) { x = 0; rowY += 18; }
        const key = kind === 'line'
          ? `<line x1="${x}" y1="${rowY + 7}" x2="${x + 12}" y2="${rowY + 7}" stroke="${it.color}" stroke-width="2" stroke-linecap="round"/>`
          : `<rect x="${x}" y="${rowY + 2}" width="10" height="10" rx="2" fill="${it.color}"/>`;
        out += `${key}<text x="${x + 18}" y="${rowY + 11}" font-size="11" fill="${th.muted}">${esc(it.name)}</text>`;
        x += w;
      }
      y = rowY + 24;
    }
    return { svg: out, h: y };
  }

  function wrap(spec, th, body, h) {
    const label = spec.title || `${spec.type} chart`;
    return `<svg xmlns="http://www.w3.org/2000/svg" class="dt-chart" viewBox="0 0 ${W} ${Math.ceil(h)}" width="${W}" height="${Math.ceil(h)}" role="img" aria-label="${esc(label)}" font-family="${esc(th.font)}">`
      + `<title>${esc(label)}</title><rect class="bg" x="-12" y="-12" width="${W + 24}" height="${Math.ceil(h) + 24}" fill="${th.bg}"/>${body}</svg>`;
  }

  // Bar, line and scatter share the axes: y ticks with hairline grid, x labels or ticks below.
  function axes(spec, th, top, yt, xs) {
    const yMax = yt[yt.length - 1];
    const yMin = yt[0];
    const left = Math.max(...yt.map((t) => textW(compact(t), 11))) + 10;
    const plot = { x: left, y: top + (spec.yLabel ? 26 : 6), w: W - left - 8, h: PLOT_H };
    const Y = (v) => plot.y + plot.h - ((v - yMin) / (yMax - yMin)) * plot.h;
    let out = spec.yLabel ? `<text x="0" y="${top + 10}" font-size="11" fill="${th.muted}">${esc(spec.yLabel)}</text>` : '';
    for (const t of yt) {
      const y = r1(Y(t));
      out += `<line x1="${plot.x}" y1="${y}" x2="${plot.x + plot.w}" y2="${y}" stroke="${t === 0 ? th.axis : th.grid}" stroke-width="1"/>`;
      out += `<text x="${plot.x - 8}" y="${y + 4}" font-size="11" text-anchor="end" fill="${th.muted}" style="font-variant-numeric:tabular-nums">${esc(compact(t))}</text>`;
    }
    let bottom = plot.y + plot.h + 20;
    if (xs) {
      for (const [x, text] of xs(plot)) out += `<text x="${r1(x)}" y="${plot.y + plot.h + 16}" font-size="11" text-anchor="middle" fill="${th.muted}">${esc(text)}</text>`;
    }
    if (spec.xLabel) { out += `<text x="${plot.x + plot.w}" y="${bottom + 14}" font-size="11" text-anchor="end" fill="${th.muted}">${esc(spec.xLabel)}</text>`; bottom += 18; }
    return { out, plot, Y, bottom };
  }

  // Which category labels fit along the x axis: every k-th one, shortened.
  function labelEvery(labels, bandW) {
    const longest = Math.min(16, Math.max(...labels.map((l) => l.length)));
    return Math.max(1, Math.ceil((longest * 6.2 + 10) / bandW));
  }

  function barOrLine(spec, th) {
    const line = spec.type === 'line';
    const items = spec.series.length > 1 ? spec.series.map((s, i) => ({ name: s.name, color: th.series[i] })) : [];
    const head = header(spec, th, items, spec.type);
    const vals = spec.series.flatMap((s) => s.data.filter(num));
    let lo = Math.min(...vals);
    let hi = Math.max(...vals);
    if (!line || lo >= 0) lo = Math.min(lo, 0);
    if (!line) hi = Math.max(hi, 0);
    const yt = ticks(lo, hi);
    const n = spec.labels.length;
    let band = 0;
    const cx = (plot, i) => plot.x + band * (i + 0.5);
    const a = axes(spec, th, head.h, yt, (plot) => {
      band = plot.w / n;
      const every = labelEvery(spec.labels, band);
      const out = [];
      for (let i = 0; i < n; i += every) out.push([cx(plot, i), trim(spec.labels[i], 16)]);
      return out;
    });
    const { plot, Y } = a;
    let marks = '';
    const base = Y(Math.max(yt[0], Math.min(0, yt[yt.length - 1])));
    if (line) {
      spec.series.forEach((s, si) => {
        const c = th.series[si];
        let d = '';
        let pen = false;
        s.data.forEach((v, i) => {
          if (!num(v)) { pen = false; return; }
          d += `${pen ? 'L' : 'M'}${r1(cx(plot, i))},${r1(Y(v))}`;
          pen = true;
        });
        marks += `<path class="mk" d="${d}" fill="none" stroke="${c}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
        // Markers on every point while they have room, else on the last one only.
        const every = n <= 24;
        s.data.forEach((v, i) => {
          if (!num(v)) return;
          if (!every && i !== s.data.length - 1) return;
          marks += `<circle class="mk" cx="${r1(cx(plot, i))}" cy="${r1(Y(v))}" r="4" fill="${c}" stroke="${th.bg}" stroke-width="2"/>`;
        });
      });
    } else {
      const k = spec.series.length;
      const bw = Math.max(2, Math.min(24, (band * 0.72 - (k - 1) * 2) / k));
      const groupW = k * bw + (k - 1) * 2;
      spec.series.forEach((s, si) => {
        s.data.forEach((v, i) => {
          if (!num(v) || v === 0) return;
          const x = cx(plot, i) - groupW / 2 + si * (bw + 2);
          marks += `<path class="mk" d="${barPath(x, base, Y(v), bw)}" fill="${th.series[si]}"/>`;
        });
      });
    }
    // One hover column per label: the whole band is the target, and the tooltip lists every series there.
    let hits = '';
    for (let i = 0; i < n; i++) {
      const rows = spec.series.map((s, si) => [s.name, full(s.data[i]), si]);
      hits += `<rect class="hit" x="${r1(plot.x + band * i)}" y="${plot.y}" width="${r1(band)}" height="${plot.h}" fill="transparent"${tipAttr(spec.labels[i], rows)}${line ? ` data-x="${r1(cx(plot, i))}"` : ''}/>`;
    }
    const cross = line ? `<line class="cross" x1="0" y1="${plot.y}" x2="0" y2="${plot.y + plot.h}" stroke="${th.axis}" stroke-width="1" visibility="hidden"/>` : '';
    return wrap(spec, th, head.svg + a.out + cross + marks + hits, a.bottom + 4);
  }

  function scatter(spec, th) {
    const items = spec.series.length > 1 ? spec.series.map((s, i) => ({ name: s.name, color: th.series[i] })) : [];
    const head = header(spec, th, items, 'scatter');
    const pts = spec.series.flatMap((s) => s.data);
    // 5% of air on each side, so no dot sits on an axis or the plot's edge.
    const padded = (vs) => {
      const lo = Math.min(...vs);
      const hi = Math.max(...vs);
      const pad = (hi - lo) * 0.05 || Math.abs(lo) * 0.05 || 1;
      return ticks(lo - pad, hi + pad);
    };
    const xt = padded(pts.map((p) => p[0]));
    const yt = padded(pts.map((p) => p[1]));
    let X = null;
    const a = axes(spec, th, head.h, yt, (plot) => {
      X = (v) => plot.x + ((v - xt[0]) / (xt[xt.length - 1] - xt[0])) * plot.w;
      return xt.map((t) => [X(t), compact(t)]);
    });
    let marks = '';
    let hits = '';
    spec.series.forEach((s, si) => {
      for (const [x, y] of s.data) {
        const px = r1(X(x));
        const py = r1(a.Y(y));
        marks += `<circle class="mk" cx="${px}" cy="${py}" r="4" fill="${th.series[si]}" stroke="${th.bg}" stroke-width="2"/>`;
        hits += `<circle class="hit" cx="${px}" cy="${py}" r="12" fill="transparent"${tipAttr(s.name, [[spec.xLabel || 'x', full(x), si], [spec.yLabel || 'y', full(y), si]])}/>`;
      }
    });
    return wrap(spec, th, head.svg + a.out + marks + hits, a.bottom + 4);
  }

  function pie(spec, th) {
    let slices = spec.labels.map((name, i) => ({ name, v: spec.series[0].data[i] || 0 })).filter((s) => s.v > 0);
    if (slices.length > MAX_SLICES) {
      const sorted = [...slices].sort((p, q) => q.v - p.v);
      const keep = new Set(sorted.slice(0, MAX_SLICES - 1));
      const rest = slices.filter((s) => !keep.has(s));
      slices = slices.filter((s) => keep.has(s)).concat({ name: 'Other', v: rest.reduce((t, s) => t + s.v, 0), other: true });
    }
    const total = slices.reduce((t, s) => t + s.v, 0);
    const pct = (v) => `${full((v / total) * 100, 1)}%`;
    slices.forEach((s, i) => { s.color = s.other ? th.other : th.series[i]; });
    const head = header(spec, th, slices.map((s) => ({ name: `${s.name} · ${pct(s.v)}`, color: s.color })), 'pie');
    const R = 110;
    const ir = R * 0.6;
    const cx = W / 2;
    const cy = head.h + R + 4;
    let a0 = -Math.PI / 2;
    let marks = '';
    const pt = (r, ang) => `${r1(cx + r * Math.cos(ang))},${r1(cy + r * Math.sin(ang))}`;
    slices.forEach((s, i) => {
      const a1 = a0 + (s.v / total) * Math.PI * 2;
      const big = a1 - a0 > Math.PI ? 1 : 0;
      const tip = tipAttr(s.name, [[spec.series[0].name, `${full(s.v)} (${pct(s.v)})`, s.other ? -1 : i]]);
      const d = slices.length === 1
        ? `M${pt(R, -Math.PI / 2)}A${R},${R} 0 1 1 ${pt(R, Math.PI * 1.5 - 0.0001)}ZM${pt(ir, -Math.PI / 2)}A${ir},${ir} 0 1 0 ${pt(ir, Math.PI * 1.5 - 0.0001)}Z`
        : `M${pt(R, a0)}A${R},${R} 0 ${big} 1 ${pt(R, a1)}L${pt(ir, a1)}A${ir},${ir} 0 ${big} 0 ${pt(ir, a0)}Z`;
      marks += `<path class="mk hit" d="${d}" fill="${s.color}" fill-rule="evenodd" stroke="${th.bg}" stroke-width="2"${tip}/>`;
      a0 = a1;
    });
    marks += `<text x="${cx}" y="${cy + 6}" font-size="18" font-weight="600" text-anchor="middle" fill="${th.text}">${esc(compact(total))}</text>`;
    return wrap(spec, th, head.svg + marks, cy + R + 8);
  }

  // The chart as one SVG string. theme: colours and font from the page (DEFAULT_THEME for anything missing).
  function chartSvg(spec, theme) {
    const th = { ...DEFAULT_THEME, ...(theme || {}) };
    if (!Array.isArray(th.series) || th.series.length < MAX_SERIES) th.series = SERIES;
    if (spec.type === 'pie') return pie(spec, th);
    if (spec.type === 'scatter') return scatter(spec, th);
    return barOrLine(spec, th);
  }
  // ─────────────────────────────────────────────────────────

  return { TYPES, SERIES, DEFAULT_THEME, parseChart, chartSvg, ticks, compact, full };
});
