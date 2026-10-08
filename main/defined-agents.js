// The agent types the office gives a desk to: <home>/.claude/agents/*.md plus the folder's own
// .claude/agents/*.md. The name is the frontmatter's `name:`, else the file name.
const fs = require('fs');
const path = require('path');

// → the names, sorted and without duplicates. home: the user's home folder (app.getPath('home')).
function definedAgents(project, home) {
  const dirs = [path.join(home, '.claude', 'agents')];
  if (project) dirs.push(path.join(String(project), '.claude', 'agents'));
  const names = new Set();
  for (const dir of dirs) {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { continue; }
    for (const f of files) {
      let head = '';
      try { head = fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 2000); } catch { /* unreadable: the file name will do */ }
      const m = /^name:\s*["']?([^"'\r\n]+)/m.exec(head);
      names.add((m ? m[1] : f.slice(0, -3)).trim());
    }
  }
  return [...names].sort();
}

module.exports = { definedAgents };
