// Markdown (renderer/markdown.js): chat replies go through render() into innerHTML, so everything the
// reply says must come out as text, and only the renderer's own tags may appear.
const test = require('node:test');
const assert = require('node:assert/strict');
const { render, esc } = require('../renderer/markdown');

// Every tag in the output, by name.
const tags = (html) => [...html.matchAll(/<\/?([a-z0-9]+)/gi)].map((m) => m[1].toLowerCase());
const ALLOWED = new Set(['p', 'br', 'strong', 'em', 'code', 'pre', 'a', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'hr']);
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
  assert.equal(render('```js\nif (a < b && c) "x"\n```'), '<pre><code>if (a &lt; b &amp;&amp; c) &quot;x&quot;</code></pre>');
  assert.equal(render('**bold** and *em*'), '<p><strong>bold</strong> and <em>em</em></p>');
});
