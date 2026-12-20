#!/usr/bin/env node
// selftest.mjs - offline regression test for the thin MVP orchestrator.
//
// Runs the full chain WITHOUT CS2/HLAE:
//   synthetic plan -> generateHlaeScript -> mock-hlae.mjs (fake `mirv`, real TGA frames)
//   -> encodeTake -> concatClips -> out.mp4 (when FFmpeg is available)
//
// Usage: node selftest.mjs [--ffmpeg <path>] [--keep]
// Exit code 0 = all checks passed.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateHlaeScript } from '../hlae-script.mjs';
import {
  detectSequence,
  encodeTake,
  concatClips,
  buildHlaeArgs,
  buildCs2CmdLine,
  parseScriptDiagnostics,
  trimFrozenFrames,
  freezeDecision,
} from '../render.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MOCK = path.join(HERE, 'mock-hlae.mjs');

function parseArgs(argv) {
  const out = { ffmpeg: process.env.FRAGCUT_FFMPEG_EXE || 'ffmpeg', keep: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--ffmpeg') out.ffmpeg = argv[++i];
    else if (argv[i] === '--keep') out.keep = true;
    else if (argv[i] === '--help' || argv[i] === '-h') {
      process.stdout.write('usage: node selftest.mjs [--ffmpeg <path>] [--keep]\n');
      process.exit(0);
    } else {
      process.stderr.write(`unknown argument: ${argv[i]}\n`);
      process.exit(2);
    }
  }
  return out;
}

const opts = parseArgs(process.argv.slice(2));
let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    process.stdout.write(`  PASS  ${name}${detail ? '  (' + detail + ')' : ''}\n`);
  } else {
    failures++;
    process.stdout.write(`  FAIL  ${name}${detail ? '  (' + detail + ')' : ''}\n`);
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fragcut-selftest-'));
process.stdout.write(`selftest workdir: ${tmp}\n`);

try {
  // --- 1. synthetic plan (Cyrillic name on clip 1 exercises SteamID-first matching)
  const plan = {
    version: 1,
    generator: 'fragcut-core selftest',
    demoPath: 'C:\\fake\\selftest.dem',
    demoName: 'selftest.dem',
    mapName: 'de_selftest',
    tickRate: 64,
    durationTicks: 6400,
    recordFps: 64, // capture is tick-locked (one frame per demo tick)
    outputFps: 60,
    width: 64,
    height: 36,
    specMode: 2,
    clips: [
      {
        id: 'clip-0001', kind: 'kill', reason: 'selftest', startTick: 640, endTick: 800, focusTick: 720,
        roundNumber: 1, targetName: 'Тест Игрок', targetSteamId: '76561198000000001',
        victimNames: ['bot3'], weapons: ['ak47'], killTicks: [720], cameraMode: 'pov',
      },
      {
        id: 'clip-0002', kind: 'kill', reason: 'selftest', startTick: 2560, endTick: 2700, focusTick: 2600,
        roundNumber: 2, targetName: 'playerTwo', targetSteamId: '76561198000000002',
        victimNames: ['bot4'], weapons: ['awp'], killTicks: [2600], cameraMode: 'pov',
      },
      {
        // Overlapping / out-of-order clip (as produced by --include-deaths and
        // --sort score): after clip-0002 the playhead is past this clip's start,
        // so the script must seek backwards to capture it from the beginning.
        id: 'clip-0003', kind: 'death', reason: 'selftest', startTick: 700, endTick: 760, focusTick: 730,
        roundNumber: 1, targetName: 'bot3', targetSteamId: '76561198000000003',
        victimNames: ['bot3'], weapons: ['knife'], deathTicks: [730], cameraMode: 'pov',
      },
    ],
  };
  const planFile = path.join(tmp, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan, null, 2));

  // --- 2. generate script + syntax check
  const takesDir = path.join(tmp, 'takes');
  const scriptFile = path.join(tmp, 'fragcut_render.js');
  const script = generateHlaeScript(plan, { takesDir, format: 'tga' });
  fs.writeFileSync(scriptFile, script, 'utf8');
  let syntaxOk = true;
  try { new vm.Script(script, { filename: scriptFile }); } catch { syntaxOk = false; }
  check('generated script parses', syntaxOk, `${script.length} bytes`);
  check('script uses conservative JS (no ?. / ??)', !/\?\.|\?\?/.test(script));

  // --- 3. mock HLAE run
  const logFile = path.join(tmp, 'mock_log.json');
  const r = spawnSync(process.execPath, [MOCK, planFile, scriptFile, takesDir, logFile], { encoding: 'utf8' });
  check('mock-hlae exits 0', r.status === 0, (r.stderr || '').trim().slice(0, 300));
  const log = JSON.parse(fs.readFileSync(logFile, 'utf8'));
  const s = log.summary;
  const cmds = log.cmds;
  const dt = plan.tickRate / plan.recordFps;
  const exp1 = Math.round((800 - 640) / dt);
  const exp2 = Math.round((2700 - 2560) / dt);
  const exp3 = Math.round((760 - 700) / dt);
  check('mock: script quit game', s.quit === true);
  check('mock: clip-0001 frames ~ expected', s.takes['clip-0001'] >= exp1 - 3 && s.takes['clip-0001'] <= exp1 + 3, `${s.takes['clip-0001']} vs ~${exp1}`);
  check('mock: clip-0002 frames ~ expected', s.takes['clip-0002'] >= exp2 - 3 && s.takes['clip-0002'] <= exp2 + 3, `${s.takes['clip-0002']} vs ~${exp2}`);
  check('mock: overlapping clip-0003 frames ~ expected', s.takes['clip-0003'] >= exp3 - 3 && s.takes['clip-0003'] <= exp3 + 3, `${s.takes['clip-0003']} vs ~${exp3}`);
  check('cmds: demo_ui_mode 0 + cl_trueview_show_status 0', cmds.includes('demo_ui_mode 0') && cmds.includes('cl_trueview_show_status 0'));
  check('cmds: TrueView forced (cl_demo_predict 2)', cmds.includes('cl_demo_predict 2'));
  check('cmds: stream setup', cmds.some((c) => /^mirv_streams add /.test(c)) && cmds.some((c) => /^mirv_streams edit /.test(c)) && cmds.some((c) => /^mirv_streams settings edit afxClassic path /.test(c)));
  check('cmds: record format/fps', cmds.includes('mirv_streams record format tga') && cmds.includes('mirv_streams record fps 64'));
  check('cmds: startMovieWav 1', cmds.includes('mirv_streams record startMovieWav 1'));
  check('cmds: host_framerate 64', cmds.includes('host_framerate 64'));
  check('cmds: seeks', cmds.filter((c) => /^mirv_skip tick to \d+$/.test(c)).length >= 1, cmds.filter((c) => /^mirv_skip tick to/.test(c)).join(', '));
  // 5 s seek lead (320 ticks at 64 tick/s) lands the CS2 post-skip re-sync in the pre-roll.
  check('cmds: seek targets include 5 s lead', cmds.includes('mirv_skip tick to 320') && cmds.includes('mirv_skip tick to 2240') && cmds.includes('mirv_skip tick to 380'), cmds.filter((c) => /^mirv_skip tick to/.test(c)).join(', '));
  check('cmds: spec_player 1 + 2 + 3', cmds.includes('spec_player 1') && cmds.includes('spec_player 2') && cmds.includes('spec_player 3'));
  check('cmds: spec_mode 2', cmds.filter((c) => c === 'spec_mode 2').length >= 3);
  check('cmds: record take/start/end x3', cmds.includes('mirv_streams record take clip-0001') && cmds.includes('mirv_streams record take clip-0002') && cmds.includes('mirv_streams record take clip-0003')
    && cmds.filter((c) => c === 'mirv_streams record start').length === 3 && cmds.filter((c) => c === 'mirv_streams record end').length === 3);
  check('cmds: no command spam', cmds.filter((c) => /^spec_player /.test(c)).length === 3, `${cmds.length} cmds total`);
  check('log: recordStart takeFolder reported', (s.messages || []).some((m) => m.includes('recordStart takeFolder=') && m.includes('clip-0001')));
  check('log: script loaded + finished', (s.messages || []).some((m) => m.includes('script loaded')) && (s.messages || []).some((m) => m.includes('finished')));

  // --- 3b. fault injection: paused demo is resumed mid-recording
  {
    const pauseScenario = path.join(tmp, 'scenario_pause.json');
    fs.writeFileSync(pauseScenario, JSON.stringify({ pauseAtTick: 660 }));
    const pauseTakes = path.join(tmp, 'takes_pause');
    const pauseLog = path.join(tmp, 'mock_pause_log.json');
    const rp = spawnSync(process.execPath, [MOCK, planFile, scriptFile, pauseTakes, pauseLog, pauseScenario], { encoding: 'utf8' });
    check('pause: mock-hlae exits 0', rp.status === 0, (rp.stderr || '').trim().slice(0, 300));
    const lp = JSON.parse(fs.readFileSync(pauseLog, 'utf8'));
    const sp = lp.summary;
    check('pause: script resumes the demo (demo_resume)', sp.resumes >= 1 && lp.cmds.includes('demo_resume'), `resumes=${sp.resumes}`);
    check('pause: logged the resume once', (sp.messages || []).filter((m) => m.includes('demo paused - resuming')).length === 1);
    check('pause: clip-0001 still complete', sp.quit === true && sp.takes['clip-0001'] >= exp1 - 3 && sp.takes['clip-0001'] <= exp1 + 3, `${sp.takes['clip-0001']} vs ~${exp1}`);
    check('pause: all clips done', sp.takes['clip-0002'] >= exp2 - 3 && sp.takes['clip-0003'] >= exp3 - 3 && (sp.messages || []).some((m) => m.includes('finished: all clips done')));
  }

  // --- 3c. fault injection: stalled demo ends the take early instead of hanging
  {
    const stallScenario = path.join(tmp, 'scenario_stall.json');
    fs.writeFileSync(stallScenario, JSON.stringify({ stallAtTick: 660 }));
    const stallTakes = path.join(tmp, 'takes_stall');
    const stallLog = path.join(tmp, 'mock_stall_log.json');
    const rs = spawnSync(process.execPath, [MOCK, planFile, scriptFile, stallTakes, stallLog, stallScenario], { encoding: 'utf8' });
    check('stall: mock-hlae exits 0', rs.status === 0, (rs.stderr || '').trim().slice(0, 300));
    const ls = JSON.parse(fs.readFileSync(stallLog, 'utf8'));
    const ss = ls.summary;
    const stallMsg = (ss.messages || []).find((m) => m.includes('stalled at tick 660'));
    check('stall: script detects the stall and quits', ss.quit === true && (ss.messages || []).some((m) => m.includes('finished: demo stalled')), stallMsg);
    check('stall: recording ended once', ls.cmds.filter((c) => c === 'mirv_streams record end').length === 1);
    const sd = parseScriptDiagnostics((ss.messages || []).join(''));
    const st = sd.stalled['clip-0001'];
    check('stall: diagnostic parsed (clip, tick, frozen frames)', !!st && st.tick === 660 && st.frozen >= 1800, JSON.stringify(st));
    const before = detectSequence(path.join(stallTakes, 'clip-0001'));
    const tr = st ? trimFrozenFrames(path.join(stallTakes, 'clip-0001'), st.frozen) : { removed: 0, kept: 0 };
    const after = detectSequence(path.join(stallTakes, 'clip-0001'));
    check(
      'stall: frozen tail trimmed, good frames kept',
      !!before && !!after && tr.removed > 0 && tr.kept >= 10 && tr.kept <= 40 && after.count === tr.kept && after.first === 1,
      `before=${before && before.count} kept=${tr.kept}`,
    );
  }

  // --- 3d. freeze watchdog (pure decision function)
  {
    const t0 = 1000000;
    const running = { frames: 100, lastFrameAt: t0, cs2SeenAt: t0 - 60000, freezeSec: 60 };
    const at = (sec) => freezeDecision(running, t0 + sec * 1000);
    check('freeze: quiet at 10s', at(10).warn === false && at(10).kill === false, JSON.stringify(at(10)));
    check('freeze: warns at 15s, does not kill yet', at(15).warn === true && at(15).kill === false, JSON.stringify(at(15)));
    check('freeze: still waiting at 59s', at(59).warn === true && at(59).kill === false, JSON.stringify(at(59)));
    check('freeze: kills at 60s', at(60).kill === true && Math.round(at(60).idleSec) === 60, JSON.stringify(at(60)));
    const off = freezeDecision({ ...running, freezeSec: 0 }, t0 + 999000);
    check('freeze: disabled with --freeze-timeout 0', off.warn === false && off.kill === false);
    const starting = { frames: 0, lastFrameAt: 0, cs2SeenAt: t0, freezeSec: 60 };
    const sat = (sec) => freezeDecision(starting, t0 + sec * 1000);
    check('freeze: startup grace (no warn/kill at 60s before frame 1)', sat(60).warn === false && sat(60).kill === false);
    check('freeze: startup warns at 95s, kills at 150s', sat(95).warn === true && sat(95).kill === false && sat(150).kill === true);
    const slowStart = { frames: 5, lastFrameAt: t0, cs2SeenAt: t0 - 90000, freezeSec: 60 };
    check('freeze: a new frame resets the idle timer', freezeDecision(slowStart, t0 + 2000).kill === false && freezeDecision(slowStart, t0 + 2000).warn === false);
  }

  // --- 4. sequence detection variants (in-process)
  const unpadded = path.join(tmp, 'unpadded');
  fs.mkdirSync(unpadded);
  for (let i = 1; i <= 12; i++) fs.writeFileSync(path.join(unpadded, `${i}.bmp`), '');
  const su = detectSequence(unpadded);
  check('detectSequence: unpadded 1..12', !!su && su.count === 12 && su.pad === 1 && su.first === 1 && su.last === 12, JSON.stringify(su && { count: su.count, pad: su.pad }));
  const s1 = detectSequence(path.join(takesDir, 'clip-0001'));
  check('detectSequence: padded 00001..', !!s1 && s1.pad === 5 && s1.first === 1 && s1.count === s.takes['clip-0001'], JSON.stringify(s1 && { count: s1.count, pad: s1.pad }));

  // --- 5. launcher argument builders
  const cs2 = buildCs2CmdLine(
    { extraCs2Args: [] },
    { scriptFile: 'C:\\w\\fragcut_render.js', demo: 'C:\\d\\m.dem' },
    { width: 1920, height: 1080 },
  );
  check('cs2 cmdline: +mirv_script_load + playdemo', cs2.includes('+mirv_script_load "C:\\w\\fragcut_render.js"') && cs2.includes('+playdemo "C:\\d\\m.dem"') && cs2.includes('-insecure') && cs2.includes('-novid') && cs2.includes('-width 1920 -height 1080'));
  const hl = buildHlaeArgs({ extraHlaeArgs: [] }, { hook: 'C:\\h\\AfxHookSource2.dll', cs2: 'C:\\g\\cs2.exe' }, cs2);
  check('hlae args: customLoader + hookDllPath + programPath', hl.includes('-customLoader') && hl.includes('-hookDllPath') && hl.includes('-programPath') && hl.includes('-noGui') && hl.includes('-autoStart') && hl.includes('-cmdLine'));

  // --- 6. FFmpeg encode + concat (optional)
  const ffmpeg = opts.ffmpeg;
  const probe = spawnSync(ffmpeg, ['-hide_banner', '-version'], { encoding: 'utf8' });
  if (probe.status === 0) {
    const encDir = path.join(tmp, 'encoded');
    fs.mkdirSync(encDir);
    const files = [];
    const ffprobe = path.join(path.dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    const haveProbe = (ffmpeg.includes('/') || ffmpeg.includes('\\')) && fs.existsSync(ffprobe);
    const streamDuration = (file, sel) => {
      const r2 = spawnSync(ffprobe, ['-v', 'error', '-select_streams', sel, '-show_entries', 'stream=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' });
      return parseFloat((r2.stdout || '').trim());
    };
    for (const clip of plan.clips) {
      const out = path.join(encDir, clip.id + '.mp4');
      const er = encodeTake(ffmpeg, path.join(takesDir, clip.id), clip, plan, out, { crf: 28, preset: 'ultrafast' });
      check(`encodeTake ${clip.id}`, er.ok && fs.existsSync(out) && fs.statSync(out).size > 500, er.ok ? `${er.frames} frames, audio=${er.audio}, ${fs.statSync(out).size} bytes` : er.reason);
      if (er.ok) {
        check(`encodeTake ${clip.id}: wav audio muxed`, er.audio === 'wav');
        // The mock WAV is 1.0 s for every take; the muxed audio must be cut or
        // padded to the video length so concatenated clips stay in sync.
        if (haveProbe) {
          const vd = streamDuration(out, 'v:0');
          const ad = streamDuration(out, 'a:0');
          check(`encodeTake ${clip.id}: audio length matches video`, Number.isFinite(vd) && Number.isFinite(ad) && Math.abs(vd - ad) < 0.05, `video=${vd}s audio=${ad}s`);
        }
        files.push(out);
      }
    }
    // Frame-number gap: delete one frame from a copy of a take; the encoder
    // must renumber and use every remaining frame instead of stopping at the gap.
    const gapTake = path.join(tmp, 'takes_gap');
    fs.cpSync(path.join(takesDir, 'clip-0002'), gapTake, { recursive: true });
    const gapSeqBefore = detectSequence(gapTake);
    fs.rmSync(path.join(gapTake, gapSeqBefore.names[Math.floor(gapSeqBefore.count / 2)]));
    const gapSeq = detectSequence(gapTake);
    check('detectSequence: reports the missing frame number', gapSeq.gaps === 1 && gapSeq.count === gapSeqBefore.count - 1, `gaps=${gapSeq.gaps} count=${gapSeq.count}`);
    const gapOut = path.join(encDir, 'clip-0002-gap.mp4');
    const gr = encodeTake(ffmpeg, gapTake, plan.clips[1], plan, gapOut, { crf: 28, preset: 'ultrafast' });
    check(
      'encodeTake: encodes across a frame-number gap',
      gr.ok && gr.frames === gapSeq.count && gr.gaps === 1 && fs.existsSync(gapOut) && fs.statSync(gapOut).size > 500,
      gr.ok ? `${gr.frames} frames, gaps=${gr.gaps}` : gr.reason,
    );
    const final = path.join(tmp, 'out.mp4');
    // An older file at the output path is replaced only by the finished video,
    // and the temporary build file in the work dir is gone afterwards.
    fs.writeFileSync(final, 'old video');
    concatClips(ffmpeg, files, final, encDir);
    const size = fs.existsSync(final) ? fs.statSync(final).size : 0;
    check('concatClips out.mp4 exists', size > 1000, `${size} bytes`);
    check('concatClips: existing out.mp4 replaced by the new video', size > 1000 && fs.readFileSync(final).subarray(4, 8).toString('latin1') === 'ftyp', `${size} bytes`);
    check('concatClips: no temporary final.mp4 left in the work dir', !fs.existsSync(path.join(encDir, 'final.mp4')));
    const dec = spawnSync(ffmpeg, ['-v', 'error', '-i', final, '-f', 'null', '-'], { encoding: 'utf8' });
    check('out.mp4 decodes cleanly', dec.status === 0 && !(dec.stderr || '').trim(), (dec.stderr || '').trim().slice(0, 200));
    const probe = spawnSync(ffmpeg, ['-hide_banner', '-i', final], { encoding: 'utf8' });
    const info = probe.stderr || '';
    check('out.mp4 has 60 fps H.264 video + AAC audio', /Video: h264/.test(info) && /60 fps/.test(info) && /Audio: aac/.test(info), info.split(/\r?\n/).filter((l) => /Stream #/.test(l)).map((l) => l.trim()).join(' | '));
    // Capture fps 64 -> output 60: 160 source frames => 150 output frames, 140 => 131 (7.156 s / 7.15 s).
    const dur = spawnSync(ffmpeg, ['-hide_banner', '-i', final], { encoding: 'utf8' }).stderr || '';
    const dm = /Duration: (\d+):(\d+):([\d.]+)/.exec(dur);
    const total = dm ? Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]) : 0;
    const expected = (160 + 140 + 60) / 64;
    check('out.mp4 duration matches tick-locked capture', Math.abs(total - expected) < 0.15, `${total.toFixed(2)}s vs ${expected.toFixed(2)}s`);
  } else {
    process.stdout.write('  SKIP  FFmpeg checks (ffmpeg not found; pass --ffmpeg <path>)\n');
  }
} finally {
  if (opts.keep) {
    process.stdout.write(`kept: ${tmp}\n`);
  } else {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

process.stdout.write(failures === 0 ? 'SELFTEST PASSED\n' : `SELFTEST FAILED (${failures} check(s))\n`);
process.exit(failures === 0 ? 0 : 1);
