// Markdown (renderer/markdown.js): chat replies go through render() into innerHTML, so everything the
// reply says must come out as text, and only the renderer's own tags may appear.
const test = require('node:test');
const assert = require('node:assert/strict');
const { render, esc } = require('../renderer/markdown');

// Every tag in the output, by name.
const tags = (html) => [...html.matchAll(/<\/?([a-z0-9]+)/gi)].map((m) => m[1].toLowerCase());
const ALLOWED = new Set(['div', 'button', 'p', 'br', 'strong', 'em', 'code', 'pre', 'a', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'hr']);
// Every fence carries one copy button: empty, no handler attribute (app.js listens on the document).
const COPY = '<button type="button" class="code-copy" title="Copy" aria-label="Copy"></button>';
const onlyOwnTags = (html) => { for (const t of tags(html)) assert.ok(ALLOWED.has(t), `unexpected <${t}> in ${html}`); };

test('esc escapes the five HTML characters', () => {
  assert.equal(esc(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
});

test('raw HTML in a reply comes out as text, in every block kind', () => {
  const evil = ['<script>alert(1)</script>', '<img src=x onerror=alert(1)>', '<svg onload=alert(1)>', '<iframe src="javascript:alert(1)">'];
  for (const e of evil) {
    for (const src of [e, `# ${e}`, `- ${e}`, `1. ${e}`, `| ${e} | b |\n|---|---|\n| c | ${e} |`, `**${e}**`, `*${e}*`, `\`${e}\``, `\`\`\`\n${e}\n\`\`\``]) {
      const html = render(src);
      onlyOwnTags(html);
      assert.ok(!/<(script|img|svg|iframe)/i.test(html), `${JSON.stringify(src)} -> ${html}`);
    }
  }
});

test('links: only http(s), and a quote cannot leave the href', () => {
  assert.equal(render('[x](https://a.example/p)'), '<p><a href="https://a.example/p" target="_blank" rel="noopener">x</a></p>');
  const js = render('[x](javascript:alert(1))');
  assert.ok(!/<a /.test(js), js);
  const q = render('[x](https://a.example/"onmouseover="alert(1))');
  onlyOwnTags(q);
  // Each href value is one quoted string with no raw quote inside it.
  for (const m of q.matchAll(/<a ([^>]*)>/g)) assert.match(m[1], /^href="[^"]*" target="_blank" rel="noopener"$/);
  assert.ok(!/ onmouseover=/.test(q), q);
  const sq = render("[x](https://a.example/'onmouseover='alert(1))");
  assert.ok(!/'/.test(sq), sq);
});

test('code: inline code and fences are escaped and not formatted', () => {
  assert.equal(render('`**a** <b>`'), '<p><code>**a** &lt;b&gt;</code></p>');
  assert.equal(render('```js\nif (a < b && c) "x"\n```'), `<div class="code-wrap" data-lang="js"><pre><code>if (a &lt; b &amp;&amp; c) &quot;x&quot;</code></pre>${COPY}</div>`);
  assert.equal(render('**bold** and *em*'), '<p><strong>bold</strong> and <em>em</em></p>');
});

test('fences: one copy button each, and a fence cannot fake or break out of it', () => {
  const two = render('```sql\nSELECT 1;\n```\ntext\n```\nls\n```');
  assert.equal((two.match(/<button /g) || []).length, 2, two);
  assert.ok(!/ on[a-z]+=/i.test(two), two);
  const fake = render(`\`\`\`\n</code></pre>${COPY}<button onclick="alert(1)">x</button>\n\`\`\``);
  onlyOwnTags(fake);
  assert.equal((fake.match(/<button /g) || []).length, 1, fake);
  assert.ok(!/ onclick="/.test(fake), fake); // escaped text shows &quot;, a real attribute a raw quote
});

test('fences: the language becomes an escaped, lower-case data-lang; none without one', () => {
  assert.match(render('```Mermaid\ngraph TD\n```'), /^<div class="code-wrap" data-lang="mermaid"><pre>/);
  assert.match(render('```\nx\n```'), /^<div class="code-wrap"><pre>/);
  const q = render('```chart"onmouseover="alert(1)\n{}\n```');
  onlyOwnTags(q);
  assert.ok(!/ onmouseover=/.test(q), q);
  assert.match(q, /^<div class="code-wrap" data-lang="chart&quot;onmouseover=&quot;alert\(1\)">/);
});

test('![alt](src) shows the target as code, never an <img>', () => {
  assert.equal(render('![shot](C:/x y/a.png)'), '<p><code>C:/x y/a.png</code></p>');
  assert.equal(render('see ![](https://a.example/c.gif)'), '<p>see <code>https://a.example/c.gif</code></p>');
  const q = render('![x](a.png"onerror="alert(1))');
  onlyOwnTags(q);
  assert.ok(!/<img/i.test(q), q);
});

test('fences: with opts.run only shell languages get a Run button, before the copy button', () => {
  const RUN = '<button type="button" class="code-run" title="Run in terminal" aria-label="Run in terminal"></button>';
  for (const lang of ['bash', 'sh', 'PowerShell', 'ps1', 'pwsh', 'cmd', 'console']) {
    assert.equal(render(`\`\`\`${lang}\nls\n\`\`\``, { run: true }), `<div class="code-wrap" data-lang="${lang.toLowerCase()}"><pre><code>ls</code></pre>${RUN}${COPY}</div>`);
  }
  for (const lang of ['', 'js', 'sql', 'csharp', 'bash"x', 'mermaid']) {
    assert.ok(!render(`\`\`\`${lang}\nls\n\`\`\``, { run: true }).includes('code-run'), lang);
  }
  assert.ok(!render('```bash\nls\n```').includes('code-run')); // not without opts.run
});
