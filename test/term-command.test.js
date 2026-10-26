// The bottom Terminal's `claude` detector (renderer/lib/term-command.js): which typed lines open a
// terminal Claude tab in the middle, and in which folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const { claudeLine } = require('../renderer/lib/term-command');

const win = { win: true };

test('PowerShell: bare claude, with the folder from the prompt', () => {
  assert.deepEqual(claudeLine('PS C:\\Users\\bantu\\Repo> claude', win), { line: 'claude', cwd: 'C:\\Users\\bantu\\Repo' });
  assert.deepEqual(claudeLine('PS C:\\a b> claude   ', win), { line: 'claude', cwd: 'C:\\a b' });
});

test('PowerShell: arguments and quoting are kept as typed', () => {
  assert.deepEqual(claudeLine('PS C:\\x> claude -c', win), { line: 'claude -c', cwd: 'C:\\x' });
  assert.deepEqual(claudeLine('PS C:\\x> claude "fix the bug"', win), { line: 'claude "fix the bug"', cwd: 'C:\\x' });
  assert.deepEqual(claudeLine('PS C:\\x> claude.exe --resume abc', win), { line: 'claude.exe --resume abc', cwd: 'C:\\x' });
  assert.deepEqual(claudeLine('PS C:\\x> Claude', win), { line: 'Claude', cwd: 'C:\\x' });
});

test('other commands are left to the shell', () => {
  assert.equal(claudeLine('PS C:\\x> claude-code', win), null);
  assert.equal(claudeLine('PS C:\\x> claudex', win), null);
  assert.equal(claudeLine('PS C:\\x> npm test', win), null);
  assert.equal(claudeLine('PS C:\\x> echo a > claude', win), null);
  assert.equal(claudeLine('PS C:\\x> ', win), null);
  assert.equal(claudeLine('', win), null);
});

test('a line with no prompt in front (program output, a REPL) is not a shell command', () => {
  assert.equal(claudeLine('claude', win), null);
  assert.equal(claudeLine('   claude', win), null);
  assert.equal(claudeLine('>> claude', win), null); // PowerShell continuation line
});

test('other prompts: the command after the first prompt mark, folder unknown', () => {
  assert.deepEqual(claudeLine('bantu@pc:~/repo$ claude --help'), { line: 'claude --help', cwd: null });
  assert.deepEqual(claudeLine('repo ❯ claude', win), { line: 'claude', cwd: null });
  assert.equal(claudeLine('bantu@pc:~/repo$ ls'), null);
});

test('main: a command runs through the same shell, encoded so quoting needs no escaping', () => {
  const { commandShell } = require('../main/terminal');
  const sh = commandShell('claude "fix the bug"');
  assert.equal(sh.name, 'claude');
  if (process.platform === 'win32') {
    assert.equal(sh.file, 'powershell.exe');
    const i = sh.args.indexOf('-EncodedCommand');
    assert.ok(i > 0);
    assert.equal(Buffer.from(sh.args[i + 1], 'base64').toString('utf16le'), 'claude "fix the bug"');
  } else {
    assert.deepEqual(sh.args, ['-lc', 'claude "fix the bug"']);
  }
});
