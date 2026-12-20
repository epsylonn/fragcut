# FragCut desktop UI (Rust + Tauri v2)

A native desktop window around the planner (`core/fragcut-core.exe plan`) and the Node
orchestrator (`orchestrator/render.mjs`). It does not contain any analysis or rendering logic
itself: it locates the tools, runs the planner to list every highlight in a demo, lets you pick
the ones you want, spawns `node render.mjs --plan ...`, streams the log and can cancel the run.
Cancelling kills the `node` process tree, the `cs2.exe` the render started (tracked by the pid
printed in the log, plus a sweep for `cs2.exe` processes that were not running before the
render - HLAE only launches the game and exits, so CS2 is not a child of node) and removes the
`<out>.fragcut-work` folder. Only one instance runs at a time (a second launch brings the
existing window to the front and exits), and closing the window during a render asks first,
then stops CS2, removes the work folder and quits. The output is written to
`<work>\final.mp4` and moved over the chosen path only when complete; an existing video is
replaced only after the user confirms.

```
ui/
  dist/                 frontend (plain HTML/CSS/JS, loaded from disk - no bundler, no CDN)
    index.html  style.css  app.js
  tools/
    make-icon.ps1       regenerates the app icon (vector-drawn at every size, PowerShell 5.1 + GDI+)
  src-tauri/
    Cargo.toml  build.rs  tauri.conf.json
    capabilities/default.json
    icons/              icon.ico (16-256 px) + 32x32.png, 128x128.png, icon.png (512)
    src/main.rs         Rust backend (commands below)
```

## Workflow

1. **Open a demo.** Drop a `.dem` on the window (or click the drop zone / *Browse*). The last
   demo is re-opened automatically on the next start (the analyzing view is shown straight
   away; if the file is gone the empty view comes back quietly and the stale path is forgotten).
   The CS2 replays folder is offered as a shortcut. A failed open of another demo never
   replaces the demo already loaded: the error view offers *Back to &lt;demo&gt;* (and
   *Open Setup* when a tool is missing), and `lastDemo` stays on the open demo.
2. **The demo is analysed** with `fragcut-core plan --max-clips 0` (takes a few seconds). The
   result is a list of every highlight - kills, multi-kills, deaths, kill+death sequences -
   with round, game time, victims, weapons, headshots, wallbangs, no-scopes, etc.
3. **Pick highlights.** The picker shows the match strip (map, score, rounds, duration) and a
   row per highlight:
   - player filter (starts on the local Steam account, marked *· you*, when it appears in the
     demo; the tally next to it shows that player's ACE/4K/3K/2K/1K count), search box (player,
     victim, weapon, round, tags such as `ace`, `3k`, `hs`, `opening`, `trade`, `wallbang`; press
     `/` to focus; the × in the box or `Esc` clears). Every word of the query must match the
     start of a word, so `r1` is round 1 only (not rounds 10-19) while `nigh` still finds
     `NightOwl`; sort by *Best first* or *Timeline*;
   - an empty list says why: no kills in the demo, no highlights for the selected player, or
     the query matches nothing - when other players have matches for the query it says how many
     and offers *Search all players (N)*; a *Clear search* button is always offered for a query;
   - *Clear* (quick pick) stays enabled when nothing is shown so a selection can still be
     cleared; the sidebar summary notes how many selected highlights are hidden by the filter
     (`N not shown by the filter`); a disabled *Render* button carries the reason in its
     tooltip (no demo, analyzing, missing tools, nothing ticked);
   - row tags: multi-kill count / `ACE`, `Opening` (first kill of the round), `Trade` (avenged a
     teammate), `HS`, `No-scope`, `Wallbang`, `Smoke`, `Blind`, `Air`, `Kill + death` / `Death`;
   - quick picks: *Top 5*, *Top 10*, *Top 20*, *All*, *None* (Top N = best score among the
     rows currently shown, so search/filter + quick pick narrows to e.g. "my AWP kills");
   - tick/untick any row; the sidebar shows the count and total video length.
   The top 8 highlights of the current player filter are pre-selected; a re-analysis keeps your
   selection if the highlight list did not change, and when only the cut points change
   (pre/post-roll, skip gap - same highlight ids) the picks are kept as well. Opening another
   demo resets the player filter, search and selection to that demo's defaults.
   A highlight is one player's kills in one round (the game's 2K/3K/4K/ACE unit). When two kills
   of a highlight are far apart, the pause between them is cut out automatically: the video plays
   the post-roll after one kill and jumps straight to the pre-roll before the next. Such a row
   shows the total length of its parts plus a *N jump cuts* line under the duration, and the
   kill list is split by a vermilion tick where the video jumps. *Detection…* opens the planner
   options (pre-roll, post-roll, skip pauses over, include deaths, include team kills) and
   re-analyses. *Apply & re-analyze* is the dialog's submit button, so `Enter` in any field
   applies the edit; the × or `Esc` closes without saving.
4. **Output.** Path (default `<Videos>\<demo>-highlights.mp4`; it follows the demo while it is
   automatic and stops following once you type or browse to a path of your own - typing the
   automatic name back in resumes following), resolution (1080p/1440p/4K/720p), output FPS
   (30/60/120; capture is always tick-locked to the demo tick rate), order (timeline or score),
   game audio, TrueView (`cl_demo_predict 2`). Clicking *Render* checks the destination first: an
   empty path, a folder or an existing video each get a message or a *Replace the existing
   video?* prompt (Esc / *Keep it* cancels), and a second click while that check or prompt is
   open does nothing. The output fields, *Change demo* and *Detection…* are locked while a
   render is running, and dropping a demo then shows a toast instead of switching.
5. **Render N highlights.** Progress shows *Starting…* -> *Launching CS2* -> *Recording in CS2*
   (clip X of Y, frames captured, elapsed; a gold warning appears when CS2 has not written a
   frame for 15 s and says when the game froze and the run is being cut short) -> *Encoding
   clips* (X of Y encoded) -> *Finishing up*. *Cancel* stops the run, CS2 and the work folder.
   When done: *Open video* / *Show folder* plus a meta line (`M MiB · X of Y clips`, and a gold
   note when CS2 froze and only part of the clips were saved). On failure the full error message
   (multi-line included) is shown and the log drawer opens. Steam must be running and logged in
   (CS2 needs it).
6. **Setup** (tools button) checks every tool path against the disk while open: a missing file
   or a folder is marked red with a tooltip and listed in the status line (`File not found: …`).
   Transient problems (failed file dialogs, a dropped non-demo file, actions refused during a
   render, empty/folder output path) are shown as toasts at the bottom of the window instead of
   only in the log drawer, and the log follows new lines only while it is scrolled to the
   bottom. The log colours real errors and `SKIPPED` clips red, warnings gold, and does not
   treat `launching HLAE (timeout Ns)` as an error.

Settings (tool paths, detection options, render options, last demo) are remembered in
`localStorage` under `fragcut-ui/v2`.

## Rust commands

| Command | Purpose |
|---|---|
| `detect_tools` | Finds `node.exe`, `core/fragcut-core.exe`, `orchestrator/render.mjs`, upstream `HLAE.exe`, `cs2.exe` (env vars `FRAGCUT_*_EXE` + common Steam paths), `ffmpeg.exe`, the CS2 replays folder, `%USERPROFILE%\Videos` and `steamId` (SteamID64 of the logged-in Steam account, from the Steam registry `ActiveUser` or `loginusers.vdf`; empty when unknown). |
| `pick_file` | Native open/save dialog (`rfd`). |
| `analyze_demo` | Runs `<core> plan --demo <dem> --max-clips 0 --pre-seconds .. --post-seconds .. --skip-gap-seconds .. --fps 60 --width 1920 --height 1080 --spec-mode 2 [--include-deaths] [--include-teamkills]` (async) and returns the plan JSON. |
| `start_render` | Validates the plan's demo path and tool files, records the `cs2.exe` pids already running and the work folder (`<out dir>\<out stem>.fragcut-work`), writes the chosen plan to `%TEMP%\fragcut\render-plan-<pid>.json`, spawns `node render.mjs --plan <plan> --out <mp4> ...` (`CREATE_NO_WINDOW`), parses `cs2.exe started (pid N)` from the log to track the game, emits `render-log` per output line and `render-done` on exit. One run at a time. |
| `cancel_render` | `taskkill /PID <node pid> /T /F`, kills the tracked `cs2.exe` plus any `cs2.exe` that was not running before the render, and (from the watcher thread) removes the work folder; logs `[fragcut] render cancelled: …`. |
| `quit_app` | Called when the user confirms *Cancel render & quit* in the close dialog: same cleanup as cancel, then exits. |
| `path_info` | `{ file, dir, parentDir }` for a path - used by the Setup validation and the output checks (folder / existing file prompt) without starting a render. |
| `copy_text` | Puts text on the Windows clipboard (the log drawer's *Copy* button); done in Rust because `navigator.clipboard` pops up a native WebView2 permission dialog. |
| `is_running` | Lets the UI re-attach after a reload. |
| `open_path` | Reveals the output file in Explorer. |
| `open_file` | Opens the output video with the default player. |

## Design

- Palette ("cutting room"): warm charcoal surfaces with a single vermilion accent
  (`#F2542D`), cream text, gold for T-side / CT-blue for CT-side, green/red for results.
  Tokens live in `:root` of `dist/style.css`; no gradients, no glass, no emoji.
- Icon: vermilion tile with a diagonally sliced corner and a cream play triangle; drawn from
  vector paths at each size by `tools/make-icon.ps1` (the same mark is the inline SVG `#i-logo`
  in the UI). Regenerate with:
  `powershell -NoProfile -ExecutionPolicy Bypass -File tools\make-icon.ps1`
- Fonts: Segoe UI Variable Text + Cascadia Mono (both ship with Windows 11), no web fonts.

## Build

Requirements: Rust (MSVC toolchain, `stable-x86_64-pc-windows-msvc`), WebView2 runtime
(preinstalled on Windows 11), Node.js and the orchestrator/core built (see
`../orchestrator/README.md`).

```powershell
cd recreation\ui\src-tauri
cargo build --release
# -> target\release\fragcut.exe
```

The frontend (`dist/`) is embedded into the executable at compile time (`frontendDist`), so
the exe can be started from anywhere. No workspace path is baked into the binary: `app_dirs()`
walks up from the exe looking for `orchestrator/render.mjs`, so the dev build and the dist
build both find their own tree. Tool paths can always be edited under **Tools**.

No `tauri-cli` / npm is needed (`withGlobalTauri: true` exposes `window.__TAURI__.core.invoke`,
`window.__TAURI__.event.listen` and `window.__TAURI__.webview.getCurrentWebview().onDragDropEvent`);
`bundle.active` is `false`, so no installer is produced.

## Distribution layout

`node ..\build-dist.mjs --zip` packages the exe as `dist\fragcut\fragcut.exe` together with
everything it needs (`core\fragcut-core.exe`, `orchestrator\`, `tools\hlae\`, `runtime\node.exe`,
`tools\ffmpeg\`, README, third-party notices) and zips it to `dist\fragcut-0.3.0-win64.zip`.
`detect_tools` looks next to the exe first:

| Tool | Search order |
|---|---|
| core, render.mjs | `<home>\core\fragcut-core.exe`, `<home>\orchestrator\render.mjs` (`<home>` = nearest folder above the exe that has `orchestrator\render.mjs`) |
| node | `FRAGCUT_NODE_EXE`, `<home>\runtime\node.exe`, PATH, `E:\nodejs`, `C:\Program Files\nodejs` |
| ffmpeg | `FRAGCUT_FFMPEG_EXE`, `<home>\tools\ffmpeg\ffmpeg.exe`, PATH, chocolatey default |
| HLAE | `FRAGCUT_HLAE_EXE`, `<home>\tools\hlae\HLAE.exe`, `<home>\..\tools\hlae-upstream\extracted\HLAE.exe` (dev tree), PATH |
| cs2 | `FRAGCUT_CS2_EXE`, common Steam library folders |

`detect_tools` also returns `home`. The frontend stores it with the saved settings and, when
the app is started from a different tree (dev build vs. dist folder vs. an unzipped copy
elsewhere), re-detects the tool paths instead of keeping stale ones.

## Verification

- `cargo build --release` succeeds with the MSVC toolchain (tauri 2, `rfd` 0.15, `windows-sys`
  0.59); output `src-tauri\target\release\fragcut.exe` (~6.5 MB). `cargo test --release` covers
  the ActiveUser → SteamID64 conversion, the `loginusers.vdf` parser, the `cs2.exe` pid parser,
  the `tasklist` CSV parser and the work-folder path layout (5 tests).
- Driven through the WebView2 DevTools protocol (`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9226`,
  helper `test\ui_cdp_fragcut.mjs` (analyze / render / eval), screenshot helper
  `test\ui_cdp_shot.mjs`).
- Picker on a 17-round de_mirage demo (4-13, 26:20): 80 highlights
  (2×4K, 10×3K, 20×2K, 48 single), 11 player options, 8 pre-selected (283.1 s of video); search,
  player filter, sort Timeline/Score, quick picks Top 5 / Clear / All and single-row ticking all
  behave as expected.
- Picker on a 29-round Mirage demo (16-13, 52:21): 135 highlights; filtering to one player shows
  16 rows - 1×4K, 3×3K, 8×2K, 4 single - which is exactly that player's match stats (5K 0, 4K 1,
  3K 3, 2K 8).
- Real renders through the UI (1920×1080; the 4K highlight of the 29-round demo, 1280×720):
  progress goes starting -> recording in CS2 (frames
  captured) -> encoding -> result card with *Open video* / *Show folder*.
- Jump cuts (automatic pause skipping) in the picker on the 29-round demo: 135 highlight rows,
  41 of them show *N jump cuts* (48 vermilion separators in the kill lists); the 4K row reads
  "R04 · 07:20 18.3s / 2 jump cuts", and its tooltip lists the 4 kills plus "2 jump cuts — 21.8 s
  of dead time skipped". Ticking only that row shows "1 highlight selected / 18.3 s of video".
  Detection dialog shows Pre-roll 2, Post-roll 2.5, Skip pauses over 1.5; applying 0 rebuilds the
  list with 0 jump cuts and a continuous 40.1 s 4K row, applying 1.5 again restores 41 cut rows
  and the 18.3 s row. The render request built for the 8 pre-selected highlights carries 19 clips
  (= 8 highlights, parts adjacent, each with `highlightId`/`part`/`parts`; the 4K is
  clip-0025..0027 = 28054-28649, 29214-29502, 30335-30623), and the log reads
  "rendering 8 highlight(s) as 19 clip(s)".
- The renderer was not re-run in CS2 by the assistant for the jump-cut build; each part is an
  ordinary clip in `clips[]` and goes through the unchanged per-clip record -> encode -> concat
  path (orchestrator selftest passes; dry-run on the 4K plan produced 3 takes and a script with
  all 3 clips). The user rendered with this build and confirmed the jump cuts work.
- 0.2.0 picker on the 29-round demo: the player filter opens on `NightOwl (16) · you` with
  the tally `4K ×1 · 3K ×3 · 2K ×8 · 1K ×4` (matches the account's match stats), 16 rows shown
  and the 8 best of them ticked (01:33 of video); rows show `Opening` (2) and `Trade` (7) tags
  next to `4K`/`HS`/`Smoke`/`Blind`; search over all players: `awp` 18, `opening` 29, `trade` 26,
  `r4` 4 rows; `/` focuses the search box and `Esc` clears it back to 135 rows; another player's
  filter shows `2K ×5 · 1K ×13`; *Copy* in the log drawer writes the log to the clipboard through
  the Rust command (no WebView2 permission prompt).
- Screenshots reviewed: empty state, picker, detection dialog, tools dialog, log drawer.
- 0.3.0 UX pass (driven through CDP on the 29-round demo, no CS2 launched): search `r1` only
  returns round 1 (6 rows), `r12` round 12, `nigh` 34 rows (own + as victim), `awp` 18; the ×
  clears the search and keeps focus; filtering to `NightOwl` with `awp` shows "No highlights
  for NightOwl match “awp”. 18 highlights match other players." with *Search all players
  (18)* and *Clear search*, and *Search all players* switches the filter and shows 18 rows;
  `zzzzq` shows "No highlights match “zzzzq”." + *Clear search*; *Clear* stays enabled in an
  empty list; 135 selected then filtered to the player reads "15:00 of video · 119 not shown by
  the filter"; the disabled Render button's tooltip is "Tick at least one highlight first".
  Detection dialog: `Enter` in a field applies and re-analyzes (pre-roll 2 -> 2.5 changed the
  5-highlight span 01:05 -> 01:11 and kept the same 5 ids selected; back to 01:05), × closes
  without saving. Startup with `lastDemo` shows the analyzing view first; a missing `lastDemo`
  falls back to the empty view and is forgotten. Dropping `demo_sep5.dem` switches demos,
  resets search and moves the automatic outPath to `demo_sep5-highlights.mp4`; a typed custom
  path survives the next demo; typing the automatic name back resumes following. A failed drop
  shows the error view with *Back to demo_sep5.dem* (which returns to the 80-highlight list)
  and keeps `lastDemo`; *Open Setup* appears there when a tool path is empty. Setup marks a
  missing file (`File not found`) and a folder (`This is a folder, not a file`) and lists them
  in the status line. With an existing output file, Render opens *Replace the existing video?*
  (Render blocked while open, second click ignored; *Keep it* and `Esc` cancel and leave the
  file alone; with the render script path deliberately broken *Replace* fails with "render
  script not found" and no CS2 process starts). Empty output path and a folder path show toasts
  and refocus the field. Close-while-rendering dialog: *Keep rendering* / `Esc` keep the app,
  *Cancel render & quit* exits. Second instance exits immediately (1 process stays). 980×640
  layout has no horizontal overflow. Log: `launching HLAE (timeout 45s)` plain, freeze warnings
  gold, `SKIPPED`/errors red. Orchestrator selftest: existing `out.mp4` replaced atomically, no
  `final.mp4` left in the work dir.
- Not re-tested in CS2 for 0.3.0 (per the no-relaunch rule): the cancel path was verified by
  the unit tests, the Rust review (pid tracking from the log line the orchestrator prints) and
  the fact that `cs2.exe` is started by HLAE, not by node; the progress-phase parsing was
  checked against the exact log lines the orchestrator emits.
