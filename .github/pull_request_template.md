## What changed

<!-- A short description of the change. -->

## Why

<!-- The problem it solves; link the issue if there is one (Fixes #...). -->

## How it was tested

- [ ] `cd core && go vet ./... && go test ./...`
- [ ] `node orchestrator/test/selftest.mjs`
- [ ] `cd ui/src-tauri && cargo test --release`
- [ ] UI checked without CS2 (`ui/test/ui_cdp_fragcut.mjs` analyze / ux) or with a real render (describe below)

<!-- What you ran and what you saw. -->

## Checklist

- [ ] New user-visible strings are in `ui/dist/i18n.js` in both English and Russian
- [ ] No demos, videos, logs, tokens or personal paths in the diff
- [ ] Docs (`README.md`, `ui/README.md`, `orchestrator/README.md`, `CHANGELOG.md`) updated if behaviour changed
