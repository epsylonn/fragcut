#!/usr/bin/env node
// render.mjs - FragCut render orchestrator.
//
// Pipeline:
//   1. plan         : demo.dem -> plan.json (highlight clips, POV target, tick
//                     ranges) via `fragcut-core plan`, or an existing --plan file
//   2. generate     : plan.json -> fragcut_render.js (HLAE mirv_script)
//   3. record       : upstream HLAE + CS2 play the demo, script drives
//                     mirv_streams to dump frames per clip into work/takes/<clipId>/
//   4. encode       : FFmpeg turns each take's frame sequence into a clip mp4
//   5. concat       : FFmpeg concat demuxer -> final mp4
//
// Usage: node render.mjs --demo match.dem --out highlight.mp4 [options]
//        node render.mjs --plan selected.json --out highlight.mp4 [options]
// Run with --help for the full option list.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { generateHlaeScript } from './hlae-script.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const HELP = `
FragCut render orchestrator

Required:
  --demo <file.dem>        CS2 demo to render highlights from
                           (not needed with --plan: the plan carries demoPath)
  --out <file.mp4>         output video (required unless --dry-run / --plan-only)

Tool paths:
  --core <exe>             planner/core binary (default: ${path.join(HERE, '..', 'core', 'fragcut-core.exe')})
  --hlae <exe>             upstream HLAE.exe (default: env FRAGCUT_HLAE_EXE or "HLAE.exe" on PATH)
  --hook <dll>             AfxHookSource2.dll (default: <hlae dir>/x64/AfxHookSource2.dll)
  --cs2 <exe>              cs2.exe (default: env FRAGCUT_CS2_EXE, else common Steam library paths)
  --ffmpeg <exe>           ffmpeg (default: env FRAGCUT_FFMPEG_EXE or "ffmpeg" on PATH)

Planning (passed through to core plan):
  --plan <file.json>       use an existing plan instead of running core (e.g. a plan
                           with only the clips the user picked); --fps / --width /
                           --height / --spec-mode override the values in the plan
  --max-clips <n>          (default 8; 0 = unlimited)
  --pre-seconds <f>        (default 2.0)
  --post-seconds <f>       (default 2.5)
  --skip-gap-seconds <f>   cut pauses in a multi-kill highlight: jump straight to the next
                           kill when the dead time between two kills (the gap minus
                           post-roll and pre-roll) is longer than this (default 1.5;
                           0 = keep the highlight continuous)
  --fps <n>                output video fps (default 60); capture itself is always
                           locked to the demo tick rate (one frame per tick)
  --width <n> --height <n> (default 1920x1080)
  --spec-mode <n>          observer mode sent via spec_mode (default 2 = in-eye/POV; 0 = leave alone)
  --include-teamkills      include team kills in the plan
  --include-deaths         also create victim-POV clips for deaths
  --weapons <list>         only include kills with these weapons (comma-separated names or
                           categories: awp, sniper, rifle, pistol, smg, shotgun, lmg, knife,
                           grenade, zeus, deagle, scout; e.g. --weapons awp,knife)
  --min-kills <n>          only keep highlights with at least n kills
  --sort <timeline|score>  clip selection/order (score = multi-kills, opening/trade kills,
                           headshots, no-scope, wallbang, smoke, blinded, airborne ranked first)

Recording / encoding:
  --work <dir>             work directory (default: <out dir>/<out base>.fragcut-work)
  --format <tga|bmp>       frame format for afxClassic (default tga)
  --crf <n>                x264 CRF (default 18)
  --preset <name>          x264 preset (default medium)
  --no-audio               do not record/mux game audio (default: game audio is recorded via
                           HLAE's startMovieWav and muxed as AAC into each clip)
  --no-trueview            do not force cl_demo_predict 2 (TrueView on for any demo build)
  --timeout <seconds>      max wall time for the HLAE/CS2 recording run (default: auto)
  --freeze-timeout <s>     if cs2.exe stops writing frames for this many seconds (the game
                           hung), kill it and encode the clips recorded so far (default 60,
                           0 = wait for --timeout)
  --hlae-arg <arg>         extra HLAE.exe argument (repeatable)
  --cs2-arg <arg>          extra CS2 argument (repeatable)
  --no-steam-check         do not abort when steam.exe is not running
  --allow-running-cs2      do not abort when cs2.exe is already running (normally CS2
                           must be closed: a second instance cannot capture)
  --keep                   keep the work directory (frames, logs)
  --debug-tick             log the demo tick of every rendered frame to the CS2 console
  --dry-run                plan + generate script + print commands, do not launch anything
  --plan-only              run core plan and exit
  --help

Notes:
  * Use upstream HLAE (github.com/advancedfx/advancedfx, MIT).
  * CS2 is launched through HLAE with: -insecure -novid -width W -height H -sw
    +mirv_script_load "<script>" +playdemo "<demo>"
`;

function parseArgs(argv) {
  const opts = {
    extraHlaeArgs: [],
    extraCs2Args: [],
  };
  const bools = new Set(['keep', 'dry-run', 'plan-only', 'help', 'include-teamkills', 'include-deaths', 'debug-tick', 'no-audio', 'no-trueview', 'no-steam-check', 'allow-running-cs2']);
  const aliases = { h: 'help' };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (!a.startsWith('--') && !(a.startsWith('-') && a.length === 2)) {
      throw new Error(`unexpected argument: ${a}`);
    }
    a = a.replace(/^--?/, '');
    let value;
    const eq = a.indexOf('=');
    if (eq >= 0) {
      value = a.slice(eq + 1);
      a = a.slice(0, eq);
    }
    a = aliases[a] || a;
    if (bools.has(a)) {
      opts[a] = value === undefined ? true : value !== 'false' && value !== '0';
      continue;
    }
    if (value === undefined) {
      if (i + 1 >= argv.length) throw new Error(`missing value for --${a}`);
      value = argv[++i];
    }
    if (a === 'hlae-arg') opts.extraHlaeArgs.push(value);
    else if (a === 'cs2-arg') opts.extraCs2Args.push(value);
    else opts[a] = value;
  }
  return opts;
}

function num(opts, name, def, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (opts[name] === undefined) return def;
  const v = Number(opts[name]);
  if (!Number.isFinite(v)) throw new Error(`--${name} must be a number, got "${opts[name]}"`);
  if (integer && !Number.isInteger(v)) throw new Error(`--${name} must be an integer, got "${opts[name]}"`);
  if (v < min || v > max) throw new Error(`--${name} out of range [${min}, ${max}]: ${v}`);
  return v;
}

function log(msg) {
  process.stderr.write(`[render] ${msg}\n`);
}

function whichSync(exe) {
  if (exe.includes('/') || exe.includes('\\') || path.isAbsolute(exe)) {
    return fs.existsSync(exe) ? exe : null;
  }
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const d of dirs) {
    for (const e of exts) {
      const p = path.join(d, exe + (exe.toLowerCase().endsWith(e.toLowerCase()) ? '' : e));
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}

function findCs2() {
  const candidates = [];
  if (process.env.FRAGCUT_CS2_EXE) candidates.push(process.env.FRAGCUT_CS2_EXE);
  if (process.platform === 'win32') {
    candidates.push(
      'C:\\Program Files (x86)\\Steam\\steamapps\\common\\Counter-Strike Global Offensive\\game\\bin\\win64\\cs2.exe',
      'C:\\Program Files\\Steam\\steamapps\\common\\Counter-Strike Global Offensive\\game\\bin\\win64\\cs2.exe',
    );
    for (const drive of ['C', 'D', 'E', 'F', 'G', 'H']) {
      candidates.push(
        `${drive}:\\SteamLibrary\\steamapps\\common\\Counter-Strike Global Offensive\\game\\bin\\win64\\cs2.exe`,
        `${drive}:\\Steam\\steamapps\\common\\Counter-Strike Global Offensive\\game\\bin\\win64\\cs2.exe`,
      );
    }
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function runSync(exe, args, opts = {}) {
  const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true, ...opts });
  return r;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// Step 1: plan
// ---------------------------------------------------------------------------

function runCorePlan(opts, paths) {
  const args = ['plan', '--demo', paths.demo, '--out', paths.planFile];
  const pass = [
    ['max-clips', 8, true],
    ['pre-seconds', 2.0, false],
    ['post-seconds', 2.5, false],
    ['skip-gap-seconds', 1.5, false],
    ['fps', 60, true],
    ['width', 1920, true],
    ['height', 1080, true],
    ['spec-mode', 2, true],
  ];
  for (const [name, def, integer] of pass) {
    const v = num(opts, name, def, integer ? { integer: true, min: 0 } : { min: 0 });
    args.push(`--${name}`, String(v));
  }
  if (opts['include-teamkills']) args.push('--include-teamkills');
  if (opts['include-deaths']) args.push('--include-deaths');
  if (opts.weapons !== undefined) args.push('--weapons', String(opts.weapons));
  if (opts['min-kills'] !== undefined) args.push('--min-kills', String(num(opts, 'min-kills', 0, { integer: true, min: 0 })));
  if (opts.sort !== undefined) args.push('--sort', String(opts.sort));
  log(`core: ${paths.core} ${args.join(' ')}`);
  const r = runSync(paths.core, args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`failed to run core: ${r.error.message}`);
  if (r.status !== 0) {
    throw new Error(`core plan failed (exit ${r.status}): ${(r.stderr || r.stdout || '').trim()}`);
  }
  return readJson(paths.planFile);
}

// ---------------------------------------------------------------------------
// Step 3: recording via HLAE
// ---------------------------------------------------------------------------

function buildCs2CmdLine(opts, paths, plan) {
  const parts = [
    '-insecure',
    '-novid',
    '-width',
    String(plan.width),
    '-height',
    String(plan.height),
    '-sw',
    // CS2 console log (game/csgo/console.log) - used for failure diagnostics.
    '-condebug',
    '+demo_ui_mode',
    '0',
    '+mirv_script_load',
    `"${paths.scriptFile}"`,
    '+playdemo',
    `"${paths.demo}"`,
  ];
  for (const extra of opts.extraCs2Args) parts.push(extra);
  return parts.join(' ');
}

function buildHlaeArgs(opts, paths, cs2CmdLine) {
  const args = [
    '-noGui',
    '-autoStart',
    '-noConfig',
    '-afxDisableSteamStorage',
    '-customLoader',
    '-hookDllPath',
    paths.hook,
    '-programPath',
    paths.cs2,
    '-cmdLine',
    cs2CmdLine,
  ];
  for (const extra of opts.extraHlaeArgs) args.push(extra);
  return args;
}

// CS2 writes its console to game/csgo/console.log when launched with -condebug.
function cs2ConsoleLogPath(cs2) {
  if (!cs2) return null;
  return path.resolve(path.dirname(cs2), '..', '..', 'csgo', 'console.log');
}

// Read the tail of the CS2 console log, but only if it was (re)written after
// mtimeBefore (so a stale log from an earlier run is not mistaken for this one).
function readCs2ConsoleTail(cs2, mtimeBefore, maxBytes = 256 * 1024) {
  const p = cs2ConsoleLogPath(cs2);
  if (!p) return { path: null, fresh: false, text: '' };
  try {
    const stat = fs.statSync(p);
    if (!(stat.mtimeMs > mtimeBefore)) return { path: p, fresh: false, text: '' };
    const len = Math.min(stat.size, maxBytes);
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, stat.size - len);
    fs.closeSync(fd);
    return { path: p, fresh: true, text: buf.toString('utf8') };
  } catch {
    return { path: p, fresh: false, text: '' };
  }
}

function killTree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

function listProcessPids(imageName) {
  if (process.platform !== 'win32') return [];
  const r = spawnSync('tasklist', ['/FI', `IMAGENAME eq ${imageName}`, '/FO', 'CSV', '/NH'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  const pids = [];
  const rx = new RegExp(`^"${imageName.replace(/\./g, '\\.')}","(\\d+)"`, 'i');
  for (const line of (r.stdout || '').split(/\r?\n/)) {
    const m = rx.exec(line.trim());
    if (m) pids.push(Number(m[1]));
  }
  return pids;
}

function countFrameFiles(dir) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      for (const f of fs.readdirSync(path.join(dir, e.name))) {
        if (/\.(tga|bmp)$/i.test(f)) total++;
      }
    } catch {}
  }
  return total;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Watchdog for a hung CS2. While the game is frozen its frame loop does not
// run, so neither the HLAE script nor the demo tick can react - only this
// process can notice that no new frame files appear.
//   state.frames       frames written so far (all takes)
//   state.lastFrameAt  when the last new frame was seen (ms)
//   state.cs2SeenAt    when cs2.exe was first seen (ms); used before frame 1
//   state.freezeSec    --freeze-timeout (0 = off)
// Before the first frame the startup grace is freezeSec + 90 s (demo load +
// script setup normally take ~1 min); after that the limit is freezeSec.
// Returns { idleSec, warn, kill }: warn once (caller logs it once), kill when
// the idle time passes the limit.
function freezeDecision(state, now) {
  if (!state.freezeSec) return { idleSec: 0, warn: false, kill: false };
  const since = state.frames > 0 ? state.lastFrameAt : state.cs2SeenAt;
  if (!since) return { idleSec: 0, warn: false, kill: false };
  const idleSec = (now - since) / 1000;
  const started = state.frames > 0;
  const limit = started ? state.freezeSec : state.freezeSec + 90;
  const warnAt = started ? Math.max(5, Math.min(15, Math.floor(state.freezeSec / 3))) : Math.max(90, limit - 60);
  return { idleSec, warn: idleSec >= warnAt && idleSec < limit, kill: idleSec >= limit };
}

// HLAE.exe (-customLoader -autoStart -noGui) only acts as a launcher: it starts
// cs2.exe suspended, injects the hook DLL, resumes it and exits immediately.
// The recording therefore runs until the newly started cs2.exe exits (our
// mirv_script calls "quit" after the last clip) or the timeout expires.
async function runRecording(opts, paths, hlaeArgs, timeoutSec) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutSec * 1000;
  const preexistingCs2 = new Set(listProcessPids('cs2.exe'));
  const logFile = path.join(paths.workDir, 'hlae.log');
  const out = fs.openSync(logFile, 'w');
  fs.writeSync(out, `# ${paths.hlae} ${hlaeArgs.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}\n`);
  const result = {
    hlaeCode: null,
    hlaeSignal: null,
    hlaeError: null,
    cs2Pids: [],
    cs2Seen: false,
    cs2Exited: false,
    timedOut: false,
    frozen: false,
    frozenSec: 0,
    killed: [],
    wallSec: 0,
  };

  let hlaeExit = null;
  try {
    const child = spawn(paths.hlae, hlaeArgs, {
      cwd: path.dirname(paths.cs2),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: false,
    });
    let bytes = 0;
    const cap = 256 * 1024; // keep log bounded
    const onData = (buf) => {
      if (bytes < cap) {
        try {
          fs.writeSync(out, buf);
        } catch {}
        bytes += buf.length;
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    hlaeExit = await new Promise((resolve) => {
      child.on('error', (err) => resolve({ code: -1, signal: null, error: err.message }));
      child.on('exit', (code, signal) => resolve({ code, signal, error: null }));
    });
  } catch (err) {
    hlaeExit = { code: -1, signal: null, error: err.message };
  }
  try {
    fs.closeSync(out);
  } catch {}
  result.hlaeCode = hlaeExit.code;
  result.hlaeSignal = hlaeExit.signal;
  result.hlaeError = hlaeExit.error;
  log(`HLAE launcher exited code=${hlaeExit.code} signal=${hlaeExit.signal}${hlaeExit.error ? ' error=' + hlaeExit.error : ''}`);
  if (hlaeExit.error) {
    result.wallSec = (Date.now() - startedAt) / 1000;
    return result;
  }

  // Phase 2: wait for the cs2.exe process(es) started by HLAE to exit.
  const hlaeExitedAt = Date.now();
  const graceMs = 30000; // how long to wait for cs2.exe to show up
  const freezeSec = num(opts, 'freeze-timeout', 60, { min: 0 });
  let lastFrames = 0;
  let lastLog = Date.now();
  let frameCount = 0;
  let lastFrameAt = 0;
  let cs2SeenAt = 0;
  let lastScan = 0;
  let freezeWarned = false;
  for (;;) {
    const now = Date.now();
    const current = listProcessPids('cs2.exe').filter((pid) => !preexistingCs2.has(pid));
    for (const pid of current) {
      if (!result.cs2Pids.includes(pid)) {
        result.cs2Pids.push(pid);
        result.cs2Seen = true;
        if (!cs2SeenAt) cs2SeenAt = now;
        log(`cs2.exe started (pid ${pid})`);
      }
    }
    if (result.cs2Seen && current.length === 0) {
      result.cs2Exited = true;
      break;
    }
    if (!result.cs2Seen && now - hlaeExitedAt > graceMs) {
      break; // cs2.exe never appeared
    }
    // Watchdog: scan the takes dir once a second for new frames.
    if (current.length > 0 && now - lastScan >= 1000) {
      lastScan = now;
      const frames = countFrameFiles(paths.takesDir);
      if (frames !== frameCount) {
        frameCount = frames;
        lastFrameAt = now;
        freezeWarned = false;
      }
      const fd = freezeDecision({ frames: frameCount, lastFrameAt, cs2SeenAt, freezeSec }, now);
      if (fd.kill) {
        result.frozen = true;
        result.frozenSec = Math.round(fd.idleSec);
        log(
          `warning: cs2.exe is frozen (no new frames for ${result.frozenSec}s) - killing it; the clips recorded so far will be encoded`,
        );
        for (const pid of current) {
          killTree(pid);
          result.killed.push(pid);
        }
        await sleep(1500);
        break;
      }
      if (fd.warn && !freezeWarned) {
        freezeWarned = true;
        log(
          `warning: cs2.exe has not written a frame for ${Math.round(fd.idleSec)}s - the game may be frozen` +
            (frameCount > 0 ? ` (giving up after ${freezeSec}s without a new frame)` : ''),
        );
      }
    }
    if (now - lastLog > 15000) {
      lastLog = now;
      const frames = frameCount;
      log(`  ...waiting for cs2.exe to finish: ${((now - startedAt) / 1000).toFixed(0)}s elapsed, ${current.length} cs2 process(es), ${frames} frames recorded${frames !== lastFrames ? '' : ' (unchanged)'}`);
      lastFrames = frames;
    }
    if (now >= deadline) {
      result.timedOut = true;
      log(`timeout after ${timeoutSec}s - killing cs2.exe process tree`);
      for (const pid of current) {
        killTree(pid);
        result.killed.push(pid);
      }
      // give the killed processes a moment, then stop waiting
      await sleep(1500);
      break;
    }
    await sleep(1000);
  }
  result.wallSec = (Date.now() - startedAt) / 1000;
  return result;
}

// ---------------------------------------------------------------------------
// Step 4: encode takes
// ---------------------------------------------------------------------------

function detectSequence(takeDir) {
  let files;
  try {
    files = fs.readdirSync(takeDir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);
  } catch {
    return null;
  }
  // Group by prefix + extension. Digit width is tracked per file so that both
  // zero-padded (00001.tga) and unpadded (1.tga ... 10.tga) sequences work.
  const groups = new Map();
  for (const name of files) {
    const m = /^(.*?)(\d+)\.(tga|bmp)$/i.exec(name);
    if (!m) continue;
    const key = `${m[1]}|${m[3].toLowerCase()}`;
    let g = groups.get(key);
    if (!g) {
      g = { prefix: m[1], ext: m[3].toLowerCase(), entries: [] };
      groups.set(key, g);
    }
    g.entries.push({ num: parseInt(m[2], 10), width: m[2].length, name });
  }
  let best = null;
  for (const g of groups.values()) {
    if (!best || g.entries.length > best.entries.length) best = g;
  }
  if (!best || best.entries.length === 0) return null;
  const widths = new Set(best.entries.map((e) => e.width));
  const nameByNum = new Map();
  for (const e of best.entries) {
    if (!nameByNum.has(e.num)) nameByNum.set(e.num, e.name);
  }
  const nums = [...nameByNum.keys()].sort((a, b) => a - b);
  best.numbers = nums;
  best.names = nums.map((n) => nameByNum.get(n));
  best.first = nums[0];
  best.last = nums[nums.length - 1];
  best.count = nums.length;
  // Frames missing inside the range (image2 would stop at the first gap).
  best.gaps = best.last - best.first + 1 - best.count;
  // Uniform digit width across all files => zero-padded to that width;
  // otherwise the sequence is unpadded and "%d" is used.
  best.pad = widths.size === 1 ? [...widths][0] : 1;
  return best;
}

// Re-number a frame sequence with gaps into a compact 1..N directory (hard
// links when possible) so FFmpeg's image2 demuxer encodes every frame.
function compactSequence(takeDir, seq) {
  const compactDir = path.join(takeDir, '_seq');
  fs.rmSync(compactDir, { recursive: true, force: true });
  fs.mkdirSync(compactDir, { recursive: true });
  const pad = String(seq.count).length;
  for (let i = 0; i < seq.names.length; i++) {
    const src = path.join(takeDir, seq.names[i]);
    const dst = path.join(compactDir, `${seq.prefix}${String(i + 1).padStart(pad, '0')}.${seq.ext}`);
    try {
      fs.linkSync(src, dst);
    } catch {
      fs.copyFileSync(src, dst);
    }
  }
  return { dir: compactDir, pad, first: 1 };
}

// Encode one take's frame sequence (+ optional game audio) into an mp4.
// Capture is tick-locked at plan.recordFps (the demo tick rate); when the
// requested output fps differs, the FFmpeg "fps" filter resamples the
// timeline evenly (no skipped/duplicated source ticks, constant output rate).
function encodeTake(ffmpeg, takeDir, clip, plan, outMp4, encOpts) {
  const seq = detectSequence(takeDir);
  if (!seq) return { ok: false, reason: 'no frames found' };
  // Missing frame numbers would make the image2 demuxer stop at the first
  // gap; encode a compacted copy of the sequence instead.
  const src = seq.gaps > 0 ? compactSequence(takeDir, seq) : { dir: takeDir, pad: seq.pad, first: seq.first };
  const spec = `%0${src.pad}d`;
  const pattern = path.join(src.dir, `${seq.prefix.replace(/%/g, '%%')}${spec}.${seq.ext}`);
  const recordFps = plan.recordFps || Math.round(plan.tickRate || 64);
  const outputFps = plan.outputFps || plan.recordFps || 60;
  // Length of the encoded video: the fps filter emits round(N * out / rec)
  // frames (verified against FFmpeg), each 1/outputFps long.
  const outFrames = recordFps !== outputFps ? Math.round((seq.count * outputFps) / recordFps) : seq.count;
  const outDur = (outFrames / outputFps).toFixed(6);
  const wantAudio = encOpts.audio !== false;
  const audioFile = path.join(takeDir, 'audio.wav');
  let hasAudio = false;
  if (wantAudio) {
    try {
      hasAudio = fs.existsSync(audioFile) && fs.statSync(audioFile).size > 44;
    } catch {
      hasAudio = false;
    }
  }
  const filters = [];
  if (recordFps !== outputFps) filters.push(`fps=${outputFps}`);
  if (plan.width % 2 !== 0 || plan.height % 2 !== 0) filters.push('pad=ceil(iw/2)*2:ceil(ih/2)*2');
  const args = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-framerate',
    String(recordFps),
    '-start_number',
    String(src.first),
    '-i',
    pattern,
  ];
  if (wantAudio) {
    if (hasAudio) args.push('-i', audioFile);
    else args.push('-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo');
  }
  if (filters.length) args.push('-vf', filters.join(','));
  if (wantAudio) {
    args.push('-map', '0:v:0', '-map', '1:a:0', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
    // Cut/pad the audio to the exact length of the video so every clip has
    // audio == video duration. Otherwise a take whose WAV is a little longer
    // than its frames would shift the audio of every following clip when the
    // clips are concatenated with stream copy. (-shortest with an infinite
    // apad overshoots by several AAC frames, so bound the output with -t.)
    if (hasAudio) args.push('-af', `apad=whole_dur=${outDur}`);
    args.push('-t', outDur);
  } else {
    args.push('-an');
  }
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    encOpts.preset,
    '-crf',
    String(encOpts.crf),
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    outMp4,
  );
  const r = runSync(ffmpeg, args, { maxBuffer: 16 * 1024 * 1024 });
  if (r.error) return { ok: false, reason: `ffmpeg failed to start: ${r.error.message}` };
  if (r.status !== 0) {
    return { ok: false, reason: `ffmpeg exit ${r.status}: ${(r.stderr || '').trim().slice(0, 500)}` };
  }
  return {
    ok: true,
    frames: seq.count,
    first: seq.first,
    last: seq.last,
    gaps: seq.gaps,
    pattern,
    audio: wantAudio ? (hasAudio ? 'wav' : 'silent') : 'none',
  };
}

// Parse the [fragcut] diagnostic lines from the CS2 console log. A stalled
// take ends with "clip <id>: stalled at tick <t> frozen=<frames>": the last
// `frozen` frames of that take repeat the same demo tick.
function parseScriptDiagnostics(text) {
  const stalled = {};
  const re = /\[fragcut\] clip (\S+): stalled at tick (\d+) frozen=(\d+)/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    stalled[m[1]] = { tick: Number(m[2]), frozen: Number(m[3]) };
  }
  return { stalled };
}

// Drop the frozen tail of a stalled take (plus 2 frames of margin) so the
// clip ends just before the demo stopped advancing.
function trimFrozenFrames(takeDir, frozen) {
  const seq = detectSequence(takeDir);
  if (!seq) return { removed: 0, kept: 0 };
  const keep = seq.count - frozen - 2;
  if (keep <= 0) return { removed: 0, kept: seq.count };
  let removed = 0;
  for (let i = keep; i < seq.names.length; i++) {
    try {
      fs.rmSync(path.join(takeDir, seq.names[i]), { force: true });
      removed++;
    } catch {
      /* leave it */
    }
  }
  return { removed, kept: keep };
}

// HLAE records game audio through CS2's "startmovie <key> wav" and redirects
// the WAV to its default startMovieWavPath "{RECORD_PATH}\{TAKE}{TAKE_NUMBER}\audio.wav",
// i.e. "<cs2 cwd>/untitled_rec/<take><takeNr>/audio.wav". HLAE prints one
// 'Recording to "<dir>"' line per take; move each audio.wav next to the take's
// frames and remove the folder it created inside the game directory.
function collectTakeAudio(cs2, consoleMtimeBefore, clips, takesDir) {
  const diag = readCs2ConsoleTail(cs2, consoleMtimeBefore, 8 * 1024 * 1024);
  const results = [];
  if (!diag.fresh) return results;
  const re = /Recording to "([^"]+)"/g;
  let m;
  while ((m = re.exec(diag.text)) !== null) {
    const takeFolder = m[1];
    const base = path.basename(takeFolder);
    const clip = clips.find((c) => base.startsWith(c.id));
    if (!clip) continue;
    const wav = path.join(takeFolder, 'audio.wav');
    const dest = path.join(takesDir, clip.id, 'audio.wav');
    try {
      if (!fs.existsSync(wav)) {
        results.push({ id: clip.id, ok: false, reason: 'audio.wav not written', takeFolder });
        continue;
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(wav, dest);
      const bytes = fs.statSync(dest).size;
      // Remove the take folder we caused HLAE/CS2 to create in the game dir.
      try {
        fs.rmSync(takeFolder, { recursive: true, force: true });
      } catch {
        /* leave it if locked */
      }
      results.push({ id: clip.id, ok: true, bytes, takeFolder });
    } catch (err) {
      results.push({ id: clip.id, ok: false, reason: err.message, takeFolder });
    }
  }
  return results;
}

function concatClips(ffmpeg, clipFiles, outFile, workDir) {
  if (clipFiles.length === 0) throw new Error('no clips were encoded');
  // Build the video among the work files, then move it into place in one step:
  // a cancelled or failed run never leaves a half-written video at outFile and
  // an existing file there is only replaced once the new one is complete.
  const tmpOut = path.join(workDir, 'final.mp4');
  try { fs.rmSync(tmpOut, { force: true }); } catch {}
  if (clipFiles.length === 1) {
    fs.copyFileSync(clipFiles[0], tmpOut);
  } else {
    const listFile = path.join(workDir, 'concat.txt');
    const lines = clipFiles.map((f) => `file '${path.resolve(f).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`);
    fs.writeFileSync(listFile, lines.join('\n') + '\n', 'utf8');
    const r = runSync(
      ffmpeg,
      ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', tmpOut],
      { maxBuffer: 16 * 1024 * 1024 },
    );
    if (r.error) throw new Error(`ffmpeg concat failed to start: ${r.error.message}`);
    if (r.status !== 0) throw new Error(`ffmpeg concat exit ${r.status}: ${(r.stderr || '').trim().slice(0, 500)}`);
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  try {
    fs.renameSync(tmpOut, outFile);
  } catch (err) {
    if (err.code === 'EXDEV') {
      fs.copyFileSync(tmpOut, outFile);
      fs.rmSync(tmpOut, { force: true });
      return;
    }
    const why = err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES' ? 'the file is open in another program' : err.message;
    throw new Error(`cannot write ${outFile}: ${why}`);
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const dryRun = !!opts['dry-run'];
  const planOnly = !!opts['plan-only'];
  const keep = !!opts.keep;

  // --- resolve core paths -------------------------------------------------
  const core = path.resolve(opts.core || path.join(HERE, '..', 'core', 'fragcut-core.exe'));
  let demo = opts.demo ? path.resolve(opts.demo) : null;
  let outFile = opts.out ? path.resolve(opts.out) : null;

  if (!opts.plan && !demo) throw new Error('missing required --demo <file.dem> (or --plan <plan.json>)');
  if (demo && !fs.existsSync(demo)) throw new Error(`demo not found: ${demo}`);
  if (!outFile && !dryRun && !planOnly) throw new Error('missing required --out <file.mp4>');

  if (opts.plan) {
    const planFileIn = path.resolve(opts.plan);
    if (!fs.existsSync(planFileIn)) throw new Error(`plan not found: ${planFileIn}`);
    const pre = readJson(planFileIn);
    if (!demo) demo = pre.demoPath;
  }

  // work dir
  const demoBase = path.basename(demo || 'demo').replace(/\.[^.]+$/, '');
  let workDir;
  if (opts.work) workDir = path.resolve(opts.work);
  else if (outFile) workDir = path.join(path.dirname(outFile), `${path.basename(outFile).replace(/\.[^.]+$/, '')}.fragcut-work`);
  else workDir = path.join(os.tmpdir(), `fragcut-${demoBase}`);
  fs.mkdirSync(workDir, { recursive: true });
  const takesDir = path.join(workDir, 'takes');
  const encodedDir = path.join(workDir, 'encoded');
  // Start from an empty takes/encoded dir: leftovers of an interrupted run
  // (e.g. the same --work dir reused) must never be mixed into this render.
  for (const d of [takesDir, encodedDir]) {
    fs.rmSync(d, { recursive: true, force: true });
    fs.mkdirSync(d, { recursive: true });
  }

  const paths = {
    core,
    demo,
    workDir,
    takesDir,
    encodedDir,
    planFile: path.join(workDir, 'plan.json'),
    scriptFile: path.join(workDir, 'fragcut_render.js'),
  };

  // --- step 1: plan -------------------------------------------------------
  let plan;
  if (opts.plan) {
    plan = readJson(path.resolve(opts.plan));
    // CLI overrides for a pre-built plan (e.g. a hand-picked clip list from the UI).
    if (opts.fps !== undefined) plan.outputFps = num(opts, 'fps', 60, { integer: true, min: 1, max: 1000 });
    if (opts.width !== undefined) plan.width = num(opts, 'width', 1920, { integer: true, min: 16, max: 16384 });
    if (opts.height !== undefined) plan.height = num(opts, 'height', 1080, { integer: true, min: 16, max: 16384 });
    if (opts['spec-mode'] !== undefined) plan.specMode = num(opts, 'spec-mode', 2, { integer: true, min: 0, max: 10 });
    if (!Array.isArray(plan.clips) || plan.clips.length === 0) throw new Error('plan has no clips');
    plan.clips.forEach((c, i) => {
      if (!c.id) c.id = `clip-${String(i + 1).padStart(4, '0')}`;
    });
    fs.writeFileSync(paths.planFile, JSON.stringify(plan, null, 2), 'utf8');
    log(`using existing plan ${opts.plan} (${plan.clips.length} clips, ${plan.width}x${plan.height} @${plan.outputFps || plan.recordFps}fps)`);
  } else {
    if (!fs.existsSync(core)) throw new Error(`core binary not found: ${core}`);
    plan = runCorePlan(opts, paths);
    const hlCount = new Set(plan.clips.map((c) => c.highlightId || c.id)).size;
    log(
      `plan: ${hlCount} highlight(s) in ${plan.clips.length} clip(s), map=${plan.mapName}, tickRate=${plan.tickRate}, recordFps=${plan.recordFps}, outputFps=${plan.outputFps || plan.recordFps}`,
    );
  }
  if (!plan.clips || plan.clips.length === 0) {
    throw new Error('plan has no clips (no kills matched)');
  }
  if (planOnly) {
    process.stdout.write(paths.planFile + '\n');
    return 0;
  }

  // Fail on a bad output path now, not after a long CS2 recording.
  if (outFile && !dryRun) {
    try {
      fs.mkdirSync(path.dirname(outFile), { recursive: true });
    } catch (err) {
      throw new Error(`cannot create the output directory ${path.dirname(outFile)}: ${err.message}`);
    }
  }

  // --- step 2: generate HLAE script ---------------------------------------
  const format = (opts.format || 'tga').toLowerCase();
  if (format !== 'tga' && format !== 'bmp') throw new Error('--format must be tga or bmp');
  const script = generateHlaeScript(plan, {
    takesDir,
    format,
    debugTick: !!opts['debug-tick'],
    audio: !opts['no-audio'],
    trueView: !opts['no-trueview'],
  });
  fs.writeFileSync(paths.scriptFile, script, 'utf8');
  log(`script: ${paths.scriptFile}`);

  // --- resolve tools ------------------------------------------------------
  let hlae = opts.hlae || process.env.FRAGCUT_HLAE_EXE || whichSync('HLAE.exe') || whichSync('hlae');
  if (hlae) hlae = path.resolve(hlae);
  const hook = opts.hook ? path.resolve(opts.hook) : hlae ? path.join(path.dirname(hlae), 'x64', 'AfxHookSource2.dll') : null;
  let cs2 = opts.cs2 ? path.resolve(opts.cs2) : findCs2();
  let ffmpeg = opts.ffmpeg || process.env.FRAGCUT_FFMPEG_EXE || whichSync('ffmpeg') || whichSync('ffmpeg.exe');
  if (ffmpeg && (ffmpeg.includes('/') || ffmpeg.includes('\\'))) ffmpeg = path.resolve(ffmpeg);

  paths.hlae = hlae || '<HLAE.exe>';
  paths.hook = hook || '<AfxHookSource2.dll>';
  paths.cs2 = cs2 || '<cs2.exe>';
  paths.ffmpeg = ffmpeg || '<ffmpeg>';

  const cs2CmdLine = buildCs2CmdLine(opts, paths, plan);
  const hlaeArgs = buildHlaeArgs(opts, paths, cs2CmdLine);

  const encOpts = {
    crf: num(opts, 'crf', 18, { min: 0, max: 51 }),
    preset: opts.preset || 'medium',
    audio: !opts['no-audio'],
  };

  // total clip duration estimate for the default timeout
  const totalClipTicks = plan.clips.reduce((a, c) => a + Math.max(0, c.endTick - c.startTick), 0);
  const totalClipSec = totalClipTicks / (plan.tickRate || 64);
  const autoTimeout = Math.ceil(300 + totalClipSec * 2 + plan.clips.length * 20);
  const timeoutSec = num(opts, 'timeout', autoTimeout, { min: 10 });

  if (dryRun) {
    const summary = {
      demo: paths.demo,
      out: outFile,
      workDir,
      takesDir,
      plan: paths.planFile,
      script: paths.scriptFile,
      clips: plan.clips.map((c) => ({ id: c.id, target: c.targetName, startTick: c.startTick, endTick: c.endTick, seconds: +((c.endTick - c.startTick) / (plan.tickRate || 64)).toFixed(2) })),
      hlae: paths.hlae,
      hook: paths.hook,
      cs2: paths.cs2,
      ffmpeg: paths.ffmpeg,
      hlaeArgs,
      cs2CmdLine,
      timeoutSec,
    };
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    return 0;
  }

  // --- validate tools for a real run --------------------------------------
  const missing = [];
  if (!hlae || !fs.existsSync(hlae)) missing.push(`HLAE.exe (--hlae / FRAGCUT_HLAE_EXE): ${paths.hlae}`);
  if (!hook || !fs.existsSync(hook)) missing.push(`AfxHookSource2.dll (--hook): ${paths.hook}`);
  if (!cs2 || !fs.existsSync(cs2)) missing.push(`cs2.exe (--cs2 / FRAGCUT_CS2_EXE): ${paths.cs2}`);
  if (!ffmpeg) missing.push('ffmpeg (--ffmpeg / FRAGCUT_FFMPEG_EXE / PATH)');
  if (missing.length) {
    throw new Error('missing tools:\n  - ' + missing.join('\n  - '));
  }
  const ffVersion = runSync(ffmpeg, ['-version'], { maxBuffer: 4 * 1024 * 1024 });
  if (ffVersion.error || ffVersion.status !== 0) throw new Error(`ffmpeg does not run: ${ffmpeg}`);

  if (!opts['no-steam-check'] && process.platform === 'win32' && listProcessPids('steam.exe').length === 0) {
    throw new Error(
      'Steam is not running. CS2 exits right after start (or crashes) when Steam is not running.\n' +
        '  Start Steam (logged in), then run again. (Use --no-steam-check to skip this check.)',
    );
  }
  if (!opts['allow-running-cs2'] && process.platform === 'win32') {
    const running = listProcessPids('cs2.exe');
    if (running.length) {
      throw new Error(
        `Counter-Strike 2 is already running (pid ${running.join(', ')}). Close it and try again - ` +
          'the capture starts its own CS2 instance, which cannot run next to the existing one.\n' +
          '  (Use --allow-running-cs2 to skip this check.)',
      );
    }
  }

  // --- step 3: record -----------------------------------------------------
  let consoleMtimeBefore = 0;
  try {
    consoleMtimeBefore = fs.statSync(cs2ConsoleLogPath(cs2)).mtimeMs;
  } catch {
    /* no previous console.log */
  }
  log(`launching HLAE (timeout ${timeoutSec}s)`);
  log(`  ${paths.hlae} ${hlaeArgs.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
  const result = await runRecording(opts, paths, hlaeArgs, timeoutSec);
  log(
    `recording run finished: cs2Seen=${result.cs2Seen} cs2Exited=${result.cs2Exited} timedOut=${result.timedOut} frozen=${result.frozen} wall=${result.wallSec.toFixed(1)}s`,
  );
  log(`  log: ${path.join(workDir, 'hlae.log')}`);

  // --- step 3b: collect game audio (WAV) written by HLAE's startMovieWav ----
  const audioResults = encOpts.audio ? collectTakeAudio(cs2, consoleMtimeBefore, plan.clips, takesDir) : [];
  for (const a of audioResults) {
    if (a.ok) log(`audio ${a.id}: ${(a.bytes / 1024).toFixed(0)} KiB -> ${path.join(takesDir, a.id, 'audio.wav')}`);
    else log(`audio ${a.id}: missing (${a.reason})`);
  }

  // --- step 3c: stalled takes ----------------------------------------------
  // If the demo stalled mid-clip the script ended the take and quit; drop the
  // frames that repeat the frozen tick so the clip ends just before the stall.
  const consoleText = readCs2ConsoleTail(cs2, consoleMtimeBefore, 8 * 1024 * 1024);
  const scriptDiag = parseScriptDiagnostics(consoleText.fresh ? consoleText.text : '');
  for (const clip of plan.clips) {
    const st = scriptDiag.stalled[clip.id];
    if (!st) continue;
    const trimmed = trimFrozenFrames(path.join(takesDir, clip.id), st.frozen);
    log(`take ${clip.id}: demo stalled at tick ${st.tick} - dropped ${trimmed.removed} frozen frame(s), kept ${trimmed.kept}`);
  }

  // --- step 4: encode takes -----------------------------------------------
  const encoded = [];
  const report = [];
  const recordFps = plan.recordFps || Math.round(plan.tickRate || 64);
  const tickRate = plan.tickRate || 64;
  for (const clip of plan.clips) {
    const takeDir = path.join(takesDir, clip.id);
    const clipMp4 = path.join(encodedDir, `${clip.id}.mp4`);
    const expectedFrames = Math.round(((clip.endTick - clip.startTick) * recordFps) / tickRate);
    const enc = encodeTake(ffmpeg, takeDir, clip, plan, clipMp4, encOpts);
    if (enc.ok) {
      const partial = enc.frames < expectedFrames - Math.max(3, Math.round(expectedFrames * 0.02));
      log(
        `encode ${clip.id}: ${enc.frames} frames (${enc.first}..${enc.last}) @${plan.recordFps}->${plan.outputFps || plan.recordFps}fps, audio=${enc.audio}` +
          `${enc.gaps > 0 ? `, ${enc.gaps} missing frame(s) renumbered` : ''}${partial ? `, PARTIAL (expected ~${expectedFrames})` : ''} -> ${clipMp4}`,
      );
      encoded.push(clipMp4);
      report.push({
        id: clip.id,
        ok: true,
        frames: enc.frames,
        expectedFrames,
        partial,
        gaps: enc.gaps,
        audio: enc.audio,
        target: clip.targetName,
      });
    } else {
      log(`encode ${clip.id}: SKIPPED (${enc.reason})`);
      report.push({ id: clip.id, ok: false, reason: enc.reason, target: clip.targetName });
    }
  }

  fs.writeFileSync(
    path.join(workDir, 'render-report.json'),
    JSON.stringify(
      { plan: paths.planFile, recording: result, audio: audioResults, cs2ConsoleLog: cs2ConsoleLogPath(cs2), clips: report },
      null,
      2,
    ),
    'utf8',
  );

  if (result.frozen) {
    const partialCount = report.filter((r) => r.ok && r.partial).length;
    log(
      `warning: cs2.exe froze (no new frames for ${result.frozenSec}s) - recording was cut short; ` +
        `${encoded.length}/${plan.clips.length} clips encoded${partialCount ? ` (${partialCount} partial)` : ''}`,
    );
  }

  if (encoded.length === 0) {
    const hints = [];
    if (!result.cs2Seen) hints.push('cs2.exe never started (check --cs2 / HLAE log)');
    if (result.cs2Seen && !result.cs2Exited && !result.timedOut && !result.frozen) hints.push('cs2.exe exited unexpectedly');
    if (result.frozen) hints.push('cs2.exe froze before any clip was recorded');
    if (result.timedOut) hints.push('recording timed out (script may be stuck or demo never started playing)');
    const diag = readCs2ConsoleTail(cs2, consoleMtimeBefore);
    if (diag.fresh) {
      if (/REPLAY_INCOMPATIBLE/.test(diag.text)) {
        const m = /Network version (\d+) is incompatible/.exec(diag.text);
        hints.push(
          `CS2 rejected the demo as incompatible with this game version${m ? ` (network version ${m[1]})` : ''} - use a demo recorded on a recent CS2 build`,
        );
      } else if (!/\[fragcut\] script loaded/.test(diag.text)) {
        hints.push('the HLAE script never reported "script loaded" (check +mirv_script_load / hook DLL)');
      } else if (!/\[fragcut\] setup complete/.test(diag.text)) {
        hints.push('script loaded but demo playback never started (check +playdemo / demo file)');
      }
    }
    throw new Error(
      `no frames were recorded.${hints.length ? ' Possible cause: ' + hints.join('; ') + '.' : ''} ` +
        `Check ${path.join(workDir, 'hlae.log')}` +
        (diag.fresh ? ` and ${diag.path}.` : '.'),
    );
  }

  // --- step 5: concat -----------------------------------------------------
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  concatClips(ffmpeg, encoded, outFile, workDir);
  const stat = fs.statSync(outFile);
  log(`output: ${outFile} (${(stat.size / (1024 * 1024)).toFixed(2)} MiB, ${encoded.length}/${plan.clips.length} clips)`);

  if (!keep) {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch (err) {
      log(`warning: could not remove work dir ${workDir}: ${err.message}`);
    }
  } else {
    log(`kept work dir: ${workDir}`);
  }
  return 0;
}

export {
  detectSequence,
  encodeTake,
  concatClips,
  buildHlaeArgs,
  buildCs2CmdLine,
  collectTakeAudio,
  parseScriptDiagnostics,
  trimFrozenFrames,
  freezeDecision,
};

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (invokedDirectly) {
  main()
    .then((code) => process.exit(code || 0))
    .catch((err) => {
      process.stderr.write(`[render] error: ${err.message}\n`);
      process.exit(1);
    });
}
