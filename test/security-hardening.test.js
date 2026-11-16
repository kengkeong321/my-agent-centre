// Security hardening on the page side: the colorize guard.
const test = require('node:test');
const assert = require('node:assert/strict');
const GitRules = require('../renderer/lib/git-rules');

// ───── Colorize guard ────────────────────────────────────────────────────
test('isColorLine takes spans and escaped text, and nothing else', () => {
  for (const ok of ['', 'plain', '<span class="mtk1">a &lt;b&gt;</span>', '<span><span class="mtk5" style="color:#fff">x</span></span>']) {
    assert.equal(GitRules.isColorLine(ok), true, ok);
  }
  for (const bad of ['<img src=x onerror=alert(1)>', '<span onclick="x()">a</span>', '<span class="a">a</span><script>x</script>', 'a > b', '<svg/onload=x>']) {
    assert.equal(GitRules.isColorLine(bad), false, bad);
  }
});
// ─────────────────────────────────────────────────────────
