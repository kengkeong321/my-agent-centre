# Implementation Plan: Live running row in chat

## Overview
In an open Dev Tool chat, every running step must be visible while it runs. A tool call shows a live
row with the tool name, a short input, a spinner and elapsed seconds. A subagent call shows its
current inner step. Thinking shows `Thinking… 12s`. When a step finishes, its live row becomes the
normal tool card. This applies to Claude and Codex chats.

Out of scope: tool output that streams in, chat switching or reopening the app, sessions started
outside Dev Tool, and the uncommitted engine-switch and engines work.

## What the code does today
- Tool rows come only from the transcript (`loadActivity` -> `itemNode` -> `toolRow`,
  renderer/app.js:1550). A row with `!it.done` already gets class `run` and a spinner
  (styles.css:504). It has no elapsed time.
- The live stream shows text and thinking only. Rust already sends a `tool` delta with `toolName` on
  `content_block_start` (cdt-claude/src/claude.rs:1200), but `ChatRules.applyStream` drops every kind
  except `text` and `thinking` (renderer/lib/chat-rules.js:119). So while Claude writes a tool's input
  (a long `Write` can take a minute), the chat shows nothing until the transcript has the tool_use.
- A thinking block that starts with empty text is not buffered (claude.rs:1207), so the live
  `Thinking…` row appears only after the first thinking text arrives.
- A running Agent row opens to show its children (app.js:1565), but its collapsed summary does not
  name the current inner step.
- Codex: `item/started` sends an `activity` event (cdt-codex/src/chats.rs:799). That event falls
  through `onChatEvent` to `scheduleActivityReload`. `pane_item` maps `inProgress` items to running
  rows (cdt-codex/src/history.rs:142). Whether `thread/read` returns an in-progress item before it
  completes is not confirmed.

## Architecture decisions
- Extend the existing stream path (`ST` map, `applyStream`, `pruneStream`, `paintStream`). Do not
  add a parallel one. A streamed tool block is replaced by the transcript row, the same way text is.
- Match a streamed tool block to its transcript row by tool_use id. Rust adds `toolId` to the delta.
- One elapsed-time updater, driven by the existing 1 s `tick` (app.js:7130). It touches only
  elements marked as running. No per-row timers.
- The elapsed time is derived from the item `ts` (transcript rows) or the stream block start time
  (live rows). It needs no new stored state.

## Task list
See `tasks/todo.md`.

## Risks and mitigations
| Risk | Impact | Mitigation |
|------|--------|------------|
| Codex `thread/read` omits in-progress items | Medium | Task 1 checks the app-server schema before Task 6 is scoped |
| Codex items all carry the turn's `startedAt` | Medium | Task 6 records a per-item start at `item/started` |
| The execution-phase row may already show, so the real gap is elsewhere | High | Task 1 mocks that case first. If nothing shows, Task 4 changes before it starts |
| Empty live thinking blocks linger | Low | Task 2 prunes them when the next block starts or the message ends |
| Streamed tool row and transcript row both show for a moment | Low | Prune by `toolId`; test in chat-rules.test.js |
| The 1 s update forces a re-layout on long chats | Low | Update text only, and only on `[data-run-since]` elements |
| `patchMessages` signatures ignore elapsed time | Low | The timer writes text in place, so it does not change `itemSig` |

## Open questions
- None. Task 1 settles the Codex question.
