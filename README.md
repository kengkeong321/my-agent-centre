# Dev Tool

A Windows desktop app that shows every Claude Code agent as a person at a desk in a 3D office, so you can
watch what each one is doing, live, chat with a session from the app, and browse and edit the session's files.

- **A living office.** Every agent is a person with a desk in a 3D office: the main agent in its own
  glass-walled CEO room on the right, its subagents on the open floor. Where a person is shows what the agent is really doing: typing at the desk
  (fixing, developing), at the bookshelf (reading), the filing cabinets (searching), the server rack
  (running, testing), the whiteboard (planning), at a subagent's desk (delegating), at the coffee corner
  talking with the others there (waiting), standing and waving (needs you). The label over each head and
  the light on each monitor carry the state too. Every agent defined in `~/.claude/agents` or the session
  folder's `.claude/agents` keeps a desk, and so does Explore; several Explore runs share its one desk
  ("Explore ×3"). Each agent type has its own look and personality, and an agent that is not called
  has free time: a nap, the phone, the coffee corner, the lounge sofa, the window, the plant, as its
  personality likes, with a quip now and then. The lead waiting on you stays in its room.
- **Live activity pane.** Select a session to follow it on the right: prompts, replies, and every tool
  call with its input (Edit diffs, files written, commands run) and its result. Subagents are nested
  under the Agent call that started them.
- **Plans as pages.** When a session has a plan, a tab opens it as a formatted page.
- **Look around.** Dragging turns the office, Shift + drag moves it, W A S D move and Q / E turn (click
  the office first; Shift goes faster), scrolling or Ctrl + `+`/`-` zooms, and **Fit** shows the whole team.
- **Answer from the app.** With the approvals bridge on, a plan waiting for approval, a question, or a
  permission prompt from a VS Code or terminal session shows up as a card in the chat panel and on the
  plan page, with the same buttons as a chat started here. VS Code keeps showing its own prompt too;
  the first answer wins. Click a person that says **Needs you** to show its session in a Dev Tool window: the
  window already on it comes to the front, otherwise one opens.
- **Explorer and editor.** The first icon in the activity bar opens the selected session's folder as a
  file tree with git badges (M, U, A…), like VS Code's Explorer. Click a file to open it in an editor tab
  (Monaco, the editor VS Code is built on), edit, and save with Ctrl+S. Right-click for New File, New
  Folder, Rename, Delete (Recycle Bin), Open in VS Code, Reveal in File Explorer and Copy Path. The tree
  and the badges refresh by themselves when files change on disk.
- **Claude and Codex.** Chat with Claude Code, OpenAI Codex, or both. **Get started** (it opens by itself
  when no engine is ready, and from Settings → Claude and Codex) installs each command line with one click
  and runs its own sign-in in a terminal tab. The **Main engine** choice there is the engine new chats use;
  the engine pill in the composer switches a new chat to the other one. Codex sessions appear in the
  sessions list, the activity pane and the office beside Claude's.
- **Switch an engine off.** Settings → Use Claude Code / Use Codex, or the switch on each engine card. An
  engine that is off leaves the composer, the usage meter, the update rows and cards, and the Main engine
  choice. The app stops checking its status and updates, and stops polling its usage. New chats use the
  other engine, and the two engines cannot call each other. Its old sessions stay in the list and still
  continue. One engine always stays on. The choice is saved in `engines.json` in the app's data folder.
- **Claude and Codex call each other.** A Claude chat has the tool `ask_codex`, a Codex chat `ask_claude`.
  The engine you chat with decides when to call the other. Only it sees what you type: the other engine
  sees just the prompt written in the call, plus the files in the same folder. It answers with an id, so
  the caller can continue that conversation. A helper never gets the tool itself, so the calls cannot
  loop. Turn it off in Settings → Let Claude and Codex call each other.
- **VS Code is optional.** Without it the app works the same; its buttons and menu items are hidden and
  the Updates window offers to install it.
- **Keeps the tools current.** The Updates window checks the Claude and Codex command lines, the Claude
  VS Code extension and VS Code itself; a dot at the bottom of the activity bar means something can be
  updated. A new VS Code is downloaded into VS Code's own update cache and installed beside the running
  copy by itself; restart VS Code to switch, or let the app do it from the Updates window.
- **Updates Claude Code and Codex by themselves.** At launch and every 6 hours the app looks for a newer
  Claude Code or Codex command line and installs it with no click, once no chat of that engine is in a
  turn (idle chats resume on their next message). Turn it off per engine in Settings → Update Claude Code /
  Codex automatically. After either one updates, by the app or by itself, a What's new pop-up lists the
  release notes of every version since the last one, with a button to the official changelog; Settings →
  What's new in Claude Code / Codex opens it again.

## Option 1: download the app (no coding)

1. Open this repository's [Releases](https://github.com/kengkeong321/my-agent-centre/releases) page.
2. Download `DevTool-Setup.exe` from the newest release.
3. Run it and pick where to install. The installed app checks that page and updates itself: a new version
   downloads in the background and installs on the next restart.

The setup is code-signed by SignPath Foundation (see [Code signing policy](#code-signing-policy)).
Windows SmartScreen still trusts a new release only after enough people have run it, so until then it
may ask for confirmation: choose **More info → Run anyway**.

## Option 2: run from source

You need [Node.js](https://nodejs.org) 22 or newer, the [Rust](https://rustup.rs) toolchain (MSVC), the
Tauri CLI (`cargo install tauri-cli --version "^2"`) and Git. npm only supplies the page's libraries (Monaco,
xterm.js, three.js); the app itself is Rust.

```powershell
git clone https://github.com/kengkeong321/my-agent-centre.git
cd my-agent-centre
npm install
cd src-tauri
cargo tauri dev
```

To build your own installer: `cargo tauri build --bundles nsis` in `src-tauri` writes it under
`src-tauri\target\release\bundle\nsis\`.

## Requirements

- Windows. The app is built and tested on Windows only.
- Claude Code, OpenAI Codex, or both. Get started installs them if they are missing. VS Code is not needed.

Sign-in is each command line's own: `claude auth login` (a Claude account) and `codex login` (a ChatGPT
account). The app stores no login and no API key. Each engine card shows the signed-in email and plan,
read from `claude auth status` and from the claims in Codex's `auth.json` (no token leaves the file).
**Sign out** asks first, runs `claude auth logout` or `codex logout`, and closes that engine's open
chats. It signs out every session of that engine on the PC. It reads the session logs Claude Code writes under
`%USERPROFILE%\.claude\projects`, and Codex threads through `codex app-server`. Sessions from the last 12
hours appear automatically; Codex sessions started outside the app refresh every 5 to 30 seconds.

Install never runs an unsigned script. Claude Code: the app reads the newest version from
`downloads.claude.ai`, downloads `claude.exe`, checks it against the release manifest's SHA-256 and an
Anthropic Authenticode signature, then runs `claude.exe install`. Codex: OpenAI's `install.ps1` must carry
OpenAI's signature before it runs. VS Code: the user setup from VS Code's update service, checked against
its SHA-256 and Microsoft's signature.

The app's network calls are:

- `downloads.claude.ai`, for Claude Code's newest version and its download.
- `chatgpt.com` / `releases.openai.com` (Codex's installer) and `registry.npmjs.org` (Codex's newest version).
- What's new release notes, only after a version change or from Settings: Claude Code's `CHANGELOG.md`
  (`raw.githubusercontent.com/anthropics/claude-code`) and Codex's GitHub releases
  (`api.github.com/repos/openai/codex/releases`, no token).
- VS Code's update service (`update.code.visualstudio.com`), plus the download of a new VS Code setup.
- The Visual Studio Marketplace, for the Claude extension's latest version (only when VS Code is installed).
- The app's own update check, to the releases repository on GitHub (installed copies only; not
  `cargo tauri dev`).
- The GitHub tab: the GitHub REST API (`api.github.com`, with the token Git Credential Manager already
  holds) for your repositories and publishing, and GitHub avatars (`avatars.githubusercontent.com`).
- Git fetch, pull, push and clone, when you run them from the GitHub tab.
- Chats started in this app, through `claude.exe` (the VS Code extension's copy when there is one, else the
  installed command line) and `codex app-server`, each with its own login, and the plan-usage meter in the
  title bar (Claude's `/usage` once a minute, Codex's rate limits).

The approvals bridge and the peer tools (`ask_codex` / `ask_claude`) listen on `127.0.0.1` only and make no
outside calls. The peer tools need a token the app hands to its own chats; they are added to each chat on
its command line, so `~/.claude.json` and `~/.codex/config.toml` are never changed.

## Using it

| To | Do this |
|---|---|
| Watch a session | Click the clock at the top right of the chat and pick it (type to search). It opens as a tab. |
| See the office | Click **Agents** at the top of the chat, or the "N agents" pill under the text box: the 3D office opens in its own window and follows the selected session. |
| Filter by project | The folder button inside the sessions pop-up: pick a listed folder, paste a path and press Enter, or **Choose folder…**. |
| Reorder tabs | Drag a tab to where you want it. |
| Open the plan or SQL | Click **Plan** or **SQL** at the top of the chat; each opens as a pop-up (Esc or Close closes it). Only the newest plan is shown. |
| Session tabs | Every session you open gets a tab in the strip, like VS Code editors. Close one with its **×**; the session stays in the list. |
| Zoom the office | Scroll, Ctrl + `+` / Ctrl + `-`, Ctrl + `0` to fit, or the buttons at the top right. |
| Move around the office | Drag to turn it; Shift + drag (or right-drag) to move it; or click it and hold W A S D (Q / E turn, Shift faster). **Fit** shows the whole team. |
| Answer a question or approve a plan | Click a person that says **Needs you**: with the approvals bridge on, the chat panel opens on the card (Allow / Deny, the plan buttons, or the question's options); without it, VS Code opens that session. A prompt turns the session's dot in the left list the **Needs you** color. **Answer in VS Code instead ↗** on a card drops it here and jumps to VS Code. |
| Approvals bridge | Settings → **Answer VS Code / terminal prompts here** (offered once on first start). It writes one `PermissionRequest` hook of type `http` into `~/.claude/settings.json`, pointing at this app on `127.0.0.1:47811`; switching it off removes exactly that entry. Claude Code POSTs each prompt to the app and takes the first answer, from here or from VS Code. With the app closed the POST fails at once and VS Code prompts as before. Chats started in this app never go through it. `config.json` → `bridge` sets the port, which hosts to take prompts from, and how long a prompt is held. `config.json` → `approvals.planAutoAllow` (off by default) lets every tool call in plan mode run with no card, except the plan approval and questions, for chats here and every bridged session; each one shows in the activity log as **Auto-allowed**. |
| Open in VS Code | Click the **↗** button at the top right: it opens the active file, the selected VS Code session, the current folder, or else just VS Code. |
| Side panel | The top icon on the left opens the Explorer; click it again (or press Ctrl+B) to collapse the panel. Drag its edge to resize; double-click the edge to reset. |
| Bottom panel | The Activity and Flutter icons open under the editor, like VS Code's panel. Each opened view is a tab there; the tab's **×** closes that view, and the panel collapses when the last tab closes. The **×** at the right end (or Ctrl+J, or the open icon) only hides the panel; its tabs come back next time. Drag its top edge to resize; double-click the edge to reset. The Flutter icon is always there; its panel says so when the selected folder has no `pubspec.yaml`. |
| Explorer | Ctrl+Shift+E opens it on the selected session's folder. Click a folder to expand it, a file to preview it (italic tab; double-click or edit to keep it). Arrow keys move, F2 renames, Delete moves to the Recycle Bin, right-click for the full menu. |
| Edit a file | Type in the editor tab and press Ctrl+S. A dot on the tab means unsaved changes; closing asks to save. If the file changed on disk meanwhile, a bar offers Reload or Overwrite. |
| Tab shortcuts | Ctrl+W closes the active tab, Ctrl+T starts a new session, Ctrl+1 … Ctrl+9 jump to a tab by position (Ctrl+9 is the last one). |
| Update VS Code | The dot at the bottom of the activity bar, or Settings → **Check for VS Code update**. **Update VS Code** downloads the new version and installs it beside the current one while VS Code keeps running; **Restart VS Code to finish** closes VS Code (open files come back) and reopens it on the new version. With **Update VS Code automatically** on (the default), the download and install happen by themselves and only the restart is left to you. System-wide and zip installs get a download link instead. |

A permission prompt in VS Code is not written to the session log. With the approvals bridge off, an
agent waiting on one shows as **Waiting** ("Quiet — waiting for approval…"), not **Needs you**, and is
not clickable; with it on, the prompt reaches the app and the agent shows **Needs you**.

## Customize

On first run the default [config.json](config.json) is copied to `%APPDATA%\DevTool\config.json`. A data folder from an old name of the app (`%APPDATA%\ClaudeDevTool`, or `%APPDATA%\ClaudeAgentStage` before it) moves there on first start.
Edit that copy, then use **Settings → Reload config**.

| Key | What it controls |
|---|---|
| `states` | Label and color for each state; add as many as you like. `prop`, `anim` and `eyes` belonged to the old 2D robots and are ignored. |
| `stateRules` | Maps a tool call to a state: `tool`, `toolPrefix`, or `inputField` + `regex`. The first match wins. |
| `agents` | Body color and badge for each agent type. |
| `repos` | Folders pinned in the project picker. |
| `watcher` | Look-back window, which sources to watch (`vscode`, `cli`, `sdk`), and a regex for ignored projects. |
| `ui` | How long before a quiet agent shows "waiting" (`idleSeconds`; a thinking agent waits `staleMinutes`), history length. |
| `vscode` | `autoUpdate`: download and install new stable VS Code releases by themselves (Windows user setup only; the app never closes VS Code on its own). Settings can override it per machine. |
| `engines` | `claude.autoUpdate`, `codex.autoUpdate`: install a newer Claude Code / Codex command line by itself (checked at launch and every 6 hours; waits while a chat of that engine is in a turn). Settings can override it per machine. |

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

Push to `main`. Every push (except one that changes only `*.md` or `docs/`), or a manual run of the
workflow, makes GitHub Actions ([.github/workflows/release-tauri.yml](.github/workflows/release-tauri.yml))
build the installer and publish `DevTool-Setup.exe`, its `.sig` and the `latest.json` update feed as a
release in this repository. Tags do not trigger it. Until the old
[my-agent-centre-releases](https://github.com/kengkeong321/my-agent-centre-releases) repository is deleted,
each release goes there too, so copies installed before the move still find the update.

The version is major.minor from [src-tauri/tauri.conf.json](src-tauri/tauri.conf.json) plus the next free
patch number across the release repositories, so 3.0 publishes 3.0.0, 3.0.1, 3.0.2, and so on. Nothing is
committed back. Edit major.minor there by hand for a bigger release. The workflow needs the
`TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` secrets, and `RELEASES_TOKEN` while
the old repository exists.

The installer is Authenticode-signed through SignPath once the repository variables
`SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG` and `SIGNPATH_SIGNING_POLICY_SLUG` and the secret
`SIGNPATH_API_TOKEN` are set. Each release then waits for an approver to approve the signing request in
SignPath. Without the variables the installer ships unsigned.

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by
[SignPath Foundation](https://signpath.org/). The roles, what is signed and the privacy policy are in
[docs/code-signing-policy.md](docs/code-signing-policy.md).

## Licence

[MIT](LICENSE).

## Layout

```text
src-tauri/  the app (Rust, Tauri 2): src/ (windows, IPC table, event hub, updater) and crates/dt-* (logic, git,
            files, processes, Claude chats and approvals)
renderer/   index.html, styles.css, office.js + office-room.js + office-life.js (the 3D office, Three.js), markdown.js, app.js
scripts/    stage-web.js (builds src-tauri/web from renderer/ and the window.stage API in stage-api.js and
            stage-tauri-runtime.js), release-feeds.js (writes the update feeds), make-icon.py (regenerates
            build/icon.png from build/icon-source.jpg; needs Python, Pillow, numpy), make-installer-art.py
            (regenerates the installer's sidebar and header bitmaps in src-tauri/installer/; needs Python, Pillow)
```
