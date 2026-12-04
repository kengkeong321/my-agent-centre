// Small, safe markdown renderer for chat replies: everything is escaped first, then a limited
// set of constructs (fences, inline code, bold/italic, headings, lists, tables, links) is added.
// ![alt](src) never becomes <img>: it shows src as code.
// Its output goes into innerHTML. A classic <script> that sets window.Markdown, and a module for the tests.
(function (root, factory) {
  if (typeof module === 'object' && module && module.exports) module.exports = factory();
  else root.Markdown = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function inline(s) {
    const codes = [];
    s = s.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return `\u0000${codes.length - 1}\u0000`; });
    s = esc(s)
      // ![alt](src): the path or link shows as code; the chat draws the media itself (lib/chat-media.js).
      .replace(/!\[[^\]]*\]\(([^)]+)\)/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[+i])}</code>`);
  }

  function table(lines) {
    const rows = lines.map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
    const head = rows[0];
    const body = rows.slice(rows[1] && rows[1].every((c) => /^:?-{2,}:?$/.test(c)) ? 2 : 1);
    return `<table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${
      body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  }

  // Bullets nest by indentation: a deeper item opens a list inside the previous item.
  function list(items) {
    const stack = [];
    let html = '';
    for (const it of items) {
      while (stack.length && it.indent < stack[stack.length - 1].indent) html += `</li></${stack.pop().tag}>`;
      const top = stack[stack.length - 1];
      if (!top || it.indent > top.indent) {
        const tag = it.ordered ? 'ol' : 'ul';
        stack.push({ indent: it.indent, tag });
        html += `<${tag}><li>`;
      } else {
        html += '</li><li>';
      }
      html += inline(it.text);
    }
    while (stack.length) html += `</li></${stack.pop().tag}>`;
    return html;
  }

  // The shell fence languages (the same list as TermCommand.shellFor in lib/term-command.js).
  const SHELL_FENCE = /^(?:bash|sh|shell|zsh|console|powershell|ps1|pwsh|ps|cmd|bat|batch)$/i;

  function render(src, opts) {
    const lines = String(src).replace(/\r\n/g, '\n').split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^\s*```(\S*)/.exec(line);
      if (fence) {
        const buf = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
        i++;
        // The copy button sits outside <pre> so it stays in the corner while a long line scrolls.
        // Its icon is CSS only; app.js handles the click. data-lang is the fence's language, which app.js
        // reads to draw a finished ```chart or ```mermaid block as a graph (lib/chat-graphs.js).
        // With opts.run (finished chat replies), a shell fence (```bash, ```powershell, ```cmd …) also gets
        // a ▶ Run button; app.js runs the block in the bottom Terminal.
        const lang = fence[1] ? ` data-lang="${esc(fence[1].toLowerCase())}"` : '';
        const run = opts && opts.run && SHELL_FENCE.test(fence[1]) ? '<button type="button" class="code-run" title="Run in terminal" aria-label="Run in terminal"></button>' : '';
        out.push(`<div class="code-wrap"${lang}><pre><code>${esc(buf.join('\n'))}</code></pre>${run}<button type="button" class="code-copy" title="Copy" aria-label="Copy"></button></div>`);
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) buf.push(lines[i++]);
        out.push(table(buf));
        continue;
      }
      const h = /^(#{1,4})\s+(.*)$/.exec(line);
      if (h) { out.push(`<h${h[1].length + 2}>${inline(h[2])}</h${h[1].length + 2}>`); i++; continue; }
      if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) {
          const m = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(lines[i++]);
          buf.push({ indent: m[1].length, ordered: /\d/.test(m[2]), text: m[3] });
        }
        out.push(list(buf));
        continue;
      }
      if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { out.push('<hr>'); i++; continue; }
      if (!line.trim()) { i++; continue; }
      const buf = [];
      while (i < lines.length && lines[i].trim() && !/^\s*(```|\||#{1,4}\s|[-*]\s|\d+\.\s)/.test(lines[i])) buf.push(lines[i++]);
      if (!buf.length) buf.push(lines[i++]);
      out.push(`<p>${buf.map(inline).join('<br>')}</p>`);
    }
    return out.join('');
  }

  return { render, esc };
});
