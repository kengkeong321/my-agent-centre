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

  // ── ▶ Run on a chat code block (markdown.js draws it on shell fences; app.js runs it in the bottom
  // Terminal). Which shell a fence's language runs in: null for anything that is not a shell.
  const SHELLS = {
    bash: 'bash', sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash',
    powershell: 'powershell', ps1: 'powershell', pwsh: 'powershell', ps: 'powershell',
    cmd: 'cmd', bat: 'cmd', batch: 'cmd',
  };
  function shellFor(lang) {
    const k = String(lang || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(SHELLS, k) ? SHELLS[k] : null;
  }

  // What the terminal is sent for a block: its lines with blank edges trimmed, each ended by Enter.
  // A ```console block mixes commands and their output; when it marks commands with "$ " (or "> "),
  // only those lines run, without the mark. '' when there is nothing to run.
  function runText(code, lang) {
    // A tab would ask the shell to complete instead of being typed.
    let lines = String(code || '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
    if (String(lang || '').toLowerCase() === 'console') {
      const marked = lines.filter((l) => /^\s*[$>] /.test(l));
      if (marked.length) lines = marked.map((l) => l.replace(/^\s*[$>] /, ''));
    }
    while (lines.length && !lines[0].trim()) lines.shift();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.length ? `${lines.join('\r')}\r` : '';
  }

  // line: the line under the cursor. True when it is nothing but the shell's prompt, so the shell is
  // waiting for a command: "PS C:\x>", Git Bash's "$" (its folder is on the line above), cmd's "C:\x>".
  function promptIdle(line, shell) {
    const t = String(line || '').replace(/\s+$/, '');
    if (shell === 'powershell') return /^PS [^>]*>$/.test(t);
    if (shell === 'bash') return /^\S.*[$#]$/.test(t) || /^[$#]$/.test(t);
    if (shell === 'cmd') return /^[A-Za-z]:\\[^>]*>$/.test(t);
    return false;
  }

  // The folder an idle shell's prompt says it is in, so a pane that was `cd`'d away is not reused:
  // PowerShell "PS C:\x>", cmd "C:\x>", Git Bash's line above the "$" ("user@host MINGW64 /c/x" or,
  // with a Windows-style prompt, "… C:/x"; either is given back as "C:\x"). null when the prompt does not show a usable folder.
  function promptDir(line, above, shell) {
    if (!promptIdle(line, shell)) return null;
    const t = String(line || '').replace(/\s+$/, '');
    if (shell === 'powershell') return t.slice(3, -1).trim() || null;
    if (shell === 'cmd') return t.slice(0, -1);
    // The path runs to the end of the line, spaces included, less a git branch " (main)".
    const above2 = String(above || '').replace(/\s+$/, '').replace(/\s+\([^()]*\)$/, '');
    const m = /(?:^|\s)\/([a-zA-Z])((?:\/.*)?)$/.exec(above2) || /(?:^|\s)([a-zA-Z]):((?:\/.*)?)$/.exec(above2);
    if (shell !== 'bash' || !m) return null;
    return `${m[1].toUpperCase()}:${(m[2] || '\\').replace(/\//g, '\\')}`;
  }

  return { claudeLine, shellFor, runText, promptIdle, promptDir };
});
