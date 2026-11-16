# Performance ledger

Read this before you try a performance change. It lists every attempt, including the ones that were reverted.

The 2026-11-03 entries were measured on the former Electron build. The CSS and WebGL costs carry over to the
Tauri build's WebView2 page; the Electron-only tools they name (`app.getGPUFeatureStatus()`, Chromium switches)
do not.

## 2026-11-03: idle CPU from looping CSS animations

**Symptom.** While a session was live, the installed app used about 30% of a core in one renderer and 40-78% in
the GPU process. Nobody was touching the app. The main process stayed under 1%.

**Cause.** The display runs at 144 Hz. Any infinite CSS animation that is on screen makes Chromium produce
144 frames a second in the renderer and the GPU process. The worst ones were the pulsing `span.live` dots,
the work-line shine and the stage-tab pulse. GPU compositing is on (ANGLE D3D11 on the RTX 4050). Check it
with `app.getGPUFeatureStatus()` a few seconds after start-up: an early call reports `disabled_software`
before the GPU process is ready.

**Method.** A bare Electron window loaded only `renderer/styles.css` plus test elements, with window occlusion
turned off (`--disable-features=CalculateNativeWinOcclusion --disable-backgrounding-occluded-windows`). CPU was
sampled every 2 s for 12 s per phase. The numbers below are renderer % + GPU-process % of one core. The idle
baseline was 0-0.7. Measuring in the full app was too noisy, because it reacts to live transcript writes and
a covered window stops painting.

| Idea | Before (sum, 2 reps) | After (sum, 2 reps) | Verdict | Why |
|---|---|---|---|---|
| `span.live` pulse (8 dots) `steps(12)` | 75-100 | 15-16 | kept | Box-shadow repaint now ~11 fps |
| Work-line shine `steps(24)` | 46-89 | 15-33 | kept | ~12 fps sweep; the star was already stepped |
| Stage-tab pulse `steps(8)` | 28-59 | 14-25 | kept | Loses the ease-in-out curve |
| Spinners (`.spin`, `.tool.run`, `.gh-spin`, `.gh-sync`) `steps(24)` | 27-38 | 4-29 | kept | 30 fps rotation; the result is noisy but never worse |
| `span.live` pulse on `::after` with transform/opacity | 75-100 | 25 | not used | Compositor-only still ticks at 144 Hz in the GPU process; steps is cheaper and changes no markup |
| Work-line shine as a masked sliding window (transform only) | 59 | 58 | reverted | Within noise. A moving text layer still costs a full frame at 144 Hz |
| Work-line shine moved by a JS `setInterval` at 12 fps | 46-89 | 32 | not used | Worse than `steps(24)` |
| `will-change` on the spinner or tab icon | - | no change | not used | Inside the noise |

## 2026-11-03: the Agents window (3D office)

**Symptom.** With the office open (10 desks), the window used about 77-93% of a core (renderer + GPU process)
at its fixed 30 fps.

**Cause.** Draw calls, not pixels. The scene had 988 meshes built from 4 geometries and 89 materials, so each
frame made 1,427 draw calls (shadow map + view) for only 35k triangles. `renderer.render` alone took 15.7 ms of
renderer CPU per frame. With the WebGL draw skipped, the frame loop cost 28%. With the loop stopped, it cost 3%.

**The scene is never still.** Nearly every pose has a small continuous motion (typing, breathing, gazing), the
rack LEDs blink, and idle agents walk about and play chess with each other. So "draw only when something
changes" would almost never skip a frame. Making each frame cheaper is the lever.

Method: `renderer.render` timed in-page (20 forced renders, `renderer.info.render.calls`), plus CPU sampled
per process during a CAS_WINDOW=agents run with window occlusion off.

| Idea | Baseline → Result | Verdict | Why |
|---|---|---|---|
| Static batching (renderer/office-batch.js): furniture merged into one mesh per material, rebuilt on relayout | 1,427 calls, 15.7 ms/frame → 678 calls, 2.9 ms/frame; CPU 77-93% → 32-57% | kept | 544 static meshes become 57. People, chess and effects stay separate (`userData.dynamic`) |
| 15 fps while calm (nobody walking, camera still, no chess or scuffle) | 28.8 → 27 fps average | reverted | Calm only ~27% of the time after settling; saves ~4% of a core, inside noise |
| Merge each person's parts per joint and material | 678 → 602 calls | reverted | People share few materials per joint; CPU change inside noise |
| Freeze the shadow map (`shadowMap.autoUpdate = false`) | no clear change | not used | Inside noise, and the people need live shadows |

**Still open.** The people (10 × ~44 parts, drawn twice) are now most of the 678 calls. The 64 chess squares
are separate meshes, because a highlight swaps their material.
