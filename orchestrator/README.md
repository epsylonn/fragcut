# FragCut orchestrator

Turns a CS2 demo into a highlight video using free, open tools:

```
demo.dem ──(core plan)──▶ plan.json ──(hlae-script.mjs)──▶ fragcut_render.js
                                                               │
                      upstream HLAE.exe + CS2 ─────────────────┘  (frames + game audio per clip)
                               │
                               ▼
     takes/<clipId>/00000.tga ... + audio.wav ──(FFmpeg)──▶ encoded/<clipId>.mp4 ──(concat)──▶ out.mp4
```

The recording component is **upstream HLAE** (AdvancedFX, MIT) driven through its public
`mirv_script` + `mirv_streams` interfaces, plus **FFmpeg** for encoding.
The desktop UI lives in `../ui` and the demo parser / highlight planner in `../core`.

## Requirements

| Component | Notes |
|---|---|
| Windows + CS2 (Steam) | `cs2.exe` is auto-detected in common Steam library paths, or pass `--cs2` / `FRAGCUT_CS2_EXE`. **Steam must be running and logged in** — CS2 started directly without Steam records nothing and exits; `render.mjs` aborts early when `steam.exe` is not running (`--no-steam-check` disables this). It also aborts when a `cs2.exe` is already running, because the capture starts its own instance (`--allow-running-cs2` skips that check). |
| Upstream HLAE | `HLAE.exe` + `x64\AfxHookSource2.dll`; pass `--hlae` / `FRAGCUT_HLAE_EXE` or put it on `PATH` |
| FFmpeg | `ffmpeg` on `PATH`, or `--ffmpeg` / `FRAGCUT_FFMPEG_EXE` |
| Node.js ≥ 18 | runs `render.mjs` (no npm dependencies) |
| Core binary | build once: `cd ../core && go build -o fragcut-core.exe .` |
| Demo file | A CS2 match demo whose network version the installed CS2 accepts. Demos that are too old are rejected by CS2 with `NETWORK_DISCONNECT_REPLAY_INCOMPATIBLE`. `render.mjs` launches CS2 with `-condebug` and, if nothing was recorded, reads `game\csgo\console.log` to report this. |

## Usage

```powershell
# quick check without launching anything (writes plan.json + fragcut_render.js, prints commands)
node render.mjs --demo "C:\demos\match.dem" --out "C:\out\highlight.mp4" --dry-run

# full render
node render.mjs --demo "C:\demos\match.dem" --out "C:\out\highlight.mp4" --hlae "C:\Tools\HLAE\HLAE.exe"

# common tuning
node render.mjs --demo match.dem --out hl.mp4 --hlae C:\Tools\HLAE\HLAE.exe `
  --fps 60 --width 1920 --height 1080 --max-clips 8 --pre-seconds 2 --post-seconds 2.5 `
  --crf 18 --preset medium --keep

# pick highlights explicitly: list every candidate, edit the plan, render only the kept clips
..\core\fragcut-core.exe plan --demo match.dem --max-clips 0 --out my-plan.json
node render.mjs --plan my-plan.json --out picked.mp4 --hlae C:\Tools\HLAE\HLAE.exe
```

With `--plan`, the clips in the plan file are rendered in file order; `--fps`, `--width`,
`--height` and `--spec-mode` override the plan's values. This is what the UI uses: it lists
every highlight, lets the user tick the ones they want and passes the picked clips as a plan.

Planning flags (passed to `core plan` when rendering with `--demo`):

| Flag | Default | Meaning |
|---|---|---|
| `--max-clips <n>` | 8 | Maximum number of highlights (0 = unlimited) |
| `--pre-seconds <f>` / `--post-seconds <f>` | 2.0 / 2.5 | Pre-roll before the first kill (and before every kill after a jump cut) / post-roll after the last kill (and after every kill before a jump cut) of a highlight |
| `--skip-gap-seconds <f>` | 1.5 | Cut pauses inside a multi-kill highlight: when the dead time between two consecutive kills (the gap minus post-roll and pre-roll) is longer than this, the highlight is split into parts and the video jumps straight from the post-roll of one kill to the pre-roll of the next. `0` = keep the highlight continuous |
| `--fps <n>` | 60 | **Output video fps**. Capture is always locked to the demo tick rate (one frame per tick) and resampled to this fps in FFmpeg |
| `--width <n> --height <n>` | 1920×1080 | Output resolution |
| `--spec-mode <n>` | 2 | Observer mode sent with `spec_player` (2 = in-eye POV) |
| `--weapons <list>` | any | Only include kills with these weapons: comma-separated names or categories (`awp`, `sniper`, `rifle`, `pistol`, `smg`, `shotgun`, `lmg`, `knife`, `grenade`, `zeus`, `deagle`, `scout`) or substrings (`ak`, `m4a1`, ...) |
| `--include-deaths` | off | Also create victim-POV clips for deaths (kind `death`; a death inside the victim's own kill highlight joins it as `mixed`) |
| `--include-teamkills` | off | Include team kills |
| `--min-kills <n>` | 0 | Keep only highlights with at least n kills |
| `--sort timeline\|score` | timeline | `score` ranks multi-kills, opening and trade kills, headshots, no-scope, wallbang, through-smoke, blinded and airborne kills first, then truncates to `--max-clips` (best clip first) |

Other flags: `--plan-only`, `--plan <plan.json>`, `--work <dir>`, `--format tga|bmp`,
`--crf <n>`, `--preset <name>`, `--no-audio`, `--no-trueview`, `--timeout <s>`,
`--hlae-arg <arg>` / `--cs2-arg <arg>` (repeatable), `--no-steam-check`, `--allow-running-cs2`,
`--freeze-timeout <s>`, `--keep`, `--debug-tick`, `--dry-run`, `--help`.

Exit code is non-zero on error; progress goes to stderr, `--dry-run` JSON goes to stdout.

## Self-test (no CS2 / no HLAE needed)

```powershell
node test/selftest.mjs --ffmpeg "C:\ProgramData\chocolatey\bin\ffmpeg.EXE"
```

Runs the whole chain offline: synthetic 3-clip plan (tick-locked `recordFps: 64`, `outputFps: 60`, incl. an overlapping out-of-order clip that forces a backward seek) →
`generateHlaeScript` → `test/mock-hlae.mjs` (a fake `mirv` object that executes the generated script,
writes real 64×36 TGA frames and a synthetic `audio.wav` per take) → `encodeTake` → `concatClips` →
`out.mp4`, plus checks for the launcher argument builders, the setup commands, the 5 s seek lead,
`detectSequence` (padded/unpadded), the 64→60 fps resample, the AAC audio stream, audio/video length
matching and the duration, plus `freezeDecision` (the hung-CS2 watchdog: warn at 15 s without a
new frame, kill at 60 s, startup grace before frame 1, disabled at 0). The mock can also inject faults (5th argument: `{"pauseAtTick": ...}`
pauses the demo once, `{"stallAtTick": ...}` freezes it): the selftest checks that a paused demo is
resumed (`demo_resume`, logged once), that a stalled demo is detected, the script quits and
`parseScriptDiagnostics` / `trimFrozenFrames` drop the frozen frames, and that a take with a missing
frame number is compacted (`compactSequence`) and still encodes. `--keep` keeps the temp dir.

## What each step does

1. **Plan** — `fragcut-core.exe plan --demo <dem> --out plan.json ...`
   Parses the demo (demoinfocs-golang) and emits a `RenderPlan`:
   - Every kill becomes a POV event for the killer (`kind: kill`), every death (with `--include-deaths`)
     a POV event for the victim (`kind: death`). Bomb explosions (no player POV) and suicides are skipped.
   - A highlight is one player's kills in one round (SteamID when known, else lower-case name) -
     the unit the game counts as a multi-kill (2K, 3K, 4K, ACE) - so all of that player's kills in
     that round belong to one highlight, however far apart they are. Highlights are `multi-kill`
     (2+ kills), `kill`, `death`, or `mixed` (`kill+death`).
   - **Pause skipping (jump cuts):** when the dead time between two consecutive kills of a
     highlight - `(nextKill - pre) - (prevKill + post)`, i.e. the gap minus post-roll and pre-roll -
     is longer than `--skip-gap-seconds`, the highlight is cut into parts: the video plays the
     post-roll after the earlier kill and jumps straight to the pre-roll before the next one.
     Each part is a normal clip `[firstKill - pre, lastKill + post]` clamped to round boundaries
     and demo bounds, with its own take; parts of one highlight share `highlightId` and carry
     `part` / `parts` (1-based). They are emitted adjacent and in order, so the renderer records
     and joins them into one jump-cut highlight. Kills whose dead time is at most the threshold
     stay in the same part (continuous playback). `--skip-gap-seconds 0` disables splitting.
   - A death (with `--include-deaths`) joins the victim's own kill highlight when it falls inside
     one of its parts, otherwise it becomes a standalone victim-POV clip `[death - pre, death + post]`
     (a death during a skipped pause is standalone).
   - Each event has a score (kill 10, headshot +4, no-scope +5, wallbang +3, through smoke +2,
     blinded +2, airborne +2, victim airborne +1; death 2; multi-kill bonus +20 per extra kill;
     opening kill +3, trade kill +2). Opening = the first non-team kill of the round; trade =
     the kill avenged a teammate's death (both are flags on the kill, `opening` / `trade`, and
     the first kill of each round gets the opening bonus even when the round's first kill was a
     team kill, which does not take the slot).
   - Every clip carries the per-kill breakdown (`kills[]`: opponent, weapon, headshot / no-scope /
     wallbang / through-smoke / blinded / airborne flags), the target's side (`targetSide`) and
     match metadata (`scoreCt`, `scoreT`, `rounds`, `durationSeconds`, `matchDate`), which the UI
     uses for the highlight picker.
   - Highlights are put in timeline order, filtered by `--min-kills` (kills in the whole
     highlight), optionally sorted by score (`--sort score`) and truncated to `--max-clips`
     (highlights, not parts); every part carries the highlight's score and reason. The parts are
     then flattened into `clips[]` in highlight order, numbered `clip-0001`, `clip-0002`, ...
     (part ids name the take folders) and grouped as `hl-0001`, `hl-0002`, ...
   - `recordFps` is locked to `round(tickRate)` (64 for 64-tick demos); `outputFps` is `--fps`.

2. **Script generation** — `hlae-script.mjs` embeds the plan into a HLAE `mirv_script` JS file.
   State machine per frame (`mirv.events.clientFrameStageNotify`, `curStage === 0 && isBefore`):
   - `init`: once `mirv.isPlayingDemo()`:
     - `demo_ui_mode 0` (hides the CS2 demo playback bar), `cl_trueview_show_status 0`,
       `cl_trueview_show_doa_predictions 0` (hide TrueView overlays),
     - `cl_demo_predict 2` — **TrueView on even when the demo's network version differs from the
       client's** (default CS2 behaviour is `1` = only when versions match; `--no-trueview` sends `1`),
     - `mirv_streams add normal normal`, `mirv_streams edit normal settings afxClassic`,
       `mirv_streams settings edit afxClassic path "<work>\takes\{TAKE}\{SEQUENCE_NR}.{EXT}"`,
       `mirv_streams record format tga|bmp`, `mirv_streams record fps <recordFps>`,
       `mirv_streams record startMovieWav 1` (game audio; `0` with `--no-audio`),
     - `host_framerate <recordFps>`.
   - `seek`: if the playhead is not just before the clip start (before it, or already past its start
     for overlapping/out-of-order clips), `mirv_skip tick to <startTick - 5s>` (retry logic; a clip
     whose seek never takes and whose end is passed is logged as missed).
   - `arm`: ~0.25 s before `startTick`, select the target with `spec_player <entityIndex>`
     (matched by SteamID first, then sanitized/raw name; falls back to `spec_player "<name>"`) and
     `spec_mode <specMode>`; keeps re-checking the spectated player via `getObserverTargetHandle()`
   - `recording`: at `startTick` → `mirv_streams record take <clipId>` + `mirv_streams record start`;
     at `endTick` → `mirv_streams record end`; then next clip
   - pause / stall: when `mirv.isDemoPaused()` is true the script sends `demo_resume` (first
     frame and then every 30 frames while paused, logged once); when the demo tick has not
     advanced for `stallLimitFrames` frames the script logs
     `[fragcut] clip <id>: stalled at tick <t> frozen=<n>`, ends the take, logs `finished: demo
     stalled` and quits. `render.mjs` reads that line from the console log after the run
     (`parseScriptDiagnostics`) and trims the frozen tail of that take (`trimFrozenFrames`).
   - after the last clip → `quit`

   **Why the capture is tick-locked (`host_framerate 64`, not 60):** CS2's demo is 64 ticks/s.
   With `host_framerate 60` the client advances the demo tick irregularly (some frames +2 ticks,
   then a duplicate 0-delta frame) and `mirv_streams` drops the extra frames — the video judders,
   plays ~6.7 % fast, and kills land off the crop. At `host_framerate <tickRate>` every rendered
   frame advances exactly one tick (verified with `--debug-tick`: frame *i* = tick `startTick + i`).
   The 64 fps frames are converted to the requested output fps by FFmpeg's `fps` filter.

   **Why the seek lead is 5 s:** about 2–3 s after any skip, CS2's demo player re-syncs itself
   (`Demo Skipping: skipping to demo tick (current-1) ... from full packet 1`, stalling ~1 s and
   replaying a tick), which during recording caused freezes/rewinds and misplaced kills. Seeking
   5 s before `startTick` makes that re-sync happen in the pre-roll, before recording starts.

3. **Record** — launches upstream HLAE with
   `-noGui -autoStart -noConfig -afxDisableSteamStorage -customLoader -hookDllPath <hook> -programPath <cs2> -cmdLine "<...>"`,
   where the CS2 command line is
   `-insecure -novid -width W -height H -sw -condebug +demo_ui_mode 0 +mirv_script_load "<script>" +playdemo "<demo>"`.
   HLAE.exe with these flags is only a launcher: it starts cs2.exe suspended, injects the hook DLL,
   resumes it and exits within a few seconds. `render.mjs` therefore waits for the newly started
   `cs2.exe` process(es) to exit (the script sends `quit` after the last clip) or for `--timeout`,
   logging progress (elapsed time, frame count) every 15 s. HLAE stdout/stderr go to `<work>\hlae.log`;
   the cs2.exe process tree is killed on `--timeout`. `-condebug` makes CS2 write its console to
   `<cs2 dir>\..\..\csgo\console.log` (outside the work dir; overwritten on every CS2 start).
   Freeze watchdog: while `cs2.exe` runs the orchestrator counts the frame files once a second.
   If no new frame has been written for 15 s it logs a warning; after `--freeze-timeout` seconds
   (default 60; 0 = off; before the first frame the grace is that plus 90 s for demo load and
   script setup) it treats the game as hung, logs `warning: cs2.exe is frozen ...`, kills the
   cs2.exe process tree and continues with audio collection and encoding, so the video contains
   the clips recorded so far (the cut-off take is marked PARTIAL, the report has
   `recording.frozen: true`). A frozen game cannot run the HLAE script, so this wall-clock
   watchdog is the only thing that can recover the run.

4. **Audio** — HLAE records game audio through CS2's `startmovie ... wav` and redirects the WAV to
   its default `startMovieWavPath` `{RECORD_PATH}\{TAKE}{TAKE_NUMBER}\audio.wav`, i.e.
   `<cs2 cwd>\untitled_rec\<take><takeNr>\audio.wav`; HLAE prints one `Recording to "<dir>"` line
   per take in the CS2 console. After the run `collectTakeAudio` maps each line to its clip, copies
   `audio.wav` to `<work>\takes\<clipId>\audio.wav` and removes the folder it created in the game
   directory. (If a WAV is missing, the clip gets silent AAC so the concat stays valid; `--no-audio`
   disables audio entirely.)

5. **Encode** — for every clip, the frames in `<work>\takes\<clipId>\` are detected
   (padded or unpadded sequence numbers, `tga`/`bmp`; a take with missing numbers is compacted
   into `takes\<clipId>\_seq` first, hard-linked when possible) and encoded with
   `ffmpeg -framerate <recordFps> -start_number <first> -i <pattern> [-i audio.wav]
   [-vf fps=<outputFps>] -map 0:v:0 -map 1:a:0 -c:a aac -b:a 192k -ar 48000
   -af apad=whole_dur=<D> -t <D> -c:v libx264 -preset <preset> -crf <crf> -pix_fmt yuv420p
   -movflags +faststart`, where `D = round(frames × outputFps / recordFps) / outputFps` is the
   exact output video length, so the audio never runs past the video (the `fps` filter emits
   `round(N × outputFps / recordFps)` frames). Missing takes are skipped with a warning; a take
   much shorter than its tick range is reported as PARTIAL. `takes/` and `encoded/` are wiped
   at the start of every run and `<work>\render-report.json` records what happened.

6. **Concat** — FFmpeg concat demuxer with `-c copy` into `<work>\final.mp4` (single clip is
   copied directly). Only after that succeeds is `final.mp4` renamed over `--out`, so an existing
   video is replaced atomically and a failed or cancelled run never leaves a half-written `--out`
   (a destination that cannot be replaced, e.g. one open in a player, is reported as such). The
   work directory is removed afterwards unless `--keep` is passed.

## Work directory layout (`--keep`)

```
<out>.fragcut-work/
  plan.json              RenderPlan from core (or the --plan file)
  fragcut_render.js      generated HLAE mirv_script
  hlae.log               HLAE/CS2 console output
  takes/clip-0001/00000.tga ...   recorded frames (afxClassic)
  takes/clip-0001/audio.wav       game audio for the take (startMovieWav)
  encoded/clip-0001.mp4  per-clip encodes (video + AAC audio)
  concat.txt             FFmpeg concat list
  final.mp4              joined video, renamed over --out once complete
  render-report.json     per-clip encode status + audio collection
```

## RenderPlan schema (core `plan`)

```jsonc
{
  "version": 1, "generator": "fragcut-core 0.2.0",
  "demoPath": "...", "demoName": "...", "mapName": "de_mirage",
  "tickRate": 64, "durationTicks": 123456,
  "recordFps": 64,          // capture fps, locked to tickRate (one frame per tick)
  "outputFps": 60,          // encoded video fps (--fps)
  "width": 1920, "height": 1080, "specMode": 2,
  "matchDate": "…", "scoreCt": 4, "scoreT": 13, "rounds": 17, "durationSeconds": 1580.1,
  "clips": [{
    "id": "clip-0001",
    "highlightId": "hl-0001",  // all parts of one highlight share this
    "part": 1, "parts": 3,     // 1-based part number / number of parts (jump cuts = parts - 1)
    "kind": "kill" | "death" | "mixed",
    "reason": "kill" | "multi-kill" | "death" | "kill+death",
    "startTick": 1000, "endTick": 1320, "focusTick": 1100, "roundNumber": 1,
    "targetName": "player", "targetSteamId": "7656...", "targetSide": "T" | "CT",
    "victimNames": ["a"], "weapons": ["AK-47"], "killTicks": [1100],
    "deathTicks": [], "headshots": 0, "score": 14,
    "cameraMode": "pov",
    "kills": [{
      "kind": "kill", "tick": 1100, "opponent": "a", "weapon": "AK-47",
      "headshot": true, "noScope": false, "wallbang": false, "throughSmoke": false,
      "blinded": false, "airborne": false, "penetrated": 0,
      "opening": false, "trade": true
    }]
  }]
}
```

## Verification status

The pipeline was verified end-to-end against upstream HLAE 2.193.2 + CS2 + Steam (logged in) on
real demos, including the UI-driven flow: a plan with the chosen clips renders to an mp4 with the
expected frame count (one recorded frame per demo tick), non-silent AAC audio and tick-aligned
kills. Confirmed on those runs:

- **TrueView forced on an older demo:** `cl_demo_predict=2` → `TrueView active for slot …`; the
  in-eye POV frames include the viewmodel/HUD and no TrueView status text.
- **Re-sync lands in pre-roll:** seek to `startTick − 320` (5 s); CS2's `Demo Skipping` fires
  before recording; no `Demo Skipping` during a recording.
- **Tick-locked capture:** frame counts equal the tick counts of each clip; kills land at the
  expected output frame (pre-roll × fps).
- **Audio:** each clip gets its WAV (collected from the CS2 console `Recording to` lines; the
  temporary `untitled_rec` folder in the game dir is removed afterwards) and the final mp4 has a
  non-silent AAC track.
- **Backward seeks** (overlapping / out-of-order clips, e.g. score ordering) are handled by the
  script's seek-back logic.

Verified offline (no CS2):

- `node test/selftest.mjs --ffmpeg <ffmpeg>` passes all checks: generated script parses and runs
  against the mock `mirv` object (seeks with the 5 s lead, `cl_demo_predict 2`, `startMovieWav 1`,
  `host_framerate 64`), real FFmpeg resamples 64→60 fps, muxes the synthetic WAV as AAC,
  concatenates, and the result is a decode-clean H.264 + AAC mp4 whose duration matches the
  tick-locked capture.
- `core plan` on a 17-round demo (2.5 s) lists 80 candidate highlights (2×4K, 10×3K, 20×2K, 48
  single kills) with per-kill details; bomb explosions are filtered out. On a 29-round demo the
  per-player multi-kill counts equal the match stats (e.g. one player: 1×4K, 3×3K, 8×2K, 0×5K).
- **Pause skipping** on the 29-round demo: 135 highlights in 183 parts (41 highlights have jump
  cuts). The same player's 4K (kill gaps 4.8 / 13.3 / 17.5 s) becomes 3 parts of 9.3 + 4.5 + 4.5 s
  = 18.3 s (was 37.6 s continuous, 21.85 s skipped); the 3Ks go 28.0 → 13.5 s, 58.9 → 13.5 s and
  23.0 → 11.1 s; the 2Ks with gaps 3.7 s and 5.95 s stay continuous (one part).
  `--skip-gap-seconds 0` gives 135 parts (one per highlight) and the same kill set per highlight;
  `--min-kills 2` keeps 54 highlights (102 parts); `--include-deaths` gives 322 highlights
  (370 parts): 115 kill / 20 mixed / 187 death; `--sort score --max-clips 8` yields 8 highlights
  in 19 parts, parts adjacent.
- **Round-winning kills are captured:** the post-roll is clamped to the round's official end
  (RoundEnd → RoundEndOfficial, 7 s in this demo), not to the RoundEnd tick. A round-winning kill
  fires on the RoundEnd tick itself, so the old clamp ended the clip exactly on the kill tick and
  the recorded frames stopped one tick before the kill. 24 of the 208 kills in the demo are at the
  RoundEnd tick; all of them now have post-roll (the 4K's last part is 30335–30623, kill at
  30463). A kill in the round-end period is kept too (one death clip that used to fall outside the
  old clamp).

## Desktop UI

`ui/` — Rust + Tauri v2 window that runs this orchestrator (`cargo build --release`,
no npm / tauri-cli needed). See `../ui/README.md`.

## Distribution build

`node fetch-tools.mjs` downloads the pinned upstream tools (HLAE 2.193.2, Node.js 24.24.0,
FFmpeg essentials; SHA-256 checked) into `tools/` (git-ignored).
`node build-dist.mjs [--no-build] [--no-runtime] [--zip] [--out <dir>] [--tools <dir>]
[--node <exe>] [--ffmpeg <exe>]` then assembles the standalone product in `dist/fragcut/`
(UI exe, core exe, orchestrator scripts, bundled `runtime/node.exe`, upstream HLAE under
`tools/hlae/`, FFmpeg under `tools/ffmpeg/`, `README.txt`, `THIRD-PARTY-NOTICES.txt`), and with
`--zip` also `dist/fragcut-0.4.0-win64.zip`. When a signing certificate is configured
(`FRAGCUT_SIGN_PFX` + `FRAGCUT_SIGN_PFX_PASSWORD`, or `FRAGCUT_SIGN_THUMBPRINT`) the build also
signs `fragcut.exe` and `core/fragcut-core.exe` with `signtool.exe`; without one the build is
unsigned and says `code signing: skipped`. The UI finds the bundled tools relative to its own
exe, so the folder can be moved or unzipped anywhere; only Steam + CS2 stay external.

## Licenses

- HLAE / AdvancedFX: MIT (upstream; bundled unmodified in the dist folder, not in the source tree).
- FFmpeg: GPLv3 for the gyan.dev essentials build (bundled in the dist folder, not in the source tree).
- CS2 / Steam: not included; you must own and install the game.
- FragCut: MIT (see `../LICENSE`); `THIRD-PARTY-NOTICES.txt` in the dist folder lists the bundled components.
