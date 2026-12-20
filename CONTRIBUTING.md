# Contributing to FragCut

Thanks for your interest. Bug reports, fixes, picker/UI improvements, planner scoring ideas and
documentation fixes are all welcome.

## Reporting bugs and asking for features

- Use the issue templates (bug report / feature request). For a bug, say what you did, what you
  expected, what happened instead, and the FragCut version from *Setup* (bottom of the dialog).
  The render log (*Log* button → *Copy*) is often the most useful part for render problems.
- **Do not attach match demos or rendered videos** unless you are sure they contain nothing you
  want to keep private - a `.dem` contains every player's SteamID and chat. A log excerpt or a
  screenshot of the picker is usually enough.
- For a demo that is not parsed correctly, the output of
  `core\fragcut-core.exe plan --demo <file> --max-clips 0` (or just the error) helps.

## Before you change code

- Small fixes (typos, a wrong label, a crash): just open a pull request.
- Larger changes (new picker behaviour, a new detection option, changes to the plan JSON or the
  HLAE script): open an issue first so the approach can be agreed on. The plan JSON and the
  work-folder layout are used by the UI, the orchestrator and the tests together.
- The project has no runtime dependencies beyond the ones already pinned: the frontend is plain
  HTML/CSS/JS with no bundler and no CDN, the orchestrator is plain Node with no npm packages,
  the core is Go with `demoinfocs-golang`. Please keep it that way.

## Development setup (Windows x64)

Prerequisites: [Go](https://go.dev/dl/) 1.27+, [Node.js](https://nodejs.org/) 24, [Rust](https://rustup.rs/)
stable with the MSVC toolchain (Visual Studio Build Tools, "Desktop development with C++"), and
the WebView2 runtime (preinstalled on Windows 11).

```bat
:: build the planner
cd core && go build -trimpath -ldflags "-s -w" -o fragcut-core.exe . && cd ..

:: build the desktop app (embeds ui\dist into the exe; no npm / tauri-cli needed)
cd ui\src-tauri && cargo build --release && cd ..\..

:: optional: fetch the pinned upstream tools (HLAE, Node.js, FFmpeg) into tools\ for a dist build
node fetch-tools.mjs
node build-dist.mjs --zip
```

The frontend (`ui/dist/`) is embedded into `fragcut.exe` at compile time, so after editing
anything under `ui/dist/` rebuild the UI (`build-dist.mjs` touches `src/main.rs` first to force
the re-embed). `ui/README.md` and `orchestrator/README.md` describe each part; `build-dist.mjs`
and `fetch-tools.mjs` are commented at the top.

## Tests

CI runs the first three commands on every push and pull request (`windows-latest`):

```bat
cd core && go vet ./... && go test ./...
node orchestrator/test/selftest.mjs
cd ui\src-tauri && cargo test --release
```

None of them launches CS2 or needs a demo file: the planner tests use synthetic demo data, the
orchestrator self test uses a mock HLAE object and real FFmpeg, and the Rust tests cover the
account/pid/CSV helpers and the update version comparison.

The UI can be driven through the WebView2 DevTools protocol without a render
(`ui/README.md`, `ui/test/ui_cdp_fragcut.mjs <port> analyze <demo.dem> <shot.png>` or `ux`).
Only the `render` mode starts a real capture (HLAE + CS2).

## Code style

- **Go (`core/`)**: `gofmt`; keep the planner pure (no file or process side effects outside
  `main.go`/`cli.go`) so it stays testable on synthetic data.
- **Node (`orchestrator/`)**: plain ES modules, no dependencies; keep the mock-HLAE self test
  passing when you change the script generator or the pipeline.
- **Rust (`ui/src-tauri/`)**: `cargo fmt` style; put logic that can be tested without a window
  into free functions with unit tests.
- **Frontend (`ui/dist/`)**: plain ES5-style JavaScript (`var`, `function`), no framework, no
  build step, no external fonts or scripts. Every user-visible string goes through `i18n.js`
  (English and Russian) - no hard-coded English in `app.js` or `index.html`.
- Keep the design as it is: warm charcoal surfaces, one vermilion accent, no gradients or emoji.

## Pull requests

- One topic per pull request; describe what changed and why, and how you tested it.
- Add or update tests when you change behaviour.
- Do not commit demos, videos, logs, tokens or personal paths; `.gitignore` already excludes
  `*.dem`, `*.mp4`, `*.log`, build output and the fetched tools.
- By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
