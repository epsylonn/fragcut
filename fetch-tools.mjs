#!/usr/bin/env node
// fetch-tools.mjs - download the pinned upstream tools that build-dist.mjs bundles.
//
//   node fetch-tools.mjs [--force] [--only hlae,node,ffmpeg]
//                        [--hlae-zip <file>] [--node-zip <file>] [--ffmpeg-zip <file>]
//                        [--keep-archives]
//
// Everything is fetched from the official upstream locations, checked against a
// pinned SHA-256, and unpacked into <repo>/tools (git-ignored):
//
//   tools/hlae-upstream/extracted/   HLAE 2.193.2 (HLAE.exe, x64/AfxHookSource2.dll, LICENSES/...)
//   tools/node/node.exe, LICENSE     Node.js v24.24.0 win-x64
//   tools/ffmpeg/ffmpeg.exe, LICENSE.txt, README.txt
//                                    FFmpeg 9.0.2 essentials build (gyan.dev, GPLv3)
//
// Use --<tool>-zip to supply an archive you downloaded by hand (it must still
// match the pinned SHA-256), or pass --node / --ffmpeg / --tools to
// build-dist.mjs to use tools you already have.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const TOOLS = path.join(ROOT, 'tools');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : def;
};

const TOOLS_DEF = {
  hlae: {
    title: 'HLAE 2.193.2 (AdvancedFX, MIT)',
    url: 'https://github.com/advancedfx/advancedfx/releases/download/v2.193.2/hlae_2_193_2.zip',
    file: 'hlae_2_193_2.zip',
    sha256: '44eec643c4abbe2965b17a0b5e0a9afce5cb77f437b1907a5dd359c021e0dd86',
    bytes: 9137061,
    dest: path.join(TOOLS, 'hlae-upstream', 'extracted'),
    // files that must exist after extraction (relative to dest)
    must: ['HLAE.exe', 'x64/AfxHookSource2.dll'],
  },
  node: {
    title: 'Node.js v24.24.0 win-x64 (MIT)',
    url: 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-x64.zip',
    file: 'node-v24.24.0-win-x64.zip',
    sha256: '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc',
    bytes: 37858374,
    dest: path.join(TOOLS, 'node'),
    must: ['node.exe'],
    pick: ['node.exe', 'LICENSE'],
  },
  ffmpeg: {
    title: 'FFmpeg 9.0.2 essentials build, gyan.dev (GPLv3)',
    url: 'https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.0.2-essentials_build.zip',
    file: 'ffmpeg-9.0.2-essentials_build.zip',
    sha256: '60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba',
    bytes: 114768076,
    dest: path.join(TOOLS, 'ffmpeg'),
    must: ['ffmpeg.exe'],
    pick: ['ffmpeg.exe', 'LICENSE', 'README.txt'],
    rename: { LICENSE: 'LICENSE.txt' },
  },
};

function log(msg) { console.log('[fetch-tools] ' + msg); }
function fail(msg) { console.error('[fetch-tools] ERROR: ' + msg); process.exit(1); }

function sha256File(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function rmrf(p) { fs.rmSync(p, { recursive: true, force: true }); }

async function download(url, dest, bytes) {
  log('downloading ' + url);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  const out = fs.createWriteStream(tmp);
  let got = 0;
  let lastPct = -1;
  try {
    for await (const chunk of res.body) {
      out.write(chunk);
      got += chunk.length;
      const pct = Math.floor((got / bytes) * 10) * 10;
      if (pct !== lastPct) { lastPct = pct; process.stdout.write(`\r  ${(got / 1048576).toFixed(1)} MiB (${pct}%)   `); }
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  } catch (err) {
    out.destroy();
    rmrf(tmp);
    throw err;
  }
  process.stdout.write('\n');
  fs.renameSync(tmp, dest);
}

function extract(zip, dir) {
  rmrf(dir);
  fs.mkdirSync(dir, { recursive: true });
  // bsdtar reads zip archives: the Windows System32 tar.exe always does; a
  // plain `tar` on PATH may be GNU tar (Git Bash), which does not, so try
  // System32 first and fall back to PowerShell's Expand-Archive.
  const sysTar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  const tries = [];
  if (fs.existsSync(sysTar)) tries.push([sysTar, ['-xf', zip, '-C', dir]]);
  tries.push(['tar.exe', ['-xf', zip, '-C', dir]]);
  tries.push(['tar', ['-xf', zip, '-C', dir]]);
  tries.push(['powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`]]);
  tries.push(['pwsh', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip.replace(/'/g, "''")}' -DestinationPath '${dir.replace(/'/g, "''")}' -Force`]]);
  let lastErr = '';
  for (const [cmd, args] of tries) {
    rmrf(dir);
    fs.mkdirSync(dir, { recursive: true });
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    if (!r.error && r.status === 0 && fs.readdirSync(dir).length > 0) return;
    lastErr = r.error ? r.error.message : `exit ${r.status}: ${(r.stderr || r.stdout || '').trim().slice(0, 200)}`;
  }
  rmrf(dir);
  throw new Error(`could not extract ${zip} (${lastErr})`);
}

// Find a file by name anywhere under dir.
function findFile(dir, name) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const hit = findFile(p, name);
      if (hit) return hit;
    } else if (ent.name.toLowerCase() === name.toLowerCase()) {
      return p;
    }
  }
  return null;
}

function installed(def) {
  return def.must.every((rel) => { try { return fs.statSync(path.join(def.dest, rel)).isFile(); } catch { return false; } });
}

async function installOne(name, force) {
  const def = TOOLS_DEF[name];
  if (!force && installed(def)) {
    log(`${name}: already present in ${def.dest} (use --force to re-fetch)`);
    return;
  }
  const localZip = opt(`--${name}-zip`, '');
  const dlDir = path.join(TOOLS, '_download');
  const dlPath = path.join(dlDir, def.file);
  let zip = localZip;
  if (zip) {
    if (!fs.existsSync(zip)) fail(`${name}: archive not found: ${zip}`);
    log(`${name}: using ${zip}`);
  } else {
    zip = dlPath;
    let reuse = false;
    if (fs.existsSync(dlPath) && sha256File(dlPath) === def.sha256) reuse = true;
    if (!reuse) {
      try {
        await download(def.url, dlPath, def.bytes);
      } catch (err) {
        fail(`${name}: download failed (${err.message}).\n  Download it by hand from:\n    ${def.url}\n  and run: node fetch-tools.mjs --${name}-zip <file>`);
      }
    } else {
      log(`${name}: reusing ${dlPath}`);
    }
  }
  const got = sha256File(zip);
  if (got !== def.sha256) {
    fail(`${name}: SHA-256 mismatch for ${zip}\n  expected ${def.sha256}\n  got      ${got}`);
  }
  log(`${name}: sha256 ok (${got})`);

  const tmp = path.join(TOOLS, '_extract', name);
  extract(zip, tmp);
  rmrf(def.dest);
  fs.mkdirSync(def.dest, { recursive: true });
  if (def.pick) {
    // Copy just the files we ship (node.exe + LICENSE, ffmpeg.exe + LICENSE + README).
    for (const want of def.pick) {
      const src = findFile(tmp, want);
      if (!src) continue;
      const outName = (def.rename && def.rename[want]) || want;
      fs.copyFileSync(src, path.join(def.dest, outName));
    }
  } else {
    // Copy everything; if the archive had a single top-level folder, unwrap it.
    let srcRoot = tmp;
    const top = fs.readdirSync(tmp);
    if (top.length === 1 && fs.statSync(path.join(tmp, top[0])).isDirectory()) srcRoot = path.join(tmp, top[0]);
    fs.cpSync(srcRoot, def.dest, { recursive: true });
  }
  rmrf(tmp);
  if (!installed(def)) fail(`${name}: extracted archive is missing expected files in ${def.dest}`);
  log(`${name}: installed -> ${def.dest}`);
  if (!flag('--keep-archives') && !localZip) rmrf(dlPath);
}

const only = opt('--only', '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
for (const n of only) if (!TOOLS_DEF[n]) fail(`unknown tool in --only: ${n} (want hlae, node, ffmpeg)`);
const names = only.length ? only : Object.keys(TOOLS_DEF);
for (const n of names) {
  await installOne(n, flag('--force'));
}
const dlDir = path.join(TOOLS, '_download');
try { if (fs.readdirSync(dlDir).length === 0) fs.rmdirSync(dlDir); } catch { /* ignore */ }
try { if (fs.readdirSync(path.join(TOOLS, '_extract')).length === 0) fs.rmdirSync(path.join(TOOLS, '_extract')); } catch { /* ignore */ }
log('done. Next: node build-dist.mjs --zip');
