# FragCut

FragCut turns a Counter-Strike 2 match demo (`.dem`) into an mp4 of the highlights you pick:
in-eye POV of the player who got the kills, tick-locked capture, game audio and TrueView (the
player's real aim instead of the spectator camera).

Windows 10/11 x64 · free and open source (MIT) · no account, no telemetry, no watermark.

![FragCut highlight picker: a Mirage match with the player's best highlights ticked, ready to render](docs/picker.png)

## What it does

- **Reads a CS2 demo** and lists every kill and multi-kill as a highlight, with map, score,
  round and match time.
- **Highlights match the match stats.** A highlight is one player's kills in one round - the
  unit the game counts as 2K, 3K, 4K, ACE - so the counts agree with the in-game match stats.
  Opening kills (first kill of a round) and trade kills (avenging a teammate's death) are flagged
  in the plan, tagged on the row and scored higher.
- **Automatic jump cuts.** When two kills of a highlight are far apart, the pause between them
  is cut out: the video plays the post-roll after one kill and jumps straight to the pre-roll
  before the next. *Skip pauses over* in the Detection dialog sets how long a pause may be
  before it is cut (default 1.5 s, 0 keeps the whole round continuous).
- **A picker built for choosing clips.** The player list starts on your own Steam account
  (marked *· you*) when it is in the demo and shows that player's 2K/3K/4K/ACE tally next to it;
  the 8 best highlights of the current player are ticked by default. Search (press `/` to jump
  there; the × in the box or `Esc` clears) by player, victim, weapon, round (`r4`, `round 4`) or
  tag (`ace`, `3k`, `multi`, `hs`, `no-scope`, `wallbang`, `smoke`, `blind`, `air`, `opening`,
  `trade`). Words match at the start of a word, so `r1` finds round 1 only (not rounds 10-19)
  and `nigh` still finds `NightOwl`; when nothing matches, the list says why - for example
  that other players have matches - and offers a one-click *Search all players*. Filter by player, sort by
  timeline or best first (multi-kills, opening and trade kills, headshots, no-scopes, wallbangs
  first), quick picks Top 5 / 10 / 20, tick any row, hover for the kill list and per-kill
  details. Rows carry tags (`4K`, `Opening`, `Trade`, `HS`, `No-scope`, `Wallbang`, `Smoke`,
  `Blind`, `Air`, `Kill + death`) and rows with jump cuts show their total length, the number of
  cuts, and a tick in the kill list where the video jumps.
- **Round-winning kills are captured**, including the post-roll into the round-end moment.
- **Render options:** resolution (1920×1080 default), 30/60/120 fps, clip order (timeline or
  best first), game audio, TrueView.
- **Safe by default.** An existing video is replaced only after you confirm, and only once the
  new one has been assembled in the work folder (a failed or cancelled run never leaves a
  half-written file). *Cancel* - or closing the window mid-render, which asks first - stops the
  `cs2.exe` that FragCut started and removes the work folder. Only one FragCut window runs at a
  time, the demo and render options are locked while a render is running, Setup checks that the
  tool paths exist, and every progress step (launching CS2, recording, encoding, joining) is
  shown, including a warning when the game stops producing frames.
- **Optional:** victim-POV death highlights and team kills (Detection dialog).
- **Command line:** the UI only wraps the Node orchestrator, which can be used directly.

![Highlight detection dialog: pre-roll, post-roll, skip pauses over, victim-POV deaths and team kills](docs/detection.png)

## Download and run

1. Download `fragcut-0.3.0-win64.zip` from the Releases page and extract it anywhere.
2. Make sure Steam is running and logged in, and Counter-Strike 2 is installed.
3. Run `fragcut.exe`, drop a `.dem` on the window (or click *Browse for a demo…*).
4. Tick the highlights you want, choose the output file and options, click *Render*.
5. CS2 starts by itself, plays the chosen clips and closes. Then click *Open video* or *Show in
   folder*.

The demo must come from a CS2 version compatible with your installed game (recent match
demos; older demos are rejected by CS2 itself).

During recording the CS2 window plays fast-forward and jumps between clips. That is expected:
frames are captured one per demo tick and the mp4 is built from those frames at the correct
speed. Only the mp4 matters.

**Requirements:** Windows 10/11 x64 with the Microsoft Edge WebView2 runtime (preinstalled on
Windows 11), Steam (logged in), Counter-Strike 2, and a GPU/driver able to run CS2. HLAE injects
into `cs2.exe` the same way it does when used directly, so some antivirus products may ask about
it. The exe is not code-signed, so SmartScreen may show a warning on first run (*More info* →
*Run anyway*).

The zip bundles everything it needs: the UI, the planner, the orchestrator, Node.js, upstream
HLAE and FFmpeg. See `README.txt` and `THIRD-PARTY-NOTICES.txt` inside the extracted folder.

## Command line

```bat
runtime\node.exe orchestrator\render.mjs --demo match.dem --out out.mp4 ^
    [--core core\fragcut-core.exe] [--hlae tools\hlae\HLAE.exe] ^
    [--cs2 <cs2.exe>] [--ffmpeg tools\ffmpeg\ffmpeg.exe] ^
    [--width 1920 --height 1080 --fps 60 --max-clips 8] ^
    [--pre-seconds 2 --post-seconds 2.5 --skip-gap-seconds 1.5] ^
    [--weapons awp,knife] [--min-kills 2] [--sort timeline|score] ^
    [--include-deaths] [--include-teamkills] [--no-audio] [--no-trueview] ^
    [--allow-running-cs2] [--keep] [--dry-run] [--plan-only]

runtime\node.exe orchestrator\render.mjs --plan my-plan.json --out out.mp4
core\fragcut-core.exe plan --demo match.dem --max-clips 0 > my-plan.json
```

The plan JSON lists every candidate highlight with its tick range, POV player and per-kill
details. A highlight with jump cuts is several clips that share `highlightId` (part 1..N,
rendered in order); edit the list and pass it back with `--plan` to render exactly those.

`--max-clips`, `--min-kills` and `--sort` operate on highlights; each highlight's parts always
stay together. The orchestrator refuses to start when a `cs2.exe` is already running (the capture
starts its own instance); `--allow-running-cs2` skips that check. `render.mjs --help` prints every option; `orchestrator/README.md` documents the
pipeline and the plan format in detail.

## How it works

```
 .dem ──► fragcut-core.exe (Go, demoinfocs-golang)
             │  parse demo → kills, rounds, tick rate
             │  plan highlights → clips[] (tick range, POV player, kill details, parts)
             ▼
        fragcut.exe (Rust + Tauri v2, WebView2)
             │  highlight picker, render options → plan JSON
             ▼
        orchestrator/render.mjs (Node.js)
             ├─ generates fragcut_render.js (HLAE mirv_script)
             ├─ launches HLAE + cs2.exe: spec_player POV, host_framerate 64,
             │   mirv_streams records one frame per demo tick + game audio wav
             ├─ FFmpeg: frames (+ wav) → H.264/AAC mp4 per clip, fps resampled to output rate
             └─ concat → final mp4
```

Capture is locked to the demo tick rate (one recorded frame per tick), so the capture never
skips or duplicates a tick; the output frame rate (30/60/120) is applied by FFmpeg. A highlight
with jump cuts is rendered as several clips (one per part) and joined in order. The capture is
also self-correcting: the HLAE script resumes the demo if CS2 pauses it and detects stalled
playback, missing frame numbers in a take are renumbered before encoding, audio is padded or
trimmed to the exact video length, and a take cut short by a stall is trimmed and reported as
partial. If CS2 itself hangs (stops writing frames), the orchestrator warns after 15 s, kills
the frozen game after 60 s (`--freeze-timeout`) and still builds the video from the clips
recorded so far. Every render starts from an empty `takes/` and `encoded/` folder.

## Repository layout

```
core/            Go: demo parser (parse.go, schema.go) + highlight planner (plan.go) + unit tests
orchestrator/    Node.js: render pipeline (render.mjs), HLAE script generator (hlae-script.mjs),
                 self test with a mock HLAE (test/)
ui/              Tauri v2 desktop app
  dist/            frontend: plain HTML/CSS/JS (no bundler)
  src-tauri/       Rust backend (main.rs, tauri.conf.json, icons/)
  test/            DevTools-protocol helpers for driving the running app (analyze / render / eval)
  tools/           icon generator (make-icon.ps1)
build-dist.mjs   builds core + UI, assembles dist/fragcut/ and the release zip
fetch-tools.mjs  downloads the pinned upstream tools (HLAE, Node.js, FFmpeg) into tools/
docs/            README screenshots
.github/         CI workflow (tests + builds on windows-latest)
```

`orchestrator/README.md` and `ui/README.md` document their parts in detail.

## Building from source

Prerequisites (Windows x64):

- [Go](https://go.dev/dl/) 1.27 or newer
- [Node.js](https://nodejs.org/) 24 (runs the build scripts and the orchestrator)
- [Rust](https://rustup.rs/) stable with the MSVC toolchain (Visual Studio Build Tools with
  "Desktop development with C++")
- WebView2 runtime (preinstalled on Windows 11; the Tauri build needs it)

```bat
node fetch-tools.mjs          :: HLAE 2.193.2, Node 24.24.0, FFmpeg 9.0.2 → tools\ (SHA-256 verified)
node build-dist.mjs --zip     :: builds core + UI, assembles dist\fragcut + dist\fragcut-0.3.0-win64.zip
```

`build-dist.mjs` options: `--out <dir>`, `--zip`, `--no-build` (reuse existing binaries),
`--no-runtime` (do not bundle node/ffmpeg), `--tools <dir>`, `--node <node.exe>`,
`--ffmpeg <ffmpeg.exe>`. Environment overrides: `FRAGCUT_TOOLS_DIR`, `FRAGCUT_NODE_EXE`,
`FRAGCUT_FFMPEG_EXE`, `FRAGCUT_GO_EXE`, `FRAGCUT_CARGO_EXE`. Without `--out` the bundle is
written to `dist/fragcut`.

`fetch-tools.mjs` downloads from the official upstream locations and checks pinned SHA-256
hashes; `--hlae-zip`, `--node-zip`, `--ffmpeg-zip` accept archives you downloaded by hand
(still hash-checked), `--only hlae,node,ffmpeg` selects tools, `--force` re-fetches. gyan.dev
only keeps packages for recent FFmpeg releases: if the pinned FFmpeg URL has expired, download
the current *release essentials* zip from <https://www.gyan.dev/ffmpeg/builds/> and pass it
with `--ffmpeg-zip`. The 0.1.0 release zip was built with FFmpeg 7.1.1 essentials; the 0.2.x
and 0.3.0 zips and fetched builds use 9.0.2 essentials. Any recent FFmpeg with libx264 and AAC works (`--ffmpeg`).

## Testing

```bat
cd core && go vet ./... && go test ./...
node orchestrator/test/selftest.mjs
```

- `core/plan_test.go` tests the planner on synthetic demo data - no demo file or game needed:
  highlight grouping, jump-cut splitting and threshold, round-end capture, scoring, opening and
  trade flags, min-kills / max-clips / sort, death attachment, weapon filter and team kills.
- `orchestrator/test/selftest.mjs` runs the render pipeline end to end against a mock HLAE and
  FFmpeg, without launching CS2: normal takes, a demo pause that must be resumed, a stalled
  demo that must be detected and trimmed, missing frame numbers, audio/video length matching,
  and the hung-CS2 watchdog decision logic (`freezeDecision`).
- `cargo test --release` in `ui/src-tauri` tests the Steam account detection helpers, the
  `cs2.exe` pid parser used for cancel, the `tasklist` CSV parser and the work-folder layout.
- The UI helpers in `ui/test/` drive the running app through the WebView2 DevTools protocol
  (`ui_cdp_fragcut.mjs <port> analyze|ux|render|eval`, `ui_cdp_shot.mjs <port> <png>`); see
  `ui/README.md`. `ux` exercises the picker/search/selection behaviour without starting CS2.

## Known limitations

- **Windows 10/11 x64 only.** Recording relies on HLAE, which injects into `cs2.exe` on Windows.
- **Needs a local CS2 install and a logged-in Steam.** FragCut starts your installed
  Counter-Strike 2 through HLAE, so it cannot record on a machine without the game, and CS2
  must be able to run there (GPU/driver).
- **The demo must match the installed CS2 version.** CS2 itself rejects demos from older game
  versions; FragCut cannot open them either.
- **Recording is not headless.** CS2 opens in a window and fast-forwards through the clips
  while frames are captured; the mp4 is built from tick-locked frames, not a screen recording.
  Leave the game alone until the render finishes.
- **One render at a time.** The demo and render options are locked while a render is running;
  only one FragCut window can be open.
- **Not code-signed.** Windows SmartScreen may warn on first run (*More info* → *Run anyway*),
  and some antivirus products may ask about HLAE injecting into `cs2.exe`, as they do when
  HLAE is used directly.
- **Demo sources.** FragCut is tested with standard CS2 match demos (matchmaking / Premier).
  Demos from third-party platforms are not specifically tested.
- **FFmpeg is GPLv3.** The bundle ships it unmodified; redistributing the bundle means
  complying with its license (see below).

## Third-party components

FragCut's own code (UI, core planner, orchestrator) is MIT-licensed. The Windows bundle also
contains unmodified upstream programs, which keep their own licenses:

| Component | Version | License | Used for |
| --- | --- | --- | --- |
| [HLAE](https://github.com/advancedfx/advancedfx) (AdvancedFX) | 2.193.2 | MIT | Game hook, frame capture (`mirv_streams`), audio |
| [Node.js](https://nodejs.org/) | 24.24.0 | MIT | Runs the orchestrator |
| [FFmpeg](https://ffmpeg.org/) (gyan.dev essentials build) | 7.1.1 (release) / 9.0.2 (fetched) | GPLv3 | H.264/AAC encoding, concat |

The Go core statically links [demoinfocs-golang](https://github.com/markus-wa/demoinfocs-golang)
(MIT), protobuf (BSD-3-Clause), golang/geo (Apache-2.0), snappy (BSD-3-Clause) and other MIT
packages. The UI links Tauri 2 / tao / wry (MIT or Apache-2.0), rfd (MIT), serde
(MIT/Apache-2.0) and windows-sys (MIT/Apache-2.0). `THIRD-PARTY-NOTICES.txt` in the bundle lists them, and the FFmpeg license and
README are shipped next to `ffmpeg.exe`. If you redistribute the bundle you must comply with
the GPL for the FFmpeg binary (ship its license and offer the corresponding source, available
from the URLs above).

## Disclaimer

FragCut is not affiliated with, endorsed by, or sponsored by Valve Corporation.
Counter-Strike 2 and Steam are property of Valve Corporation. FragCut only starts the installed
game through HLAE to record demo playback; it does not modify game files.

## License

[MIT](LICENSE) © FragCut contributors. Third-party components are under their own licenses.
