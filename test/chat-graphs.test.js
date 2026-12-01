// Chat graphs (renderer/lib/chat-graphs.js): a ```chart block's JSON is checked, then drawn as one SVG
// string that goes into the page with innerHTML, so every text from the reply must come out escaped.
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../renderer/lib/chat-graphs');

const draw = (o) => {
  const r = G.parseChart(JSON.stringify(o));
  assert.ok(r.ok, r.error);
  return G.chartSvg(r.spec);
};
const count = (svg, re) => (svg.match(re) || []).length;
const marks = (svg) => count(svg, /class="mk[" ]/g);
const hits = (svg) => count(svg, /class="(mk )?hit"/g);

test('parseChart: bad JSON and bad shapes fail with a reason, never throw', () => {
  for (const [src, re] of [
    ['{nope', /not valid/],
    ['[1,2]', /object/],
    ['{"type":"radar","labels":["a"],"series":[{"data":[1]}]}', /type must be/],
    ['{"type":"bar","labels":["a"]}', /series/],
    ['{"type":"bar","series":[{"data":[1]}]}', /labels/],
    ['{"type":"bar","labels":["a","b"],"series":[{"name":"S","data":[1]}]}', /one value per label/],
    ['{"type":"pie","labels":["a"],"series":[{"data":[1]},{"data":[2]}]}', /exactly one series/],
    ['{"type":"pie","labels":["a","b"],"series":[{"data":[-1,2]}]}', /negative/],
    ['{"type":"pie","labels":["a"],"series":[{"data":[0]}]}', /add up to zero/],
    ['{"type":"bar","labels":["a"],"series":[{"data":["x"]}]}', /no numbers/],
    ['{"type":"scatter","series":[{"data":[[1,2]]},{"data":[[1,2]]},{"data":[[1,2]]},{"data":[[1,2]]}]}', /at most 3/],
    ['{"type":"scatter","series":[{"data":[["a",2]]}]}', /no \[x, y\]/],
  ]) {
    const r = G.parseChart(src);
    assert.equal(r.ok, false, src);
    assert.match(r.error, re, src);
  }
  const nine = { type: 'bar', labels: ['a'], series: Array.from({ length: 9 }, () => ({ data: [1] })) };
  assert.match(G.parseChart(JSON.stringify(nine)).error, /at most 8 series/);
});

test('parseChart: cleans the spec (type case, default names, non-numbers become gaps)', () => {
  const r = G.parseChart('{"type":"LINE","labels":["a","b"],"series":[{"data":[1,"x"]}]}');
  assert.ok(r.ok);
  assert.equal(r.spec.type, 'line');
  assert.equal(r.spec.series[0].name, 'Series 1');
  assert.deepEqual(r.spec.series[0].data, [1, null]);
});

test('bar: one mark per non-zero value, one hover column per label, legend for two series', () => {
  const one = draw({ type: 'bar', title: 'Cost', labels: ['Mon', 'Tue', 'Wed'], series: [{ name: 'USD', data: [3, 0, 5] }] });
  assert.match(one, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  assert.equal(marks(one), 2);
  assert.equal(hits(one), 3);
  assert.ok(!one.includes('>USD</text>'), 'a single series needs no legend');
  const two = draw({ type: 'bar', labels: ['a', 'b'], series: [{ name: 'In', data: [1, 2] }, { name: 'Out', data: [-1, 4] }] });
  assert.equal(marks(two), 4);
  assert.ok(two.includes('>In</text>') && two.includes('>Out</text>'));
  assert.ok(two.includes(G.SERIES[0]) && two.includes(G.SERIES[1]));
});

test('line: a path per series, markers, and a crosshair; a null breaks the line', () => {
  const svg = draw({ type: 'line', labels: ['1', '2', '3', '4'], series: [{ name: 'A', data: [1, null, 3, 4] }, { name: 'B', data: [2, 2, 2, 2] }] });
  assert.equal(count(svg, /<path class="mk"/g), 2);
  assert.equal(count(svg, /<circle class="mk"/g), 7);
  assert.equal(count(svg, /class="cross"/g), 1);
  const a = /<path class="mk" d="([^"]+)"/.exec(svg)[1];
  assert.equal(count(a, /M/g), 2, a);
});

test('pie: a slice per positive value, folds past eight into Other, shows percentages', () => {
  const svg = draw({ type: 'pie', labels: ['a', 'b', 'c'], series: [{ name: 'Share', data: [1, 1, 2] }] });
  assert.equal(marks(svg), 3);
  assert.ok(svg.includes('c · 50%'), svg);
  const many = draw({ type: 'pie', labels: 'abcdefghij'.split(''), series: [{ data: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1] }] });
  assert.equal(marks(many), 8);
  assert.ok(many.includes('Other · '), many);
  const solo = draw({ type: 'pie', labels: ['only'], series: [{ data: [5] }] });
  assert.equal(marks(solo), 1);
});

test('scatter: a dot and a 24px hit target per point', () => {
  const svg = draw({ type: 'scatter', xLabel: 'Size', yLabel: 'Time', series: [{ name: 'Runs', data: [[1, 2], [3, 4], [5, 1]] }] });
  assert.equal(count(svg, /<circle class="mk"/g), 3);
  assert.equal(count(svg, /<circle class="hit"[^>]*r="12"/g), 3);
  assert.ok(svg.includes('>Size</text>') && svg.includes('>Time</text>'));
});

test('every reply text is escaped: titles, labels, names, and the tooltip JSON', () => {
  const evil = '<script>alert(1)</script>"\'&';
  for (const type of ['bar', 'line', 'pie']) {
    const svg = draw({ type, title: evil, xLabel: evil, yLabel: evil, labels: [evil, 'b'], series: [{ name: evil, data: [1, 2] }, ...(type === 'pie' ? [] : [{ name: 'x', data: [1, 1] }])] });
    assert.ok(!/<script/i.test(svg), svg);
    assert.ok(!/<[a-z]+[^>]* on[a-z]+=/i.test(svg), svg);
    const tip = /data-tip="([^"]*)"/.exec(svg)[1];
    const json = JSON.parse(tip.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'));
    assert.ok(json.rows.length >= 1);
  }
  const tags = new Set([...draw({ type: 'bar', title: evil, labels: [evil], series: [{ name: evil, data: [1] }] }).matchAll(/<\/?([a-z]+)/gi)].map((m) => m[1]));
  for (const t of tags) assert.ok(['svg', 'title', 'rect', 'text', 'line', 'path', 'circle'].includes(t), t);
});

test('ticks are round and cover the data; numbers format compact and in full', () => {
  assert.deepEqual(G.ticks(0, 97), [0, 25, 50, 75, 100]);
  assert.deepEqual(G.ticks(5, 5), [0, 2, 4, 6]); // a flat series still gets a range from zero
  const t = G.ticks(-3.2, 0.4);
  assert.ok(t[0] <= -3.2 && t[t.length - 1] >= 0.4, String(t));
  assert.equal(G.compact(1234), '1,234');
  assert.equal(G.compact(25000), '25K');
  assert.equal(G.compact(2500000), '2.5M');
  assert.equal(G.full(1234567.5), '1,234,567.5');
  assert.equal(G.full(-0.12345), '-0.1235');
});
