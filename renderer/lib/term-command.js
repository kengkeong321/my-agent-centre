// The bottom Terminal hands a typed `claude` command to a middle tab (app.js, Terminal section). This
// file decides, from the text of the line the user pressed Enter on, whether that line runs Claude and
// in which folder. Plain strings only, so the page (window.TermCommand) and the tests share it.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.TermCommand = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // PowerShell's default prompt: "PS C:\some folder> ". The folder follows `cd`.
  const PS_PROMPT = /^PS ([^>]*)> /;
  // Any other prompt ends in one of these marks and a space ("user@host:~/x$ ", "❯ ").
  const OTHER_PROMPT = /^[^\s].*?[$#%>❯λ] /;
  // `claude`, `claude.exe` / `claude.cmd` / `claude.ps1`, alone or with arguments. Not claude-code, claudex.
  const CLAUDE = /^claude(?:\.(?:exe|cmd|ps1))?(?:\s.*)?$/i;

  // text: the line under the cursor (prompt included). win: the shell is PowerShell on Windows.
  // Returns { line, cwd } (cwd null when the prompt does not show it) or null for any other command.
  function claudeLine(text, opts) {
    const win = !!(opts && opts.win);
    const raw = String(text || '').replace(/\s+$/, '');
    if (!raw || raw.startsWith('>>')) return null; // PowerShell continuation of an unfinished command
    let cwd = null;
    let cmd = null;
    const ps = win ? PS_PROMPT.exec(raw) : null;
    if (ps) {
      cwd = ps[1].trim() || null;
      cmd = raw.slice(ps[0].length);
    } else {
      const m = OTHER_PROMPT.exec(raw);
      if (!m) return null; // no prompt in front: not a line typed at the shell
      cmd = raw.slice(m[0].length);
    }
    cmd = cmd.trim();
    if (!CLAUDE.test(cmd)) return null;
    return { line: cmd, cwd };
  }

  return { claudeLine };
});
