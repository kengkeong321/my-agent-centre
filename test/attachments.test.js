// Attachments (main/attachments.js): pasted items saved under the app's folder, one file each.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Attachments } = require('../main/attachments');

test('two pastes with one name in the same second keep both files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-att-'));
  try {
    const a = new Attachments(dir);
    const saved = [1, 2, 3].map((n) => a.save({ name: 'image.png', type: 'image/png', bytes: new Uint8Array([n]) }));
    for (const r of saved) assert.ok(r.ok, r.error);
    assert.equal(new Set(saved.map((r) => r.path)).size, 3);
    assert.deepEqual(saved.map((r) => fs.readFileSync(r.path)[0]), [1, 2, 3]);
    // Within one second the later ones are named -2, -3 with the extension kept.
    if (path.basename(saved[0].path).slice(0, 6) === path.basename(saved[2].path).slice(0, 6)) {
      assert.match(path.basename(saved[1].path), /^\d{6}-image-2\.png$/);
      assert.match(path.basename(saved[2].path), /^\d{6}-image-3\.png$/);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
