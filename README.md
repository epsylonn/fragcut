# FragCut

[![CI](https://github.com/epsylonn/fragcut/actions/workflows/ci.yml/badge.svg)](https://github.com/epsylonn/fragcut/actions/workflows/ci.yml)

FragCut turns a Counter-Strike 2 match demo into an mp4 of the highlights you pick. It records the
player's POV in-game (TrueView), with game audio and tick-locked capture, and cuts out the dead
time between kills. Windows only, free, MIT. No account, no watermark, no telemetry.

![A 4K from a real FragCut render](docs/demo.gif)

*From an actual render (Mirage, 4K), 440x252, no sound. HUD cropped out because it shows real player names.*

![Highlight picker](docs/picker.png)

## Download

Get the latest `fragcut-*-win64.zip` from [Releases](https://github.com/epsylonn/fragcut/releases),
unzip it anywhere and run `fragcut.exe`. You need Steam logged in, CS2 installed, and the
WebView2 runtime (already on Windows 11; FragCut tells you if it's missing).

1. Drop a `.dem` on the window.
2. Tick the highlights you want. *Trim* on a row cuts a bit off its start or end; *Add to queue*
   saves the current picks as a separate video.
3. Hit *Render*. CS2 opens by itself, fast-forwards through the clips and closes.

During recording CS2 looks like it's jumping around at high speed. That's normal - frames are
captured once per demo tick and the mp4 is put together afterwards. The zip already contains
Node.js, HLAE and FFmpeg, so there's nothing else to install.

Releases from 0.4.1 on are built and uploaded by GitHub Actions straight from the tag
([release.yml](.github/workflows/release.yml)); the SHA-256 of the zip is in the release notes.
The app can update itself from there (button in the top bar, or *Setup -> Check for updates*).

## Things to know

- The demo must be from a CS2 version your game can still play. CS2 rejects old demos itself.
- The build isn't code-signed, so SmartScreen warns the first time: *More info* -> *Run anyway*.
- Self-update only works from the portable folder, because it overwrites the folder it runs from.
- Tested on matchmaking/Premier demos and two public CBCS tournament demos. FACEIT demos should
  work the same (they're normal CS2 demos), I just couldn't get a public one to test. If yours
  fails, open an issue with the error.
- Not affiliated with Valve.

## Build

Go 1.27+, Node 24 and Rust stable (MSVC toolchain) on Windows.

```bat
node fetch-tools.mjs          :: HLAE, Node.js, FFmpeg -> tools\ (SHA-256 checked)
node build-dist.mjs --zip     :: builds core + UI, writes dist\fragcut-0.4.1-win64.zip
```

Tests don't need CS2 or a demo:

```bat
cd core && go vet ./... && go test ./...
node orchestrator/test/selftest.mjs
cd ui\src-tauri && cargo test --release
```

`orchestrator\render.mjs --help` lists the command line options; the UI is just a frontend for
it. `build-dist.mjs` can sign the exes if you set a certificate (see the comment at the top of
the file).

## License

[MIT](LICENSE). The zip also ships unmodified HLAE (MIT), Node.js (MIT) and FFmpeg (GPLv3);
`THIRD-PARTY-NOTICES.txt` in the zip has the details.
