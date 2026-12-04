// The bottom Terminal's `claude` detector (renderer/lib/term-command.js): which typed lines open a
// terminal Claude tab in the middle, and in which folder.
const test = require('node:test');
const assert = require('node:assert/strict');
const { claudeLine, shellFor, runText, promptIdle, promptDir } = require('../renderer/lib/term-command');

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

test('shellFor: a fence language to the shell that runs it, null for the rest', () => {
  for (const l of ['bash', 'sh', 'shell', 'zsh', 'console', 'BASH']) assert.equal(shellFor(l), 'bash', l);
  for (const l of ['powershell', 'ps1', 'pwsh', 'ps']) assert.equal(shellFor(l), 'powershell', l);
  for (const l of ['cmd', 'bat', 'batch']) assert.equal(shellFor(l), 'cmd', l);
  for (const l of ['', null, 'js', 'sql', 'toString', '__proto__']) assert.equal(shellFor(l), null, String(l));
});

test('runText: every line ends with Enter, blank edges dropped, console keeps only $ lines', () => {
  assert.equal(runText('npm test', 'bash'), 'npm test\r');
  assert.equal(runText('\n  \ncd app\r\nnpm i\n\n', 'powershell'), 'cd app\rnpm i\r');
  assert.equal(runText('$ npm test\n42 passing\n$ git status\nclean', 'console'), 'npm test\rgit status\r');
  assert.equal(runText('> dir\n Volume in drive C', 'console'), 'dir\r');
  assert.equal(runText('npm test\nok', 'console'), 'npm test\rok\r');
  assert.equal(runText('  \n', 'bash'), '');
  assert.equal(runText('if true; then\n\techo x\nfi', 'bash'), 'if true; then\r    echo x\rfi\r');
});

test('promptIdle: only a bare prompt of that shell counts as waiting for a command', () => {
  assert.equal(promptIdle('PS C:\\Users\\bantu\\My Agent Centre>', 'powershell'), true);
  assert.equal(promptIdle('PS C:\\x> npm run dev', 'powershell'), false);
  assert.equal(promptIdle('Server listening on 3000', 'powershell'), false);
  assert.equal(promptIdle('$ ', 'bash'), true);
  assert.equal(promptIdle('$ ls', 'bash'), false);
  assert.equal(promptIdle('C:\\Users\\bantu>', 'cmd'), true);
  assert.equal(promptIdle('C:\\Users\\bantu>dir', 'cmd'), false);
  assert.equal(promptIdle('PS C:\\x>', 'cmd'), false);
});

test('promptDir: the folder an idle prompt shows, null when busy or unknown', () => {
  assert.equal(promptDir('PS C:\\Users\\bantu\\My Agent Centre>', '', 'powershell'), 'C:\\Users\\bantu\\My Agent Centre');
  assert.equal(promptDir('PS C:\\x> npm run dev', '', 'powershell'), null);
  assert.equal(promptDir('C:\\Users\\bantu>', '', 'cmd'), 'C:\\Users\\bantu');
  assert.equal(promptDir('$', 'bantu@PC MINGW64 /c/Users/bantu/Downloads/My Agent Centre', 'bash'), 'C:\\Users\\bantu\\Downloads\\My Agent Centre');
  assert.equal(promptDir('$', 'bantu@PC MINGW64 /d/repo (main)', 'bash'), 'D:\\repo');
  assert.equal(promptDir('$', 'bantu@PC MINGW64 /c', 'bash'), 'C:\\');
  assert.equal(promptDir('$', 'bantu@PC MINGW64 C:/Users/bantu/Downloads/My Agent Centre (main)', 'bash'), 'C:\\Users\\bantu\\Downloads\\My Agent Centre');
  assert.equal(promptDir('$', 'bantu@PC MINGW64 ~', 'bash'), null);
  assert.equal(promptDir('$', 'bantu@PC MINGW64 /tmp', 'bash'), null);
  assert.equal(promptDir('$ ls', 'bantu@PC MINGW64 /c/x', 'bash'), null);
});
