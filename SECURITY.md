# Security notes

What protects this app, what is known to be open, and which audit findings were deferred. Audit date: 2026-11-04.

## Known gaps

**The installer and its updates are not code-signed.** Every push to `main` builds a release that installed copies download and install on quit, so anyone with push access or `RELEASES_TOKEN` can run code on every install. `release.yml` now runs the tests first, pins its actions by SHA and uses a `release` environment. Two steps remain, and both are for the repository owner:

1. Add required reviewers to the `release` environment in the repository settings. Until then the environment approves nothing.
2. Buy a code-signing certificate, set `CSC_LINK` and `CSC_KEY_PASSWORD` as secrets, remove `CSC_IDENTITY_AUTO_DISCOVERY: 'false'`, and set `build.win.signtoolOptions.publisherName`. electron-updater then checks the publisher on each update.

**A hostile repository can still run code through git in two ways.** `main/git.js` overrides `core.fsmonitor`, `diff.external` and textconv, because those run on their own when a folder opens. These are not overridden:

- `filter.<name>.clean` runs on `git status` when `.gitattributes` names the filter. git has no setting that turns off every filter.
- `core.sshCommand`, `core.gitProxy` and hooks run on fetch, push, commit and similar actions. These start from a user action, and users rely on their own hooks.

Treat a downloaded folder with a `.git` directory as untrusted until you read its `.git/config`.

**Plan-mode reads are a judgment call.** `main/readonly.js` allows some calls with no permission card:

- It trusts an MCP tool's name, which its server chooses.
- `WebFetch` is allowed, so an injected agent can send what it has read to a URL.
- `git status` and similar commands still run the repository's filters.

**The page has full user access by design.** The Explorer reads and writes any absolute path, and the terminal runs any command. Only the sandbox, the CSP, the navigation guards and the IPC sender check (`guardIpc`) stand in front of this, so any new `innerHTML` sink must escape its input.

**The bridge token is readable in `~/.claude/settings.json`.** Claude Code must read that file, so its ACL stays as it is. A process that can read it can forge approval cards, but it cannot answer another session's prompt.

## Electron fuses

`build.electronFuses` turns off `NODE_OPTIONS` and the `--inspect` arguments. The `runAsNode` fuse stays on because node-pty forks `conpty_console_list_agent` with `child_process.fork` when a terminal ends (`windowsPtyAgent.js`), and that needs `ELECTRON_RUN_AS_NODE`.

## Deferred dependency findings

| Finding | Reachable from | Why deferred | Review by |
| --- | --- | --- | --- |
| 15 moderate advisories in the `electron-builder` tree (`minimatch` denial of service, and packages that depend on it) | Build only, on this repository's own files. Not in the shipped app's dependencies: `npm audit --omit=dev` reports 0. | npm's only offered fix is a major downgrade to `electron-builder` 20.23.1. Do not run `npm audit fix --force`. | 2027-02-04 |
