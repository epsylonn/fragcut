# FragCut

[![CI](https://github.com/epsylonn/fragcut/actions/workflows/ci.yml/badge.svg)](https://github.com/epsylonn/fragcut/actions/workflows/ci.yml)

FragCut turns a Counter-Strike 2 match demo into an mp4 of the highlights you pick: the player's
POV (TrueView) with game audio, dead time between kills cut out. Windows, free, MIT. No account,
no watermark, no telemetry.

![FragCut](docs/demo.gif)

![Highlight picker](docs/picker-preview.png)

![Import screen](docs/import-preview.png)

## Download

Get the latest `fragcut-*-win64.zip` from [Releases](https://github.com/epsylonn/fragcut/releases),
unzip it anywhere and run `fragcut.exe`. You need Steam logged in and CS2 installed. Release zips
are built by GitHub Actions from the tag.

1. Drop a `.dem` on the window.
2. Tick the highlights you want. *Trim* on a row cuts a bit off its start or end; *Add to queue*
   saves the current picks as a separate video.
3. Hit *Render*. CS2 opens by itself, fast-forwards through the clips and closes.

CS2 jumps around in fast-forward while it records - that's normal. Everything it needs is in the
zip. The app updates itself from GitHub Releases (button in the top bar, or *Setup -> Check for
updates*).

## Things to know

- The demo must be from a CS2 version your game can still play. CS2 rejects old demos itself.
- Not code-signed: SmartScreen warns the first time, *More info* -> *Run anyway*.
- Self-update only works from the portable folder.
- Not affiliated with Valve.

## Build

Go 1.27+, Node 24 and Rust stable (MSVC toolchain) on Windows.

```bat
node fetch-tools.mjs
node build-dist.mjs --zip
```

Tests don't need CS2 or a demo:

```bat
cd core && go vet ./... && go test ./...
node orchestrator/test/selftest.mjs
cd ui\src-tauri && cargo test --release
```

Command line options: `orchestrator\render.mjs --help`.

## License

[MIT](LICENSE). Bundled third-party tools keep their own licenses - see `THIRD-PARTY-NOTICES.txt`
in the zip.
