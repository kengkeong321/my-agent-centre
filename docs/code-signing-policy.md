# Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## What is signed

Only the Windows installer `DevTool-Setup.exe` is signed. It is built from this repository's source by the
`Release (Tauri)` GitHub Actions workflow (`.github/workflows/release-tauri.yml`) on GitHub-hosted runners, and
published to [my-agent-centre-releases](https://github.com/kengkeong321/my-agent-centre-releases/releases).
No binary from another project is signed under this policy.

## Team roles

| Role | Members |
| --- | --- |
| Committers and reviewers | [kengkeong321](https://github.com/kengkeong321) |
| Approvers | [kengkeong321](https://github.com/kengkeong321) |

Every signing request is approved by hand in SignPath. All team members use multi-factor authentication on
GitHub and on SignPath. Changes from people outside the team are reviewed before they are merged.

## Privacy policy

This program will not transfer any information to other networked systems unless specifically requested by
the user or the person installing or operating it. The exceptions are version and update checks, which
only read public data: the app's own update feed on GitHub, and the newest versions of Claude Code, Codex,
VS Code and the Claude VS Code extension. Every network call the app makes is listed in the
[README](../README.md#requirements). The app collects no telemetry.

Features the user starts (Claude Code and Codex chats, the GitHub tab, git) talk to their own services under
those services' privacy policies.
