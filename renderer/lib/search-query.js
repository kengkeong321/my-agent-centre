// Search query logic for the Search side view (Ctrl+Shift+F): the regular expression a query builds,
// the include / exclude glob filters, finding matches in a file's text and replacing them. Pure logic,
// so the same file serves the page (a classic <script> that sets window.SearchQuery) and the tests
// (require, module.exports). The Rust side ports the same logic (cdt-logic search_query.rs).
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.SearchQuery = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const PREVIEW_BEFORE = 40; // characters of the line kept before a match in a result row
  const PREVIEW_MAX = 250; // characters of the line shown at most

  const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  // The query as a RegExp. o: { query, regex, matchCase, wholeWord }. A regex that does not compile, or
  // one that matches the empty string (it would match everywhere), answers { ok: false, error }.
  function buildRegex(o = {}) {
    const q = String(o.query == null ? '' : o.query);
    if (!q) return { ok: false, empty: true, error: '' };
    let src = o.regex ? q : escapeRe(q);
    // \b only works next to word characters: a whole-word search for "-x" checks the edges by hand.
    if (o.wholeWord) src = `(?<![\\p{L}\\p{N}_])(?:${src})(?![\\p{L}\\p{N}_])`;
    const flags = `g${o.matchCase ? '' : 'i'}${o.regex ? 'm' : ''}u`;
    let re;
    try { re = new RegExp(src, flags); } catch (e) {
      // The u flag is stricter than plain JS regex: fall back for patterns written without it in mind.
      try { re = new RegExp(src.replace(/\\p\{L\}\\p\{N\}/g, '\\w'), flags.replace('u', '')); } catch { return { ok: false, error: `Invalid regular expression: ${e.message.replace(/^Invalid regular expression: \/.*\/[a-z]*: /, '')}` }; }
    }
    re.lastIndex = 0;
    if (re.test('')) return { ok: false, error: 'This expression matches empty text, so it would match everywhere.' };
    re.lastIndex = 0;
    return { ok: true, re };
  }

  // ───── Globs ────────────────────────────────────────────────────
  // One glob as a RegExp source over a posix relative path. ** spans folders, * and ? stay inside one,
  // {a,b} picks one. A glob with no slash matches a name at any depth (VS Code's "*.js" means every
  // .js file); a glob naming a folder ("src", "src/") also matches everything inside it.
  function globSource(g) {
    let s = String(g).trim().replace(/\\/g, '/');
    if (!s) return null;
    const anyDepth = !s.includes('/') || /^\*\*\//.test(s);
    s = s.replace(/^\.\//, '').replace(/^\/+/, '').replace(/^(\*\*\/)+/, '');
    const dirOnly = s.endsWith('/');
    s = s.replace(/\/+$/, '');
    let out = '';
    let brace = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '*') {
        if (s[i + 1] === '*') {
          i++;
          if (s[i + 1] === '/') { i++; out += '(?:[^/]*/)*'; } else out += '.*';
        } else out += '[^/]*';
      } else if (c === '?') out += '[^/]';
      else if (c === '{') { brace++; out += '(?:'; }
      else if (c === '}' && brace) { brace--; out += ')'; }
      else if (c === ',' && brace) out += '|';
      else out += escapeRe(c);
    }
    if (brace) return null;
    return `${anyDepth ? '(?:^|/)' : '^'}${out}${dirOnly ? '/' : '(?:/|$)'}`;
  }

  // Splits the "files to include / exclude" box: commas separate globs, except inside {a,b}.
  function splitGlobs(list) {
    const out = [];
    let cur = '';
    let depth = 0;
    for (const c of String(list || '')) {
      if (c === '{') depth++;
      if (c === '}' && depth) depth--;
      if (c === ',' && !depth) { out.push(cur); cur = ''; } else cur += c;
    }
    out.push(cur);
    return out.map((s) => s.trim()).filter(Boolean);
  }

  // A test for relative posix paths: true when any glob in the list matches. An empty list answers
  // null, which callers read as "no filter". caseless: Windows paths compare without case.
  function globMatcher(list, caseless) {
    const srcs = splitGlobs(list).map(globSource).filter(Boolean);
    if (!srcs.length) return null;
    const re = new RegExp(srcs.join('|'), caseless ? 'i' : '');
    return (rel) => re.test(String(rel).replace(/\\/g, '/'));
  }
  // ─────────────────────────────────────────────────────────

  // ───── Matching ────────────────────────────────────────────────────
  // Line starts of text, for turning a match offset into line / column.
  function lineStarts(text) {
    const s = [0];
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) s.push(i + 1);
    return s;
  }
  function lineOf(starts, off) {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= off) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  // Every match of re in text, up to max: { line, col (1-based, as Monaco counts), len, offset, text
  // (the matched text), preview (the line around it), pcol (the match's index in preview), clipped (the
  // preview starts mid-line), groups / named (a regex's captures) }. A match
  // spanning lines is shown on its first line. more: true when max cut the list short.
  function findInText(text, re, max = 1000) {
    const out = [];
    const t = String(text);
    const starts = lineStarts(t);
    re.lastIndex = 0;
    let m;
    let more = false;
    while ((m = re.exec(t))) {
      if (m[0] === '') { re.lastIndex++; continue; }
      if (out.length >= max) { more = true; break; }
      const li = lineOf(starts, m.index);
      const ls = starts[li];
      let le = li + 1 < starts.length ? starts[li + 1] - 1 : t.length;
      if (le > ls && t[le - 1] === '\r') le--;
      const col = m.index - ls;
      const from = Math.max(0, col - PREVIEW_BEFORE);
      let preview = t.slice(ls + from, Math.min(le, ls + from + PREVIEW_MAX));
      let pcol = col - from;
      // Leading indentation says nothing in a result row.
      const lead = from === 0 ? (/^\s*/.exec(preview) || [''])[0].length : 0;
      const cut = Math.min(lead, pcol);
      preview = preview.slice(cut);
      pcol -= cut;
      const row = { line: li + 1, col: col + 1, len: m[0].length, offset: m.index, text: m[0], preview, pcol, clipped: from > 0 };
      // The captures, so the page can preview a regex replacement ($1) without the file's text.
      if (m.length > 1) { row.groups = m.slice(1); if (m.groups) row.named = { ...m.groups }; }
      out.push(row);
    }
    re.lastIndex = 0;
    return { matches: out, more };
  }

  // What one match becomes. A plain search inserts the replacement literally (a "$" stays a "$"). A
  // regex search expands $$, $&, $1…$99 and $<name> as String.replace does, from the match's own
  // captures: re-running the expression on the matched text alone would lose its lookarounds.
  // m: { text, groups (array of captures), named (object or undefined) }.
  function replacementFor(m, replacement, regex) {
    const r = String(replacement == null ? '' : replacement);
    if (!regex) return r;
    const groups = m.groups || [];
    return r.replace(/\$(\$|&|<([^>]*)>|(\d{1,2}))/g, (all, what, name, num) => {
      if (what === '$') return '$';
      if (what === '&') return m.text;
      if (name !== undefined) return m.named && name in m.named ? (m.named[name] == null ? '' : m.named[name]) : all;
      // $12 is group 12 when there are that many, else group 1 followed by "2".
      let n = Number(num);
      let rest = '';
      if (n > groups.length && num.length === 2) { n = Number(num[0]); rest = num[1]; }
      if (n < 1 || n > groups.length) return all;
      return (groups[n - 1] == null ? '' : groups[n - 1]) + rest;
    });
  }
  const capture = (m) => ({ text: m[0], groups: m.slice(1), named: m.groups });

  // Replaces every match in text, or only those at the given offsets (a single result row, a file with
  // dismissed rows). Answers { text, count }.
  function replaceText(text, re, replacement, o = {}) {
    const t = String(text);
    const only = Array.isArray(o.offsets) ? new Set(o.offsets) : null;
    let count = 0;
    let out = '';
    let last = 0;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(t))) {
      if (m[0] === '') { re.lastIndex++; continue; }
      if (only && !only.has(m.index)) continue;
      out += t.slice(last, m.index) + replacementFor(capture(m), replacement, o.regex);
      last = m.index + m[0].length;
      count++;
    }
    re.lastIndex = 0;
    return { text: out + t.slice(last), count };
  }
  // ─────────────────────────────────────────────────────────

  return { buildRegex, globMatcher, splitGlobs, findInText, replaceText, replacementFor, escapeRe };
});
