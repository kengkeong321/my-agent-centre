// Folders.exists (main/folders.js): which paths are folders on disk now, so folder lists built from
// session history can leave out deleted or moved folders.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// folders.js pulls dialog from electron; outside Electron that module is only the binary path, so stub it.
require.cache[require.resolve('electron')] = { id: 'electron', loaded: true, exports: { dialog: {} } };
const { Folders } = require('../main/folders');

test('exists answers one boolean per path, in order: folder true, missing or file false', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cas-folders-'));
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'x');
  try {
    const f = new Folders(dir, () => ({}));
    const missing = path.join(dir, 'gone');
    assert.deepEqual(await f.exists([dir, missing, file, '', null]), [true, false, false, false, false]);
    assert.deepEqual(await f.exists(undefined), [], 'a non-array asks about nothing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
