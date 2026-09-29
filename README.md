# Claude Agent Stage

A Windows desktop app that shows every Claude Code agent as an animated robot, so you can watch what
each one is doing, live. It is watch-only: it never starts, prompts or changes a Claude session.

- **A robot per agent.** The main agent and every subagent it starts appear as a tree of robots. Each
  robot's pose and colour show what it is doing right now: reading, searching, fixing, running, testing,
  planning, delegating, needs you, waiting, done or error.
- **Live activity pane.** Select a session to follow it on the right: prompts, replies, and every tool
  call with its input (Edit diffs, files written, commands run) and its result. Subagents are nested
  under the Agent call that started them.
- **Plans as pages.** When a session has a plan, a tab above the robots opens it as a formatted page.
- **Zoom and move.** Ctrl + scroll or Ctrl + `+`/`-` zooms the robots, dragging moves them, and **Fit**
  shows the whole team.
- **Jump to VS Code.** When a robot says **Needs you**, click it to open that session in VS Code and answer.

## Access

This repository is private. Ask the owner to add you as a collaborator on GitHub, then use either
option below.

## Option 1: download the app (no coding)

1. Open the repository on GitHub and go to **Releases** (right-hand side of the repo page).
2. Download `ClaudeAgentStage-<version>-portable.exe` from the newest release.
3. Double-click it. It is a single portable file: no installer, and you can keep it anywhere.

The exe is not code-signed, so the first time Windows SmartScreen asks for confirmation: choose
**More info → Run anyway**.

## Option 2: run from source

You need [Node.js](https://nodejs.org) 20 or newer and Git.

```powershell
git clone https://github.com/kengkeong321/my-agent-centre.git
cd my-agent-centre
npm install
npm start
```

To build your own exe: `npm run dist` writes `dist\ClaudeAgentStage-<version>-portable.exe`
(`npm run dist:installer` builds an optional installer instead).

If you start it from a Claude Code terminal and the window does not open, clear `ELECTRON_RUN_AS_NODE`
first (the VS Code extension sets it): `Remove-Item Env:ELECTRON_RUN_AS_NODE` in PowerShell.

## Requirements

- Windows. The app is built and tested on Windows only.
- Claude Code, used on the same computer, in the VS Code extension or the CLI.

The app only reads the session logs Claude Code writes under `%USERPROFILE%\.claude\projects`. It needs no
login, API key or network access. Sessions from the last 12 hours appear automatically.

## Using it

| To | Do this |
|---|---|
| Watch a session | Click it in the left list. Its robots show in the middle; its steps show on the right. |
| Filter by project | Use the folder button at the top: pick a listed folder, paste a path and press Enter, or **Choose folder…**. |
| Open the plan | Click the plan tab above the robots. Only the newest plan has a tab. |
| Hide the plan tab | Click its **×**. Bring it back with Settings (gear) → **Show hidden plan tabs**. |
| Zoom | Ctrl + scroll, Ctrl + `+` / Ctrl + `-`, Ctrl + `0` to reset, or the buttons at the top right. |
| Move around | Drag with the mouse, or scroll (Shift + scroll moves sideways). **Fit** centres the whole team. |
| Answer a question | Click a robot that says **Needs you**; VS Code opens that session. A question or a plan waiting for approval turns the session's dot in the left list the **Needs you** color. |
| Open in VS Code | Select a VS Code session and click **Open in VS Code** in the top bar. |
| Resize panels | Drag the edges between panels; double-click an edge to reset it. |

A permission prompt in VS Code is not written to the session log, so an agent waiting on one shows as
**Waiting** ("Quiet — waiting for approval…"), not **Needs you**, and is not clickable.

## Customize

On first run the default [config.json](config.json) is copied to `%APPDATA%\ClaudeAgentStage\config.json`.
Edit that copy, then use **Settings → Reload config**. **Settings → State gallery** previews every state.

| Key | What it controls |
|---|---|
| `states` | Label, color, prop, animation and eyes for each state. Add as many as you like; `prop` can be `emoji:📦`. |
| `stateRules` | Maps a tool call to a state: `tool`, `toolPrefix`, or `inputField` + `regex`. The first match wins. |
| `agents` | Body color and badge for each agent type. |
| `repos` | Folders pinned in the project picker. |
| `watcher` | Look-back window, which sources to watch (`vscode`, `cli`, `sdk`), and a regex for ignored projects. |
| `ui` | How long before a quiet agent shows "waiting" (`idleSeconds`; a thinking agent waits `staleMinutes`), history length, default layout and size. |

For example, to give your own agents (`~/.claude/agents/my-api.md`, `my-qa.md`) their own colour and
badge, and pin two project folders:

```json
"agents": {
  "my-api": { "color": "#8e24aa", "badge": "API" },
  "my-qa":  { "color": "#43a047", "badge": "QA" }
},
"repos": [
  { "name": "API", "path": "C:\\code\\my-api" },
  { "name": "Web", "path": "C:\\code\\my-web" }
]
```

## Making a release (owner)

1. Bump `version` in [package.json](package.json) and commit.
2. Tag and push: `git tag v1.0.1` then `git push origin v1.0.1`.

GitHub Actions ([.github/workflows/release.yml](.github/workflows/release.yml)) builds the portable exe
and attaches it to a Release for that tag. Collaborators can then download it.

## Layout

```text
main/       Electron main: watcher.js (transcript tailing + activity pane data), interpret.js, classify.js, folders.js
renderer/   index.html, styles.css, mascot.js (SVG character), markdown.js, app.js
scripts/    make-icon.js (regenerates build/icon.png)
```
