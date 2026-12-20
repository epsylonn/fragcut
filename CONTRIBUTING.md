# Contributing

Bug reports and PRs are welcome. For bugs, use the issue template and include the FragCut version
(bottom of the Setup dialog) and the render log if it's a render problem. Don't attach demos or
rendered videos - a `.dem` contains every player's SteamID and chat.

Small fixes: just open a PR. Bigger things (plan JSON, work folder layout, HLAE script): open an
issue first.

To build on Windows: Go 1.27+, Node 24, Rust stable with the MSVC toolchain.
`node fetch-tools.mjs` downloads the pinned HLAE/Node/FFmpeg, `node build-dist.mjs --zip` builds
everything into `dist\`. The frontend is plain JS in `ui/dist` (no npm, no bundler) and is
embedded into the exe at compile time; `build-dist.mjs` touches `src/main.rs` so cargo picks it up.

Tests don't need CS2: `cd core && go vet ./... && go test ./...`, `node orchestrator/test/selftest.mjs`,
`cd ui/src-tauri && cargo test --release`. The CDP helpers in `ui/test/` can drive the app
without a render (`ui_cdp_fragcut.mjs <port> analyze <demo.dem> <shot.png>` or `ux`).

Keep it dependency-free, put new UI strings in `ui/dist/i18n.js` (English and Russian), and don't
commit demos, videos, logs, tokens or personal paths. Contributions are MIT.
