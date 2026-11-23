// Shared page UI for every renderer script (app.js, github.js): the element helpers, context menus, modal
// sheets and the top banner. A classic <script> that sets window.UI; loaded before the scripts that use it.
// It holds no app state: what a menu or sheet does is passed in by the caller.
//
// Escape: app.js's keydown handler closes the topmost '.overlay' through its _cancel, and every
// '.menu.ctx' through UI.closeCtx, so sheets and menus made here close the same way as before.
(function () {
  'use strict';

  // ───── Elements ────────────────────────────────────────────────────
  const $ = (s, r = document) => r.querySelector(s);
  // el('button', { class, text, html, onclick, …attributes }, ...children). A null / false attribute or
  // child is skipped; a non-Node child becomes text.
  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'html') e.innerHTML = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) e.append(c instanceof Node ? c : document.createTextNode(String(c)));
    return e;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Context menus ────────────────────────────────────────────────────
  // Other open menus the page owns (the title-bar pop-ups); app.js registers its closer here, so a context
  // menu opened from a toolbar closes them first.
  const closers = [];
  const onCloseMenus = (fn) => { closers.push(fn); };
  function closeCtx() { for (const m of document.querySelectorAll('.menu.ctx')) m.remove(); }
  // Closes only the menus opened over another menu (opts.child); returns how many it closed.
  function closeChildCtx() {
    const kids = document.querySelectorAll('.menu.ctx.ctx-child');
    for (const m of kids) m.remove();
    return kids.length;
  }

  // Keeps a floating box inside the window.
  function clamp(m) {
    const r = m.getBoundingClientRect();
    if (r.right > window.innerWidth) m.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`;
    if (r.bottom > window.innerHeight) m.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`;
  }

  // A context menu at the pointer (e.clientX / e.clientY). items: '-' for a rule, { section } for a
  // heading, { label, run, key, danger, disabled } for an entry; null / false entries are skipped.
  // opts.cls adds classes; opts.keepMenus leaves the page's other menus open (a menu opened inside one).
  // opts.child opens it over an open context menu (a pop-up's ⋯) and leaves that one open: Escape and a
  // click elsewhere in the pop-up close only this menu, a pick or a click outside both closes both.
  function menu(e, items, opts = {}) {
    if (opts.child) closeChildCtx(); else closeCtx();
    if (!opts.keepMenus && !opts.child) for (const fn of closers) fn();
    const m = el('div', { class: `menu ctx${opts.child ? ' ctx-child' : ''}${opts.cls ? ` ${opts.cls}` : ''}`, role: 'menu', style: `left:${e.clientX}px;top:${e.clientY}px` },
      ...items.filter(Boolean).map((it) => (it === '-' ? el('hr')
        : it.section ? el('div', { class: 'menu-section', text: it.section })
          : el('button', { class: `menu-item${it.danger ? ' danger' : ''}`, role: 'menuitem', disabled: !!it.disabled, onclick: () => { closeCtx(); it.run(); } },
            el('span', { class: 'lbl', text: it.label }), it.key ? el('span', { class: 'key', text: it.key }) : null))));
    document.body.append(m);
    clamp(m);
    const f = m.querySelector('.menu-item:not([disabled])');
    if (f) f.focus();
    return m;
  }
  // ─────────────────────────────────────────────────────────

  // ───── Sheets ────────────────────────────────────────────────────
  // A modal sheet over the page: a title, a body and a row of buttons. build(finish) returns
  // { body: [nodes], buttons: [nodes], focus?, onOpen?(overlay, box) }; finish(v) closes it and resolves v.
  // focus: the node to focus, or a function (box) -> node | null; by default the primary button, else the
  // first one. onOpen runs once the sheet is on the page and focused. Escape and a click outside resolve
  // opts.cancel (null unless given).
  function sheet({ title, cls = '', cancel = null, build }) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (done) return; done = true; ov.remove(); resolve(v); };
      const parts = build(finish);
      const box = el('div', { class: `sheet confirm${cls ? ` ${cls}` : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        el('header', {}, el('b', { text: title })), ...(parts.body || []),
        el('div', { class: 'row' }, ...(parts.buttons || [])));
      const ov = el('div', { class: 'overlay confirm', onclick: (e) => { if (e.target === ov) finish(cancel); } }, box);
      ov._cancel = () => finish(cancel);
      document.body.append(ov);
      const first = typeof parts.focus === 'function' ? parts.focus(box) : parts.focus || box.querySelector('.btn.primary') || box.querySelector('.btn');
      if (first) first.focus();
      if (parts.onOpen) parts.onOpen(ov, box);
    });
  }

  // A question with buttons; resolves with the chosen button's value, null on Escape or a click outside.
  // buttons: [{ label, value, cls }].
  function confirm({ title, text, buttons }) {
    return sheet({
      title,
      build: (finish) => ({
        body: [el('p', { text })],
        buttons: buttons.map((b) => el('button', { class: `btn${b.cls ? ` ${b.cls}` : ''}`, onclick: () => finish(b.value == null ? null : b.value) }, b.label)),
      }),
    });
  }

  // A one-line text question; resolves with the trimmed text, or null on Cancel / Escape. check(v) returns
  // an error to show instead of closing, or null.
  function ask({ title, text, value = '', placeholder = '', ok = 'OK', check, cls = '' }) {
    const input = el('input', { type: 'text', class: 'gh-ask', value, placeholder, spellcheck: 'false', 'aria-label': title });
    const err = el('div', { class: 'form-error' });
    return sheet({
      title, cls, build: (finish) => {
        const go = el('button', { class: 'btn primary', onclick: () => { const v = input.value.trim(); const bad = !v ? 'Enter a value.' : check ? check(v) : null; if (bad) { err.textContent = bad; return; } finish(v); } }, ok);
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); go.click(); } });
        return { body: [text ? el('p', { text }) : null, input, err], buttons: [go, el('button', { class: 'btn', onclick: () => finish(null) }, 'Cancel')], focus: input, onOpen: () => input.select() };
      },
    });
  }

  // A form with Save / Cancel: resolves true once onSave() returns true, false on Cancel / Escape. onSave
  // returning a string (or throwing) shows it under the form and keeps the sheet open. Enter in a text
  // field presses Save.
  function form(title, cls, body, okLabel, onSave) {
    const err = el('div', { class: 'form-error' });
    return sheet({
      title, cls, cancel: false, build: (finish) => {
        const ok = el('button', {
          class: 'btn primary', onclick: async () => {
            if (ok.disabled) return;
            err.textContent = '';
            ok.disabled = true;
            let r;
            try { r = await onSave(); } catch (e) { r = e.message; }
            ok.disabled = false;
            if (r === true) finish(true); else if (r) err.textContent = r;
          },
        }, okLabel);
        return {
          body: [...body, err],
          buttons: [ok, el('button', { class: 'btn', onclick: () => finish(false) }, 'Cancel')],
          focus: (box) => box.querySelector('input:not([disabled]), textarea, select'),
          onOpen: (ov, box) => {
            ov._ok = ok;
            ov._err = err;
            box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type === 'text') { e.preventDefault(); ok.click(); } });
          },
        };
      },
    });
  }
  // ─────────────────────────────────────────────────────────

  // ───── Banner ────────────────────────────────────────────────────
  // The one-line notice under the title bar (#banner), with a × and a severity colour. Each source owns a
  // key (lib/banner-model.js): text sets that key's message, empty text clears only that key, so a clean
  // Replace All cannot wipe an unread config error. opts: { key = 'misc', severity = 'warn' | 'error' |
  // 'info', clearAfter (ms): clears it again later, unless that key shows another text by then }.
  const bannerModel = window.BannerModel ? window.BannerModel.create() : null;
  function paintBanner() {
    const b = $('#banner');
    if (!b || !bannerModel) return;
    const e = bannerModel.top();
    b.hidden = !e;
    if (!e) { b.replaceChildren(); return; }
    b.className = `banner ${e.severity}`;
    b.setAttribute('role', e.severity === 'error' ? 'alert' : 'status');
    b.replaceChildren(
      el('span', { class: 'banner-text', text: e.text }),
      el('button', {
        class: 'banner-x', title: 'Dismiss', 'aria-label': 'Dismiss',
        onclick: () => { bannerModel.clear(e.key); paintBanner(); },
      }, '×'));
  }
  function banner(text, opts = {}) {
    if (!bannerModel) return;
    const key = opts.key || 'misc';
    bannerModel.set(key, text, opts.severity);
    paintBanner();
    if (text && opts.clearAfter) setTimeout(() => { bannerModel.clearIf(key, text); paintBanner(); }, opts.clearAfter);
  }
  banner.clear = (key) => { if (bannerModel) { bannerModel.clear(key); paintBanner(); } };
  banner.get = (key) => (bannerModel ? bannerModel.get(key) : null);
  // ─────────────────────────────────────────────────────────

  // ───── Skeleton ────────────────────────────────────────────────────
  // A placeholder shaped like the rows that will replace it, shown where a list or pane waits for data.
  // skeleton(kind, n): kind is commits | diff | menu | repos | prs | activity | mcp; n rows.
  // Bar widths follow a fixed pattern by row index, so a redraw draws the same picture.
  // Screen readers hear "Loading" once; the bars themselves are hidden from them.
  const SKEL_W = [72, 54, 86, 63, 45, 78, 58, 68];
  const SKEL_MS = 1600; // one shimmer sweep; keep equal to .sk-bar's animation duration in styles.css
  const SKEL_ROWS = { commits: 8, diff: 14, menu: 6, repos: 6, prs: 4, activity: 6, mcp: 2 };
  function skeleton(kind, n) {
    const bar = (w, cls) => el('i', { class: cls ? `sk-bar ${cls}` : 'sk-bar', style: `width:${w}%` });
    const w = (i, k = 0) => SKEL_W[(i + k) % SKEL_W.length];
    const row = (i) => {
      switch (kind) {
        case 'commits': return el('div', { class: 'sk-row' }, el('i', { class: 'sk-bar sk-av' }),
          el('div', { class: 'sk-col' }, bar(w(i)), bar(w(i, 3) / 2, 'sk-sm')));
        case 'diff': return el('div', { class: 'sk-row' }, bar(i % 5 === 4 ? 0 : w(i, 2) * 0.9));
        case 'repos': return el('div', { class: 'sk-row' }, el('i', { class: 'sk-bar sk-sq' }), bar(w(i) * 0.7));
        case 'menu': return el('div', { class: 'sk-row' }, bar(w(i) * 0.8));
        default: return el('div', { class: 'sk-row' }, // prs, activity, mcp: a title line over a detail line
          el('div', { class: 'sk-col' }, bar(w(i) * 0.75), bar(w(i, 4), 'sk-sm')));
      }
    };
    const rows = [];
    for (let i = 0; i < (n || SKEL_ROWS[kind] || 4); i++) rows.push(row(i));
    // A negative delay starts the shimmer where a skeleton made earlier is now, so one rebuilt on a poll
    // carries on instead of jumping back to the start.
    const phase = `--sk-d:-${Math.round(performance.now() % SKEL_MS)}ms`;
    return el('div', { class: `skel skel-${kind}`, role: 'status', 'aria-busy': 'true', style: phase },
      el('span', { class: 'sr-only', text: 'Loading' }),
      el('div', { class: 'sk-rows', 'aria-hidden': 'true' }, ...rows));
  }
  // ─────────────────────────────────────────────────────────

  window.UI = { $, el, closeCtx, closeChildCtx, onCloseMenus, clamp, menu, sheet, confirm, ask, form, banner, skeleton };
})();
