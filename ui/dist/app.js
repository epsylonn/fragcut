// FragCut UI frontend (plain JS, Tauri v2 withGlobalTauri).
(function () {
  'use strict';

  var tauri = window.__TAURI__ || {};
  var invoke = tauri.core && tauri.core.invoke;
  var listen = tauri.event && tauri.event.listen;

  function $(id) { return document.getElementById(id); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  var STORE_KEY = 'fragcut-ui/v2';
  var TOOL_IDS = ['node', 'core', 'renderScript', 'hlae', 'cs2', 'ffmpeg'];
  var TOOL_LABELS = { node: 'Node.js', core: 'Planner', renderScript: 'Render script', hlae: 'HLAE', cs2: 'CS2', ffmpeg: 'FFmpeg' };
  var TOOL_FILES = { node: 'node.exe', core: 'fragcut-core.exe', renderScript: 'render.mjs', hlae: 'HLAE.exe', cs2: 'cs2.exe', ffmpeg: 'ffmpeg.exe' };
  var DEFAULT_DETECT = { preSeconds: 2, postSeconds: 2.5, skipGapSeconds: 1.5, includeDeaths: false, includeTeamkills: false };
  var DEFAULT_RENDER = { outPath: '', outCustom: false, autoOut: '', width: 1920, height: 1080, fps: 60, order: 'timeline', audio: true, trueView: true };
  var DEFAULT_PICK = 8;

  var settings = {
    tools: {},
    home: '',
    detect: clone(DEFAULT_DETECT),
    render: clone(DEFAULT_RENDER),
    sort: 'score',
    lastDemo: '',
  };

  var state = {
    detected: { replaysDir: '', outDir: '', home: '', steamId: '' },
    myName: '',            // target name of the local Steam user in the open demo
    plan: null,
    highlights: [],        // grouped view of plan.clips (one entry per highlight)
    demoPath: '',
    selected: {},          // highlight id -> true
    filter: { q: '', player: '' },
    analyzing: false,
    running: false,
    starting: false,       // Render clicked, output file being checked / confirmed
    analyzeSeq: 0,
    prog: null,
    lastOut: '',
    lastErrLine: '',
  };

  // ------------------------------------------------------------------ small helpers

  function dirname(p) {
    var i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
    return i > 0 ? p.slice(0, i) : '';
  }
  function basename(p) {
    var i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
    return i >= 0 ? p.slice(i + 1) : p;
  }
  function joinPath(dir, file) {
    if (!dir) return file;
    return dir.replace(/[\\/]+$/, '') + '\\' + file;
  }
  function stripExt(name) {
    var i = name.lastIndexOf('.');
    return i > 0 ? name.slice(0, i) : name;
  }
  function samePath(a, b) {
    return String(a || '').replace(/\//g, '\\').toLowerCase() === String(b || '').replace(/\//g, '\\').toLowerCase();
  }
  function numOr(v, def) {
    if (v === undefined || v === null) return def;
    var s = String(v).trim();
    if (s === '') return def;
    var n = Number(s);
    return Number.isFinite(n) ? n : def;
  }
  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }

  // Short message at the bottom of the window. Used for things that used to
  // vanish into the (often closed) log drawer: failed file dialogs, a dropped
  // non-demo file, actions refused while a render is running.
  function toast(text, kind) {
    var box = $('toasts');
    if (!box) return;
    var t = el('div', 'toast' + (kind ? ' ' + kind : ''), text);
    box.appendChild(t);
    while (box.childNodes.length > 4) box.removeChild(box.firstChild);
    var life = kind === 'err' ? 5200 : 3600;
    setTimeout(function () { t.classList.add('out'); }, life);
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, life + 400);
  }

  // In-app replacement for window.confirm (which is a bare WebView2 dialog).
  // Resolves true only when the OK button was pressed; Esc and Cancel give false.
  function confirmDialog(opts) {
    return new Promise(function (resolve) {
      var dlg = $('confirmDialog');
      $('confirmTitle').textContent = opts.title || 'Are you sure?';
      $('confirmText').textContent = opts.text || '';
      $('confirmOk').textContent = opts.ok || 'OK';
      $('confirmCancel').textContent = opts.cancel || 'Cancel';
      $('confirmOk').className = 'btn ' + (opts.danger ? 'danger-outline' : 'primary');
      function onClose() {
        dlg.removeEventListener('close', onClose);
        resolve(dlg.returnValue === 'ok');
      }
      dlg.addEventListener('close', onClose);
      dlg.returnValue = '';
      dlg.showModal();
      $('confirmOk').focus();
    });
  }

  // { file, dir, parentDir } for a path; all false when the bridge is missing.
  async function pathInfo(path) {
    try {
      return await invoke('path_info', { path: String(path || '') });
    } catch (e) {
      return { file: false, dir: false, parentDir: true };
    }
  }

  function formatClock(sec) {
    var s = Math.max(0, Math.floor(sec));
    var m = Math.floor(s / 60);
    var r = s % 60;
    return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
  }
  function formatSpan(sec) {
    if (sec < 60) return sec.toFixed(1) + ' s';
    return formatClock(sec);
  }
  function tickRate(plan) {
    return plan && plan.tickRate > 0 ? plan.tickRate : 64;
  }
  function mapLabel(name) {
    if (!name) return 'Unknown map';
    var s = String(name).replace(/^(de|cs|awp|dz|gd|hb|ar|aim)_/i, '');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function byScore(a, b) {
    return (b.score || 0) - (a.score || 0) || (a.startTick || 0) - (b.startTick || 0);
  }
  function byTimeline(a, b) {
    return (a.startTick || 0) - (b.startTick || 0);
  }

  // ------------------------------------------------------------------ settings

  function loadSettings() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      var d = JSON.parse(raw);
      if (!d || typeof d !== 'object') return;
      if (d.tools && typeof d.tools === 'object') {
        TOOL_IDS.forEach(function (id) { if (typeof d.tools[id] === 'string') settings.tools[id] = d.tools[id]; });
      }
      if (typeof d.home === 'string') settings.home = d.home;
      if (d.detect && typeof d.detect === 'object') {
        ['preSeconds', 'postSeconds', 'skipGapSeconds'].forEach(function (k) {
          if (d.detect[k] !== undefined && d.detect[k] !== null && d.detect[k] !== '' && Number.isFinite(Number(d.detect[k]))) settings.detect[k] = Number(d.detect[k]);
        });
        settings.detect.includeDeaths = !!d.detect.includeDeaths;
        settings.detect.includeTeamkills = !!d.detect.includeTeamkills;
      }
      if (d.render && typeof d.render === 'object') {
        if (typeof d.render.outPath === 'string') settings.render.outPath = d.render.outPath;
        settings.render.outCustom = !!d.render.outCustom;
        if (typeof d.render.autoOut === 'string') settings.render.autoOut = d.render.autoOut;
        if (Number.isFinite(Number(d.render.width)) && Number.isFinite(Number(d.render.height))) {
          settings.render.width = Number(d.render.width);
          settings.render.height = Number(d.render.height);
        }
        if (Number.isFinite(Number(d.render.fps))) settings.render.fps = Number(d.render.fps);
        if (d.render.order === 'timeline' || d.render.order === 'score') settings.render.order = d.render.order;
        if (typeof d.render.audio === 'boolean') settings.render.audio = d.render.audio;
        if (typeof d.render.trueView === 'boolean') settings.render.trueView = d.render.trueView;
      }
      if (d.sort === 'score' || d.sort === 'timeline') settings.sort = d.sort;
      if (typeof d.lastDemo === 'string') settings.lastDemo = d.lastDemo;
    } catch (e) { /* ignore corrupt settings */ }
  }

  function saveSettings() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(settings)); } catch (e) { /* ignore */ }
  }

  // ------------------------------------------------------------------ tools

  function toolsMissing() {
    return TOOL_IDS.filter(function (id) { return !(settings.tools[id] || '').trim(); });
  }

  function syncToolInputs() {
    TOOL_IDS.forEach(function (id) {
      var inp = $('t_' + id);
      if (inp) {
        inp.value = settings.tools[id] || '';
        inp.classList.remove('bad');
        inp.removeAttribute('title');
      }
    });
  }

  function applyTools(t, force) {
    t = t || {};
    state.detected.replaysDir = t.replaysDir || '';
    state.detected.outDir = t.outDir || '';
    state.detected.home = t.home || '';
    state.detected.steamId = t.steamId || '';
    // Saved tool paths belong to the tree the settings were saved from; if the
    // app now runs from a different tree (e.g. a dist build), re-detect.
    var moved = !!(state.detected.home && settings.home.toLowerCase() !== state.detected.home.toLowerCase());
    force = force || moved;
    TOOL_IDS.forEach(function (id) {
      if ((force || !(settings.tools[id] || '').trim()) && t[id]) settings.tools[id] = t[id];
    });
    if (state.detected.home) settings.home = state.detected.home;
    syncToolInputs();
    updateToolsUi();
    updateEmptyState();
    saveSettings();
  }

  function updateToolsUi() {
    var missing = toolsMissing();
    var names = missing.map(function (id) { return TOOL_LABELS[id]; });
    var dot = $('toolsDot');
    dot.className = 'dot ' + (missing.length ? 'warn' : 'ok');
    $('toolsBtn').title = missing.length ? 'Missing: ' + names.join(', ') : 'All tools found';
    var note = $('missingNote');
    if (missing.length) {
      note.hidden = false;
      note.textContent = 'Missing ' + names.join(', ') + ' — click to open Setup.';
    } else {
      note.hidden = true;
    }
    refreshSetupStatus();
    updateRenderButton();
  }

  // Status line of the Setup dialog: empty paths first, then paths that do
  // not point at a file (checked against the disk while the dialog is open).
  function refreshSetupStatus() {
    var st = $('setupStatus');
    var missing = toolsMissing();
    var bad = TOOL_IDS.filter(function (id) {
      var inp = $('t_' + id);
      return inp && inp.classList.contains('bad');
    });
    if (missing.length) {
      st.textContent = 'Missing: ' + missing.map(function (id) { return TOOL_LABELS[id]; }).join(', ');
      st.className = 'setup-status warn';
    } else if (bad.length) {
      st.textContent = 'File not found: ' + bad.map(function (id) { return TOOL_LABELS[id]; }).join(', ');
      st.className = 'setup-status warn';
    } else {
      st.textContent = 'All tools found';
      st.className = 'setup-status ok';
    }
  }

  function checkToolField(id) {
    var inp = $('t_' + id);
    if (!inp) return;
    var v = inp.value.trim();
    inp.classList.remove('bad');
    inp.removeAttribute('title');
    if (!v) { refreshSetupStatus(); return; }
    pathInfo(v).then(function (info) {
      if (inp.value.trim() !== v) return;
      if (!info.file) {
        inp.classList.add('bad');
        inp.title = info.dir ? 'This is a folder, not a file' : 'File not found';
      }
      refreshSetupStatus();
    });
  }

  function openSetup() {
    syncToolInputs();
    updateToolsUi();
    TOOL_IDS.forEach(checkToolField);
    $('setupDialog').showModal();
  }

  // ------------------------------------------------------------------ views

  function showView(name) {
    $('viewEmpty').hidden = name !== 'empty';
    $('viewAnalyzing').hidden = name !== 'analyzing';
    $('viewError').hidden = name !== 'error';
    $('viewPicker').hidden = name !== 'picker';
  }

  function updateEmptyState() {
    var btn = $('reopenBtn');
    if (settings.lastDemo) {
      btn.textContent = 'Reopen ' + basename(settings.lastDemo);
      btn.hidden = false;
    } else {
      btn.hidden = true;
    }
    var hint = $('replaysHint');
    if (state.detected.replaysDir) {
      hint.textContent = 'Demos are usually here: ' + state.detected.replaysDir;
      hint.hidden = false;
    } else {
      hint.hidden = true;
    }
  }

  // ------------------------------------------------------------------ log

  function logLine(text, cls) {
    var log = $('log');
    // Follow new lines only when the view is already at the bottom, so
    // scrolling up to read something is not undone by the next log line.
    var stick = !$('logDrawer').hidden && log.scrollHeight - log.scrollTop - log.clientHeight < 28;
    var span = document.createElement('span');
    if (cls) span.className = cls;
    span.textContent = String(text) + '\n';
    log.appendChild(span);
    while (log.childNodes.length > 4000) log.removeChild(log.firstChild);
    if (stick) log.scrollTop = log.scrollHeight;
  }
  function openLog() {
    $('logDrawer').hidden = false;
    $('logBtn').classList.add('on');
    var log = $('log');
    log.scrollTop = log.scrollHeight;
  }
  function closeLog() {
    $('logDrawer').hidden = true;
    $('logBtn').classList.remove('on');
  }
  function toggleLog() {
    if ($('logDrawer').hidden) openLog(); else closeLog();
  }

  // ------------------------------------------------------------------ demo + analysis

  // A plan clip is one recorded take. A highlight (one player's kills in one
  // round) is one or more clips that share highlightId; the renderer records
  // them in order and joins them, which is how pauses between kills are
  // skipped. Plans without highlightId (older planner) treat every clip as
  // its own highlight.
  function buildHighlights(plan) {
    var clips = (plan && plan.clips) || [];
    var list = [];
    var byId = {};
    clips.forEach(function (c) {
      var hid = c.highlightId || c.id;
      var h = byId[hid];
      if (!h) {
        h = {
          id: hid,
          segments: [],
          kills: [],
          killTicks: [],
          deathTicks: [],
          victimNames: [],
          weapons: [],
          headshots: 0,
          hasKills: false,
          killCount: 0,
          deathCount: 0,
          targetName: '',
          targetSteamId: '',
          targetSide: '',
          roundNumber: 0,
          reason: '',
          kind: '',
          score: 0,
          startTick: 0,
          endTick: 0,
          focusTick: 0,
          durationTicks: 0,
          skippedTicks: 0,
          cuts: 0,
        };
        byId[hid] = h;
        list.push(h);
      }
      h.segments.push(c);
    });
    list.forEach(function (h) {
      h.segments.sort(function (a, b) {
        return (a.part || 0) - (b.part || 0) || (a.startTick || 0) - (b.startTick || 0);
      });
      var prevEnd = null;
      h.segments.forEach(function (c, i) {
        if (i === 0) {
          h.startTick = c.startTick || 0;
          h.focusTick = c.focusTick || c.startTick || 0;
          h.roundNumber = c.roundNumber || 0;
          h.targetName = c.targetName || '';
          h.targetSteamId = c.targetSteamId || '';
          h.targetSide = c.targetSide || '';
          h.score = c.score || 0;
          h.reason = c.reason || '';
          h.kind = c.kind || '';
        }
        h.endTick = Math.max(h.endTick, c.endTick || 0);
        h.durationTicks += Math.max(0, (c.endTick || 0) - (c.startTick || 0));
        if (prevEnd !== null && (c.startTick || 0) > prevEnd) h.skippedTicks += (c.startTick || 0) - prevEnd;
        prevEnd = Math.max(prevEnd === null ? 0 : prevEnd, c.endTick || 0);
        (c.kills || []).forEach(function (k) { h.kills.push(k); h.hasKills = true; });
        (c.killTicks || []).forEach(function (t) { h.killTicks.push(t); });
        (c.deathTicks || []).forEach(function (t) { h.deathTicks.push(t); });
        (c.victimNames || []).forEach(function (v) { h.victimNames.push(v); });
        (c.weapons || []).forEach(function (w) { h.weapons.push(w); });
        h.headshots += c.headshots || 0;
      });
      h.kills.sort(function (a, b) { return (a.tick || 0) - (b.tick || 0); });
      h.killTicks.sort(function (a, b) { return a - b; });
      h.deathTicks.sort(function (a, b) { return a - b; });
      if (h.hasKills) {
        h.kills.forEach(function (k) { if (k.kind === 'death') h.deathCount++; else h.killCount++; });
        h.kind = h.killCount > 0 && h.deathCount > 0 ? 'mixed' : (h.killCount > 0 ? 'kill' : 'death');
      } else {
        h.killCount = h.killTicks.length;
        h.deathCount = h.deathTicks.length;
      }
      h.cuts = Math.max(0, h.segments.length - 1);
    });
    return list;
  }

  function planSignature(plan) {
    return buildHighlights(plan).map(function (h) {
      return h.id + ':' + h.segments.map(function (c) { return c.startTick + '-' + c.endTick; }).join('+');
    }).join(',');
  }

  function defaultSelection(highlights) {
    var top = highlights.slice().sort(byScore).slice(0, DEFAULT_PICK);
    var sel = {};
    top.forEach(function (h) { sel[h.id] = true; });
    return sel;
  }

  async function pickDemo() {
    if (state.running) { toast('A render is running — cancel it before opening another demo.', 'warn'); return; }
    try {
      var picked = await invoke('pick_file', {
        title: 'Select a CS2 demo',
        extensions: ['dem'],
        save: false,
        defaultPath: state.demoPath || state.detected.replaysDir || '',
      });
      if (picked) openDemo(picked);
    } catch (err) {
      logLine('pick failed: ' + err, 'err');
      toast('Could not open the file dialog: ' + err, 'err');
    }
  }

  async function openDemo(path, auto) {
    path = String(path || '').trim();
    if (!path) return;
    if (state.running) {
      toast('A render is running — cancel it before opening another demo.', 'warn');
      return;
    }
    await analyze(path, !!auto);
  }

  function autoOutFor(demoPath) {
    var base = stripExt(basename(demoPath)) + '-highlights.mp4';
    var dir = state.detected.outDir || dirname(demoPath);
    return joinPath(dir, base);
  }

  function highlightIds(plan) {
    return buildHighlights(plan).map(function (h) { return h.id; }).sort().join(',');
  }

  // Show the picker again from the plan that is already in memory.
  function showPicker() {
    renderMatchStrip();
    renderPlayerFilter();
    renderPlayerStats();
    renderList();
    showView('picker');
    updateSelectionUi();
  }

  // Analyze `path` (default: the open demo). Nothing about the open demo is
  // changed unless the analysis succeeds, so a failed attempt can go "Back"
  // and the previous demo stays the one reopened on the next start.
  async function analyze(path, auto) {
    path = String(path || state.demoPath || '').trim();
    if (!path || !invoke) return;
    var seq = ++state.analyzeSeq;
    var prevPlan = state.plan;
    var sameDemoBefore = !!prevPlan && samePath(prevPlan.demoPath, path);
    var sigBefore = sameDemoBefore ? planSignature(prevPlan) : '';
    var idsBefore = sameDemoBefore ? highlightIds(prevPlan) : '';
    state.analyzing = true;
    $('analyzingName').textContent = basename(path);
    showView('analyzing');
    updateRenderButton();
    var d = settings.detect;
    try {
      var plan = await invoke('analyze_demo', {
        req: {
          core: (settings.tools.core || '').trim(),
          demo: path,
          preSeconds: d.preSeconds,
          postSeconds: d.postSeconds,
          skipGapSeconds: d.skipGapSeconds,
          includeDeaths: !!d.includeDeaths,
          includeTeamkills: !!d.includeTeamkills,
        },
      });
      if (seq !== state.analyzeSeq) return;
      state.analyzing = false;
      if (!plan || !Array.isArray(plan.clips)) throw new Error('unexpected planner output');
      var newPath = plan.demoPath || path;
      var sameDemo = !!prevPlan && samePath(prevPlan.demoPath, newPath);
      var same = sameDemo && planSignature(plan) === sigBefore;
      var idsSame = sameDemo && highlightIds(plan) === idsBefore;
      state.plan = plan;
      state.highlights = buildHighlights(plan);
      state.demoPath = newPath;
      settings.lastDemo = newPath;
      if (!same) {
        if (!sameDemo) {
          // The local Steam user is the default player filter, so opening your
          // own match starts on your highlights (the dropdown switches to all).
          state.myName = '';
          if (state.detected.steamId) {
            var mine = state.highlights.find(function (h) { return h.targetSteamId && h.targetSteamId === state.detected.steamId; });
            if (mine) state.myName = mine.targetName;
          }
          state.filter.q = '';
          $('search').value = '';
          syncSearchUi();
          state.filter.player = state.myName;
        }
        if (idsSame) {
          // Same highlights, different cut points (pre/post-roll changed):
          // keep the user's picks instead of resetting to the default ones.
          var kept = {};
          state.highlights.forEach(function (h) { if (state.selected[h.id]) kept[h.id] = true; });
          state.selected = Object.keys(kept).length ? kept : defaultSelection(visibleHighlights());
        } else {
          state.selected = defaultSelection(visibleHighlights());
        }
      }
      // The output name follows the demo until the user picks a path of their own.
      if (!settings.render.outCustom || !settings.render.outPath || samePath(settings.render.outPath, settings.render.autoOut)) {
        settings.render.autoOut = autoOutFor(state.demoPath);
        settings.render.outPath = settings.render.autoOut;
        settings.render.outCustom = false;
      }
      saveSettings();
      syncRenderInputs();
      showPicker();
      logLine('analyzed ' + (plan.demoName || basename(newPath)) + ' — ' + state.highlights.length + ' highlights found (' + plan.clips.length + ' clips)', 'sys');
    } catch (err) {
      if (seq !== state.analyzeSeq) return;
      state.analyzing = false;
      var msg = String(err && err.message ? err.message : err);
      if (auto && /not found/i.test(msg)) {
        // The demo remembered from last time is gone; quietly fall back.
        settings.lastDemo = '';
        saveSettings();
        updateEmptyState();
        showView('empty');
        updateRenderButton();
        return;
      }
      $('errorText').textContent = msg;
      var back = $('errorBackBtn');
      if (state.plan && state.demoPath) {
        back.hidden = false;
        back.textContent = 'Back to ' + basename(state.demoPath);
      } else {
        back.hidden = true;
      }
      $('errorSetupBtn').hidden = !toolsMissing().length;
      showView('error');
      updateRenderButton();
      logLine('analysis failed: ' + msg, 'err');
    }
  }

  // ------------------------------------------------------------------ picker rendering

  // Text a highlight can be found by: player, victims, weapons, round number
  // and the tags shown on the row (multi-kill, headshot, opening, trade, ...).
  function searchHaystack(h) {
    var parts = [h.targetName || '', (h.victimNames || []).join(' '), (h.weapons || []).join(' '), h.reason || ''];
    if (h.roundNumber) parts.push('r' + h.roundNumber, 'round ' + h.roundNumber);
    var kc = h.killCount || 0;
    if (kc >= 5) parts.push('ace 5k');
    else if (kc >= 2) parts.push('multi-kill multi ' + kc + 'k');
    else if (kc === 1) parts.push('single');
    (h.kills || []).forEach(function (k) {
      if (k.opening) parts.push('opening first');
      if (k.trade) parts.push('trade');
      if (k.headshot) parts.push('hs headshot');
      if (k.noScope) parts.push('noscope no-scope');
      if (k.wallbang) parts.push('wallbang');
      if (k.throughSmoke) parts.push('smoke');
      if (k.blinded) parts.push('blind blinded');
      if (k.airborne) parts.push('air airborne');
    });
    return parts.join(' ').toLowerCase();
  }

  function escapeRx(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // Every word of the query must match at the start of a word in the haystack.
  // Short words (r4, 5k, hs, 1) must match a whole word so "r1" does not hit
  // rounds 10-19; longer words also match as prefixes ("nigh" -> NightOwl).
  function searchMatches(haystack, q) {
    var tokens = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
    for (var i = 0; i < tokens.length; i++) {
      var tok = tokens[i];
      var tail = tok.length < 3 ? '(?=$|[^a-z0-9])' : '';
      if (!new RegExp('(^|[^a-z0-9])' + escapeRx(tok) + tail).test(haystack)) return false;
    }
    return true;
  }

  function filterHighlights(player, q, sort) {
    var qq = String(q || '').trim().toLowerCase();
    var list = state.highlights.filter(function (h) {
      if (player && h.targetName !== player) return false;
      if (!qq) return true;
      return searchMatches(searchHaystack(h), qq);
    });
    list.sort(sort === 'timeline' ? byTimeline : byScore);
    return list;
  }

  function visibleHighlights() {
    if (!state.plan) return [];
    return filterHighlights(state.filter.player, state.filter.q, settings.sort);
  }

  function syncSearchUi() {
    $('searchClear').hidden = !$('search').value;
  }

  function setSearch(v) {
    $('search').value = v;
    state.filter.q = v;
    syncSearchUi();
    renderList();
  }

  function renderMatchStrip() {
    var p = state.plan;
    $('matchMap').textContent = mapLabel(p.mapName);
    $('matchMapId').textContent = p.mapName || '';
    var ct = Number(p.scoreCt) || 0;
    var t = Number(p.scoreT) || 0;
    $('matchScore').hidden = (ct + t) === 0;
    $('scoreCt').textContent = ct;
    $('scoreT').textContent = t;
    var meta = $('matchMeta');
    meta.textContent = '';
    function add(text, cls) {
      if (meta.childNodes.length) meta.appendChild(el('span', 'sep'));
      meta.appendChild(el('span', cls || '', text));
    }
    if (p.rounds) add(p.rounds + ' rounds');
    if (p.durationSeconds) add(formatClock(p.durationSeconds));
    if (p.matchDate) add(p.matchDate);
    add(p.demoName || basename(p.demoPath || ''), 'demo-file');
  }

  function renderPlayerFilter() {
    var sel = $('playerFilter');
    sel.textContent = '';
    var counts = {};
    var order = [];
    (state.plan ? state.highlights : []).forEach(function (h) {
      var name = h.targetName || 'Unknown';
      if (!counts[name]) { counts[name] = 0; order.push(name); }
      counts[name]++;
    });
    order.sort(function (a, b) { return counts[b] - counts[a] || a.localeCompare(b); });
    var all = document.createElement('option');
    all.value = '';
    all.textContent = 'All players (' + (state.plan ? state.highlights.length : 0) + ')';
    sel.appendChild(all);
    order.forEach(function (name) {
      var o = document.createElement('option');
      o.value = name;
      o.textContent = name + ' (' + counts[name] + ')' + (state.myName && name === state.myName ? ' · you' : '');
      sel.appendChild(o);
    });
    if (state.filter.player && !counts[state.filter.player]) state.filter.player = '';
    sel.value = state.filter.player;
  }

  // Multi-kill tally of the filtered player, in the game's own units
  // (2K / 3K / 4K / ACE), shown next to the player filter.
  function renderPlayerStats() {
    var box = $('playerStats');
    var player = state.filter.player;
    if (!player || !state.plan) { box.hidden = true; box.textContent = ''; return; }
    var c = { ace: 0, k4: 0, k3: 0, k2: 0, k1: 0 };
    state.highlights.forEach(function (h) {
      if (h.targetName !== player) return;
      var k = h.killCount || 0;
      if (k >= 5) c.ace++;
      else if (k === 4) c.k4++;
      else if (k === 3) c.k3++;
      else if (k === 2) c.k2++;
      else if (k === 1) c.k1++;
    });
    var parts = [];
    if (c.ace) parts.push('ACE ×' + c.ace);
    if (c.k4) parts.push('4K ×' + c.k4);
    if (c.k3) parts.push('3K ×' + c.k3);
    if (c.k2) parts.push('2K ×' + c.k2);
    if (c.k1) parts.push('1K ×' + c.k1);
    box.textContent = parts.join(' · ');
    box.title = player + ' in this match' + (state.myName && player === state.myName ? ' (you)' : '') + ': ' + (parts.length ? parts.join(', ') : 'no kills');
    box.hidden = parts.length === 0;
  }

  function highlightTooltip(h, plan) {
    var tr = tickRate(plan);
    var lines = [];
    lines.push(h.id + ' · ' + (h.roundNumber ? 'Round ' + h.roundNumber + ' · ' : '') + formatClock((h.focusTick || 0) / tr) + ' · ' + (h.targetName || 'Unknown') + (h.targetSide ? ' (' + h.targetSide + ')' : ''));
    (h.kills || []).forEach(function (k) {
      var fl = [];
      if (k.opening) fl.push('opening kill');
      if (k.trade) fl.push('trade kill');
      if (k.headshot) fl.push('headshot');
      if (k.noScope) fl.push('no-scope');
      if (k.wallbang) fl.push('wallbang');
      if (k.throughSmoke) fl.push('through smoke');
      if (k.blinded) fl.push('blinded');
      if (k.airborne) fl.push('airborne');
      var who = k.kind === 'death' ? 'died to ' + (k.opponent || '?') : 'killed ' + (k.opponent || '?');
      lines.push(who + (k.weapon ? ' (' + k.weapon + ')' : '') + (fl.length ? ' — ' + fl.join(', ') : ''));
    });
    if (h.cuts > 0) {
      lines.push(h.cuts + (h.cuts === 1 ? ' jump cut' : ' jump cuts') + ' — ' + formatSpan(h.skippedTicks / tr) + ' of dead time skipped');
    }
    return lines.join('\n');
  }

  function buildHighlightRow(h, plan) {
    var row = el('label', 'clip' + (state.selected[h.id] ? ' sel' : ''));
    row.setAttribute('data-id', h.id);

    var input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'clip-check';
    input.checked = !!state.selected[h.id];
    row.appendChild(input);
    row.appendChild(el('span', 'check'));

    var side = String(h.targetSide || '').toUpperCase();
    var sideCls = side === 'CT' ? 'ct' : side === 'T' ? 't' : 'none';
    row.appendChild(el('span', 'side-badge ' + sideCls, side === 'CT' || side === 'T' ? side : '·'));

    var main = el('span', 'clip-main');
    var line1 = el('span', 'clip-line1');
    line1.appendChild(el('span', 'clip-player', h.targetName || 'Unknown'));

    var kills = Array.isArray(h.kills) ? h.kills : [];
    var killCount = 0;
    var deathCount = 0;
    var flags = { hs: false, ns: false, wb: false, sm: false, bl: false, air: false, op: false, tr: false };
    kills.forEach(function (k) {
      if (k.kind === 'death') deathCount++; else killCount++;
      if (k.opening) flags.op = true;
      if (k.trade) flags.tr = true;
      if (k.headshot) flags.hs = true;
      if (k.noScope) flags.ns = true;
      if (k.wallbang) flags.wb = true;
      if (k.throughSmoke) flags.sm = true;
      if (k.blinded) flags.bl = true;
      if (k.airborne) flags.air = true;
    });
    if (!kills.length) {
      killCount = (h.killTicks || []).length;
      deathCount = (h.deathTicks || []).length;
      if (h.headshots > 0) flags.hs = true;
    }

    var tags = el('span', 'tags');
    if (killCount >= 2) tags.appendChild(el('span', 'tag mk', killCount >= 5 ? 'ACE' : killCount + 'K'));
    if (flags.op) tags.appendChild(el('span', 'tag', 'Opening'));
    if (flags.tr) tags.appendChild(el('span', 'tag', 'Trade'));
    if (killCount > 0 && deathCount > 0) tags.appendChild(el('span', 'tag mix', 'Kill + death'));
    else if (killCount === 0 && deathCount > 0) tags.appendChild(el('span', 'tag death', 'Death'));
    if (flags.hs) tags.appendChild(el('span', 'tag hs', 'HS'));
    if (flags.ns) tags.appendChild(el('span', 'tag', 'No-scope'));
    if (flags.wb) tags.appendChild(el('span', 'tag', 'Wallbang'));
    if (flags.sm) tags.appendChild(el('span', 'tag', 'Smoke'));
    if (flags.bl) tags.appendChild(el('span', 'tag', 'Blind'));
    if (flags.air) tags.appendChild(el('span', 'tag', 'Air'));
    line1.appendChild(tags);
    main.appendChild(line1);

    var line2 = el('span', 'clip-line2');
    if (kills.length) {
      // Which part (recorded clip) each kill belongs to, so the row marks
      // where the video jumps over a pause.
      var segOf = {};
      (h.segments || []).forEach(function (seg, si) {
        (seg.kills || []).forEach(function (k) { segOf[k.kind + ':' + k.tick] = si; });
      });
      var prevSeg = null;
      kills.forEach(function (k, ki) {
        var si = segOf[k.kind + ':' + k.tick];
        if (ki > 0) {
          var cut = prevSeg !== null && si !== undefined && si !== prevSeg;
          var sep = el('span', 'kv-sep' + (cut ? ' cut' : ''));
          if (cut) sep.title = 'Jump cut';
          line2.appendChild(sep);
        }
        if (si !== undefined) prevSeg = si;
        var kv = el('span', 'kv');
        if (k.kind === 'death') {
          kv.appendChild(el('span', 'dir', 'died to'));
          kv.appendChild(document.createTextNode(k.opponent || 'unknown'));
        } else {
          kv.appendChild(document.createTextNode(k.opponent || 'unknown'));
        }
        if (k.weapon) kv.appendChild(el('span', 'weapon', k.weapon));
        line2.appendChild(kv);
      });
    } else {
      var victims = h.victimNames || [];
      var weapons = h.weapons || [];
      var count = Math.max(victims.length, weapons.length);
      for (var i = 0; i < count; i++) {
        if (i > 0) line2.appendChild(el('span', 'kv-sep'));
        var kv2 = el('span', 'kv');
        if (h.kind === 'death') kv2.appendChild(el('span', 'dir', 'died to'));
        kv2.appendChild(document.createTextNode(victims[i] || 'unknown'));
        if (weapons[i]) kv2.appendChild(el('span', 'weapon', weapons[i]));
        line2.appendChild(kv2);
      }
    }
    main.appendChild(line2);
    row.appendChild(main);

    var tr = tickRate(plan);
    var meta = el('span', 'clip-meta');
    var when = (h.roundNumber ? 'R' + String(h.roundNumber).padStart(2, '0') + ' · ' : '') + formatClock((h.focusTick || h.startTick || 0) / tr);
    meta.appendChild(el('span', 'clip-when', when));
    meta.appendChild(el('span', 'clip-dur', (Math.max(0, h.durationTicks) / tr).toFixed(1) + 's'));
    if (h.cuts > 0) {
      var cutEl = el('span', 'clip-cut', h.cuts === 1 ? '1 jump cut' : h.cuts + ' jump cuts');
      cutEl.title = formatSpan(h.skippedTicks / tr) + ' of dead time skipped';
      meta.appendChild(cutEl);
    }
    row.appendChild(meta);

    row.title = highlightTooltip(h, plan);
    return row;
  }

  function renderList() {
    var listEl = $('clipList');
    var emptyEl = $('listEmpty');
    listEl.textContent = '';
    var all = state.highlights;
    var shown = visibleHighlights();
    $('shownCount').textContent = all.length === 0 ? '' :
      (shown.length === all.length ? all.length + (all.length === 1 ? ' highlight' : ' highlights') : 'Showing ' + shown.length + ' of ' + all.length);
    // Clear stays usable when nothing is shown (it can still clear a selection).
    document.querySelectorAll('[data-qp]').forEach(function (b) {
      b.disabled = shown.length === 0 && b.getAttribute('data-qp') !== 'none';
    });
    listEl.scrollTop = 0;
    if (shown.length === 0) {
      emptyEl.hidden = false;
      emptyEl.textContent = '';
      var q = state.filter.q.trim();
      var msg;
      var actions = [];
      if (all.length === 0) {
        msg = 'No kills were found in this demo.';
      } else if (q && state.filter.player) {
        // The default player filter is "you"; say so when the search would
        // have found something for the other players.
        var other = filterHighlights('', q, settings.sort).length;
        if (other > 0) {
          msg = 'No highlights for ' + state.filter.player + ' match “' + q + '”. ' + other + (other === 1 ? ' highlight matches' : ' highlights match') + ' other players.';
          actions.push({
            label: 'Search all players (' + other + ')',
            fn: function () {
              $('playerFilter').value = '';
              state.filter.player = '';
              renderPlayerStats();
              renderList();
            },
          });
        } else {
          msg = 'No highlights match “' + q + '”.';
        }
      } else if (q) {
        msg = 'No highlights match “' + q + '”.';
      } else if (state.filter.player) {
        msg = 'No highlights for ' + state.filter.player + '.';
      } else {
        msg = 'No highlights match these filters.';
      }
      emptyEl.appendChild(el('div', 'empty-msg', msg));
      if (q) actions.push({ label: 'Clear search', fn: function () { setSearch(''); $('search').focus(); } });
      if (actions.length) {
        var row = el('div', 'empty-actions');
        actions.forEach(function (a) {
          var b = el('button', 'btn ghost sm', a.label);
          b.type = 'button';
          b.addEventListener('click', a.fn);
          row.appendChild(b);
        });
        emptyEl.appendChild(row);
      }
      updateSelectionUi();
      return;
    }
    emptyEl.hidden = true;
    var frag = document.createDocumentFragment();
    shown.forEach(function (h) { frag.appendChild(buildHighlightRow(h, state.plan)); });
    listEl.appendChild(frag);
    updateSelectionUi();
  }

  function syncRowsToSelection() {
    var rows = $('clipList').querySelectorAll('.clip');
    rows.forEach(function (row) {
      var on = !!state.selected[row.getAttribute('data-id')];
      row.classList.toggle('sel', on);
      var cb = row.querySelector('.clip-check');
      if (cb) cb.checked = on;
    });
  }

  function onClipToggle(ev) {
    var t = ev.target;
    if (!t || !t.classList || !t.classList.contains('clip-check')) return;
    var row = t.closest('.clip');
    if (!row) return;
    var id = row.getAttribute('data-id');
    if (t.checked) state.selected[id] = true; else delete state.selected[id];
    row.classList.toggle('sel', t.checked);
    updateSelectionUi();
  }

  function quickPick(mode) {
    var shown = visibleHighlights();
    if (mode === 'none') {
      state.selected = {};
    } else if (mode === 'all') {
      var s = {};
      shown.forEach(function (h) { s[h.id] = true; });
      state.selected = s;
    } else {
      var n = parseInt(mode, 10) || 0;
      var top = shown.slice().sort(byScore).slice(0, n);
      var s2 = {};
      top.forEach(function (h) { s2[h.id] = true; });
      state.selected = s2;
    }
    syncRowsToSelection();
    updateSelectionUi();
  }

  // ------------------------------------------------------------------ selection / render button

  function selectedCount() {
    return Object.keys(state.selected).length;
  }

  function updateSelectionUi() {
    var n = selectedCount();
    var num = $('selCount');
    num.textContent = n;
    num.classList.toggle('zero', n === 0);
    $('selLabel').textContent = n === 1 ? 'highlight selected' : 'highlights selected';
    var summary = $('selSummary');
    if (!state.plan) {
      summary.textContent = 'Open a demo to get started.';
    } else if (n === 0) {
      summary.textContent = 'Tick highlights in the list, or use Quick pick.';
    } else {
      var tr = tickRate(state.plan);
      var sec = 0;
      var hidden = 0;
      var vis = {};
      visibleHighlights().forEach(function (h) { vis[h.id] = true; });
      state.highlights.forEach(function (h) {
        if (!state.selected[h.id]) return;
        sec += Math.max(0, h.durationTicks) / tr;
        if (!vis[h.id]) hidden++;
      });
      summary.textContent = formatSpan(sec) + ' of video' + (hidden ? ' · ' + hidden + ' not shown by the filter' : '');
    }
    updateRenderButton();
  }

  function updateRenderButton() {
    var btn = $('renderBtn');
    var n = selectedCount();
    var missing = toolsMissing();
    var can = !state.running && !state.analyzing && !state.starting && !missing.length && state.plan && n > 0;
    btn.disabled = !can;
    btn.textContent = n > 0 ? 'Render ' + n + (n === 1 ? ' highlight' : ' highlights') : 'Render highlights';
    btn.title = can ? '' : state.analyzing ? 'Analyzing the demo…' : state.starting ? 'Checking the output file…' : !state.plan ? 'Open a demo first' : missing.length ? 'Some tools are missing — open Setup' : n === 0 ? 'Tick at least one highlight first' : '';
    btn.hidden = state.running;
    $('cancelBtn').hidden = !state.running;
    if (state.running) {
      $('cancelBtn').disabled = false;
      $('cancelBtn').textContent = 'Cancel render';
    }
    // Settings and the demo cannot change while a render is running: edits
    // would silently not apply to the run that is already in progress.
    $('outFields').disabled = !!state.running;
    var chg = $('changeDemoBtn');
    chg.disabled = !!state.running;
    chg.title = state.running ? 'A render is running — cancel it to open another demo' : '';
    var det = $('detectBtn');
    det.disabled = !!state.running;
    det.title = state.running ? 'A render is running — cancel it to change detection' : 'How kills are grouped into highlights';
  }

  // ------------------------------------------------------------------ render

  function buildRenderPlan() {
    var p = state.plan;
    // Selected highlights in the chosen order; each highlight contributes all
    // of its clips (parts), adjacent and in part order, so the renderer joins
    // them into one jump-cut highlight.
    var picked = state.highlights.filter(function (h) { return state.selected[h.id]; });
    picked.sort(settings.render.order === 'score' ? byScore : byTimeline);
    var clips = [];
    picked.forEach(function (h) {
      h.segments.forEach(function (c) { clips.push(c); });
    });
    var out = {};
    Object.keys(p).forEach(function (k) { out[k] = p[k]; });
    out.clips = clips;
    out.width = settings.render.width;
    out.height = settings.render.height;
    out.outputFps = settings.render.fps;
    out.specMode = 2;
    return out;
  }

  function clipIndexAt(pr, frames) {
    var cum = 0;
    for (var i = 0; i < pr.ticks.length; i++) {
      if (frames < cum + pr.ticks[i]) return i;
      cum += pr.ticks[i];
    }
    return Math.max(0, pr.ticks.length - 1);
  }

  function renderProgress() {
    var pr = state.prog;
    if (!pr) return;
    var title = $('progTitle');
    var pct = $('progPct');
    var bar = $('progBar');
    var wrap = $('progBarWrap');
    var sub = $('progSub');
    wrap.classList.remove('indet');
    sub.classList.remove('warn');
    if (pr.phase === 'starting') {
      title.textContent = 'Starting…';
      pct.textContent = '';
      wrap.classList.add('indet');
      sub.textContent = 'Preparing ' + pr.total + (pr.total === 1 ? ' clip' : ' clips');
    } else if (pr.phase === 'launch') {
      title.textContent = 'Launching CS2';
      pct.textContent = '';
      wrap.classList.add('indet');
      sub.textContent = 'Starting the game and loading the demo…';
    } else if (pr.phase === 'recording') {
      var f = Math.min(pr.frames, pr.totalTicks);
      var p = pr.totalTicks > 0 ? Math.min(100, Math.round(f / pr.totalTicks * 100)) : 0;
      var idx = clipIndexAt(pr, f);
      title.textContent = 'Recording in CS2';
      pct.textContent = p + '%';
      bar.style.width = Math.max(2, p) + '%';
      var note = '';
      var warn = false;
      if (pr.freezeKill) {
        note = ' · CS2 froze — stopping it and encoding the clips recorded so far';
        warn = true;
      } else if (pr.frozen) {
        note = ' · CS2 froze after ' + pr.frozenSec + 's without a new frame';
        warn = true;
      } else if (pr.freezeWarn) {
        note = ' · no new frame for ' + pr.freezeWarn + 's — the game may be frozen';
        warn = true;
      }
      sub.textContent = 'Clip ' + (idx + 1) + ' of ' + pr.total + ' · ' + pr.frames + ' frames captured' + (pr.elapsed ? ' · ' + pr.elapsed + 's' : '') + note;
      sub.classList.toggle('warn', warn);
    } else if (pr.phase === 'encoding') {
      var pe = pr.total > 0 ? Math.round(pr.encoded / pr.total * 100) : 0;
      title.textContent = 'Encoding clips';
      pct.textContent = pe + '%';
      bar.style.width = pe + '%';
      var base = pr.encoded === 0 ? 'Collecting game audio and encoding…' : (pr.encoded + ' of ' + pr.total + ' encoded');
      sub.textContent = base + (pr.frozen ? ' · CS2 froze — encoding what was recorded before the freeze' : '');
      sub.classList.toggle('warn', !!pr.frozen);
    } else if (pr.phase === 'finalizing') {
      title.textContent = 'Finishing up';
      pct.textContent = '100%';
      bar.style.width = '100%';
      sub.textContent = 'Joining clips into the final video';
    }
  }

  function handleLogLine(line) {
    var cls = '';
    if (/\berror\b|\bFAILED\b|\bSKIPPED\b|\bnot found\b|missing tools|timeout after/i.test(line)) cls = 'err';
    else if (/stalled|PARTIAL|warning:/i.test(line)) cls = 'warn';
    else if (/^\[render\] output:/.test(line)) cls = 'ok';
    if (cls === 'err') {
      state.lastErrLine = line;
    } else if (state.running && state.lastErrLine && !/^\[render\]/.test(line)) {
      // Continuation lines of a multi-line error message (e.g. the missing-tools list).
      state.lastErrLine += '\n' + line;
    }
    logLine(line, cls);
    var pr = state.prog;
    if (!pr) return;
    var m;
    if (/^\[render\] launching HLAE/.test(line)) {
      pr.phase = 'launch';
      renderProgress();
    } else if (/^\[render\] cs2\.exe started \(pid /.test(line)) {
      if (pr.phase === 'starting' || pr.phase === 'launch') { pr.phase = 'recording'; renderProgress(); }
    } else if ((m = /waiting for cs2\.exe to finish: (\d+)s elapsed, \d+ cs2 process\(es\), (\d+) frames recorded/.exec(line))) {
      var f = +m[2];
      if (f !== pr.frames) pr.freezeWarn = 0;
      pr.elapsed = +m[1];
      pr.frames = f;
      if (pr.phase === 'starting' || pr.phase === 'launch') pr.phase = 'recording';
      renderProgress();
    } else if ((m = /^\[render\] warning: cs2\.exe has not written a frame for (\d+)s/.exec(line))) {
      pr.freezeWarn = +m[1];
      renderProgress();
    } else if ((m = /^\[render\] warning: cs2\.exe is frozen \(no new frames for (\d+)s\)/.exec(line))) {
      pr.frozen = true;
      pr.frozenSec = +m[1];
      pr.freezeKill = true;
      renderProgress();
    } else if ((m = /^\[render\] warning: cs2\.exe froze \(no new frames for (\d+)s\).*?(\d+)\/(\d+) clips encoded(?: \((\d+) partial\))?/.exec(line))) {
      pr.frozen = true;
      pr.frozenSec = +m[1];
      pr.freezeKill = false;
      pr.frozenEncoded = +m[2];
      pr.frozenTotal = +m[3];
      pr.frozenPartial = m[4] ? +m[4] : 0;
      renderProgress();
    } else if (/^\[render\] recording run finished/.test(line)) {
      pr.phase = 'encoding';
      pr.frames = pr.totalTicks;
      pr.encoded = 0;
      pr.freezeWarn = 0;
      renderProgress();
    } else if (/^\[render\] encode clip-\d+: /.test(line)) {
      pr.encoded++;
      if (pr.phase !== 'encoding') pr.phase = 'encoding';
      renderProgress();
    } else if ((m = /^\[render\] output: .*\(([\d.]+) MiB, (\d+)\/(\d+) clips\)/.exec(line))) {
      pr.phase = 'finalizing';
      pr.outMiB = m[1];
      pr.outClips = +m[2];
      pr.outTotal = +m[3];
      renderProgress();
    } else if (/^\[render\] output: /.test(line)) {
      pr.phase = 'finalizing';
      renderProgress();
    }
  }

  function showResultOk(out, meta, warn) {
    state.lastOut = out;
    $('resultPath').textContent = out;
    var rm = $('resultMeta');
    var parts = [];
    if (warn) parts.push(warn);
    if (meta) parts.push(meta);
    rm.textContent = parts.join(' · ');
    rm.hidden = parts.length === 0;
    rm.className = 'result-meta' + (warn ? ' warn' : '');
    $('resultOk').hidden = false;
    $('resultErr').hidden = true;
  }

  function showResultError(title, text, withLog) {
    $('resultErrTitle').textContent = title;
    $('resultErrText').textContent = text;
    $('showLogBtn').hidden = !withLog;
    $('resultErr').hidden = false;
    $('resultOk').hidden = true;
  }

  async function startRender() {
    if (state.running || state.analyzing || state.starting || !state.plan) return;
    if (toolsMissing().length) { openSetup(); return; }
    if (selectedCount() === 0) return;
    var out = $('outPath').value.trim();
    if (!out) { $('outPath').focus(); toast('Choose where to save the video first.', 'warn'); return; }

    // The destination is checked asynchronously (and may wait for the user to
    // confirm an overwrite), so block a second click until that is settled.
    state.starting = true;
    updateRenderButton();
    try {
      // Check the destination before a long recording: a folder is not a file
      // name, and an existing video is only replaced after the user agrees.
      var info = await pathInfo(out);
      if (info.dir) {
        toast('That path is a folder — add a file name ending in .mp4.', 'err');
        $('outPath').focus();
        $('outPath').select();
        return;
      }
      if (!/\.mp4$/i.test(out)) {
        out += '.mp4';
        $('outPath').value = out;
        info = await pathInfo(out);
        if (info.dir) {
          toast('That path is a folder — add a file name ending in .mp4.', 'err');
          $('outPath').focus();
          $('outPath').select();
          return;
        }
      }
      settings.render.outPath = out;
      settings.render.outCustom = !(settings.render.autoOut && samePath(out, settings.render.autoOut));
      saveSettings();
      if (info.file) {
        var replace = await confirmDialog({
          title: 'Replace the existing video?',
          text: out + '\n\nA file with this name already exists. Rendering will overwrite it.',
          ok: 'Replace',
          cancel: 'Keep it',
        });
        if (!replace) return;
      }
      if (state.running || state.analyzing) return;
      await launchRender(out);
    } finally {
      state.starting = false;
      updateRenderButton();
    }
  }

  async function launchRender(out) {
    var plan = buildRenderPlan();
    if (plan.clips.length === 0) return;
    var req = {
      node: settings.tools.node.trim(),
      core: settings.tools.core.trim(),
      renderScript: settings.tools.renderScript.trim(),
      hlae: settings.tools.hlae.trim(),
      cs2: settings.tools.cs2.trim(),
      ffmpeg: settings.tools.ffmpeg.trim(),
      plan: plan,
      out: out,
      noAudio: !settings.render.audio,
      noTrueView: !settings.render.trueView,
      keepWork: false,
      workDir: '',
    };
    state.lastOut = out;
    state.lastErrLine = '';
    state.running = true;
    $('resultOk').hidden = true;
    $('resultErr').hidden = true;
    var totalTicks = plan.clips.reduce(function (a, c) { return a + Math.max(0, c.endTick - c.startTick); }, 0);
    state.prog = {
      phase: 'starting',
      total: plan.clips.length,
      totalTicks: totalTicks,
      ticks: plan.clips.map(function (c) { return Math.max(1, c.endTick - c.startTick); }),
      frames: 0,
      encoded: 0,
      elapsed: 0,
    };
    $('progress').hidden = false;
    $('progBar').style.width = '0%';
    renderProgress();
    updateRenderButton();
    logLine('> rendering ' + selectedCount() + ' highlight(s) as ' + plan.clips.length + ' clip(s) to ' + out, 'sys');
    try {
      await invoke('start_render', { req: req });
    } catch (err) {
      state.running = false;
      state.prog = null;
      $('progress').hidden = true;
      updateRenderButton();
      var msg = String(err && err.message ? err.message : err);
      logLine('error: ' + msg, 'err');
      showResultError('Could not start the render', msg, false);
    }
  }

  async function cancelRender() {
    if (!state.running) return;
    var btn = $('cancelBtn');
    btn.disabled = true;
    btn.textContent = 'Cancelling…';
    try {
      await invoke('cancel_render');
    } catch (err) {
      logLine('cancel failed: ' + err, 'err');
      btn.disabled = false;
      btn.textContent = 'Cancel render';
    }
  }

  function onRenderDone(p) {
    p = p || {};
    var pr = state.prog;
    state.running = false;
    state.prog = null;
    $('progress').hidden = true;
    var cd = $('closeDialog');
    if (cd.open) { cd.returnValue = 'stay'; cd.close(); }
    updateRenderButton();
    if (p.success) {
      logLine('== render finished ==', 'ok');
      var meta = '';
      if (pr && pr.outMiB) meta = pr.outMiB + ' MiB · ' + pr.outClips + (pr.outTotal && pr.outClips !== pr.outTotal ? ' of ' + pr.outTotal : '') + (pr.outClips === 1 ? ' clip' : ' clips');
      var warn = '';
      if (pr && pr.frozen) {
        warn = 'CS2 froze after ' + pr.frozenSec + 's — saved the ' + (pr.frozenEncoded != null ? pr.frozenEncoded + ' of ' + pr.frozenTotal + ' clips' : 'clips') + ' recorded before the freeze' + (pr.frozenPartial ? ' (' + pr.frozenPartial + ' cut short)' : '');
      }
      showResultOk(state.lastOut, meta, warn);
    } else if (p.cancelled) {
      logLine('== render cancelled ==', 'err');
      showResultError('Render cancelled', 'No video was written.', false);
    } else {
      var detail = '';
      if (state.lastErrLine) detail = state.lastErrLine.replace(/^\[render\]\s*/, '');
      if (!detail) detail = p.error ? String(p.error) : (p.code != null ? 'exit code ' + p.code : 'unknown error');
      logLine('== render failed: ' + detail + ' ==', 'err');
      showResultError('Render failed', detail, true);
      openLog();
    }
  }

  // ------------------------------------------------------------------ settings inputs

  function syncSeg(seg, attr, value) {
    seg.querySelectorAll('button').forEach(function (b) {
      var on = b.getAttribute(attr) === value;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function setResSelect(w, h) {
    var sel = $('resSel');
    var key = w + 'x' + h;
    var found = false;
    for (var i = 0; i < sel.options.length; i++) {
      if (sel.options[i].value === key) { found = true; break; }
    }
    if (!found) {
      var o = document.createElement('option');
      o.value = key;
      o.textContent = w + ' × ' + h;
      sel.appendChild(o);
    }
    sel.value = key;
  }

  function syncRenderInputs() {
    $('outPath').value = settings.render.outPath || '';
    setResSelect(settings.render.width, settings.render.height);
    syncSeg($('fpsSeg'), 'data-fps', String(settings.render.fps));
    syncSeg($('orderSeg'), 'data-order', settings.render.order);
    syncSeg($('sortSeg'), 'data-sort', settings.sort);
    $('optAudio').checked = !!settings.render.audio;
    $('optTrueView').checked = !!settings.render.trueView;
  }

  async function pickOut() {
    try {
      var picked = await invoke('pick_file', {
        title: 'Save highlight video as',
        extensions: ['mp4'],
        save: true,
        defaultPath: $('outPath').value || joinPath(state.detected.outDir, 'highlights.mp4'),
      });
      if (!picked) return;
      if (!/\.mp4$/i.test(picked)) picked += '.mp4';
      settings.render.outPath = picked;
      settings.render.outCustom = !(settings.render.autoOut && samePath(picked, settings.render.autoOut));
      saveSettings();
      syncRenderInputs();
    } catch (err) {
      logLine('pick failed: ' + err, 'err');
      toast('Could not open the save dialog: ' + err, 'err');
    }
  }

  // ------------------------------------------------------------------ detection dialog

  function fillDetectDialog(d) {
    $('d_pre').value = d.preSeconds;
    $('d_post').value = d.postSeconds;
    $('d_skip').value = d.skipGapSeconds;
    $('d_deaths').checked = !!d.includeDeaths;
    $('d_tk').checked = !!d.includeTeamkills;
  }

  function openDetect() {
    fillDetectDialog(settings.detect);
    $('detectDialog').showModal();
  }

  function applyDetect() {
    var next = {
      preSeconds: clamp(numOr($('d_pre').value, DEFAULT_DETECT.preSeconds), 0.5, 15),
      postSeconds: clamp(numOr($('d_post').value, DEFAULT_DETECT.postSeconds), 0.5, 15),
      skipGapSeconds: clamp(numOr($('d_skip').value, DEFAULT_DETECT.skipGapSeconds), 0, 30),
      includeDeaths: $('d_deaths').checked,
      includeTeamkills: $('d_tk').checked,
    };
    var changed = JSON.stringify(next) !== JSON.stringify(settings.detect);
    settings.detect = next;
    saveSettings();
    $('detectDialog').close();
    if (changed && state.demoPath && !state.running) analyze(state.demoPath, false);
  }

  // ------------------------------------------------------------------ drag & drop

  function setupDragDrop() {
    var overlay = $('dropOverlay');
    var zone = $('dropzone');
    function show(on) {
      overlay.hidden = !on;
      if (zone) zone.classList.toggle('drag', !!on);
    }
    function accept(paths) {
      if (state.running) { toast('A render is running — cancel it before opening another demo.', 'warn'); return; }
      var dem = (paths || []).find(function (x) { return /\.dem$/i.test(x); });
      if (dem) openDemo(dem);
      else if (paths && paths.length) {
        logLine('that file is not a .dem demo: ' + paths[0], 'err');
        toast('That file is not a .dem demo: ' + basename(paths[0]), 'err');
      }
    }
    try {
      var webview = tauri.webview && tauri.webview.getCurrentWebview && tauri.webview.getCurrentWebview();
      if (webview && webview.onDragDropEvent) {
        webview.onDragDropEvent(function (ev) {
          var p = (ev && ev.payload) || {};
          if (p.type === 'enter' || p.type === 'over') show(true);
          else if (p.type === 'leave') show(false);
          else if (p.type === 'drop') { show(false); accept(p.paths || []); }
        });
        return;
      }
    } catch (e) { /* fall back to HTML5 drag & drop */ }
    document.addEventListener('dragover', function (e) { e.preventDefault(); show(true); });
    document.addEventListener('dragleave', function (e) { if (!e.relatedTarget) show(false); });
    document.addEventListener('drop', function (e) {
      e.preventDefault();
      show(false);
      var files = e.dataTransfer && e.dataTransfer.files;
      if (!files || !files.length) return;
      var f = files[0];
      if (/\.dem$/i.test(f.name)) accept([f.path || f.name]);
    });
  }

  // ------------------------------------------------------------------ wiring

  function wire() {
    $('browseBtn').addEventListener('click', function (ev) { ev.stopPropagation(); pickDemo(); });
    $('errorBrowseBtn').addEventListener('click', pickDemo);
    $('changeDemoBtn').addEventListener('click', pickDemo);
    $('reopenBtn').addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (settings.lastDemo) openDemo(settings.lastDemo);
    });
    $('dropzone').addEventListener('click', function (ev) {
      if (ev.target.closest('button')) return;
      pickDemo();
    });

    $('search').addEventListener('input', function () { state.filter.q = $('search').value; syncSearchUi(); renderList(); });
    $('searchClear').addEventListener('click', function () { setSearch(''); $('search').focus(); });
    $('search').addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        setSearch('');
        $('search').blur();
      }
    });
    $('playerFilter').addEventListener('change', function () {
      state.filter.player = $('playerFilter').value;
      renderPlayerStats();
      renderList();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== '/' || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      var t = ev.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
      if (!$('viewPicker').hidden && !document.querySelector('dialog[open]')) {
        ev.preventDefault();
        $('search').focus();
        $('search').select();
      }
    });
    $('sortSeg').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-sort]');
      if (!b) return;
      settings.sort = b.getAttribute('data-sort');
      saveSettings();
      syncSeg($('sortSeg'), 'data-sort', settings.sort);
      renderList();
    });
    $('detectBtn').addEventListener('click', openDetect);
    document.querySelectorAll('[data-qp]').forEach(function (btn) {
      btn.addEventListener('click', function () { quickPick(btn.getAttribute('data-qp')); });
    });
    $('clipList').addEventListener('change', onClipToggle);

    $('outPath').addEventListener('input', function () {
      var v = $('outPath').value;
      settings.render.outPath = v;
      // Typing the automatic name back in (or leaving it alone) keeps the path
      // following the demo; anything else is the user's own choice.
      settings.render.outCustom = !(settings.render.autoOut && samePath(v, settings.render.autoOut));
      saveSettings();
    });
    $('outBrowse').addEventListener('click', pickOut);
    $('resSel').addEventListener('change', function () {
      var parts = $('resSel').value.split('x');
      settings.render.width = parseInt(parts[0], 10) || 1920;
      settings.render.height = parseInt(parts[1], 10) || 1080;
      saveSettings();
    });
    $('fpsSeg').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-fps]');
      if (!b) return;
      settings.render.fps = parseInt(b.getAttribute('data-fps'), 10) || 60;
      saveSettings();
      syncSeg($('fpsSeg'), 'data-fps', String(settings.render.fps));
    });
    $('orderSeg').addEventListener('click', function (ev) {
      var b = ev.target.closest('button[data-order]');
      if (!b) return;
      settings.render.order = b.getAttribute('data-order');
      saveSettings();
      syncSeg($('orderSeg'), 'data-order', settings.render.order);
    });
    $('optAudio').addEventListener('change', function () { settings.render.audio = $('optAudio').checked; saveSettings(); });
    $('optTrueView').addEventListener('change', function () { settings.render.trueView = $('optTrueView').checked; saveSettings(); });

    $('renderBtn').addEventListener('click', startRender);
    $('cancelBtn').addEventListener('click', cancelRender);
    $('openVideoBtn').addEventListener('click', function () {
      if (!state.lastOut) return;
      invoke('open_file', { path: state.lastOut }).catch(function (e) {
        logLine('open failed: ' + e, 'err');
        toast('Could not open the video: ' + e, 'err');
      });
    });
    $('showFolderBtn').addEventListener('click', function () {
      if (!state.lastOut) return;
      invoke('open_path', { path: state.lastOut }).catch(function (e) {
        logLine('show in folder failed: ' + e, 'err');
        toast('Could not open the folder: ' + e, 'err');
      });
    });
    $('errorBackBtn').addEventListener('click', function () { if (state.plan) showPicker(); });
    $('errorSetupBtn').addEventListener('click', openSetup);
    $('closeDialog').addEventListener('close', function () {
      if ($('closeDialog').returnValue === 'quit') {
        invoke('quit_app').catch(function (e) { logLine('quit failed: ' + e, 'err'); });
      }
    });
    $('showLogBtn').addEventListener('click', openLog);
    $('dismissErrBtn').addEventListener('click', function () { $('resultErr').hidden = true; });
    $('missingNote').addEventListener('click', openSetup);

    $('logBtn').addEventListener('click', toggleLog);
    $('closeLog').addEventListener('click', closeLog);
    $('clearLog').addEventListener('click', function () { $('log').textContent = ''; });
    $('copyLog').addEventListener('click', function () {
      var text = $('log').textContent || '';
      var btn = $('copyLog');
      function done(ok) {
        btn.textContent = ok ? 'Copied' : 'Copy failed';
        setTimeout(function () { btn.textContent = 'Copy'; }, 1400);
      }
      function fallback() {
        try {
          var ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          var ok = document.execCommand('copy');
          document.body.removeChild(ta);
          done(ok);
        } catch (e) { done(false); }
      }
      // navigator.clipboard triggers a native permission prompt in WebView2,
      // so the desktop bridge writes the clipboard directly.
      if (invoke) {
        invoke('copy_text', { text: text }).then(function () { done(true); }, function () { done(false); });
      } else {
        fallback();
      }
    });
    $('toolsBtn').addEventListener('click', openSetup);

    var toolCheckTimers = {};
    document.querySelectorAll('[data-tool]').forEach(function (inp) {
      var id = inp.getAttribute('data-tool');
      inp.addEventListener('input', function () {
        settings.tools[id] = inp.value.trim();
        saveSettings();
        updateToolsUi();
        inp.classList.remove('bad');
        clearTimeout(toolCheckTimers[id]);
        toolCheckTimers[id] = setTimeout(function () { checkToolField(id); }, 350);
      });
    });
    document.querySelectorAll('[data-pick]').forEach(function (btn) {
      btn.addEventListener('click', async function () {
        var id = btn.getAttribute('data-pick');
        try {
          var picked = await invoke('pick_file', {
            title: 'Select ' + TOOL_FILES[id],
            extensions: id === 'renderScript' ? ['mjs', 'js'] : ['exe'],
            save: false,
            defaultPath: settings.tools[id] || '',
          });
          if (!picked) return;
          settings.tools[id] = picked;
          saveSettings();
          syncToolInputs();
          updateToolsUi();
          checkToolField(id);
        } catch (err) {
          logLine('pick failed: ' + err, 'err');
          toast('Could not open the file dialog: ' + err, 'err');
        }
      });
    });
    $('autoDetect').addEventListener('click', async function () {
      try {
        var t = await invoke('detect_tools');
        applyTools(t, true);
        TOOL_IDS.forEach(checkToolField);
        logLine('tools re-detected', 'sys');
      } catch (err) {
        logLine('detect failed: ' + err, 'err');
      }
    });

    $('detectClose').addEventListener('click', function () { $('detectDialog').close(); });
    // "Apply & re-analyze" is the form's submit button, so Enter in any field
    // applies the edit instead of closing the dialog and dropping it.
    $('detectDialog').addEventListener('submit', function (ev) { ev.preventDefault(); applyDetect(); });
    $('detectReset').addEventListener('click', function () { fillDetectDialog(DEFAULT_DETECT); });

    setupDragDrop();
  }

  // ------------------------------------------------------------------ init

  async function init() {
    loadSettings();
    wire();
    syncRenderInputs();
    syncToolInputs();
    syncSearchUi();
    updateToolsUi();
    updateSelectionUi();
    updateEmptyState();
    showView('empty');

    if (!invoke) {
      logLine('Tauri API not available — open this page through the FragCut app.', 'err');
      var note = $('missingNote');
      note.hidden = false;
      note.textContent = 'Desktop bridge not available.';
      return;
    }

    listen('render-log', function (ev) {
      var p = ev.payload || {};
      handleLogLine(String(p.line == null ? '' : p.line));
    });
    listen('render-done', function (ev) {
      onRenderDone(ev.payload || {});
    });
    // The window was closed while a render was running; the Rust side kept
    // the window open so the user can decide here.
    listen('close-requested', function () {
      var d = $('closeDialog');
      if (!d.open) d.showModal();
    });

    // Show the analyzing view straight away when the last demo will be reopened
    // (avoids a flash of the empty state while the tools are detected).
    if (settings.lastDemo) {
      $('analyzingName').textContent = basename(settings.lastDemo);
      showView('analyzing');
    }
    try {
      var tools = await invoke('detect_tools');
      applyTools(tools, false);
    } catch (err) {
      logLine('tool detection failed: ' + err, 'err');
    }
    try {
      if (await invoke('is_running')) {
        state.running = true;
        updateRenderButton();
      }
    } catch (e) { /* ignore */ }

    if (settings.lastDemo) openDemo(settings.lastDemo, true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
