# Tasks: Live running row in chat

## Status (2026-11-20, branch live-running-row)
Tasks 1-6 are done. Verified with npm test, cargo test --workspace and a headless mocked-event check
(Temp/cdt-pw2/liverow_smoke.py; 6 phases, 0 page errors). Not done yet: a live app run, which waits for "build".
Task 1 answers:
- The execution phase already showed: a running transcript row with a spinner. The gaps were the input phase
  and an empty thinking start.
- A subagent's transcript write reloads the parent chat: an agent event goes to scheduleActivityReload (app.js onAgent).
- Codex: ThreadItem and item/started carry startedAtMs. thread/read has inProgress statuses. Whether
  in-progress items are listed before they complete is unproven, so item/started also streams a live tool row.

## Task 1: Confirm the gaps
**Description:** Confirm each silent phase before building. Use a headless page check with mocked
events (CAS_SCREENSHOT / CAS_SCRIPT). For Codex, read the app-server protocol schema first
(`codex app-server generate-json-schema` or the bundled types). A live Codex turn is a fallback only,
because it spends the account's limited quota.

**Acceptance criteria:**
- [ ] Execution phase (the trigger you picked): a transcript tool_use with no result, chat busy. Record what shows: the `run` row with spinner, the work line, or nothing. If nothing shows, the bug is in the reload path, and Task 4 changes before it starts.
- [ ] Input phase: a `tool` delta followed by no transcript item draws nothing (expected from chat-rules.js:119).
- [ ] Codex: written answers to "does `thread/read` return an `inProgress` item before it completes?" and "does an item carry its own start time?" Today `transcript_view` stamps every item with the turn's `startedAt` (history.rs:155).
- [ ] Subagent: written answer to "does a sidechain transcript write reload the parent chat?"

**Verification:**
- [ ] Manual check: screenshot of the empty gap, plus a short note of the Codex and subagent answers

**Dependencies:** None
**Files likely touched:** none in the repo (temporary script outside the source tree)
**Estimated scope:** XS

## Task 2: Stream model keeps tool blocks
**Description:** `applyStream` keeps `kind: 'tool'` blocks with `toolName`, `toolId` and `startedAt`.
Every block gets `startedAt`, thinking blocks included. A thinking block with empty text is kept.
`pruneStream` drops a tool block when the transcript tail has an item with the same id. It drops an
empty thinking block when a later block in the same message starts, or when the message ends.
`endStreams` ends tool blocks as well.

**Acceptance criteria:**
- [ ] A tool delta creates a block with name, id and start time.
- [ ] The block goes once the transcript has the matching tool item.
- [ ] An empty thinking block stays until the next block starts or the message ends. It never waits for the 15 s sweep.
- [ ] Text and thinking behavior does not change (existing tests stay green).

**Verification:**
- [ ] Tests pass: `npm test` (new cases in test/chat-rules.test.js)

**Dependencies:** None
**Files likely touched:** `renderer/lib/chat-rules.js`, `test/chat-rules.test.js`
**Estimated scope:** S

## Task 3: Claude sends the tool id and the thinking start
**Description:** In `on_stream`, add `toolId` (the content block `id`) to the tool delta. Buffer a
thinking block on `content_block_start` even when its text is empty.

**Acceptance criteria:**
- [ ] The tool delta carries `toolId`.
- [ ] An empty thinking start emits a `thinking` delta with empty text.

**Verification:**
- [ ] Tests pass: `cargo test -p cdt-claude`

**Dependencies:** None (parallel with Task 2)
**Files likely touched:** `src-tauri/crates/cdt-claude/src/claude.rs`
**Estimated scope:** XS

## Task 4: Live tool row and elapsed timer
**Description:** `paintStream` draws a tool block as a `details.tool.tl.run` row, the same markup as
`toolRow`, with the name and `Preparing…` until the input is known. `toolRow` adds an elapsed span
to running rows. `paintStream` draws a thinking block even when its text is empty, as
`Thinking… Ns`. Only the live stream block counts. A transcript thinking item never gets a timer, so
it cannot keep counting while a tool runs below it. The existing 1 s `tick` updates every
`[data-run-since]` element.

**Acceptance criteria:**
- [ ] The row shows from the tool delta until the transcript row replaces it, with no gap and no double row.
- [ ] Running transcript rows show `Ns` / `Nm Ns` that counts up. Finished rows show no timer.
- [ ] Live thinking shows `Thinking… Ns`, from its start, with or without text. It stops when the next block starts. Finished thinking keeps `Thought for …`.

**Verification:**
- [ ] Tests pass: `npm test`
- [ ] Manual check: headless screenshot with mocked events shows the live row, its timer and the handover

**Dependencies:** Task 2, Task 3
**Files likely touched:** `renderer/app.js`, `renderer/styles.css`
**Estimated scope:** M

## Checkpoint: After Tasks 1-4
- [ ] `npm test` and `cargo test -p cdt-claude` pass
- [ ] `cargo check` passes
- [ ] Review with the user before Tasks 5-6

## Task 5: Subagent current step
**Description:** A running Agent row's summary names its newest running child (tool name + short
input) while collapsed or open. The row stays open by default as today.

**Acceptance criteria:**
- [ ] Collapsed running Agent row shows `Agent · <desc> — Bash: npm test 8s`.
- [ ] The step text clears when the Agent row finishes.

**Verification:**
- [ ] Manual check: headless screenshot with a mocked nested transcript

**Dependencies:** Task 4, Task 1 (subagent reload answer)
**Files likely touched:** `renderer/app.js`, `renderer/styles.css`
**Estimated scope:** S

## Task 6: Codex live rows
**Description:** Codex needs a per-item start time in every case. Today every item carries the turn's
`startedAt`, so a timer would count from turn start, and later items would go stale at
`RUNNING_MAX_MS` measured from turn start. If Codex items carry their own start time, `pane_item`
uses it. If not, `chats.rs` records the time at `item/started` (it already stores the item there),
and `transcript_view` uses that time for items it knows. Separately, if Task 1 shows that
`thread/read` omits in-progress items, `item/started` for non-message items emits a `tool` delta
(`toolName` and detail from `history::tool_of` / `detail_of`, `toolId` = item id), and
`item/completed` ends it.

**Acceptance criteria:**
- [ ] A long Codex command shows a live row with a timer that counts from the command's own start.
- [ ] The row becomes the normal tool card when the item completes.

**Verification:**
- [ ] Tests pass: `cargo test -p cdt-codex`
- [ ] Manual check: headless screenshot with mocked Codex events

**Dependencies:** Task 1, Task 2
**Files likely touched:** `src-tauri/crates/cdt-codex/src/chats.rs`, `src-tauri/crates/cdt-codex/src/history.rs`
**Estimated scope:** S

## Checkpoint: Complete
- [ ] `npm test`, `cargo test -p cdt-claude -p cdt-codex`, `cargo check` pass
- [ ] Headless smoke: all window kinds, 0 page errors
- [ ] Live app run only after the user says "build"
- [ ] No commit until the user asks
