// Classify (main/classify.js): config.stateRules turn a tool call into a state. A rule whose regex does
// not compile must be reported and never match, and the other rules keep working.
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeClassifier, compileRules } = require('../main/classify');

test('a bad regex is reported, never matches and never throws; the good rules still classify', () => {
  const warn = console.warn;
  const warned = [];
  console.warn = (m) => warned.push(m);
  try {
    const classify = makeClassifier({
      fallbackState: 'running',
      stateRules: [
        { match: { tool: ['Bash'], inputField: 'command', regex: '(unclosed' }, state: 'testing' },
        { match: { tool: ['Bash'], inputField: 'command', regex: '^\\s*git\\s' }, state: 'git' },
        { match: { tool: ['Read'] }, state: 'reading' },
      ],
    });
    assert.deepEqual(classify.badRules.map((b) => [b.index, b.state, b.regex]), [[0, 'testing', '(unclosed']]);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /stateRules\[0\] \(testing\): bad regex/);
    // The broken rule matches nothing, not even its own text.
    assert.equal(classify('Bash', { command: '(unclosed' }).state, 'running');
    assert.equal(classify('Bash', { command: 'git status' }).state, 'git');
    assert.equal(classify('Read', { file_path: 'C:/a/b/c.txt' }).state, 'reading');
    assert.equal(classify('Bash', {}).state, 'running');
  } finally { console.warn = warn; }
});

test('good rules report nothing; flags default to case-insensitive', () => {
  const bad = [];
  const rules = compileRules([{ match: { regex: '^GIT' }, state: 'git' }, { match: { tool: 'Read' }, state: 'reading' }], bad);
  assert.deepEqual(bad, []);
  assert.ok(rules[0].re.test('git push'));
  assert.equal(rules[1].re, null);
  assert.equal(makeClassifier({ stateRules: [] }).badRules.length, 0);
});

test('the shipped config.json rules all compile', () => {
  const cfg = require('../config.json');
  const warn = console.warn;
  console.warn = () => {};
  try { assert.deepEqual(makeClassifier(cfg).badRules, []); } finally { console.warn = warn; }
});
