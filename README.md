# Claude Agent Stage

A Windows desktop app that shows every Claude Code agent as an animated character, and lets you chat
with Claude in any project folder.

- **Chat in any folder.** Pick a folder, either with *Select folder…*, a pasted path or the recent list.
  Claude runs there using your installed Claude Code, your login, your `~/.claude/agents` and the folder's `CLAUDE.md`.
  Tool permissions and Claude's questions appear as cards you can answer.
- **Watch VS Code sessions.** Sessions from the VS Code extension and the CLI are read from
  `~/.claude/projects/*.jsonl`. You can watch them but not reply: the extension has no API for sending it prompts.
- **Characters.** Each agent is a robot colored by its type (`bantu-flutter`, `bantu-qa`, …). Its pose shows
  what it is doing: reading, searching, fixing, developing, running, testing, git, planning, delegating,
  talking, needs you, waiting, done or error.

## Run

```powershell
npm install
npm start               # development
npm run dist            # dist\ClaudeAgentStage-<version>-portable.exe
npm run dist:installer  # optional NSIS installer
```

It needs the Claude Code CLI to be installed (`claude` on PATH, or `%USERPROFILE%\.local\bin\claude.exe`).
The exe is unsigned, so on first run Windows SmartScreen asks you to confirm: choose *More info → Run anyway*.

If you launch it from a Claude Code tool shell, clear `ELECTRON_RUN_AS_NODE` first, because the VS Code
extension host sets it.

## Customize

On first run the default [config.json](config.json) is copied to `%APPDATA%\ClaudeAgentStage\config.json`.
Edit that copy, then use *Settings → Reload config*. *Settings → State gallery* previews every state.

| Key | What it controls |
|---|---|
| `states` | Label, color, prop, animation and eyes for each state. Add as many as you like; `prop` can be `emoji:📦`. |
| `stateRules` | Maps a tool call to a state: `tool`, `toolPrefix`, or `inputField` + `regex`. The first match wins. |
| `agents` | Body color and badge for each agent type. |
| `repos` | Folders listed in the project picker. |
| `watcher` | Look-back window, which sources to watch (`vscode`, `cli`, `sdk`, `app`), and a regex for ignored projects. |
| `ui` | How long before a quiet watched agent shows "waiting", history length, default layout and size. |
| `chat` | `permissionMode` (default `default`, so edits and commands ask first), `model`. |
| `claudePath` | An explicit path to `claude.exe`, if auto-detection fails. |

## Layout

```text
main/       Electron main: watcher.js (transcript tailing), chat.js (Agent SDK), classify.js, folders.js
renderer/   index.html, styles.css, mascot.js (SVG character), markdown.js, app.js
scripts/    make-icon.js (regenerates build/icon.png)
```
