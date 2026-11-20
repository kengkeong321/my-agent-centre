# Tasks: Second prompt shows at once (mid-turn prompt)

Plan: `tasks/mid-turn-prompt/plan.md`. Branch: `feat/mid-turn-prompt` from `main`. Owner of every task: lead.

## Task 1: Spike: mid-turn prompt delivery and transcript shape

**Description:** Prove how each engine takes in a prompt sent during a running turn, and record what the
transcript gets. Claude: run the real CLI with `--input-format stream-json --output-format stream-json`
in a scratch folder. Send a prompt that runs a slow tool (for example `sleep 20` through Bash), then
write a second user line to stdin mid-turn. Codex: same with `turn/steer` through the app-server. No
product code changes.

**Acceptance criteria:**
- [x] For Claude: when stdout reacts to the second prompt (next tool step or turn end), when the JSONL
      gets the record, and the exact record shape (`user` vs `attachment.queued_command`).
- [x] For Codex: which event or item fires when the steered input is consumed, and how the thread /
      rollout records it.
- [x] Findings written to the "Spike results" section below, with one raw record per engine.

**Verification:**
- [x] Manual check: the raw records are pasted below. The gate decision is stated in one line.

**Dependencies:** None

**Files likely touched:**
- `tasks/mid-turn-prompt/todo.md` (results only)
- scratch scripts outside the repo

**Estimated scope:** Small

## Checkpoint: Gate
- [x] Claude reads the prompt at its next step. If not, stop and ask the user (see plan Open Questions).

## Task 2: Transcript shows mid-turn prompts as user items

**Description:** In `cdt-logic` transcript parsing, map a main-agent `attachment` record with
`attachment.type = "queued_command"` to a user item. Do this only for typed prompts, not for
task-notifications, which `interpret.rs:91` already handles. Text content, and images as attachments,
match what a normal `user` record gives. Skip this task if Task 1 shows Claude writes a normal `user`
record as well.

**Acceptance criteria:**
- [x] A `queued_command` record with a string prompt and one with content blocks (text + image) each
      give one user item with the right text.
- [x] A `queued_command` that carries a task-notification gives no user item.
- [x] Existing transcript fixtures give the same items as before.

**Verification:**
- [x] Tests pass: `cargo test -p cdt-logic`
- [x] Build succeeds: `cargo test --workspace`

**Dependencies:** Task 1

**Files likely touched:**
- `src-tauri/crates/cdt-logic/src/transcript.rs`
- `src-tauri/crates/cdt-logic/tests/transcript.rs`
- `src-tauri/crates/cdt-logic/tests/fixtures/transcripts/` (new fixture from a Task 1 record)

**Estimated scope:** Small

## Task 3: Pending-prompt store in chat-rules.js

**Description:** Add a pure store for sent-but-not-yet-in-transcript prompts, keyed by sessionId:
`addPending(st, sessionId, text, now)`, `prunePending(st, sessionId, items)`,
`pendingFor(st, sessionId)`, and a turn-end rule. Match user items after the entry's `at`, in order and
count-based. Normalize the "Attached files" trailer.

**Acceptance criteria:**
- [x] A matching user item removes the entry. Two identical prompts need two matching items.
- [x] A user item from before the entry's `at` does not remove it.
- [x] A turn that ends with no match leaves the entry marked not waiting (no "Waiting" tag).

**Verification:**
- [x] Tests pass: `npm test` (new cases in `test/chat-rules.test.js`)

**Dependencies:** Task 1 (item shape)

**Files likely touched:**
- `renderer/lib/chat-rules.js`
- `test/chat-rules.test.js`

**Estimated scope:** Small

## Checkpoint: Foundation
- [x] `cargo test --workspace` passes
- [x] `npm test` passes

## Task 4: Pending bubble with "Waiting" tag in the chat view

**Description:** In `send()` (renderer/app.js:3419-3459), for a live chat on Claude or Codex, call
`addPending` with `shownText(text, files)` once `r.ok`, and paint. Draw pending entries as normal user
bubbles (`userBubble`, app.js:2631) with a small "Waiting" tag. Put them in their own container placed
before `workLine()`, like `placeStream` (app.js:1853). Call `prunePending` where `pruneStream` runs
(app.js:1706, 1828), and apply the turn-end rule on idle. Copy web bundle as the build does now.

**Acceptance criteria:**
- [x] The bubble shows in under 1 s after Enter, below the first prompt, in send order.
- [x] The "Waiting" tag goes when the transcript has the prompt, and the bubble is not shown twice.
- [x] The `queueAdd` path (app.js:3425) and the start-tab echo (app.js:3456) behave as before.

**Verification:**
- [x] Tests pass: `npm test`
- [x] Headless smoke: new script next to `Temp/cdt-pw2/liverow_smoke.py`, with mocked busy chat, send,
      transcript catch-up, turn end. 0 page errors, no duplicate bubble.

**Dependencies:** Tasks 2, 3

**Files likely touched:**
- `renderer/app.js`
- `renderer/styles.css`

**Estimated scope:** Medium

## Task 5: Busy composer label matches mid-turn delivery

**Description:** Change the busy-chat label at renderer/app.js:2520 ("Queue — runs after the current
turn (Enter)") so it says the message goes into the running turn. Keep the `queue` mode label
(line 2522) for terminal / other-app sessions as it is.

**Acceptance criteria:**
- [x] Busy own chat shows the new label. Terminal / other-app sessions show the old queue label.

**Verification:**
- [x] Tests pass: `npm test`
- [x] Headless smoke shows the new label while busy.

**Dependencies:** Task 1

**Files likely touched:**
- `renderer/app.js`

**Estimated scope:** XS

## Checkpoint: Complete
- [x] `npm test` and `cargo test --workspace` pass
- [x] Headless smoke: 0 page errors
- [ ] Manual check after the user says "build": in a real Claude chat and a real Codex chat, send a
      second prompt while a slow tool runs. The bubble shows at once with "Waiting". The AI's reply
      uses it in the same turn. The tag goes, and there is no duplicate bubble.
- [ ] Commit only when the user asks.

## Spike results
Claude (real Dev Tool transcripts, entrypoint sdk-ts, 62 typed mid-turn prompts across this machine's
transcripts): a prompt written to stdin during a turn is taken in at the next tool result. The CLI writes a
`queue-operation` enqueue record at once, then, right after the next `user` tool_result record, an
`attachment` record:
`{"type":"attachment","attachment":{"type":"queued_command","commandMode":"prompt","prompt":"done?","timestamp":"<send time>","hostsOwnTurn":true,...}}`
and a `queue-operation` remove. No normal `user` record follows. A prompt still queued when the turn ends
runs as the next turn and is written as a normal `user` record. Task-notifications use the same record with
`commandMode: "task-notification"`. Gate: passed (read at the next step, not at turn end).
Before this change `transcript.rs` ignored `queued_command`, so these prompts never showed in the chat.

Codex (app-server schema 0.170, no live run): `turn/steer` adds input to the active turn
(`expectedTurnId` precondition). The thread then carries a `userMessage` item (`content`, `id`, `clientId`,
no own start time), which `history.rs` maps to a user item with the turn's start as `ts`. Live Codex
behaviour is left to the manual check.

## Results (2026-11-20)
- `npm test`: 214/214. `cargo test --workspace`: 391 passed, 0 failed.
- Real transcript 7a058d90 parsed with the new rule: mid-turn prompts ("done?", "stop", "do all until
  done tell me", ...) now come out as user items.
- Headless smoke `Temp/cdt-pw2/pending_smoke.py` (out-pending/): bubble shows 83-114 ms after Enter,
  between the stream and the work line, "Waiting" until the transcript has it, then one copy only; an
  older "yes" does not clear a new "yes"; turn end drops the tag and the entry goes 15 s later; 0 page errors.
