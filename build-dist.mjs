#!/usr/bin/env node
// build-dist.mjs - assemble the standalone Windows distribution of FragCut.
//
//   node build-dist.mjs [--out <dir>] [--zip] [--no-build] [--no-runtime]
//                       [--tools <dir>] [--node <node.exe>] [--ffmpeg <ffmpeg.exe>]
//
// Layout produced (default <repo>/dist/fragcut):
//
//   fragcut.exe                    Tauri UI (embedded frontend)
//   core/fragcut-core.exe          Go demo parser + highlight planner
//   orchestrator/render.mjs        Node orchestrator + hlae-script.mjs
//   runtime/node.exe               bundled Node.js runtime
//   tools/hlae/                    upstream HLAE (MIT) - HLAE.exe, x64/AfxHookSource2.dll, LICENSES
//   tools/ffmpeg/ffmpeg.exe        FFmpeg (gyan.dev essentials build) + its LICENSE/README
//   README.txt, THIRD-PARTY-NOTICES.txt
//
// Everything here is our own code plus unmodified upstream tools (HLAE,
// Node.js, FFmpeg). Run `node fetch-tools.mjs` once to download the pinned
// upstream tools into <repo>/tools; the tools directory is also looked up in
// the parent folder (FRAGCUT_TOOLS_DIR or --tools override the location).
// node.exe / ffmpeg.exe can be supplied with --node / --ffmpeg (or
// FRAGCUT_NODE_EXE / FRAGCUT_FFMPEG_EXE) instead of the fetched copies.
// Prerequisites for building: Go, Rust (MSVC toolchain on Windows), Node.js.
//
// Code signing (optional, Windows only) - fragcut.exe and fragcut-core.exe are
// signed with signtool.exe when a certificate is configured; without one the
// step is skipped and the build is unchanged:
//
//   FRAGCUT_SIGN_PFX=<file.pfx>            code-signing certificate file, plus
//   FRAGCUT_SIGN_PFX_PASSWORD=<password>   its password (omit if none)
//   FRAGCUT_SIGN_THUMBPRINT=<sha1>         or: thumbprint of a certificate in
//                                          the Windows certificate store
//   FRAGCUT_SIGNTOOL=<signtool.exe>        optional; else PATH, else the
//                                          newest Windows Kits 10 SDK found
//   FRAGCUT_SIGN_TIMESTAMP=<url|none>      RFC 3161 timestamp server, default
//                                          http://timestamp.digicert.com
//   FRAGCUT_SIGN_DESC=<text>               signature description, default
//                                          "FragCut <version>"

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const VERSION = '0.4.0';
const HERE = path.dirname(fileURLToPath(import.meta.url)); // <repo> (the git repository root)
const PARENT = path.dirname(HERE);
const IS_WIN = process.platform === 'win32';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
};

const OUT = path.resolve(opt('--out', path.join(HERE, 'dist', 'fragcut')));
const DO_BUILD = !flag('--no-build');
const WITH_RUNTIME = !flag('--no-runtime');
const DO_ZIP = flag('--zip');

function log(msg) { console.log(`[dist] ${msg}`); }
function fail(msg) { console.error(`[dist] ERROR: ${msg}`); process.exit(1); }

function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }
function fileSize(p) { return fs.statSync(p).size; }

function which(names) {
  const dirs = (process.env.PATH || process.env.Path || '').split(path.delimiter);
  for (const d of dirs) {
    if (!d) continue;
    for (const n of names) {
      const p = path.join(d, n);
      if (isFile(p)) return p;
    }
  }
  return null;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', encoding: 'utf8', env: opts.env || process.env, cwd: opts.cwd });
  if (r.error) return { ok: false, out: String(r.error.message || r.error) };
  return { ok: r.status === 0, status: r.status, out: ((r.stdout || '') + (r.stderr || '')).trim() };
}

function rmrf(p) {
  let st;
  try { st = fs.lstatSync(p); } catch (e) { return; }
  if (!st.isDirectory()) {
    try { fs.rmSync(p, { force: true }); } catch (e) { /* locked file: leave it */ }
    return;
  }
  try { fs.rmSync(p, { recursive: true, force: true }); return; } catch (e) {
    if (e.code !== 'EPERM' && e.code !== 'EBUSY' && e.code !== 'EACCES') throw e;
  }
  // Something (an open Explorer window, a virus scanner) holds the directory
  // itself; empty it instead so the rebuild can write into the same path.
  for (const name of fs.readdirSync(p)) rmrf(path.join(p, name));
}
function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

// ---------------------------------------------------------------------------
// 1. build core + UI
// ---------------------------------------------------------------------------

function buildCore() {
  const exe = path.join(HERE, 'core', 'fragcut-core.exe');
  if (!DO_BUILD) { if (!isFile(exe)) fail('core exe missing and --no-build given: ' + exe); return exe; }
  let go = process.env.FRAGCUT_GO_EXE || which([IS_WIN ? 'go.exe' : 'go']);
  if (!go) {
    if (isFile(exe)) { log('go toolchain not found - using existing core exe'); return exe; }
    fail('go toolchain not found (set FRAGCUT_GO_EXE or put go on PATH)');
  }
  log('building core: go build -trimpath -ldflags "-s -w" -o fragcut-core.exe .');
  const r = run(go, ['build', '-trimpath', '-ldflags', '-s -w', '-o', 'fragcut-core.exe', '.'], {
    cwd: path.join(HERE, 'core'),
    env: { ...process.env, GOTOOLCHAIN: 'local', GOPROXY: process.env.GOPROXY || 'off', GOFLAGS: process.env.GOFLAGS || '-mod=mod' },
  });
  if (!r.ok) fail('go build failed');
  return exe;
}

function buildUi() {
  const exe = path.join(HERE, 'ui', 'src-tauri', 'target', 'release', 'fragcut.exe');
  if (!DO_BUILD) { if (!isFile(exe)) fail('UI exe missing and --no-build given: ' + exe); return exe; }
  let cargo = process.env.FRAGCUT_CARGO_EXE || which([IS_WIN ? 'cargo.exe' : 'cargo']);
  if (!cargo && isFile(path.join(os.homedir(), '.cargo', 'bin', IS_WIN ? 'cargo.exe' : 'cargo'))) cargo = path.join(os.homedir(), '.cargo', 'bin', IS_WIN ? 'cargo.exe' : 'cargo');
  if (!cargo) {
    if (isFile(exe)) { log('cargo not found - using existing UI exe'); return exe; }
    fail('cargo not found (set FRAGCUT_CARGO_EXE or put cargo on PATH)');
  }
  // The frontend (ui/dist) is embedded at compile time but cargo does not
  // track it as a dependency, so bump main.rs to force the re-embed.
  try {
    const mainRs = path.join(HERE, 'ui', 'src-tauri', 'src', 'main.rs');
    const now = new Date();
    fs.utimesSync(mainRs, now, now);
  } catch { /* missing file: cargo will report it */ }
  log('building UI: cargo build --release');
  const r = run(cargo, ['build', '--release'], { cwd: path.join(HERE, 'ui', 'src-tauri') });
  if (!r.ok) fail('cargo build failed');
  return exe;
}

// ---------------------------------------------------------------------------
// 2. locate bundled runtime tools (Node.js, FFmpeg)
// ---------------------------------------------------------------------------

// Upstream tools directory: --tools, FRAGCUT_TOOLS_DIR, <repo>/tools (where
// fetch-tools.mjs puts them) or the parent folder's tools/ (dev workspace).
function findToolsDir() {
  const cands = [opt('--tools', ''), process.env.FRAGCUT_TOOLS_DIR || '', path.join(HERE, 'tools'), path.join(PARENT, 'tools')];
  for (const c of cands) {
    if (!c) continue;
    try { if (fs.statSync(c).isDirectory()) return path.resolve(c); } catch { /* next */ }
  }
  return path.join(HERE, 'tools');
}
const TOOLS_DIR = findToolsDir();

function findNode() {
  const cands = [
    opt('--node', ''),
    process.env.FRAGCUT_NODE_EXE || '',
    path.join(TOOLS_DIR, 'node', IS_WIN ? 'node.exe' : 'node'),
    which([IS_WIN ? 'node.exe' : 'node']) || '',
  ];
  for (const c of cands) {
    if (!c || !isFile(c)) continue;
    if (fileSize(c) < 5 * 1024 * 1024) continue; // skip shims
    return c;
  }
  return null;
}

function findFfmpeg() {
  const cands = [
    opt('--ffmpeg', ''),
    process.env.FRAGCUT_FFMPEG_EXE || '',
    path.join(TOOLS_DIR, 'ffmpeg', IS_WIN ? 'ffmpeg.exe' : 'ffmpeg'),
    which([IS_WIN ? 'ffmpeg.exe' : 'ffmpeg']) || '',
  ];
  for (const c of cands) {
    if (!c || !isFile(c)) continue;
    if (fileSize(c) < 10 * 1024 * 1024) continue; // skip shims
    return c;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 3. assemble
// ---------------------------------------------------------------------------

const coreExe = buildCore();
const uiExe = buildUi();

if (OUT.length < 12 || OUT === HERE || OUT === PARENT || OUT === TOOLS_DIR || (HERE + path.sep).startsWith(OUT + path.sep) || (PARENT + path.sep).startsWith(OUT + path.sep) || (TOOLS_DIR + path.sep).startsWith(OUT + path.sep)) {
  fail('refusing to use output dir: ' + OUT);
}
log('output: ' + OUT);
rmrf(OUT);
fs.mkdirSync(OUT, { recursive: true });

// UI + core + orchestrator
copyFile(uiExe, path.join(OUT, 'fragcut.exe'));
copyFile(coreExe, path.join(OUT, 'core', 'fragcut-core.exe'));
for (const f of ['render.mjs', 'hlae-script.mjs']) {
  copyFile(path.join(HERE, 'orchestrator', f), path.join(OUT, 'orchestrator', f));
}

// upstream HLAE (MIT), unmodified
const hlaeSrc = path.join(TOOLS_DIR, 'hlae-upstream', 'extracted');
if (!isFile(path.join(hlaeSrc, 'HLAE.exe'))) fail('upstream HLAE not found at ' + hlaeSrc + ' (run: node fetch-tools.mjs, or pass --tools <dir>)');
fs.cpSync(hlaeSrc, path.join(OUT, 'tools', 'hlae'), { recursive: true });
if (!isFile(path.join(OUT, 'tools', 'hlae', 'x64', 'AfxHookSource2.dll'))) fail('HLAE x64/AfxHookSource2.dll missing');

// runtime tools
const runtimeInfo = { node: null, ffmpeg: null };
if (WITH_RUNTIME) {
  const node = findNode();
  if (!node) fail('node.exe not found (run: node fetch-tools.mjs, or use --node <path>)');
  log('node: ' + node);
  copyFile(node, path.join(OUT, 'runtime', 'node.exe'));
  const nodeVer = run(node, ['--version'], { capture: true }).out;
  runtimeInfo.node = { version: nodeVer, bytes: fileSize(node) };

  const ff = findFfmpeg();
  if (!ff) fail('ffmpeg.exe not found (run: node fetch-tools.mjs, or use --ffmpeg <path>)');
  log('ffmpeg: ' + ff);
  copyFile(ff, path.join(OUT, 'tools', 'ffmpeg', 'ffmpeg.exe'));
  // License files sit next to ffmpeg.exe (fetched layout) or one level up (bin/.. of a gyan zip).
  const ffDirs = [path.dirname(ff), path.dirname(path.dirname(ff))];
  for (const lic of ['LICENSE', 'LICENSE.txt', 'README.txt']) {
    const src = ffDirs.map((d) => path.join(d, lic)).find((p) => isFile(p));
    if (src) {
      const dst = path.join(OUT, 'tools', 'ffmpeg', lic === 'LICENSE' ? 'LICENSE.txt' : lic);
      if (!isFile(dst)) copyFile(src, dst);
    }
  }
  const ffVer = run(ff, ['-version'], { capture: true }).out.split(/\r?\n/)[0] || '';
  runtimeInfo.ffmpeg = { version: ffVer, bytes: fileSize(ff) };
} else {
  log('--no-runtime: node.exe and ffmpeg.exe are not bundled (they must be on PATH or set under Setup)');
}

// ---------------------------------------------------------------------------
// 3b. optional code signing
// ---------------------------------------------------------------------------

function findSignTool() {
  if (!IS_WIN) return null;
  const cands = [process.env.FRAGCUT_SIGNTOOL || '', which(['signtool.exe']) || ''];
  // Windows Kits 10 SDKs, newest version first.
  const kits = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, 'C:\\Program Files (x86)'].filter(Boolean);
  for (const k of kits) {
    const base = path.join(k, 'Windows Kits', '10', 'bin');
    let vers = [];
    try { vers = fs.readdirSync(base).sort().reverse(); } catch { /* SDK not installed */ }
    for (const v of vers) cands.push(path.join(base, v, 'x64', 'signtool.exe'));
  }
  return cands.find((c) => c && isFile(c)) || null;
}

function signDist() {
  const pfx = process.env.FRAGCUT_SIGN_PFX || '';
  const thumb = process.env.FRAGCUT_SIGN_THUMBPRINT || '';
  if (!pfx && !thumb) {
    log('code signing: skipped (set FRAGCUT_SIGN_PFX + FRAGCUT_SIGN_PFX_PASSWORD, or FRAGCUT_SIGN_THUMBPRINT, to sign)');
    return;
  }
  if (!IS_WIN) fail('code signing is only supported on Windows (signtool.exe)');
  const signtool = findSignTool();
  if (!signtool) fail('signtool.exe not found - install the Windows SDK or set FRAGCUT_SIGNTOOL');
  const desc = process.env.FRAGCUT_SIGN_DESC || `FragCut ${VERSION}`;
  const ts = process.env.FRAGCUT_SIGN_TIMESTAMP == null ? 'http://timestamp.digicert.com' : process.env.FRAGCUT_SIGN_TIMESTAMP;
  const args = ['sign', '/fd', 'SHA256', '/d', desc];
  if (ts && ts.toLowerCase() !== 'none') args.push('/tr', ts, '/td', 'SHA256');
  if (pfx) {
    if (!isFile(pfx)) fail('FRAGCUT_SIGN_PFX does not exist: ' + pfx);
    args.push('/f', pfx);
    if (process.env.FRAGCUT_SIGN_PFX_PASSWORD) args.push('/p', process.env.FRAGCUT_SIGN_PFX_PASSWORD);
  } else {
    args.push('/sha1', thumb.replace(/\s+/g, ''));
  }
  const files = [path.join(OUT, 'fragcut.exe'), path.join(OUT, 'core', 'fragcut-core.exe')];
  log('code signing with ' + signtool + (ts && ts.toLowerCase() !== 'none' ? ' (timestamp ' + ts + ')' : ' (no timestamp)'));
  for (const f of files) {
    const r = run(signtool, [...args, f]);
    if (!r.ok) fail('signtool sign failed for ' + path.relative(OUT, f));
    log('  signed ' + path.relative(OUT, f));
  }
  // Verification is informational: a test certificate that is not in the
  // machine's trusted root store signs fine but does not verify with /pa.
  for (const f of files) {
    const r = run(signtool, ['verify', '/pa', f], { capture: true });
    if (r.ok) log('  verified ' + path.relative(OUT, f));
    else log('  note: signature of ' + path.relative(OUT, f) + ' is present but not trusted on this machine (self-signed certificate?)');
  }
}
signDist();

// ---------------------------------------------------------------------------
// 4. README + notices
// ---------------------------------------------------------------------------

const readme = `FragCut ${VERSION} - CS2 demo highlight editor (Windows x64)
=========================================================

Turns a Counter-Strike 2 match demo (.dem) into an mp4 of the highlights you
pick: in-eye POV of the player, smooth tick-locked capture, game audio,
TrueView (the player's real aim instead of the spectator camera).

Quick start
-----------
1. Make sure Steam is running and logged in, and Counter-Strike 2 is installed.
   The demo must come from a CS2 version compatible with your installed game
   (recent match demos; older demos are rejected by CS2 itself).
2. Run fragcut.exe.
3. Drop the .dem file on the window, or click "Browse for a demo...".
   FragCut reads the match (a few seconds) and lists every kill and multi-kill
   as a highlight.
4. Pick the highlights you want:
     - click a row to tick / untick it;
     - the player list starts on your own Steam account ("... you") when it is
       in the demo; the tally next to it shows your 2K/3K/4K/ACE count;
     - search (press / to jump there) by player, victim, weapon, round ("r4",
       "round 4") or tag: ace, 3k, multi, hs, no-scope, wallbang, smoke, blind,
       air, opening, trade; or filter by player;
     - sort the list "Best first" (multi-kills, opening and trade kills,
       headshots, no-scopes, wallbangs first) or "Timeline";
     - use Quick pick: Top 5 / Top 10 / Top 20, All shown, Clear;
     - "Trim" on a row opens a small panel that cuts seconds off the start
       ("Before") or the end ("After") of that highlight in 0.5 s steps. The
       cut never reaches into the kills: at least 0.5 s before the first kill
       and after the last kill always stay.
   The 8 best highlights of the current player filter are ticked by default.
5. On the right choose where to save, the resolution, frame rate (30/60/120),
   the clip order in the video, game audio and TrueView. Then click
   "Render N highlights".
6. CS2 starts by itself, plays the chosen clips and closes. When it is done,
   click "Open video" or "Show in folder".
7. Render queue: to make several videos in one session, set the output file
   and click "Add to queue" instead of "Render N highlights". Every queued job
   keeps the selection, trims, output file and video settings it had when it
   was added, so the list can be edited while jobs wait. "Render queue (N)"
   renders the jobs one after another; if a job fails or is cancelled the
   queue stops and keeps the remaining jobs so they can be retried.

During recording the CS2 window plays fast-forward and jumps between clips.
That is expected: frames are captured one per demo tick and the mp4 is built
from those frames at the correct speed. Only the mp4 matters.

Highlight detection
-------------------
A highlight is one player's kills in one round - the unit the game counts as
a multi-kill (2K, 3K, 4K, ACE) - so it matches the match stats. When two kills
of a highlight are far apart, the pause between them is cut out: the video
plays the post-roll after one kill and jumps straight to the pre-roll before
the next. Rows with jump cuts show the total length of their parts and
"N jump cuts" under the duration, and the kill list is split by a tick where
the video jumps.
"Detection..." (above the list) controls pre-roll and post-roll (extra seconds
before the first and after the last kill, and around every jump cut), how long
a pause may be before it is cut ("Skip pauses over" - 0 keeps the whole round
continuous), and whether deaths (victim POV) and team kills are listed.
Applying re-reads the demo and rebuilds the list.

Language
--------
The interface follows the Windows display language: English or Russian. It
can be changed at any time under "Setup" -> Language ("System" follows Windows).

Updates
-------
FragCut reads the public release list at
https://github.com/epsylonn/fragcut/releases shortly after it starts (and on
demand under "Setup" -> "Check for updates"). When a newer version exists, an
"Update to X.Y.Z" button appears in the top bar. It shows the release notes;
"Download and install" fetches the release zip, checks its SHA-256 against the
one published in the release, then copies the new bundle over the FragCut
folder and restarts FragCut. Settings and videos are untouched. Self-update
only works in the portable FragCut folder (fragcut.exe next to orchestrator\),
not when fragcut.exe was copied somewhere on its own. If FragCut is in a
folder your user cannot
write to (for example C:\Program Files), start it as administrator to update
or unpack the new zip over it by hand. The check only reads the public
release list - nothing is uploaded and no account is involved.

What is in this folder
----------------------
  fragcut.exe                  desktop UI (Tauri v2, WebView2)
  core\\fragcut-core.exe        demo parser + highlight planner (Go)
  orchestrator\\render.mjs      render pipeline driver (Node.js)
  orchestrator\\hlae-script.mjs generates the HLAE mirv_script
  runtime\\node.exe             bundled Node.js ${runtimeInfo.node ? runtimeInfo.node.version : '(not bundled)'}
  tools\\hlae\\                  upstream HLAE 2.193.2 (MIT) - game hook + frame capture
  tools\\ffmpeg\\ffmpeg.exe      FFmpeg ${runtimeInfo.ffmpeg ? runtimeInfo.ffmpeg.version.replace(/^ffmpeg version /, '').split(' ')[0] : '(not bundled)'} - encodes H.264/AAC mp4
  THIRD-PARTY-NOTICES.txt      licenses of the bundled tools

Requirements
------------
- Windows 10/11 x64 with the Microsoft Edge WebView2 runtime (preinstalled
  on Windows 11 and up-to-date Windows 10; the UI window needs it). If it is
  missing, FragCut says so at startup and opens the Microsoft download page.
- Steam (logged in) and Counter-Strike 2 installed. CS2 is found automatically
  in the common Steam library folders; otherwise set the path under Setup.
- A GPU/driver able to run CS2. HLAE injects into cs2.exe the same way it does
  when used directly; some antivirus products may ask about it.
- Release builds may be code-signed by the publisher. If a build is not
  signed, SmartScreen may show a warning on first run ("More info" -> "Run
  anyway"); the SHA-256 of the release zip is listed on the releases page.

Command line (optional)
-----------------------
The UI only wraps the Node orchestrator; it can be used directly:

  runtime\\node.exe orchestrator\\render.mjs --demo match.dem --out out.mp4 ^
      [--core core\\fragcut-core.exe] [--hlae tools\\hlae\\HLAE.exe] ^
      [--cs2 <cs2.exe>] [--ffmpeg tools\\ffmpeg\\ffmpeg.exe] ^
      [--width 1920 --height 1080 --fps 60 --max-clips 8] ^
      [--pre-seconds 2 --post-seconds 2.5 --skip-gap-seconds 1.5] ^
      [--weapons awp,knife] [--min-kills 2] [--sort timeline|score] ^
      [--include-deaths] [--include-teamkills] [--no-audio] [--no-trueview] ^
      [--keep] [--dry-run] [--plan-only]

  runtime\\node.exe orchestrator\\render.mjs --plan my-plan.json --out out.mp4
  core\\fragcut-core.exe plan --demo match.dem --max-clips 0 > my-plan.json

The plan JSON lists every candidate highlight with its tick range, POV player
and per-kill details. A highlight with jump cuts is several clips that share
"highlightId" (part 1..N, rendered in order); edit the list (keep the parts of
the highlights you want) and pass it back with --plan to render exactly those.

  runtime\\node.exe orchestrator\\render.mjs --help

Troubleshooting
---------------
- "Steam is not running": start Steam and log in first.
- "Counter-Strike 2 is already running": close CS2 first - the capture starts
  its own instance, which cannot run next to the one you already have open.
- If CS2 hangs during a render: after 60 seconds without a new frame FragCut
  kills the frozen game and still builds the video from the clips recorded so
  far (the log shows a warning and marks the cut-off clip PARTIAL). Render the
  missing highlights again - closing other heavy apps or updating the GPU
  driver usually prevents the hang.
- "NETWORK_DISCONNECT_REPLAY_INCOMPATIBLE": the demo was recorded by an older
  CS2 version than the one installed; use a newer demo.
- No highlights listed: the demo may contain no kills, or deaths/team kills
  are switched off under "Detection...".
- Tool paths can be inspected or changed under "Setup" in the UI (green dot =
  everything found, amber dot = something is missing).
- The render log ("Log" in the top bar) shows the full output of the render
  pipeline and is opened automatically when a render fails.
`;
fs.writeFileSync(path.join(OUT, 'README.txt'), readme, 'utf8');

const notices = `FragCut ${VERSION} - third-party notices
====================================

FragCut itself (UI, core planner, orchestrator) is our own code.
It bundles the following unmodified upstream open-source components:

1. HLAE - Half-Life Advanced Effects 2.193.2 (AdvancedFX)
   Location: tools\\hlae\\
   License: MIT - https://github.com/advancedfx/advancedfx
   License texts of HLAE's bundled third-party libraries are in
   tools\\hlae\\LICENSES\\. This is the unmodified upstream release from
   https://github.com/advancedfx/advancedfx/releases

2. Node.js ${runtimeInfo.node ? runtimeInfo.node.version : ''}
   Location: runtime\\node.exe
   License: MIT (Node.js contributors) - https://nodejs.org/
   Full license: https://github.com/nodejs/node/blob/main/LICENSE

3. FFmpeg (gyan.dev essentials build, GPLv3 build with libx264)
   Location: tools\\ffmpeg\\ffmpeg.exe
   License: GNU General Public License v3 - see tools\\ffmpeg\\LICENSE.txt
   and tools\\ffmpeg\\README.txt. Source: https://ffmpeg.org/ ,
   build: https://www.gyan.dev/ffmpeg/builds/
   This build is distributed under GPLv3 because it includes GPL parts
   (x264, x265, ...). If you redistribute this folder you must comply with
   the GPL for that binary (ship the license and offer the corresponding
   source, available from the URLs above).

4. Go core (core\\fragcut-core.exe) statically links:
   - github.com/markus-wa/demoinfocs-golang/v6 (MIT)
   - google.golang.org/protobuf (BSD-3-Clause)
   - github.com/golang/geo (Apache-2.0), github.com/golang/snappy (BSD-3-Clause)
   - github.com/markus-wa/go-unassert (MIT), gobitread (MIT), godispatch (MIT),
     ice-cipher-go (MIT), quickhull-go/v2 (MIT)

5. UI runtime libraries (statically linked into fragcut.exe):
   Tauri 2, tao, wry, WebView2 loader (MIT/Apache-2.0), rfd (MIT),
   serde (MIT/Apache-2.0), windows-sys (MIT/Apache-2.0), sha2 (MIT/Apache-2.0).
   The window is rendered by the Microsoft Edge WebView2 runtime installed on
   the system.

Counter-Strike 2 and Steam are property of Valve Corporation; this tool only
starts the installed game through HLAE. It does not modify game files.
`;
fs.writeFileSync(path.join(OUT, 'THIRD-PARTY-NOTICES.txt'), notices, 'utf8');

// ---------------------------------------------------------------------------
// 5. summary (+ optional zip)
// ---------------------------------------------------------------------------

function walk(dir) {
  let files = 0;
  let bytes = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) { const r = walk(p); files += r.files; bytes += r.bytes; }
    else { files += 1; bytes += fs.statSync(p).size; }
  }
  return { files, bytes };
}
const tot = walk(OUT);
const mb = (n) => (n / (1024 * 1024)).toFixed(1) + ' MiB';
log(`assembled ${tot.files} files, ${mb(tot.bytes)} -> ${OUT}`);
for (const rel of ['fragcut.exe', 'core/fragcut-core.exe', 'orchestrator/render.mjs', 'runtime/node.exe', 'tools/hlae/HLAE.exe', 'tools/hlae/x64/AfxHookSource2.dll', 'tools/ffmpeg/ffmpeg.exe']) {
  const p = path.join(OUT, rel);
  log(`  ${isFile(p) ? mb(fileSize(p)).padStart(10) : '   MISSING'}  ${rel}`);
}

if (DO_ZIP) {
  const zipPath = path.join(path.dirname(OUT), path.basename(OUT) + `-${VERSION}-win64.zip`);
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath);
  log('zipping -> ' + zipPath);
  let r = run('tar.exe', ['-a', '-c', '-f', zipPath, '-C', path.dirname(OUT), path.basename(OUT)], { capture: true });
  if (!r.ok || !isFile(zipPath)) {
    r = run('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path '${OUT}' -DestinationPath '${zipPath}' -Force`], { capture: true });
  }
  if (!r.ok || !isFile(zipPath)) fail('zip failed: ' + r.out);
  log(`zip: ${mb(fileSize(zipPath))} -> ${zipPath}`);
}
