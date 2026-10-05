// GitHub profile pictures for the GitHub tab: email → URL, and the fetcher's cache.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Avatars, avatarUrl, loginOf } = require('../main/avatars');

test('emails map to picture URLs', () => {
  assert.equal(avatarUrl('149408063+kengkeong321@users.noreply.github.com'), 'https://avatars.githubusercontent.com/u/149408063?s=64&v=4');
  assert.equal(avatarUrl('Octocat@users.noreply.github.com', 40), 'https://github.com/octocat.png?size=40');
  assert.equal(avatarUrl('Ann.Lee@Example.com'), 'https://avatars.githubusercontent.com/u/e?email=ann.lee%40example.com&s=64');
  assert.equal(avatarUrl(''), null);
  assert.equal(avatarUrl('not-an-email'), null);
  assert.equal(loginOf('149408063+kengkeong321@users.noreply.github.com'), 'kengkeong321');
  assert.equal(loginOf('a@example.com'), null);
});

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c40000000049454e44ae426082', 'hex');
const reply = (status, type, buf) => ({
  ok: status === 200, status,
  headers: { get: (k) => (k.toLowerCase() === 'content-type' ? type : null) },
  arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length),
});

test('fetches once, caches on disk, and remembers failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-av-'));
  try {
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      await new Promise((r) => setTimeout(r, 20));
      if (url.includes('nobody')) return reply(404, 'text/html', Buffer.from('no'));
      if (url.includes('html')) return reply(200, 'text/html', Buffer.from('<html>'));
      return reply(200, 'image/png', PNG);
    };
    const a = new Avatars({ dir, fetch });
    const r = await a.get(['Me@Example.com', 'me@example.com', 'nobody@example.invalid', 'html@example.com', 'junk']);
    assert.match(r['me@example.com'], /^data:image\/png;base64,/);
    assert.equal(r['nobody@example.invalid'], null);
    assert.equal(r['html@example.com'], null);
    assert.equal(Object.keys(r).length, 3);
    assert.equal(calls.length, 3); // the same email in two cases is fetched once
    await a.get(['me@example.com', 'nobody@example.invalid']);
    assert.equal(calls.length, 3); // memory hit, and the failure is remembered
    const b = new Avatars({ dir, fetch });
    const r2 = await b.get(['me@example.com']);
    assert.equal(r2['me@example.com'], r['me@example.com']);
    assert.equal(calls.length, 3); // disk hit in a new instance
    // Two calls at once share one download.
    const c = new Avatars({ dir: path.join(dir, 'other'), fetch });
    await Promise.all([c.get(['x@example.com']), c.get(['x@example.com'])]);
    assert.equal(calls.filter((u) => u.includes('x%40example.com')).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a network error gives null, not a throw', async () => {
  const a = new Avatars({ dir: path.join(os.tmpdir(), 'cas-av-none'), fetch: async () => { throw new Error('offline'); } });
  assert.deepEqual(await a.get(['a@example.com']), { 'a@example.com': null });
});
