#!/usr/bin/env node
// mock-hlae.mjs - test-only harness that runs a generated HLAE mirv_script
// against a fake `mirv` object (no CS2, no HLAE). Writes real (tiny) TGA frames
// for every recorded frame so the FFmpeg encode/concat steps can be tested.
//
// Usage: node mock-hlae.mjs <plan.json> <fragcut_render.js> <takesDir> <outLog.json> [scenario.json]
//
// Optional scenario (fault injection):
//   {"pauseAtTick": 700, "pauseFrames": 0}  CS2 pauses the demo when the tick
//                                           reaches pauseAtTick (only the
//                                           script's demo_resume lifts it)
//   {"stallAtTick": 2600}                   demo tick freezes at stallAtTick
//                                           (not paused: playback is stuck)

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const [planFile, scriptFile, takesDir, outLog, scenarioArg] = process.argv.slice(2);
if (!planFile || !scriptFile || !takesDir || !outLog) {
  process.stderr.write('usage: mock-hlae.mjs <plan.json> <script.js> <takesDir> <outLog.json> [scenario.json]\n');
  process.exit(2);
}
const scenario = scenarioArg ? JSON.parse(fs.readFileSync(scenarioArg, 'utf8')) : {};

const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
const tickRate = plan.tickRate || 64;
const dt = tickRate / plan.recordFps;

// Player table: controller index 1 = first clip's target (name + steam id),
// controller index 2 = second clip's target, the rest are bots.
const players = ['', 'playerOne', 'playerTwo', 'bot3', 'bot4', 'bot5'];
const steamIds = ['', '76561198000000001', '76561198000000002', '76561198000000003', '76561198000000004', '76561198000000005'];
for (let i = 1; i < players.length; i++) {
  const clip = plan.clips[i - 1];
  if (clip) {
    if (clip.targetName) players[i] = clip.targetName;
    if (clip.targetSteamId) steamIds[i] = clip.targetSteamId;
  }
}

const state = {
  tick: -1,
  frame: 0,
  fps: 0,
  specTarget: 1,
  specMode: 1,
  currentTake: '',
  recording: null,
  skipTo: null,
  skipDelay: 0,
  startMovieWav: true, // HLAE default
  quit: false,
  paused: false,
  resumes: 0,
  pauseTriggered: false,
  cmds: [],
  messages: [],
  takes: {},
};

function makeController(i) {
  return {
    isPlayerController: () => true,
    isPlayerPawn: () => false,
    getSanitizedPlayerName: () => players[i] || 'bot' + i,
    getPlayerName: () => players[i] || 'bot' + i,
    getSteamId: () => BigInt(steamIds[i] || '76561198000000000'),
    getPlayerPawnHandle: () => ({ idx: 100 + i }),
    getPlayerControllerHandle: () => ({ idx: i }),
    getClassName: () => 'CCSPlayerController',
  };
}
function makePawn(i) {
  return {
    isPlayerController: () => false,
    isPlayerPawn: () => true,
    getObserverMode: () => state.specMode,
    getObserverTargetHandle: () => ({ idx: 100 + state.specTarget }),
    getPlayerControllerHandle: () => ({ idx: i }),
    getClassName: () => 'C_CSPlayerPawn',
  };
}

const mirv = {
  events: {
    clientFrameStageNotify: {
      _cbs: new Map(),
      on(id, cb) { this._cbs.set(id, cb); },
      off(id) { this._cbs.delete(id); },
    },
    recordStart: {
      _cbs: new Map(),
      on(id, cb) { this._cbs.set(id, cb); },
      off(id) { this._cbs.delete(id); },
    },
    recordEnd: {
      _cbs: new Map(),
      on(id, cb) { this._cbs.set(id, cb); },
      off(id) { this._cbs.delete(id); },
    },
  },
  message(text) { state.messages.push(String(text)); },
  exec(cmd) {
    state.cmds.push(cmd);
    const c = String(cmd).trim();
    let m;
    if ((m = /^host_framerate\s+([\d.]+)/.exec(c))) state.fps = Number(m[1]);
    else if ((m = /^spec_player\s+"?(.+?)"?$/.exec(c))) {
      const arg = m[1];
      const n = Number(arg);
      if (Number.isInteger(n) && n > 0) state.specTarget = n;
      else {
        const idx = players.indexOf(arg);
        if (idx > 0) state.specTarget = idx;
      }
    } else if ((m = /^spec_mode\s+(\d+)/.exec(c))) state.specMode = Number(m[1]);
    else if ((m = /^mirv_streams record startMovieWav\s+(\d+)/.exec(c))) state.startMovieWav = Number(m[1]) !== 0;
    else if ((m = /^mirv_streams record take\s+(\S+)/.exec(c))) state.currentTake = m[1];
    else if (/^mirv_streams record start\b/.test(c)) {
      const take = state.currentTake || 'default';
      const dir = path.join(takesDir, take);
      fs.mkdirSync(dir, { recursive: true });
      state.recording = { take, dir, nr: 1 };
      if (!(take in state.takes)) state.takes[take] = 0;
      for (const cb of mirv.events.recordStart._cbs.values()) cb({ takeFolder: dir });
    } else if (/^mirv_streams record end\b/.test(c)) {
      const rec = state.recording;
      if (rec && state.startMovieWav) writeWav(path.join(rec.dir, 'audio.wav'), 1.0, 440);
      state.recording = null;
      for (const cb of mirv.events.recordEnd._cbs.values()) cb({});
    } else if ((m = /^mirv_skip tick to\s+(\d+)/.exec(c))) {
      state.skipTo = Number(m[1]);
      state.skipDelay = 20; // simulate a slow seek
    } else if (c === 'demo_resume') {
      if (state.paused) state.resumes++;
      state.paused = false;
    } else if (c === 'quit') state.quit = true;
  },
  isPlayingDemo: () => state.tick >= 0,
  isDemoPaused: () => state.paused,
  getDemoTick: () => state.tick,
  getDemoTime: () => state.tick / tickRate,
  getEntityFromIndex(i) {
    if (i >= 1 && i <= 10) return makeController(i);
    if (i >= 100 && i <= 110) return makePawn(i - 100);
    return null;
  },
  getEntityFromSplitScreenPlayer() { return makeController(0); },
  isHandleValid: (h) => h !== null && h !== undefined,
  getHandleEntryIndex: (h) => h.idx,
  getHandleSerialNumber: () => 1,
  getHighestEntityIndex: () => 200,
};

// Minimal 16-bit stereo PCM WAV with a sine tone (stands in for HLAE's
// startMovieWav output so the audio mux path can be tested offline).
function writeWav(file, seconds, hz) {
  const rate = 44100;
  const samples = Math.floor(rate * seconds);
  const data = Buffer.alloc(samples * 4);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 4000);
    data.writeInt16LE(v, i * 4);
    data.writeInt16LE(v, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 4, 28);
  h.writeUInt16LE(4, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}

function writeTga(file, w, h, r, g, b) {
  const header = Buffer.alloc(18);
  header[2] = 2; // uncompressed true-color
  header.writeUInt16LE(w, 12);
  header.writeUInt16LE(h, 14);
  header[16] = 24;
  header[17] = 0x20; // top-left origin
  const row = Buffer.alloc(w * 3);
  for (let x = 0; x < w; x++) { row[x * 3] = b; row[x * 3 + 1] = g; row[x * 3 + 2] = r; }
  const body = Buffer.alloc(row.length * h);
  for (let y = 0; y < h; y++) row.copy(body, y * row.length);
  fs.writeFileSync(file, Buffer.concat([header, body]));
}

const ctx = vm.createContext({ mirv, console });
vm.runInContext(fs.readFileSync(scriptFile, 'utf8'), ctx, { filename: scriptFile });

const MAX_FRAMES = 30000;
for (let f = 0; f < MAX_FRAMES && !state.quit; f++) {
  state.frame = f;
  if (f < 10) continue; // pre-demo loading
  if (state.tick < 0) state.tick = 0;
  if (state.skipTo !== null) {
    if (--state.skipDelay <= 0) { state.tick = state.skipTo; state.skipTo = null; }
  } else if (state.paused) {
    // frozen until the script sends demo_resume
  } else if (scenario.stallAtTick !== undefined && state.tick >= scenario.stallAtTick) {
    // playback stuck: tick never advances again (isDemoPaused stays false)
  } else if (!state.pauseTriggered && scenario.pauseAtTick !== undefined && state.tick + dt >= scenario.pauseAtTick) {
    state.pauseTriggered = true;
    state.paused = true;
    state.tick = scenario.pauseAtTick;
  } else {
    state.tick += dt;
  }
  for (const cb of mirv.events.clientFrameStageNotify._cbs.values()) {
    cb({ curStage: 0, isBefore: true });
  }
  if (state.recording) {
    const rec = state.recording;
    const name = String(rec.nr).padStart(5, '0') + '.tga';
    rec.nr++;
    state.takes[rec.take]++;
    writeTga(path.join(rec.dir, name), 64, 36, (rec.nr * 7) & 255, (state.specTarget * 40) & 255, state.tick & 255);
  }
}

const summary = {
  frames: state.frame,
  finalTick: Math.round(state.tick),
  quit: state.quit,
  resumes: state.resumes,
  takes: state.takes,
  messages: state.messages,
  cmdCount: state.cmds.length,
};
fs.writeFileSync(outLog, JSON.stringify({ summary, cmds: state.cmds }, null, 2), 'utf8');
process.stdout.write(JSON.stringify(summary) + '\n');
