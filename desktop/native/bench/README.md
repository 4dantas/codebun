# Native (GPUI): fixtures and measurement

Paths are from `desktop/`.

## Fixtures

`ready.json` and `<scenario>.jsonl` are recorded data, ignored by Git. The repository has no
recorder, so `native/scripts/bench.py` and `native/scripts/redraw.py` only run where these files
already exist.

- `ready.json`: `snapshot`, `transcript` (400 synthetic rows), `sessions`
  (5 rows), `recordedAt` and `scenarioDurationsMs`. The recorded `ready` carries no sessions, which the
  host sends afterwards, so they are added here.
- `<scenario>.jsonl`: `{"offsetMs", "event", "payload"}` per line, `offsetMs` in ms from the call to `run()`.
- Merge as the app does: snapshot keys replace, `null` removes; transcript rows replace by id,
  `reset` drops the rows held, `firstVisibleMessageId` trims. Ignore nothing by `revision`: it is not monotonic
  here (the recording and the bench count separately).

The bench and replay readers also accept existing recordings with `t`, `durationsMs` and
the previous snapshot, transcript and session field names.

The interface draws feature views, agent marks and slash commands from what the host declares
(`snapshot.featureManifests`, `snapshot.plugins[].display` and the `slashCommands` event), so a
recording without them replays with no feature views, plain agent names and no slash commands.
`bun scripts/refresh-recording.ts native/bench/ready.json` writes the current declarations into a
recording; the replay sends its `slashCommands` key as the event before `ready`.

What is in them:

- The recording's query is empty, so the language is `en`, and **the principal starts busy**
  until `busy` turns it off at its end. 
- Besides the bench pushes there is an `activity` beat every 2.6 s. Replay it too. In a real
  run its phase relative to `run()` varies; here the first scenario starts 5.5 s after `ready`.
- Timers are ideal: no jitter, a 60 Hz frame in `switch` (16.667 ms + 400 ms per switch). In
  a live run `stream` slices its text by elapsed time, and `switch` waits for a real frame.
- Times such as `startedAt`, `at` and `createdAt` are relative to `recordedAt`. Show elapsed
  times as `recordedAt + time since ready`, or shift every timestamp on load.

## How a run measures

- **Driver:** waits for the first transcript row, then focus; memory with one window; then
  `busy`, `stream`, `steps`, `switch` **in sequence in the same process**, calling `__bench.forget()`
  and waiting 400 ms after each. A run is invalid if focus is lost, any frame had
  `window-inactive`, or there were no frames.
- **Scenarios**: `busy` 5 s of a turn with only animations; `stream` 8 000
  chars at 400/s, flushed every 80 ms, + 300 ms; `steps` 60 tool steps 50 ms apart; `switch` 60
  conversation switches 400 ms apart + 3 s.
- **Processes:** every non-zombie process whose environment carries this run's
  `CODEBUN_STATE_DIR`: launcher, `codebun-host`, any child. Mutter and Xwayland are **not**
  counted. The set (pid + start time) must be the same before and after a scenario.
- **CPU:** `utime + stime` from `/proc/<pid>/stat` (all threads), after − before, times
  `1000 / SC_CLK_TCK` (10 ms ticks), summed over the processes. It is CPU **ms for the whole
  scenario**, not a percentage.
- **PSS:** `Pss:` of `/proc/<pid>/smaps_rollup`, summed; after 4 s, 5 reads 0.3 s apart; with
  1 window (before the scenarios, principal busy), then 3 and 5.
- **Frames**: intervals between consecutive frame callbacks while `run()` is
  going. Sorted; percentile `p` is `sorted[ceil(p·n) − 1]`; `over33Pct` is the share of intervals
  above 33 ms. This is frame cadence, not paint time.
- **First row:** launch to the frame after the first transcript row.
- **Rounds:** 5 (`--rounds`), each a fresh launch and profile. PSS: median of the 5 reads within
  a launch, then median of the 5 launches. CPU, p50, p95 and over-33: median of the 5 launches,
  per process and for the total separately.

## Native runner

From `desktop/native/`, build once and run the five native rounds:

```sh
scripts/build.sh release
systemd-run --user --scope -q -p MemoryMax=3G -p MemorySwapMax=0 \
  python3 -B scripts/bench.py --verify-frames --screenshot bench .out/bench-gpui
```

Each launch opens one window whose content is 1360 × 860 logical at scale 1 (the
X11 window is 1400 × 900: gpui-component draws a 20 px shadow inside it), on a new private
1920 × 1200 mutter display with XWayland. The runner checks GPUI's viewport and GPU adapter, rejects
software rendering, and sets keyboard focus on the private X11 window. The driver clears
Mutter's automatic maximization and sets the viewport size before measuring. It requires
the window to stay focused and visible. With `--screenshot`, it
captures the first round's ready state before any timed scenario.

`--bench <fixtures>` loads the recordings before measuring. In one process it replays
`busy`, `stream`, `steps`, and `switch` against monotonic deadlines using the fractional times
in the fixtures. Equal timestamps are applied in one model update. Each measurement lasts
through `scenarioDurationsMs[name]`, including the last push when it falls on that boundary. After
the measurement, the runner reapplies only the ready transcript and waits 400 ms.

The binary reports lifecycle events on stderr. The Python driver acknowledges each
measurement boundary on stdin after taking its samples. It scans the
processes as above and counts the CPU time of all threads in the marked process set, excluding
mutter and XWayland. The one-window PSS follows five reads after a 4 s settle, with
0.3 s between reads. The end-of-scenario PSS is a separate single read, taken after the CPU
sample and before resetting the transcript. The preloaded replay data contributes to PSS.

The output directory contains `samples.jsonl` with the scenario and one-window
PSS records, including per-process CPU counters, and a log for each round. The console table
reports medians across launches in CPU ms per scenario, PSS MiB, frame p50 and p95 in ms,
and percentage of intervals above 33 ms. The startup record times the first frame after the
model is ready and fixture parsing is complete. The driver launches only GPUI and summarizes
all completed rounds in its output directory.

### Frame cadence

On X11, GPUI's `start_refresh_loop` (`gpui-pre-linux`'s `linux/x11/client.rs`) schedules ticks
at the XRandR mode's refresh interval while the window is visible. GPUI drains
`Window::on_next_frame` callbacks on that tick before the draw decision. The sampler records
`Instant::now()` in one callback and re-registers itself. `request_animation_frame` would
invalidate a view and change the work being measured.

This is the native rendering-opportunity cadence. The sampler does not measure compositor
presentation timestamps. Percentiles use the nearest-rank formula, with the
first callback providing the starting timestamp. `--verify-frames` runs after the first
round's measurements. It counts render calls in a static view for one second with and
without the sampler, then checks that a 50 ms pause on the UI thread produces an interval
above 33 ms.

### Scope

The benchmark runs the interface without the Bun host. This runner covers one window. Per-draw CPU profiling
is outside this runner.
