# Changelog

All notable changes to FragCut are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.4.0] - 2026-12-20

### Added

- **Per-highlight trim.** Every highlight row has a *Trim* button: a small panel with *Before*
  and *After* controls adjusts how much of the pre-roll and post-roll is kept, in 0.5 s steps
  (at least 0.5 s before the first kill and 0.5 s after the last kill always stay). The row
  duration, the selection summary and the rendered clip all follow the trimmed range; *Reset*
  restores the automatic cut. A trim stays with its highlight across re-renders and across a
  re-analysis that keeps the same highlights; it is dropped when the highlight list changes or
  another demo is opened (the ticks would mean something else).
- **Render queue.** *Add to queue* saves the current selection, output path and render options as
  a separate video job; queued videos render one after another (CS2 starts once per job) while
  you can keep picking highlights for the next one. A job whose output file is already queued is
  refused; an existing file gets the usual *Replace* prompt when it is added. Remove single jobs
  or clear the queue. A failed or cancelled job stops the queue and stays in the list so it can
  be retried; the progress line shows *Queue job X of Y*.
- **Interface language: English and Russian.** The Setup dialog has a *Language* selector
  (*System default*, English, Русский); the system default follows the Windows display language
  (Russian when it starts with `ru`, English otherwise). The choice is remembered with the other
  settings and applies immediately, including to the result card.
- **Built-in updates.** FragCut checks `https://github.com/epsylonn/fragcut/releases` for a newer
  release shortly after start-up and from *Setup → Check for updates*. When one is available an
  *Update … available* button appears in the top bar; its dialog shows the release notes and
  offers *Download & install* (or *Release page* when the release has no verified asset). The
  update zip is downloaded with `curl.exe`, its SHA-256 is checked against the digest GitHub
  reports for the asset, it is unpacked with `tar.exe` and copied over the FragCut folder by a
  small script after the app closes; FragCut then starts again. Settings and rendered videos are
  untouched. Only the public release list is read - nothing about you or your demos is sent.
  Automatic install only works for the portable zip build (the app must be able to write its
  own folder; otherwise run it as administrator or update by hand). A render in progress blocks
  the update. Set `FRAGCUT_UPDATE_FEED` to point the check at another release feed.
- **WebView2 check at start-up.** If the Microsoft Edge WebView2 runtime is missing, FragCut
  shows a message with the Microsoft download link instead of failing silently.
- **Optional code signing in the distribution build.** `build-dist.mjs` signs `fragcut.exe` and
  `fragcut-core.exe` when `FRAGCUT_SIGN_PFX` + `FRAGCUT_SIGN_PFX_PASSWORD` or
  `FRAGCUT_SIGN_THUMBPRINT` is set (SHA-256, timestamped through DigiCert by default; see
  `FRAGCUT_SIGNTOOL`, `FRAGCUT_SIGN_TIMESTAMP`, `FRAGCUT_SIGN_DESC`). Without a certificate the
  build is unsigned and says so. Releases are unsigned for now; the SHA-256 of every zip is
  listed on its release page.
- Repository: this changelog, `CONTRIBUTING.md`, issue templates (bug report / feature request)
  and a CI badge in the README.

### Changed

- `README.txt` in the bundle documents trim, the render queue, the language selector and
  updates; `THIRD-PARTY-NOTICES.txt` lists the `sha2` crate used for update verification.
- `build-dist.mjs` forces the UI executable to re-embed the frontend after a frontend-only edit
  and skips the signing step cleanly when no certificate is configured.
- The queue entry line in the sidebar wraps instead of cutting off the resolution.

### Fixed

- The trim *Shorter* / *Longer* buttons are disabled on the side where the cut cannot go further
  (they were the wrong way round).
- The running job in the queue list is highlighted on the correct row.
- The result card title and message follow a language change.
- The update dialog's *Download & install* button is enabled once a start-up analysis finishes.

### Distribution

- `fragcut-0.4.0-win64.zip`: UI 0.4.0, core 0.4.0, orchestrator, Node.js 24.24.0, upstream HLAE
  2.193.2, FFmpeg 9.0.2 essentials. Unsigned. SHA-256 and size are on the release page.

## [0.3.0] - 2026-12-20

### Added

- Cancel stops the `cs2.exe` that the render started (tracked by pid, plus a sweep for
  `cs2.exe` processes that were not running before) and removes the work folder.
- Closing the window during a render asks first: *Keep rendering* or *Cancel render & quit*.
- *Replace the existing video?* prompt before an existing output is replaced; the new video is
  assembled in the work folder and moved over the destination only when complete.
- One instance: a second launch brings the existing window to the front and exits.
- Picker: search matches the start of words (`r1` is round 1 only); × button clears the search;
  empty lists explain why and offer *Search all players (N)* / *Clear search*; *Clear* stays
  enabled in an empty list; the summary reports highlights hidden by the filter; a disabled
  *Render* button explains itself in its tooltip.
- Changing pre-roll / post-roll / skip gap keeps the selection; another demo resets it.
- The output path follows the demo until a custom path is typed, and follows again when the
  automatic name is typed back.
- A failed open of another demo keeps the open demo (*Back to &lt;demo&gt;*, *Open Setup*).
- Startup with a remembered demo shows the analyzing view straight away.
- Detection dialog: Enter applies and re-analyzes; × or Esc closes without saving.
- Setup checks every tool path against the disk while open.
- Transient problems are shown as toasts; the log auto-scrolls only while at the bottom.
- Result card meta line (`M MiB · X of Y clips`), freeze note, full multi-line errors.
- Progress phases (Starting, Launching CS2, Recording in CS2 with clip X of Y / frames /
  elapsed, Encoding clips, Finishing up) with a 15 s no-frame warning; render options are locked
  while a render is running.

### Changed

- `launching HLAE (timeout Ns)` is no longer coloured as an error; freeze warnings are gold,
  `SKIPPED` clips and errors red.
- README screenshots (`docs/picker.png`, `docs/detection.png`), Known limitations section.

### Fixed

- Output is never half-written on a failed or cancelled run; a destination locked by another
  program is reported.
- Quick picks, hidden selections and the Render button state behave consistently with filters.

## [0.2.1] - 2026-12-20

### Added

- Freeze watchdog: after 15 s without a new captured frame the log warns; after 60 s
  (`--freeze-timeout`, 0 = off) the frozen `cs2.exe` is stopped and the clips recorded so far
  are encoded into the video (the cut-off take is marked PARTIAL). Startup grace before the
  first frame is 90 s on top of the timeout.

### Fixed

- A render no longer waits for the auto timeout when CS2 hangs mid-capture.

## [0.2.0] - 2026-12-20

### Added

- Opening kills (first kill of a round) and trade kills (avenged a teammate's death) are
  detected, tagged on the row and scored higher.
- The picker starts on the local Steam account (*· you*) with a 2K/3K/4K/ACE tally; the 8 best
  highlights of the current player are pre-selected.
- Search understands rounds (`r4`, `round 4`) and tags (`ace`, `3k`, `multi`, `hs`, `no-scope`,
  `wallbang`, `smoke`, `blind`, `air`, `opening`, `trade`); `/` focuses it, Esc clears it.
- Copy button for the render log.

### Fixed

- Resumes the demo when CS2 pauses playback; detects a stalled demo, ends the take and trims the
  frozen frames.
- Takes with missing frame numbers are renumbered before encoding.
- Audio is padded or trimmed to the exact video length.
- Every render starts from an empty `takes/` and `encoded/` folder; the output folder is
  validated before CS2 starts.
- Refuses to start while `cs2.exe` is already running (`--allow-running-cs2` overrides);
  `--no-steam-check` parsing fixed.
- Partial takes are flagged in the log and in `render-report.json`.
- CI runs the UI unit tests (`cargo test --release`).

## [0.1.0] - 2026-12-20

Initial release.

### Added

- Go core (`fragcut-core.exe`): parses a CS2 demo and plans highlights. A highlight is one
  player's kills in one round (2K / 3K / 4K / ACE), with per-kill details (weapon, headshot,
  no-scope, wallbang, through smoke, blinded, airborne) and scores.
- Automatic jump cuts: dead time between far-apart kills of a highlight is cut out
  (`--skip-gap-seconds`, default 1.5 s).
- Round-winning kills are captured through the official round end.
- Node orchestrator (`render.mjs`): generates the HLAE `mirv_script`, launches upstream HLAE +
  CS2, records tick-locked frames and game audio through `mirv_streams`, encodes with FFmpeg and
  joins the clips. TrueView (`cl_demo_predict 2`), game audio, resolution, 30/60/120 fps and
  clip order are configurable; plans can be edited and passed back with `--plan`.
- Desktop UI (Rust + Tauri v2, WebView2): highlight picker with player filter, search, sort
  (Timeline / Best first), quick picks (Top 5 / 10 / 20 / All / None), row tags, kill tooltips,
  detection dialog (pre-roll, post-roll, skip pauses over, deaths, team kills), render options,
  progress, log drawer, Setup dialog, single instance.
- Distribution build (`build-dist.mjs`) and pinned tool fetcher (`fetch-tools.mjs`, SHA-256
  checked): `fragcut-0.1.0-win64.zip` with the UI, core, orchestrator, Node.js 24.24.0,
  upstream HLAE 2.193.2 and FFmpeg 7.1.1 essentials.
- MIT license, third-party notices, GitHub Actions CI (Go tests and build, orchestrator self
  test, Rust build and tests).

[Unreleased]: https://github.com/epsylonn/fragcut/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/epsylonn/fragcut/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/epsylonn/fragcut/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/epsylonn/fragcut/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/epsylonn/fragcut/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/epsylonn/fragcut/releases/tag/v0.1.0
