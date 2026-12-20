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

const VERSION = '0.4.1';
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

const readme = `FragCut ${VERSION}
${'='.repeat(8 + VERSION.length)}

Turns a Counter-Strike 2 demo into an mp4 of the highlights you pick.

Run fragcut.exe, drop a .dem on the window, tick the highlights, pick where to
save and click Render. CS2 starts by itself, fast-forwards through the clips
and closes again. The CS2 window jumps around while recording - that's normal,
frames are captured once per demo tick and the video is assembled afterwards.
Only the mp4 matters.

You need Steam logged in, Counter-Strike 2 installed and the WebView2 runtime
(already on Windows 11; FragCut says so if it is missing). The demo has to
match your CS2 version - CS2 rejects old demos itself.

A highlight is one player's kills in one round (2K/3K/4K/ACE), same as the
match stats. Long pauses between kills are cut automatically. "Detection..."
sets pre-roll, post-roll and how long a pause can be before it is cut. "Trim"
on a row shortens its start or end. "Add to queue" saves the current picks as
another video; "Render queue (N)" renders them one after another. Setup has
the language (English/Russian), the tool paths and "Check for updates".

The build is not code-signed, so SmartScreen may warn on first run ("More
info" -> "Run anyway"). The SHA-256 of the zip is on the release page.

Files:
  fragcut.exe               the app
  core\\fragcut-core.exe     demo parser and highlight planner (Go)
  orchestrator\\             render pipeline (Node.js)
  runtime\\node.exe          Node.js ${runtimeInfo.node ? runtimeInfo.node.version : '(not bundled)'}
  tools\\hlae\\              upstream HLAE 2.193.2 (MIT)
  tools\\ffmpeg\\ffmpeg.exe  FFmpeg ${runtimeInfo.ffmpeg ? runtimeInfo.ffmpeg.version.replace(/^ffmpeg version /, '').split(/[ -]/)[0] : '(not bundled)'} (GPLv3)
  THIRD-PARTY-NOTICES.txt   licenses of the bundled tools

Command line: runtime\\node.exe orchestrator\\render.mjs --help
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
  // System32 tar.exe is bsdtar (reads/writes zip); a GNU tar on PATH may not.
  const zargs = ['-a', '-c', '-f', zipPath, '-C', path.dirname(OUT), path.basename(OUT)];
  const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  let r = isFile(sysTar) ? run(sysTar, zargs, { capture: true }) : { ok: false };
  if (!r.ok || !isFile(zipPath)) r = run('tar.exe', zargs, { capture: true });
  if (!r.ok || !isFile(zipPath)) {
    r = run('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Path '${OUT}' -DestinationPath '${zipPath}' -Force`], { capture: true });
  }
  if (!r.ok || !isFile(zipPath)) fail('zip failed: ' + r.out);
  log(`zip: ${mb(fileSize(zipPath))} -> ${zipPath}`);
}
