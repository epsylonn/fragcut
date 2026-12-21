# Changelog

## 0.6.3 - 2026-12-21

- UI overhaul: dropped the 80% WebView zoom (layout is now authored at the real 1088 x 720 window size), new empty state with a .DEM file icon over a sunset skyline, round tape is now a numbered pill row that wraps instead of bars, and the selection count moved into the sidebar foot under Video output.
- README screenshots updated to the new layout (docs/picker-preview.png, docs/import-preview.png).

## 0.6.2 - 2026-12-21

- UI scale set to 80% instead of 70%: the window opens at 1088 x 720.
- Version numbers renumbered to 0.x while the app is pre-1.0: 1.5.2 is now 0.6.2, and 1.0.0-1.5.1 map to 0.1.0-0.6.1. 1.0.0 will only be tagged when the app is complete.

## 0.6.1 - 2026-12-21

- Everything is 30% smaller: the window opens at 952 x 630 and the whole UI is scaled to match.
- "No highlights match" messages now show right under the toolbar instead of near the bottom of the window.

## 0.6.0 - 2026-12-21

- Roomier UI: more spacing, larger text, 44 px controls, clearer keyboard focus and higher-contrast secondary text. Respects reduced-motion and increased-contrast preferences.
- Default window 1360 x 900, so the whole sidebar fits without scrolling.
- Small windows (down to 980 x 640, both languages) wrap the toolbar cleanly and no longer cut off player names, tags or the demo name.
- Setup dialog lays each tool out on one line; Detection dialog fits without scrolling.

## 0.5.0 - 2026-12-20

- Redesigned UI: score-bug match header with a round timeline (click a round to filter to it), flat highlight list with clearer tags and jump-cut marks, retuned colours and type.
- Setup and Detection dialogs keep their buttons visible in small windows.
- The queue scrolls into view when a job is added; the result card no longer competes with Render for the accent colour.

## 0.4.1 - 2026-12-20

- Release zips are built and uploaded by GitHub Actions on tag push (`.github/workflows/release.yml`), with the SHA-256 in the release notes.
- Trimmed the docs: shorter README, shorter `README.txt` in the zip, no per-component READMEs.
- Demo GIF in the README.

## 0.4.0 - 2026-12-20

- Per-highlight trim: Before/After on each row, 0.5 s steps, never cuts into a kill.
- Render queue: Add to queue, then Render queue (N). A failed job stops the queue and stays for a retry.
- Russian UI, Setup -> Language.
- Built-in updates: checks GitHub releases, verifies the asset SHA-256, swaps the folder and restarts.
- WebView2 check at startup.
- Optional code signing in build-dist.mjs.
- Fixed: trim buttons disabled on the wrong side, wrong queue row highlighted, result card not following a language change, update button stuck after startup analysis.

## 0.3.0 - 2026-12-20

- Cancel kills the CS2 it started and removes the work folder; closing mid-render asks first.
- Video is built in the work folder and only replaces the old file when done; asks before replacing.
- Single instance, picker search matches word starts, better empty states, selection kept when detection settings change.
- Output path follows the demo name until you edit it.
- Progress phases, 15 s no-frame warning, options locked while rendering.

## 0.2.1 - 2026-12-20

- Freeze watchdog: warns after 15 s without frames, stops CS2 after 60 s and encodes what was recorded.

## 0.2.0 - 2026-12-20

- Opening and trade kill detection.
- Picker opens on your Steam account with a 2K/3K/4K/ACE tally, 8 best pre-selected.
- Search by round (`r4`, `round 4`) and tags (`ace`, `3k`, `hs`, `no-scope`, `wallbang`, ...).
- Capture fixes: resume paused demos, trim stalled takes, renumber missing frames, pad audio.
- Refuses to start while CS2 is already running.

## 0.1.0 - 2026-12-20

- First release: demo parser + highlight planner, HLAE/FFmpeg render pipeline, Tauri UI, Windows zip.
