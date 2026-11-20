# Implementation Plan: Second prompt shows at once (mid-turn prompt)

## Overview
In a Dev Tool chat that is still running, a second prompt must show in the chat the moment the user
presses Enter. It is a normal user bubble below the first prompt, with a small "Waiting" tag. The prompt
goes into the running turn (Claude and Codex), so the AI reads it at its next step. The tag clears when
the AI has read it. The bubble never shows twice once the transcript catches up.

Confirmed intent (interview, 2026-11-20):
- AI reads the second prompt mid-turn, like Claude Code CLI.
- Engines: Claude and Codex.
- Look: normal bubble, small "Waiting" tag until read.
- Out of scope: the send_queue.rs "Queued" panel (terminal / other-app sessions), interrupting the
  first turn, editing a waiting prompt.

## What the code does now
- Delivery is already mid-turn on both engines:
  - Claude: `send_with` (src-tauri/crates/cdt-claude/src/claude.rs:1030) finds the live chat and calls
    `push_text`, which writes the user message to the CLI's stdin at once.
  - Codex: `turn` (src-tauri/crates/cdt-codex/src/chats.rs:585) sends `turn/steer` while busy.
- Display is the gap. `send()` in renderer/app.js:3419-3459 echoes the text at once only for a new
  chat's start tab (`t.start.shown`, line 3456). An existing session shows the prompt only when the
  transcript has it.
- The Claude CLI records a prompt it takes in mid-turn as an `attachment` record with
  `attachment.type = "queued_command"` and `attachment.prompt` (text or content blocks). Found 12 such
  records in this project's own transcripts. `cdt-logic/src/transcript.rs` has no `queued_command`
  handling, so the chat view most likely never draws those prompts as user bubbles.
  `cdt-logic/src/interpret.rs:91` reads the type only for task-notifications.
- The busy composer label (app.js:2520) says "Queue — runs after the current turn (Enter)", which does
  not match mid-turn delivery.

## Architecture Decisions
- Pending bubbles live in a pure store in `renderer/lib/chat-rules.js`, next to the stream store
  (`applyStream` / `pruneStream`), so the rules are unit-testable with `node --test`.
- One prune rule does two jobs: a pending entry goes when a transcript user item matches it. That clears
  the "Waiting" tag and prevents the duplicate. No new backend "read" event, unless Task 1 shows the
  transcript lags consumption by more than a few seconds.
- Matching is in order and count-based, for user items after the entry's `at`, so two identical
  prompts ("yes", "yes") do not clear each other. The "Attached files" trailer is normalized the same
  way `shownText` (app.js:3463) builds it.
- Pending bubbles get their own container, placed like `box._stream` before `workLine()` (app.js:1651,
  1853). They do not go inside the stream container, where assistant blocks would interleave with them.
- The entry is added only on `r.ok`. A failed send (for example Codex "still starting the last message")
  keeps the draft, as now, and adds no bubble.
- The `queueAdd` branch (app.js:3425) stays as it is.
- Work on a new branch `feat/mid-turn-prompt` from `main` (live-running-row work is already in `main`,
  f2ed153). Every push to `main` auto-releases, so nothing goes to `main` until the user asks. The
  uncommitted tab-tooltip edit in renderer/app.js stays as it is.
- Owner of every step: lead. My Agent Centre is not a Bantu2U repository, so the bantu-* routing does
  not apply.

## Task List
Tasks and acceptance criteria: `tasks/mid-turn-prompt/todo.md`.

### Phase 1: Prove delivery (gate)
- [ ] Task 1: Spike: how Claude and Codex take in a mid-turn prompt, and how the transcript records it

### Checkpoint: Gate
- [ ] Claude reads a stdin prompt at its next step, not only at turn end. If it reads it only at turn
      end, stop and tell the user before Task 2: this breaks the confirmed intent.

### Phase 2: Transcript and pending store
- [ ] Task 2: Transcript shows mid-turn prompts (`queued_command`) as user items
- [ ] Task 3: Pending-prompt store in chat-rules.js with tests

### Checkpoint: Foundation
- [ ] `cargo test --workspace` and `npm test` pass

### Phase 3: Chat view
- [ ] Task 4: Pending bubble with "Waiting" tag in the chat view
- [ ] Task 5: Busy composer label matches mid-turn delivery

### Checkpoint: Complete
- [ ] `npm test`, `cargo test --workspace` pass; headless smoke has 0 page errors
- [ ] Manual check in the real app after the user says "build"

## Risks and Mitigations
| Risk | Impact | Mitigation |
|------|--------|------------|
| Claude CLI in stream-json mode holds a stdin prompt until the turn ends | High | Task 1 gate. Stop and ask the user before any UI work. |
| Transcript records the prompt only when consumed, seconds after send | Med | Correct by design: "Waiting" shows until then. Task 1 measures the lag. |
| Claude never writes the prompt as a normal `user` record (only `queued_command`) | High | Task 2 maps `queued_command` to a user item, else the tag never clears. |
| Codex steered input shows in the transcript in a shape the prune rule does not match | Med | Task 1 records the shape. Task 3 tests cover it. |
| Prompt never consumed (turn errors or is stopped) | Med | When the turn ends and the transcript has no match, drop the "Waiting" tag and keep the bubble until the next transcript load. Covered in Task 3. |
| Identical prompts clear each other | Low | Count-based in-order matching, Task 3 test. |

## Open Questions
- If Task 1 shows Claude reads the prompt only at turn end: keep "show at once" and accept after-turn
  reading, or find another way into the running turn? User decides.
