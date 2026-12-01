# Security notes

What protects this app, what is known to be open, and which audit findings were deferred. Audit date: 2026-11-04.

## Known gaps

**The installer and its updates are not code-signed.** Every push to `main` builds a release that installed copies download and install on quit, so anyone with push access or `RELEASES_TOKEN` can run code on every install. `release-tauri.yml` runs the tests first, uses a `release` environment, and signs `latest.json` with the updater key, so installed copies refuse an update the key did not sign. Two steps remain, and both are for the repository owner:

1. Add required reviewers to the `release` environment in the repository settings. Until then the environment approves nothing.
2. Finish SignPath Foundation code signing: once SignPath accepts the project, set the `SIGNPATH_*` variables and the `SIGNPATH_API_TOKEN` secret. `release-tauri.yml` then has every installer Authenticode-signed, so Windows shows a publisher. Until then the installer ships unsigned.

**A hostile repository can still run code through git in two ways.** The git module (`src-tauri/crates/dt-git/src/git.rs`) overrides `core.fsmonitor`, `diff.external` and textconv, because those run on their own when a folder opens. These are not overridden:

- `filter.<name>.clean` runs on `git status` when `.gitattributes` names the filter. git has no setting that turns off every filter.
- `core.sshCommand`, `core.gitProxy` and hooks run on fetch, push, commit and similar actions. These start from a user action, and users rely on their own hooks.

Treat a downloaded folder with a `.git` directory as untrusted until you read its `.git/config`.

**Plan-mode reads are a judgment call.** The read-only rule (`src-tauri/crates/dt-logic/src/readonly.rs`) allows some calls with no permission card:

- It trusts an MCP tool's name, which its server chooses.
- `WebFetch` is allowed, so an injected agent can send what it has read to a URL.
- `git status` and similar commands still run the repository's filters.

**The page has full user access by design.** The Explorer reads and writes any absolute path, and the terminal runs any command. Only the CSP, the navigation guards and the IPC table in `src-tauri/src/ipc.rs` stand in front of this, so any new `innerHTML` sink must escape its input.

**The bridge token is readable in `~/.claude/settings.json`.** Claude Code must read that file, so its ACL stays as it is. A process that can read it can forge approval cards, but it cannot answer another session's prompt.
