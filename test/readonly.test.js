// Read-only actions (main/readonly.js): which tool calls plan mode runs with no permission card. The shell
// check must stay conservative, so the rejected list matters as much as the allowed one.
const test = require('node:test');
const assert = require('node:assert/strict');
const { isReadAction, isReadOnlyCommand } = require('../main/readonly');

test('isReadOnlyCommand allows read-only shell commands', () => {
  for (const cmd of [
    'git log --oneline -5',
    'git status',
    'git -C "/c/repo" diff --stat HEAD~1',
    'git branch -a',
    'git branch --show-current',
    'git remote -v',
    'git stash list',
    'git config --get user.email',
    'cd "/c/Users/x/My Folder" && grep -n foo a.js | head -20',
    'sed -n 1,20p main/claude.js',
    "sed -n '/start/,/end/p' f.txt",
    'ls 2>/dev/null',
    'cat a.txt 2>&1 | wc -l',
    'find . -name "*.js" -not -path "./node_modules/*"',
    'rg -n "plan" main; echo ----; tail -5 package.json',
    'Get-Content a.txt | Select-Object -First 5',
    'Get-ChildItem -Recurse -Filter *.cs | Select-String "Route" 2>$null',
    'Test-Path C:\\Users\\x\\a.txt',
    '"C:\\Program Files\\Git\\bin\\git.exe" log -3',
    "echo 'a > b; $x'",
    "grep -n 'a|b' file",
  ]) assert.equal(isReadOnlyCommand(cmd), true, cmd);
});

test('isReadOnlyCommand rejects anything that may write or run code', () => {
  for (const cmd of [
    '',
    'rm a',
    'git push',
    'git commit -m x',
    'git checkout main',
    'git branch -D x',
    'git branch new-branch',
    'git tag v1',
    'git stash',
    'git config user.email x',
    'git -c core.pager=evil log',
    'git diff --output=x.patch',
    'sed -i s/a/b/ f',
    'sed s/a/b/ f',
    "sed -n 'w out.txt' f",
    'find . -delete',
    'find . -exec rm {} ;',
    'echo x > f',
    'cat a >> b',
    'cat $(whoami)',
    'cat "$(whoami)"',
    'cat `whoami`',
    'Get-Content a | ForEach-Object { Remove-Item $_ }',
    'Get-Credential',
    'Get-Content a | Set-Content b',
    'Remove-Item a',
    'npm run dist',
    'python x.py',
    'node -e "1"',
    'ls & rm a',
    '& "C:\\tool.exe" -x',
    'sort -o out a',
    'uniq in.txt out.txt',
    'rg --pre ./x foo',
    'X=1 git log',
    'cat a | xargs rm',
    'diff <(ls a) <(ls b)',
    'echo "unterminated',
  ]) assert.equal(isReadOnlyCommand(cmd), false, cmd);
});

test('isReadAction: file, web and MCP lookups read; edits and other MCP calls do not', () => {
  for (const [tool, input] of [
    ['Read', {}], ['Glob', {}], ['Grep', {}], ['LS', {}], ['NotebookRead', {}], ['WebFetch', {}], ['WebSearch', {}],
    ['ToolSearch', {}], ['ReadMcpResourceTool', {}], ['mcp__plugin_claude-mem_mcp-search__search', {}],
    ['mcp__claude_ai_Canva__get-assets', {}], ['mcp__claude_ai_Figma__get_screenshot', {}],
    ['Bash', { command: 'git log' }], ['PowerShell', { command: 'Get-Item a' }],
  ]) assert.equal(isReadAction(tool, input), true, tool);
  for (const [tool, input] of [
    ['Edit', {}], ['Write', {}], ['NotebookEdit', {}], ['Agent', {}], ['ExitPlanMode', {}], ['AskUserQuestion', {}],
    ['mcp__claude_ai_Canva__create-design', {}], ['mcp__claude_ai_Figma__use_figma', {}],
    ['Bash', {}], ['Bash', { command: 'npm install' }], ['PowerShell', undefined],
  ]) assert.equal(isReadAction(tool, input), false, tool);
});
