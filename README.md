<p align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="Dev Tool robot logo" width="112">
</p>

<h1 align="center">Dev Tool</h1>

<p align="center">
  Watch your Claude Code and Codex agents work, live, as people in a 3D office.<br>
  Chat, approve, and edit files from one Windows app.
</p>

<p align="center">
  <a href="https://github.com/kengkeong321/my-agent-centre/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/kengkeong321/my-agent-centre?label=release&color=d97757"></a>
  <a href="https://github.com/kengkeong321/my-agent-centre/actions/workflows/release-tauri.yml"><img alt="Build" src="https://img.shields.io/github/actions/workflow/status/kengkeong321/my-agent-centre/release-tauri.yml?branch=main&label=build"></a>
  <img alt="Platform: Windows" src="https://img.shields.io/badge/platform-Windows-0078d4">
  <a href="LICENSE"><img alt="Licence: MIT" src="https://img.shields.io/github/license/kengkeong321/my-agent-centre?color=3fb950"></a>
</p>

<p align="center">
  <a href="https://github.com/kengkeong321/my-agent-centre/releases/latest/download/DevTool-Setup.exe"><b>Download for Windows</b></a>
  &nbsp;·&nbsp;
  <a href="#run-from-source">Run from source</a>
  &nbsp;·&nbsp;
  <a href="#using-it">How to use</a>
</p>

<p align="center">
  <img src="docs/devtool-promo.gif" alt="Dev Tool in action" width="800">
</p>

---

## Features

| Feature | What it does |
| --- | --- |
| **Living office** | Every agent is a person at a desk. Where they stand shows what they do: typing, reading, searching, testing, planning, or waving because they need you. |
| **Live activity** | Follow a session's prompts, replies and every tool call with its result. Plans open as formatted pages. |
| **Claude and Codex** | Chat with either engine or both. They can call each other (`ask_codex` / `ask_claude`). |
| **Answer from the app** | Permission prompts, questions and plan approvals from VS Code or the terminal show up as cards here. |
| **Explorer and editor** | Browse the session's folder with git badges and edit files in Monaco, the editor VS Code is built on. |
| **Keeps tools current** | Installs and updates the Claude Code and Codex command lines, VS Code and the Claude extension. |

<details>
<summary>More about each feature</summary>

- **The office.** The main agent has its own glass-walled room; subagents sit on the open floor. Desk
  (fixing, developing), bookshelf (reading), filing cabinets (searching), server rack (running, testing),
  whiteboard (planning), a subagent's desk (delegating), coffee corner (waiting), standing and waving
  (needs you). Every agent in `~/.claude/agents` or the folder's `.claude/agents` keeps a desk, and so does
  Explore ("Explore ×3" when several run). Idle agents take a nap, check the phone or look out the window.
- **Activity pane.** Subagents are nested under the Agent call that started them. Edit diffs, files written
  and commands run are shown in full.
- **Approvals.** VS Code keeps showing its own prompt too; the first answer wins. Click a person that says
  **Needs you** to jump to its session.
- **Engines.** **Get started** installs each command line with one click and runs its sign-in. The **Main
  engine** setting picks the engine for new chats. Switch an engine off in Settings; one always stays on.
  When one engine calls the other, the helper sees only the prompt in the call and the files in the folder.
- **Cut-off chats carry on.** A Claude chat that was working when Dev Tool closed, crashed or restarted to
  update is resumed at the next start and told to go on, and a notice names it. Set `chats.autoContinue` to
  `false` in config.json to get only the notice. Codex chats are not continued.
- **Updates.** At launch and every 6 hours the app installs a newer Claude Code or Codex once no chat of
  that engine is busy. A What's new pop-up lists the release notes. VS Code updates install beside the
  running copy; restart VS Code to switch.
- **VS Code is optional.** Without it, its buttons are hidden and the Updates window offers to install it.

</details>

## Download

1. Download **[DevTool-Setup.exe](https://github.com/kengkeong321/my-agent-centre/releases/latest/download/DevTool-Setup.exe)** from the [latest release](https://github.com/kengkeong321/my-agent-centre/releases/latest).
2. Run it, pick where to install, and tick **Visual Studio Code** if you want it too (off by default).
   Setup then downloads and installs the tools the app works with: Claude Code, Codex, Git, Node.js, Python,
   Java, Flutter, the Android SDK and scrcpy (about 3 GB). What the PC already has is left as it is.
3. Open Dev Tool and sign in from **Get started**. The app updates itself: new versions download in the background and install on the next restart.

> [!NOTE]
> Windows SmartScreen may show **Windows protected your PC** for new releases. Choose **More info → Run anyway**.

**You need** Windows 10 (1809) or newer and an account for Claude Code (a paid plan or Console) or Codex (any
ChatGPT plan). If a tool did not install, run the setup again: it installs only what is missing. The tools stay
when you uninstall Dev Tool.

## Using it

| To | Do this |
| --- | --- |
| Watch a session | Click the clock at the top right of the chat and pick one. It opens as a tab. |
| See the office | Click **Agents** at the top of the chat, or the "N agents" pill under the text box. |
| Move around the office | Drag to turn, Shift + drag to move, W A S D to walk, scroll to zoom, **Fit** to see everyone. |
| Answer a prompt | Click a person that says **Needs you**, then use the card in the chat panel. |
| Open a plan | Click **Plan** at the top of the chat. |
| Edit a file | Open the Explorer (Ctrl+Shift+E), click a file, edit, save with Ctrl+S. |
| Open in VS Code | Click **↗** at the top right. |

<details>
<summary>All controls and shortcuts</summary>

| To | Do this |
| --- | --- |
| Filter by project | The folder button inside the sessions pop-up: pick a listed folder, paste a path and press Enter, or **Choose folder…**. |
| Reorder tabs | Drag a tab to where you want it. |
| Open the plan or SQL | Click **Plan** or **SQL** at the top of the chat; each opens as a pop-up (Esc or Close closes it). Only the newest plan is shown. |
| Session tabs | Every session you open gets a tab in the strip, like VS Code editors. Close one with its **×**; the session stays in the list. |
| Zoom the office | Scroll, Ctrl + `+` / Ctrl + `-`, Ctrl + `0` to fit, or the buttons at the top right. |
| Move around the office | Drag to turn it; Shift + drag (or right-drag) to move it; or click it and hold W A S D (Q / E turn, Shift faster). |
| Answer a question or approve a plan | With the approvals bridge on, the chat panel opens on the card (Allow / Deny, the plan buttons, or the question's options); without it, VS Code opens that session. **Answer in VS Code instead ↗** on a card drops it here and jumps to VS Code. |
| Approvals bridge | Settings → **Answer VS Code / terminal prompts here**. It writes one `PermissionRequest` hook of type `http` into `~/.claude/settings.json`, pointing at `127.0.0.1:47811`; switching it off removes exactly that entry. With the app closed, VS Code prompts as before. `config.json` → `bridge` sets the port, the allowed hosts and how long a prompt is held. `config.json` → `approvals.planAutoAllow` (off by default) lets tool calls in plan mode run with no card, except the plan approval and questions. |
| Open in VS Code | **↗** opens the active file, the selected VS Code session, the current folder, or else just VS Code. |
| Side panel | The top icon on the left opens the Explorer; click it again (or Ctrl+B) to collapse. Drag its edge to resize; double-click to reset. |
| Phone mirror | The phone-and-screen icon on the left shows an Android phone's live screen in the side panel (scrcpy). Its toolbar rotates the picture, opens it in its own window, or stops it; the last button on the window's control strip puts it back in the panel. |
| Bottom panel | The Activity and Flutter icons open under the editor. The tab's **×** closes a view; the **×** at the right end (or Ctrl+J) hides the panel. |
| Explorer | Click a folder to expand it, a file to preview it (double-click or edit to keep it). Arrow keys move, F2 renames, Delete moves to the Recycle Bin, right-click for the full menu. |
| Edit a file | A dot on the tab means unsaved changes; closing asks to save. If the file changed on disk, a bar offers Reload or Overwrite. |
| Tab shortcuts | Ctrl+W closes the active tab, Ctrl+T starts a new session, Ctrl+1 … Ctrl+9 jump to a tab. |
| Update VS Code | The dot at the bottom of the activity bar, or Settings → **Check for VS Code update**. With **Update VS Code automatically** on, only the restart is left to you. |

A permission prompt in VS Code is not written to the session log. With the approvals bridge off, an agent
waiting on one shows as **Waiting**, not **Needs you**.

</details>

<details>
<summary>Customize</summary>

On first run the default [config.json](config.json) is copied to `%APPDATA%\DevTool\config.json`. Edit that
copy, then use **Settings → Reload config**.

| Key | What it controls |
| --- | --- |
| `states` | Label and color for each state. |
| `stateRules` | Maps a tool call to a state: `tool`, `toolPrefix`, or `inputField` + `regex`. The first match wins. |
| `agents` | Body color and badge for each agent type. |
| `repos` | Folders pinned in the project picker. |
| `watcher` | Look-back window, which sources to watch (`vscode`, `cli`, `sdk`), and a regex for ignored projects. |
| `ui` | How long before a quiet agent shows "waiting" (`idleSeconds`, `staleMinutes`), history length. |
| `vscode` | `autoUpdate`: install new stable VS Code releases by themselves. |
| `engines` | `claude.autoUpdate`, `codex.autoUpdate`: install newer command lines by themselves. |

Example: give your own agents a colour and badge, and pin two folders.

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

</details>

## Privacy

The app stores no login and no API key, and collects no telemetry. Sign-in belongs to each command line
(`claude auth login`, `codex login`). Installs never run an unsigned script: Claude Code, Codex and VS Code
are checked against their publisher's signature before they run, and the other tools the setup installs against
their maker's signature or published checksum.

<details>
<summary>Every network call the app makes</summary>

- `downloads.claude.ai`, for Claude Code's newest version and its download.
- `chatgpt.com` / `releases.openai.com` (Codex's installer) and `registry.npmjs.org` (Codex's newest version).
- What's new release notes, only after a version change or from Settings: Claude Code's `CHANGELOG.md`
  (`raw.githubusercontent.com/anthropics/claude-code`) and Codex's GitHub releases
  (`api.github.com/repos/openai/codex/releases`, no token).
- VS Code's update service (`update.code.visualstudio.com`), plus the download of a new VS Code setup.
- The Visual Studio Marketplace, for the Claude extension's latest version (only when VS Code is installed).
- The app's own update check, to this repository's releases (installed copies only; not `cargo tauri dev`).
- The GitHub tab: the GitHub REST API (`api.github.com`, with the token Git Credential Manager already
  holds) and GitHub avatars (`avatars.githubusercontent.com`).
- Git fetch, pull, push and clone, when you run them from the GitHub tab.
- The setup only, for tools the PC does not have: `github.com` (Git, scrcpy), `nodejs.org`, `python.org`,
  `aka.ms` / `download.visualstudio.microsoft.com` (Java), `storage.googleapis.com` (Flutter) and
  `dl.google.com` (Android SDK). Updates never install tools.
- Chats started in this app, through `claude.exe` and `codex app-server`, each with its own login, and the
  plan-usage meter in the title bar.

The approvals bridge and the peer tools listen on `127.0.0.1` only. The peer tools are added to each chat on
its command line, so `~/.claude.json` and `~/.codex/config.toml` are never changed. The app reads Claude
Code's session logs under `%USERPROFILE%\.claude\projects` and Codex threads through `codex app-server`.

</details>

## Run from source

You need [Node.js](https://nodejs.org) 22+, the [Rust](https://rustup.rs) toolchain (MSVC), the Tauri CLI
(`cargo install tauri-cli --version "^2"`) and Git.

```powershell
git clone https://github.com/kengkeong321/my-agent-centre.git
cd my-agent-centre
npm install
cd src-tauri
cargo tauri dev
```

Build your own installer with `cargo tauri build --bundles nsis` in `src-tauri`. It lands in
`src-tauri\target\release\bundle\nsis\`.

<details>
<summary>Project layout</summary>

```text
src-tauri/  the app (Rust, Tauri 2): src/ (windows, IPC table, event hub, updater) and crates/dt-* (logic, git,
            files, processes, Claude chats and approvals)
renderer/   index.html, styles.css, office.js + office-room.js + office-life.js (the 3D office, Three.js),
            markdown.js, app.js
scripts/    stage-web.js (builds src-tauri/web), release-feeds.js (writes the update feed), make-icon.py and
            make-installer-art.py (regenerate the app icon and the installer images; need Python and Pillow)
```

</details>

## Licence

[MIT](LICENSE) © kengkeong321
