// FragCut UI frontend (plain JS, Tauri v2 withGlobalTauri).
(function () {
  'use strict';

  var tauri = window.__TAURI__ || {};
  var invoke = tauri.core && tauri.core.invoke;
  var listen = tauri.event && tauri.event.listen;

  function $(id) { return document.getElementById(id); }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  // ------------------------------------------------------------------ i18n

  var I18N = window.FRAGCUT_I18N || { en: {}, ru: {} };
  var lang = 'en';

  // Russian plural category: 1 -> one, 2..4 -> few, 0/5+ -> many.
  function ruForm(n) {
    var a = Math.abs(n) % 100;
    var b = a % 10;
    if (a > 10 && a < 20) return 'many';
    if (b > 1 && b < 5) return 'few';
    if (b === 1) return 'one';
    return 'many';
  }

  function t(key, vars) {
    var dict = I18N[lang] || I18N.en;
    var s = dict[key];
    if (s === undefined) s = I18N.en[key];
    if (s === undefined) return key;
    if (vars) {
      s = s.replace(/\{(\w+)\}/g, function (m, k) {
        return vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m;
      });
    }
    return s;
  }

  // Plural-aware lookup: keys "<base>.one", "<base>.few", "<base>.many".
  function tn(n, key, vars) {
    var form = lang === 'ru' ? ruForm(n) : (n === 1 ? 'one' : 'many');
    var v = {};
    if (vars) Object.keys(vars).forEach(function (k) { v[k] = vars[k]; });
    v.n = n;
    return t(key + '.' + form, v);
  }

  function toolLabel(id) { return t('tool.' + id); }
  function secUnit() { return lang === 'ru' ? ' с' : ' s'; }
  // Compact duration as shown in the highlight rows ("18.3s" / "18.3 с").
  function shortSec(v) { return v.toFixed(1) + (lang === 'ru' ? ' с' : 's'); }

  var STORE_KEY = 'fragcut-ui/v2';
  var TOOL_IDS = ['node', 'core', 'renderScript', 'hlae', 'cs2', 'ffmpeg'];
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
    lang: '',              // '' = follow the system language, or 'en' / 'ru'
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
    lastResult: null,      // { kind:'ok'|'err', ... } raw data of the last render result
    lastErrLine: '',
    trims: {},             // highlight id -> { start, end } ticks cut from the start / end
    trimOpen: '',          // highlight id whose trim panel is expanded
    queue: [],             // queued render jobs (in memory)
    queueActive: false,    // rendering a queue: continue with the next job after each success
    queueDone: 0,          // jobs of the active queue finished so far
    queueRunning: null,    // { i, n } of the job that is running now
    update: { status: 'idle', info: null, error: '', version: '' },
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
      $('confirmTitle').textContent = opts.title || t('confirm.title');
      $('confirmText').textContent = opts.text || '';
      $('confirmOk').textContent = opts.ok || t('confirm.ok');
      $('confirmCancel').textContent = opts.cancel || t('confirm.cancel');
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
    if (sec < 60) return sec.toFixed(1) + secUnit();
    return formatClock(sec);
  }
  function tickRate(plan) {
    return plan && plan.tickRate > 0 ? plan.tickRate : 64;
  }
  function mapLabel(name) {
    if (!name) return t('map.unknown');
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
      if (d.lang === '' || d.lang === 'en' || d.lang === 'ru') settings.lang = d.lang;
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
    var names = missing.map(toolLabel);
    var dot = $('toolsDot');
    dot.className = 'dot ' + (missing.length ? 'warn' : 'ok');
    $('toolsBtn').title = missing.length ? t('tools.missingTitle', { names: names.join(', ') }) : t('tools.allFound');
    var note = $('missingNote');
    if (missing.length) {
      note.hidden = false;
      note.textContent = t('tools.missingNote', { names: names.join(', ') });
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
      st.textContent = t('setup.statusMissing', { names: missing.map(toolLabel).join(', ') });
      st.className = 'setup-status warn';
    } else if (bad.length) {
      st.textContent = t('setup.statusBad', { names: bad.map(toolLabel).join(', ') });
      st.className = 'setup-status warn';
    } else {
      st.textContent = t('setup.statusOk');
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
        inp.title = info.dir ? t('setup.folderNotFile') : t('setup.fileNotFound');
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
      btn.textContent = t('empty.reopen', { name: basename(settings.lastDemo) });
      btn.hidden = false;
    } else {
      btn.hidden = true;
    }
    var hint = $('replaysHint');
    if (state.detected.replaysDir) {
      hint.textContent = t('empty.replaysHint', { dir: state.detected.replaysDir });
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
    if (state.running) { toast(t('toast.renderRunning'), 'warn'); return; }
    try {
      var picked = await invoke('pick_file', {
        title: t('dialog.pickDemo'),
        extensions: ['dem'],
        save: false,
        defaultPath: state.demoPath || state.detected.replaysDir || '',
      });
      if (picked) openDemo(picked);
    } catch (err) {
      logLine('pick failed: ' + err, 'err');
      toast(t('toast.pickFailed', { err: err }), 'err');
    }
  }

  async function openDemo(path, auto) {
    path = String(path || '').trim();
    if (!path) return;
    if (state.running) {
      toast(t('toast.renderRunning'), 'warn');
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
      if (!plan || !Array.isArray(plan.clips)) throw new Error(t('err.unexpectedPlan'));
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
          // Manual trims belong to the old cut points; the ticks mean
          // something else after a re-detect.
          state.trims = {};
          state.trimOpen = '';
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
        back.textContent = t('error.backTo', { name: basename(state.demoPath) });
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
    if (p.rounds) add(tn(p.rounds, 'strip.rounds'));
    if (p.durationSeconds) add(formatClock(p.durationSeconds));
    if (p.matchDate) add(p.matchDate);
    add(p.demoName || basename(p.demoPath || ''), 'demo-file');
    renderRoundTape();
  }

  // One segment per round; rounds with highlights light up, clicking a round
  // filters the list to it (clicking the active round clears the filter).
  function activeRoundFilter() {
    var m = /^r(\d+)$/i.exec(String(state.filter.q || '').trim());
    return m ? parseInt(m[1], 10) : 0;
  }

  function renderRoundTape() {
    var tape = $('roundTape');
    if (!tape) return;
    tape.textContent = '';
    var p = state.plan;
    var rounds = p ? (Number(p.rounds) || 0) : 0;
    if (rounds < 1 || rounds > 60) { tape.hidden = true; return; }
    var counts = {};
    (state.highlights || []).forEach(function (h) {
      if (h.roundNumber) counts[h.roundNumber] = (counts[h.roundNumber] || 0) + 1;
    });
    var frag = document.createDocumentFragment();
    for (var r = 1; r <= rounds; r++) {
      var n = counts[r] || 0;
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'tape-seg' + (n ? ' has' : '');
      b.setAttribute('data-round', String(r));
      b.textContent = r;
      b.setAttribute('aria-pressed', 'false');
      b.title = t('tooltip.round', { n: r }) + ': ' + (n ? tn(n, 'tape.count') : t('tape.none'));
      b.setAttribute('aria-label', b.title);
      frag.appendChild(b);
    }
    tape.appendChild(frag);
    tape.hidden = false;
    syncTape();
  }

  function syncTape() {
    var tape = $('roundTape');
    if (!tape || tape.hidden) return;
    var active = activeRoundFilter();
    tape.querySelectorAll('.tape-seg').forEach(function (b) {
      var on = parseInt(b.getAttribute('data-round'), 10) === active;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function renderPlayerFilter() {
    var sel = $('playerFilter');
    sel.textContent = '';
    var counts = {};
    var order = [];
    (state.plan ? state.highlights : []).forEach(function (h) {
      var name = h.targetName || t('common.unknown');
      if (!counts[name]) { counts[name] = 0; order.push(name); }
      counts[name]++;
    });
    order.sort(function (a, b) { return counts[b] - counts[a] || a.localeCompare(b); });
    var all = document.createElement('option');
    all.value = '';
    all.textContent = t('picker.allPlayers', { n: state.plan ? state.highlights.length : 0 });
    sel.appendChild(all);
    order.forEach(function (name) {
      var o = document.createElement('option');
      o.value = name;
      o.textContent = name + ' (' + counts[name] + ')' + (state.myName && name === state.myName ? t('picker.youSuffix') : '');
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
    var entries = [];
    if (c.ace) entries.push(['ACE', c.ace]);
    if (c.k4) entries.push(['4K', c.k4]);
    if (c.k3) entries.push(['3K', c.k3]);
    if (c.k2) entries.push(['2K', c.k2]);
    if (c.k1) entries.push(['1K', c.k1]);
    var parts = entries.map(function (e) { return e[0] + ' ×' + e[1]; });
    box.textContent = '';
    entries.forEach(function (e) {
      var st = el('span', 'stat' + (e[0] === 'ACE' ? ' ace' : ''));
      st.appendChild(el('span', 'stat-n', e[0]));
      st.appendChild(el('span', 'stat-x', '×' + e[1]));
      box.appendChild(st);
    });
    box.title = t('stats.title', {
      who: player + (state.myName && player === state.myName ? t('picker.youParen') : ''),
      parts: parts.length ? parts.join(', ') : t('stats.noKills'),
    });
    box.hidden = parts.length === 0;
  }

  // ------------------------------------------------------------------ manual trim

  // A highlight can be trimmed at either end: `start` / `end` are ticks cut
  // from the first / last segment. Trimming never reaches into the kills: at
  // least 0.5 s before the first event and 0.5 s after the last event stay.
  function trimEvents(h) {
    var evs = [];
    (h.killTicks || []).forEach(function (x) { evs.push(x); });
    (h.deathTicks || []).forEach(function (x) { evs.push(x); });
    if (h.focusTick) evs.push(h.focusTick);
    var segs = h.segments || [];
    var firstSeg = segs[0];
    var lastSeg = segs[segs.length - 1];
    if (!firstSeg || !lastSeg) return { first: 0, last: 0, firstStart: 0, lastEnd: 0 };
    var first = evs.length ? Math.min.apply(null, evs) : (firstSeg.startTick || 0);
    var last = evs.length ? Math.max.apply(null, evs) : (lastSeg.endTick || 0);
    return { first: first, last: last, firstStart: firstSeg.startTick || 0, lastEnd: lastSeg.endTick || 0 };
  }

  function trimBounds(h, plan) {
    var tr = tickRate(plan);
    var lead = Math.round(tr * 0.5);
    var ev = trimEvents(h);
    return {
      tr: tr,
      lead: lead,
      maxStart: Math.max(0, ev.first - ev.firstStart - lead),
      maxEnd: Math.max(0, ev.lastEnd - ev.last - lead),
    };
  }

  function getTrim(h) {
    var b = trimBounds(h, state.plan);
    var cur = state.trims[h.id];
    if (!cur) return { start: 0, end: 0, maxStart: b.maxStart, maxEnd: b.maxEnd };
    return {
      start: clamp(Math.round(cur.start || 0), 0, b.maxStart),
      end: clamp(Math.round(cur.end || 0), 0, b.maxEnd),
      maxStart: b.maxStart,
      maxEnd: b.maxEnd,
    };
  }

  function setTrim(h, start, end) {
    var b = trimBounds(h, state.plan);
    var s = clamp(Math.round(start), 0, b.maxStart);
    var e = clamp(Math.round(end), 0, b.maxEnd);
    if (s === 0 && e === 0) delete state.trims[h.id];
    else state.trims[h.id] = { start: s, end: e };
  }

  // Length of the highlight as it will be rendered, in ticks.
  function effectiveTicks(h) {
    var cur = getTrim(h);
    return Math.max(0, h.durationTicks - cur.start - cur.end);
  }

  function trimStepTicks(plan) {
    return Math.max(1, Math.round(tickRate(plan) / 2));
  }

  function highlightById(id) {
    var h = null;
    state.highlights.forEach(function (x) { if (x.id === id) h = x; });
    return h;
  }

  // Rebuild one row in place so the list keeps its scroll position.
  function refreshRow(id) {
    var listEl = $('clipList');
    var row = null;
    listEl.querySelectorAll('.clip').forEach(function (r) {
      if (r.getAttribute('data-id') === id) row = r;
    });
    var h = highlightById(id);
    if (!row || !h) { renderList(); return; }
    row.parentNode.replaceChild(buildHighlightRow(h, state.plan), row);
  }

  function toggleTrimPanel(id) {
    state.trimOpen = state.trimOpen === id ? '' : id;
    refreshRow(id);
  }

  function nudgeTrim(id, which, delta) {
    var h = highlightById(id);
    if (!h) return;
    var cur = getTrim(h);
    var step = trimStepTicks(state.plan);
    if (which === 'start') setTrim(h, cur.start + delta * step, cur.end);
    else setTrim(h, cur.start, cur.end + delta * step);
    refreshRow(id);
    updateSelectionUi();
  }

  function resetTrim(id) {
    var h = highlightById(id);
    if (!h) return;
    setTrim(h, 0, 0);
    refreshRow(id);
    updateSelectionUi();
  }

  function buildTrimPanel(h, plan) {
    var tr = tickRate(plan);
    var b = trimBounds(h, plan);
    var cur = getTrim(h);
    var ev = trimEvents(h);
    var before = Math.max(0, (ev.first - ev.firstStart - cur.start) / tr);
    var after = Math.max(0, (ev.lastEnd - ev.last - cur.end) / tr);

    var panel = el('div', 'clip-trim');
    panel.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); });

    function group(labelText, labelTitle, value, which, cut, max) {
      var g = el('div', 'trim-group');
      var lab = el('span', 'trim-label', labelText);
      lab.title = labelTitle;
      g.appendChild(lab);
      var minus = el('button', 'trim-step', '−');
      minus.type = 'button';
      minus.title = t('trim.minus');
      minus.disabled = cut >= max;
      minus.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); nudgeTrim(h.id, which, 1); });
      g.appendChild(minus);
      g.appendChild(el('span', 'trim-val mono', value.toFixed(1) + secUnit()));
      var plus = el('button', 'trim-step', '+');
      plus.type = 'button';
      plus.title = t('trim.plus');
      plus.disabled = cut <= 0;
      plus.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); nudgeTrim(h.id, which, -1); });
      g.appendChild(plus);
      return g;
    }

    panel.appendChild(group(t('trim.before'), t('trim.beforeTitle'), before, 'start', cur.start, b.maxStart));
    panel.appendChild(group(t('trim.after'), t('trim.afterTitle'), after, 'end', cur.end, b.maxEnd));
    var reset = el('button', 'trim-reset', t('trim.reset'));
    reset.type = 'button';
    reset.disabled = cur.start === 0 && cur.end === 0;
    reset.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); resetTrim(h.id); });
    panel.appendChild(reset);
    return panel;
  }

  function highlightTooltip(h, plan) {
    var tr = tickRate(plan);
    var lines = [];
    lines.push(h.id + ' · ' + (h.roundNumber ? t('tooltip.round', { n: h.roundNumber }) + ' · ' : '') + formatClock((h.focusTick || 0) / tr) + ' · ' + (h.targetName || t('common.unknown')) + (h.targetSide ? ' (' + h.targetSide + ')' : ''));
    (h.kills || []).forEach(function (k) {
      var fl = [];
      if (k.opening) fl.push(t('flag.opening'));
      if (k.trade) fl.push(t('flag.trade'));
      if (k.headshot) fl.push(t('flag.headshot'));
      if (k.noScope) fl.push(t('flag.noscope'));
      if (k.wallbang) fl.push(t('flag.wallbang'));
      if (k.throughSmoke) fl.push(t('flag.smoke'));
      if (k.blinded) fl.push(t('flag.blinded'));
      if (k.airborne) fl.push(t('flag.air'));
      var who = k.kind === 'death' ? t('tooltip.diedTo', { who: k.opponent || '?' }) : t('tooltip.killed', { who: k.opponent || '?' });
      lines.push(who + (k.weapon ? ' (' + k.weapon + ')' : '') + (fl.length ? ' — ' + fl.join(', ') : ''));
    });
    if (h.cuts > 0) {
      lines.push(tn(h.cuts, 'tooltip.cuts', { skipped: formatSpan(h.skippedTicks / tr) }));
    }
    var cur = getTrim(h);
    if (cur.start > 0 || cur.end > 0) {
      lines.push(t('tooltip.trimmed', { before: (cur.start / tr).toFixed(1), after: (cur.end / tr).toFixed(1) }));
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
    line1.appendChild(el('span', 'clip-player', h.targetName || t('common.unknown')));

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
    if (killCount >= 2) tags.appendChild(el('span', 'tag mk' + (killCount >= 5 ? ' ace' : ''), killCount >= 5 ? 'ACE' : killCount + 'K'));
    if (flags.op) tags.appendChild(el('span', 'tag op', t('tag.opening')));
    if (flags.tr) tags.appendChild(el('span', 'tag tr', t('tag.trade')));
    if (killCount > 0 && deathCount > 0) tags.appendChild(el('span', 'tag mix', t('tag.killDeath')));
    else if (killCount === 0 && deathCount > 0) tags.appendChild(el('span', 'tag death', t('tag.death')));
    if (flags.hs) tags.appendChild(el('span', 'tag hs', 'HS'));
    if (flags.ns) tags.appendChild(el('span', 'tag ns', t('tag.noscope')));
    if (flags.wb) tags.appendChild(el('span', 'tag wb', t('tag.wallbang')));
    if (flags.sm) tags.appendChild(el('span', 'tag sm', t('tag.smoke')));
    if (flags.bl) tags.appendChild(el('span', 'tag bl', t('tag.blind')));
    if (flags.air) tags.appendChild(el('span', 'tag air', t('tag.air')));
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
          if (cut) sep.title = t('row.jumpCut');
          line2.appendChild(sep);
        }
        if (si !== undefined) prevSeg = si;
        var kv = el('span', 'kv');
        if (k.kind === 'death') {
          kv.appendChild(el('span', 'dir', t('row.diedTo')));
          kv.appendChild(document.createTextNode(k.opponent || t('row.unknown')));
        } else {
          kv.appendChild(document.createTextNode(k.opponent || t('row.unknown')));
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
        if (h.kind === 'death') kv2.appendChild(el('span', 'dir', t('row.diedTo')));
        kv2.appendChild(document.createTextNode(victims[i] || t('row.unknown')));
        if (weapons[i]) kv2.appendChild(el('span', 'weapon', weapons[i]));
        line2.appendChild(kv2);
      }
    }
    main.appendChild(line2);
    row.appendChild(main);

    var tr = tickRate(plan);
    var when = (h.roundNumber ? 'R' + String(h.roundNumber).padStart(2, '0') + ' · ' : '') + formatClock((h.focusTick || h.startTick || 0) / tr);
    row.appendChild(el('span', 'clip-when', when));
    var trim = getTrim(h);
    var trimmed = trim.start > 0 || trim.end > 0;
    var len = el('span', 'clip-len');
    len.appendChild(el('span', 'clip-dur' + (trimmed ? ' trimmed' : ''), shortSec(effectiveTicks(h) / tr)));
    if (h.cuts > 0) {
      var cutEl = el('span', 'clip-cut', tn(h.cuts, 'row.jumpCuts'));
      cutEl.title = t('row.skipped', { span: formatSpan(h.skippedTicks / tr) });
      len.appendChild(cutEl);
    }
    row.appendChild(len);
    var act = el('span', 'clip-act');
    var trimBtn = el('button', 'trim-btn' + (trimmed ? ' on' : '') + (state.trimOpen === h.id ? ' open' : ''), t('trim.btn'));
    trimBtn.type = 'button';
    trimBtn.title = t('trim.btnTitle');
    trimBtn.setAttribute('aria-expanded', state.trimOpen === h.id ? 'true' : 'false');
    trimBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      toggleTrimPanel(h.id);
    });
    act.appendChild(trimBtn);
    row.appendChild(act);

    if (state.trimOpen === h.id) row.appendChild(buildTrimPanel(h, plan));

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
      (shown.length === all.length ? tn(all.length, 'list.count') : t('list.showing', { shown: shown.length, all: all.length }));
    // Clear stays usable when nothing is shown (it can still clear a selection).
    document.querySelectorAll('[data-qp]').forEach(function (b) {
      b.disabled = shown.length === 0 && b.getAttribute('data-qp') !== 'none';
    });
    listEl.scrollTop = 0;
    var headEl = $('listHead');
    if (headEl) headEl.hidden = shown.length === 0;
    syncTape();
    if (shown.length === 0) {
      emptyEl.hidden = false;
      emptyEl.textContent = '';
      var q = state.filter.q.trim();
      var msg;
      var actions = [];
      if (all.length === 0) {
        msg = t('emptyList.noKills');
      } else if (q && state.filter.player) {
        // The default player filter is "you"; say so when the search would
        // have found something for the other players.
        var other = filterHighlights('', q, settings.sort).length;
        if (other > 0) {
          msg = tn(other, 'emptyList.other', { player: state.filter.player, q: q });
          actions.push({
            label: t('emptyList.searchAll', { n: other }),
            fn: function () {
              $('playerFilter').value = '';
              state.filter.player = '';
              renderPlayerStats();
              renderList();
            },
          });
        } else {
          msg = t('emptyList.noMatchQ', { q: q });
        }
      } else if (q) {
        msg = t('emptyList.noMatchQ', { q: q });
      } else if (state.filter.player) {
        msg = t('emptyList.noForPlayer', { player: state.filter.player });
      } else {
        msg = t('emptyList.none');
      }
      emptyEl.appendChild(el('div', 'empty-msg', msg));
      if (q) actions.push({ label: t('emptyList.clearSearch'), fn: function () { setSearch(''); $('search').focus(); } });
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
    $('selLabel').textContent = tn(n, 'sel.label');
    var summary = $('selSummary');
    if (!state.plan) {
      summary.textContent = t('sel.noDemo');
    } else if (n === 0) {
      summary.textContent = t('sel.pickHint');
    } else {
      var tr = tickRate(state.plan);
      var sec = 0;
      var hidden = 0;
      var vis = {};
      visibleHighlights().forEach(function (h) { vis[h.id] = true; });
      state.highlights.forEach(function (h) {
        if (!state.selected[h.id]) return;
        sec += effectiveTicks(h) / tr;
        if (!vis[h.id]) hidden++;
      });
      summary.textContent = t('sel.ofVideo', { span: formatSpan(sec) }) + (hidden ? t('sel.hidden', { n: hidden }) : '');
    }
    updateRenderButton();
  }

  function updateRenderButton() {
    var btn = $('renderBtn');
    var n = selectedCount();
    var missing = toolsMissing();
    var can = !state.running && !state.analyzing && !state.starting && !state.queueActive && !missing.length && state.plan && n > 0;
    btn.disabled = !can;
    btn.textContent = n > 0 ? tn(n, 'renderBtn') : t('renderBtn.none');
    btn.title = can ? '' : state.analyzing ? t('renderBtn.tip.analyzing') : state.starting ? t('renderBtn.tip.starting') : !state.plan ? t('renderBtn.tip.noDemo') : missing.length ? t('renderBtn.tip.missing') : n === 0 ? t('renderBtn.tip.empty') : '';
    btn.hidden = state.running;
    var qa = $('queueAddBtn');
    qa.hidden = !(state.plan && n > 0 && !state.running);
    qa.disabled = !can;
    qa.textContent = t('queue.add');
    qa.title = t('queue.addTitle');
    $('cancelBtn').hidden = !state.running;
    if (state.running) {
      $('cancelBtn').disabled = false;
      $('cancelBtn').textContent = t('cancel.btn');
    }
    // Settings and the demo cannot change while a render is running: edits
    // would silently not apply to the run that is already in progress.
    $('outFields').disabled = !!state.running;
    var chg = $('changeDemoBtn');
    chg.disabled = !!state.running;
    chg.title = state.running ? t('picker.changeDemoRunning') : '';
    var det = $('detectBtn');
    det.disabled = !!state.running;
    det.title = state.running ? t('picker.detectRunning') : t('picker.detectTitle');
    renderQueueSection();
    // The update dialog disables "Download & install" while a render or an
    // analysis is running; keep it in sync when that state changes.
    renderUpdateUi();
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
      var segs = h.segments;
      var trim = getTrim(h);
      segs.forEach(function (c, i) {
        var cutStart = i === 0 && trim.start > 0;
        var cutEnd = i === segs.length - 1 && trim.end > 0;
        if (!cutStart && !cutEnd) { clips.push(c); return; }
        // Shallow copy so the trim never touches the cached plan.
        var copy = {};
        Object.keys(c).forEach(function (k) { copy[k] = c[k]; });
        if (cutStart) copy.startTick = (c.startTick || 0) + trim.start;
        if (cutEnd) copy.endTick = (c.endTick || 0) - trim.end;
        clips.push(copy);
      });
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
    var pq = $('progQueue');
    if (state.queueRunning) {
      pq.hidden = false;
      pq.textContent = t('queue.jobOf', { i: state.queueRunning.i, n: state.queueRunning.n });
    } else {
      pq.hidden = true;
    }
    if (pr.phase === 'starting') {
      title.textContent = t('prog.starting');
      pct.textContent = '';
      wrap.classList.add('indet');
      sub.textContent = tn(pr.total, 'prog.preparing');
    } else if (pr.phase === 'launch') {
      title.textContent = t('prog.launch');
      pct.textContent = '';
      wrap.classList.add('indet');
      sub.textContent = t('prog.launchSub');
    } else if (pr.phase === 'recording') {
      var f = Math.min(pr.frames, pr.totalTicks);
      var p = pr.totalTicks > 0 ? Math.min(100, Math.round(f / pr.totalTicks * 100)) : 0;
      var idx = clipIndexAt(pr, f);
      title.textContent = t('prog.recording');
      pct.textContent = p + '%';
      bar.style.width = Math.max(2, p) + '%';
      var note = '';
      var warn = false;
      if (pr.freezeKill) {
        note = t('prog.note.freezeKill');
        warn = true;
      } else if (pr.frozen) {
        note = t('prog.note.frozen', { sec: pr.frozenSec });
        warn = true;
      } else if (pr.freezeWarn) {
        note = t('prog.note.freezeWarn', { sec: pr.freezeWarn });
        warn = true;
      }
      sub.textContent = t('prog.recSub', { i: idx + 1, n: pr.total, frames: pr.frames }) + (pr.elapsed ? t('prog.elapsed', { s: pr.elapsed }) : '') + note;
      sub.classList.toggle('warn', warn);
    } else if (pr.phase === 'encoding') {
      var pe = pr.total > 0 ? Math.round(pr.encoded / pr.total * 100) : 0;
      title.textContent = t('prog.encoding');
      pct.textContent = pe + '%';
      bar.style.width = pe + '%';
      var base = pr.encoded === 0 ? t('prog.collect') : t('prog.encodedOf', { done: pr.encoded, total: pr.total });
      sub.textContent = base + (pr.frozen ? t('prog.note.frozenEnc') : '');
      sub.classList.toggle('warn', !!pr.frozen);
    } else if (pr.phase === 'finalizing') {
      title.textContent = t('prog.finalizing');
      pct.textContent = '100%';
      bar.style.width = '100%';
      sub.textContent = t('prog.finalizingSub');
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

  // The last render result is kept as raw data so its text can be rebuilt
  // when the language changes.
  function resultTexts(r) {
    if (r.kind === 'ok') {
      var warn = '';
      if (r.warn) {
        var saved = r.warn.encoded != null
          ? t('result.clipsOf', { a: r.warn.encoded, b: r.warn.total })
          : t('result.frozenSavedClips');
        warn = t('result.frozenWarn', {
          sec: r.warn.sec,
          saved: saved,
          partial: r.warn.partial ? t('result.frozenPartial', { n: r.warn.partial }) : '',
        });
      }
      var meta = '';
      if (r.meta) {
        var clips = r.meta.total && r.meta.clips !== r.meta.total
          ? t('result.clipsOf', { a: r.meta.clips, b: r.meta.total })
          : tn(r.meta.clips, 'result.clips');
        meta = t('result.meta', { mib: r.meta.mib, clips: clips });
      }
      return { ok: true, warn: warn, meta: meta };
    }
    return {
      ok: false,
      title: t(r.titleKey),
      text: r.textKey ? t(r.textKey) : String(r.text || ''),
      withLog: !!r.withLog,
    };
  }

  function renderResultText() {
    var r = state.lastResult;
    if (!r) return;
    var x = resultTexts(r);
    if (x.ok) {
      $('resultPath').textContent = r.out;
      var parts = [];
      if (x.warn) parts.push(x.warn);
      if (x.meta) parts.push(x.meta);
      var rm = $('resultMeta');
      rm.textContent = parts.join(' · ');
      rm.hidden = parts.length === 0;
      rm.className = 'result-meta' + (x.warn ? ' warn' : '');
    } else {
      $('resultErrTitle').textContent = x.title;
      $('resultErrText').textContent = x.text;
      $('showLogBtn').hidden = !x.withLog;
    }
  }

  function showResultOk(out, meta, warn) {
    state.lastOut = out;
    state.lastResult = { kind: 'ok', out: out, meta: meta || null, warn: warn || null };
    renderResultText();
    $('resultOk').hidden = false;
    $('resultErr').hidden = true;
  }

  function showResultError(titleKey, text, withLog, textKey) {
    state.lastResult = { kind: 'err', titleKey: titleKey, text: textKey ? '' : String(text || ''), textKey: textKey || '', withLog: !!withLog };
    renderResultText();
    $('resultErr').hidden = false;
    $('resultOk').hidden = true;
  }

  // Checks the destination the same way for Render and Add to queue: a folder
  // is refused, ".mp4" is appended when missing, an existing file is only
  // replaced after the user agrees. `beforeReplace(out)` runs before the
  // replace prompt and can return true to cancel the whole thing (e.g. the
  // file is already queued). Returns the final path, or '' when the user
  // backed out or the path is unusable.
  async function resolveOut(raw, beforeReplace) {
    var out = String(raw || '').trim();
    if (!out) return '';
    var info = await pathInfo(out);
    if (info.dir) {
      toast(t('toast.pathIsFolder'), 'err');
      $('outPath').focus();
      $('outPath').select();
      return '';
    }
    if (!/\.mp4$/i.test(out)) {
      out += '.mp4';
      $('outPath').value = out;
      info = await pathInfo(out);
      if (info.dir) {
        toast(t('toast.pathIsFolder'), 'err');
        $('outPath').focus();
        $('outPath').select();
        return '';
      }
    }
    settings.render.outPath = out;
    settings.render.outCustom = !(settings.render.autoOut && samePath(out, settings.render.autoOut));
    saveSettings();
    if (info.file) {
      if (beforeReplace && beforeReplace(out)) return '';
      var replace = await confirmDialog({
        title: t('confirm.replaceTitle'),
        text: t('confirm.replaceText', { out: out }),
        ok: t('confirm.replaceOk'),
        cancel: t('confirm.replaceCancel'),
      });
      if (!replace) return '';
    }
    return out;
  }

  async function startRender() {
    if (state.running || state.analyzing || state.starting || state.queueActive || !state.plan) return;
    if (toolsMissing().length) { openSetup(); return; }
    if (selectedCount() === 0) return;
    if (!$('outPath').value.trim()) { $('outPath').focus(); toast(t('toast.chooseOut'), 'warn'); return; }

    // The destination is checked asynchronously (and may wait for the user to
    // confirm an overwrite), so block a second click until that is settled.
    state.starting = true;
    updateRenderButton();
    try {
      var out = await resolveOut($('outPath').value);
      if (!out) return;
      if (state.running || state.analyzing) return;
      await launchRender(out, null);
    } finally {
      state.starting = false;
      updateRenderButton();
    }
  }

  async function launchRender(out, job) {
    var plan = job ? job.plan : buildRenderPlan();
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
      noAudio: job ? job.noAudio : !settings.render.audio,
      noTrueView: job ? job.noTrueView : !settings.render.trueView,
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
    logLine('> rendering ' + (job ? job.count : selectedCount()) + ' highlight(s) as ' + plan.clips.length + ' clip(s) to ' + out, 'sys');
    try {
      await invoke('start_render', { req: req });
    } catch (err) {
      state.running = false;
      state.prog = null;
      $('progress').hidden = true;
      updateRenderButton();
      var msg = String(err && err.message ? err.message : err);
      logLine('error: ' + msg, 'err');
      showResultError('result.startFailed', msg, false);
      if (state.queueActive) stopQueue();
    }
  }

  async function cancelRender() {
    if (!state.running) return;
    var btn = $('cancelBtn');
    btn.disabled = true;
    btn.textContent = t('cancel.cancelling');
    try {
      await invoke('cancel_render');
    } catch (err) {
      logLine('cancel failed: ' + err, 'err');
      btn.disabled = false;
      btn.textContent = t('cancel.btn');
    }
  }

  // ------------------------------------------------------------------ queue

  // Queued jobs are snapshots of the render plan (selection, trims, output
  // path, resolution, audio / TrueView), so the user can keep editing the
  // picker while jobs wait. Jobs render one after another; a failure or a
  // cancel stops the run and leaves the remaining jobs in the queue.

  function queueSig() {
    return lang + '#' + state.queue.map(function (j) { return j.out + '|' + j.label; }).join('\n') +
      '#' + (state.queueRunning ? state.queueRunning.i + '/' + state.queueRunning.n : '') +
      (state.queueActive ? 'a' : '') + (state.running ? 'r' : '');
  }

  function renderQueueSection() {
    var sec = $('queueSection');
    if (!sec) return;
    var grew = state.queue.length > (renderQueueSection.lastLen || 0);
    sec.hidden = state.queue.length === 0 && !state.queueActive;
    var list = $('queueList');
    var sig = queueSig();
    if (sig !== renderQueueSection.sig) {
      renderQueueSection.sig = sig;
      list.textContent = '';
      state.queue.forEach(function (j, i) {
        // Finished jobs are shifted off the front, so the running job is
        // always the first one left in the list.
        var active = !!state.queueRunning && i === 0;
        var item = el('div', 'queue-item' + (active ? ' active' : ''));
        item.title = j.out;
        var info = el('div', 'queue-info');
        info.appendChild(el('div', 'queue-name', j.label));
        var parts = [];
        if (j.mapName) parts.push(mapLabel(j.mapName));
        if (j.player) parts.push(j.player);
        parts.push(tn(j.count, 'queue.hlCount'));
        parts.push(shortSec(j.seconds));
        parts.push(j.width + '×' + j.height);
        var qmeta = el('div', 'queue-meta');
        parts.forEach(function (part) { qmeta.appendChild(el('span', '', part)); });
        info.appendChild(qmeta);
        item.appendChild(info);
        var x = el('button', 'queue-x', '×');
        x.type = 'button';
        x.title = t('queue.remove');
        x.setAttribute('aria-label', t('queue.remove'));
        x.disabled = !!state.running;
        x.addEventListener('click', function () { removeQueueJob(i); });
        item.appendChild(x);
        list.appendChild(item);
      });
    }
    var run = $('queueRunBtn');
    run.textContent = t('queue.run', { n: state.queue.length });
    run.disabled = !!state.running || state.analyzing || state.starting || state.queueActive || state.queue.length === 0 || !!toolsMissing().length;
    $('queueClear').disabled = !!state.running || state.queueActive || state.queue.length === 0;
    // A newly added job sits below the Output settings; bring it (and the
    // Run button under it) into view instead of leaving it below the fold.
    if (grew && !sec.hidden && !state.running) {
      try { sec.scrollIntoView({ block: 'nearest' }); } catch (e) { /* ignore */ }
    }
    renderQueueSection.lastLen = state.queue.length;
  }

  async function addToQueue() {
    if (state.running || state.analyzing || state.starting || state.queueActive || !state.plan) return;
    if (toolsMissing().length) { openSetup(); return; }
    if (selectedCount() === 0) return;
    if (!$('outPath').value.trim()) { $('outPath').focus(); toast(t('toast.chooseOut'), 'warn'); return; }
    state.starting = true;
    updateRenderButton();
    try {
      var out = await resolveOut($('outPath').value, function (o) {
        if (state.queue.some(function (j) { return samePath(j.out, o); })) {
          toast(t('queue.dup', { name: basename(o) }), 'warn');
          return true;
        }
        return false;
      });
      if (!out) return;
      var plan = buildRenderPlan();
      if (plan.clips.length === 0) return;
      var tr = tickRate(state.plan);
      var ticks = plan.clips.reduce(function (a, c) { return a + Math.max(0, c.endTick - c.startTick); }, 0);
      state.queue.push({
        plan: clone(plan),
        out: out,
        noAudio: !settings.render.audio,
        noTrueView: !settings.render.trueView,
        label: basename(out),
        count: selectedCount(),
        ticks: ticks,
        seconds: ticks / tr,
        width: settings.render.width,
        height: settings.render.height,
        fps: settings.render.fps,
        mapName: state.plan.mapName || '',
        player: state.filter.player || '',
      });
      renderQueueSection();
      toast(t('queue.added', { name: basename(out) }), 'ok');
    } finally {
      state.starting = false;
      updateRenderButton();
    }
  }

  function removeQueueJob(i) {
    if (state.running) return;
    state.queue.splice(i, 1);
    renderQueueSection();
    updateRenderButton();
  }

  function clearQueue() {
    if (state.running) return;
    state.queue = [];
    state.queueDone = 0;
    renderQueueSection();
    updateRenderButton();
  }

  function startQueue() {
    if (state.running || state.analyzing || state.starting || state.queueActive || !state.queue.length) return;
    if (toolsMissing().length) { openSetup(); return; }
    state.queueActive = true;
    state.queueDone = 0;
    state.queueRunning = { i: 1, n: state.queue.length };
    startNextQueueJob();
  }

  function startNextQueueJob() {
    if (!state.queueActive) return;
    if (!state.queue.length) { stopQueue(); return; }
    var job = state.queue[0];
    if (!job.plan || !job.plan.clips || job.plan.clips.length === 0) {
      state.queue.shift();
      state.queueDone++;
      startNextQueueJob();
      return;
    }
    state.queueRunning = { i: state.queueDone + 1, n: state.queueDone + state.queue.length };
    renderQueueSection();
    updateRenderButton();
    launchRender(job.out, job);
  }

  function stopQueue() {
    state.queueActive = false;
    state.queueRunning = null;
    renderQueueSection();
    updateRenderButton();
  }

  function onRenderDone(p) {
    p = p || {};
    var pr = state.prog;
    state.running = false;
    state.prog = null;
    $('progress').hidden = true;
    $('progQueue').hidden = true;
    var cd = $('closeDialog');
    if (cd.open) { cd.returnValue = 'stay'; cd.close(); }
    updateRenderButton();
    var queued = state.queueActive;
    if (p.success) {
      logLine('== render finished ==', 'ok');
      var meta = (pr && pr.outMiB) ? { mib: pr.outMiB, clips: pr.outClips, total: pr.outTotal } : null;
      var warn = (pr && pr.frozen) ? { sec: pr.frozenSec, encoded: pr.frozenEncoded != null ? pr.frozenEncoded : null, total: pr.frozenTotal, partial: pr.frozenPartial || 0 } : null;
      showResultOk(state.lastOut, meta, warn);
      if (queued) {
        state.queue.shift();
        state.queueDone++;
        state.queueRunning = null;
        if (state.queue.length) {
          renderQueueSection();
          setTimeout(startNextQueueJob, 800);
        } else {
          var done = state.queueDone;
          state.queueActive = false;
          renderQueueSection();
          updateRenderButton();
          toast(tn(done, 'queue.finished'), 'ok');
        }
      }
    } else if (p.cancelled) {
      logLine('== render cancelled ==', 'err');
      showResultError('result.cancelledTitle', '', false, 'result.cancelledText');
      if (queued) stopQueue();
    } else {
      var detail = '';
      if (state.lastErrLine) detail = state.lastErrLine.replace(/^\[render\]\s*/, '');
      if (!detail) detail = p.error ? String(p.error) : (p.code != null ? t('result.exitCode', { n: p.code }) : t('result.unknownError'));
      logLine('== render failed: ' + detail + ' ==', 'err');
      showResultError('result.failedTitle', detail, true);
      openLog();
      if (queued) stopQueue();
    }
  }

  // ------------------------------------------------------------------ language

  function detectLang() {
    if (settings.lang === 'en' || settings.lang === 'ru') return settings.lang;
    var nav = String((navigator && navigator.language) || '').toLowerCase();
    return nav.indexOf('ru') === 0 ? 'ru' : 'en';
  }

  // Fills the static text in index.html that carries a data-i18n* attribute.
  function applyI18nDom() {
    document.querySelectorAll('[data-i18n]').forEach(function (e) { e.textContent = t(e.getAttribute('data-i18n')); });
    document.querySelectorAll('[data-i18n-title]').forEach(function (e) { e.title = t(e.getAttribute('data-i18n-title')); });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(function (e) { e.setAttribute('placeholder', t(e.getAttribute('data-i18n-placeholder'))); });
    document.querySelectorAll('[data-i18n-aria]').forEach(function (e) { e.setAttribute('aria-label', t(e.getAttribute('data-i18n-aria'))); });
  }

  // Re-renders every piece of UI that is built in JS (rows, stats, buttons…).
  function refreshDynamicText() {
    updateToolsUi();
    updateEmptyState();
    if (state.plan) {
      renderMatchStrip();
      renderPlayerFilter();
      renderPlayerStats();
      renderList();
    }
    updateSelectionUi();
    renderUpdateUi();
    renderResultText();
  }

  function applyLanguage() {
    lang = detectLang();
    document.documentElement.lang = lang;
    applyI18nDom();
    var sel = $('langSel');
    if (sel) sel.value = settings.lang || '';
    refreshDynamicText();
  }

  // ------------------------------------------------------------------ update

  function renderUpdateUi() {
    var u = state.update;
    var info = u.info;
    var btn = $('updateBtn');
    if (info && info.available) {
      btn.hidden = false;
      btn.textContent = t('update.banner', { version: info.version });
      btn.title = t('update.bannerTitle');
    } else {
      btn.hidden = true;
    }

    // Setup dialog status line
    var st = $('updateStatus');
    var scls = 'setup-status';
    var stxt = '';
    if (u.status === 'checking') stxt = t('update.checking');
    else if (u.status === 'uptodate') { stxt = t('update.upToDateShort', { version: u.version }); scls += ' ok'; }
    else if (u.status === 'available') { stxt = t('update.availableShort', { version: info ? info.version : '' }); scls += ' warn'; }
    else if (u.status === 'checkError') { stxt = t('update.failed', { err: u.error }); scls += ' warn'; }
    else if (u.status === 'installError') { stxt = t('update.installFailed', { err: u.error }); scls += ' warn'; }
    else if (u.status === 'downloading' || u.status === 'installing' || u.status === 'restarting') {
      stxt = t('update.availableShort', { version: info ? info.version : '' });
      scls += ' warn';
    }
    st.textContent = stxt;
    st.className = scls;
    $('checkUpdateBtn').disabled = u.status === 'checking' || u.status === 'downloading' || u.status === 'installing' || u.status === 'restarting';

    // Update dialog
    if (!info) return;
    $('updateTitle').textContent = t('update.title');
    $('updateDesc').textContent = t('update.desc', { version: info.version, current: info.current || u.version });
    var notes = $('updateNotes');
    if (info.notes) {
      notes.hidden = false;
      notes.textContent = String(info.notes).slice(0, 4000);
    } else {
      notes.hidden = true;
      notes.textContent = '';
    }
    var canInstall = !!(info.sha256 && info.url);
    var busy = u.status === 'downloading' || u.status === 'installing' || u.status === 'restarting';
    var inst = $('updateInstallBtn');
    inst.hidden = !canInstall;
    inst.disabled = busy || !!state.running || !!state.analyzing;
    $('updateLaterBtn').hidden = busy;
    $('updateClose').hidden = busy;
    $('updatePageBtn').disabled = busy;
    $('updateProgress').hidden = !busy;
    var dstate = $('updateDlgState');
    var dcls = 'setup-status';
    var dtxt = '';
    if (u.status === 'downloading') {
      $('updateProgressText').textContent = t('update.downloading', { size: info.size ? (info.size / 1048576).toFixed(1) : '?' });
    } else if (u.status === 'installing') {
      $('updateProgressText').textContent = t('update.installing');
    } else if (u.status === 'restarting') {
      $('updateProgressText').textContent = t('update.restarting', { version: info.version });
    } else if (u.status === 'installError') {
      dtxt = t('update.installFailed', { err: u.error });
      dcls += ' warn';
    } else if (!canInstall) {
      dtxt = t('update.noAuto');
    } else if (state.running || state.analyzing) {
      dtxt = t('update.runningBlock');
      dcls += ' warn';
    }
    dstate.textContent = dtxt;
    dstate.className = dcls;
  }

  async function checkUpdate(manual) {
    if (!invoke) return;
    var u = state.update;
    if (u.status === 'checking' || u.status === 'downloading' || u.status === 'installing' || u.status === 'restarting') return;
    u.status = 'checking';
    u.error = '';
    renderUpdateUi();
    try {
      var info = await invoke('check_update');
      u.info = info;
      if (info && info.current) u.version = info.current;
      if (info && info.available) {
        u.status = 'available';
        renderUpdateUi();
        if (manual) openUpdateDialog();
      } else {
        u.status = 'uptodate';
        renderUpdateUi();
        if (manual) toast(t('update.upToDate', { version: u.version }), 'ok');
      }
    } catch (err) {
      var msg = String(err && err.message ? err.message : err);
      u.status = 'checkError';
      u.error = msg;
      renderUpdateUi();
      if (manual) toast(t('update.checkFailed', { err: msg }), 'err');
    }
  }

  function openUpdateDialog() {
    var dlg = $('updateDialog');
    renderUpdateUi();
    if (!dlg.open) dlg.showModal();
  }

  async function installUpdate() {
    var u = state.update;
    var info = u.info;
    if (!info || !info.available || !info.url || !info.sha256) return;
    if (state.running || state.analyzing) { renderUpdateUi(); return; }
    u.status = 'downloading';
    u.error = '';
    renderUpdateUi();
    // Download, hash check and extraction happen in one Rust command; the
    // text switches to "verifying" once the download had time to finish.
    var verifying = setTimeout(function () {
      if (u.status === 'downloading') { u.status = 'installing'; renderUpdateUi(); }
    }, 1500);
    try {
      await invoke('install_update', { url: info.url, sha256: info.sha256, version: info.version });
      clearTimeout(verifying);
      u.status = 'restarting';
      renderUpdateUi();
      // Let the WebView paint the message before the process exits; the
      // update script waits for this process to end, swaps the files and
      // starts FragCut again.
      setTimeout(function () { invoke('quit_app').catch(function () { /* ignore */ }); }, 1400);
    } catch (err) {
      clearTimeout(verifying);
      u.status = 'installError';
      u.error = String(err && err.message ? err.message : err);
      renderUpdateUi();
    }
  }

  async function loadVersion() {
    if (!invoke) return;
    try {
      var v = await invoke('app_version');
      state.update.version = String(v || '');
      $('aboutVersion').textContent = 'FragCut ' + state.update.version;
      renderUpdateUi();
    } catch (e) { /* ignore */ }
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
        title: t('dialog.saveVideo'),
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
      toast(t('toast.saveDialogFailed', { err: err }), 'err');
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
      if (state.running) { toast(t('toast.renderRunning'), 'warn'); return; }
      var dem = (paths || []).find(function (x) { return /\.dem$/i.test(x); });
      if (dem) openDemo(dem);
      else if (paths && paths.length) {
        logLine('that file is not a .dem demo: ' + paths[0], 'err');
        toast(t('toast.notDemo', { name: basename(paths[0]) }), 'err');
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
    $('roundTape').addEventListener('click', function (ev) {
      var b = ev.target.closest('.tape-seg[data-round]');
      if (!b) return;
      var r = b.getAttribute('data-round');
      setSearch(activeRoundFilter() === parseInt(r, 10) ? '' : 'r' + r);
    });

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
        toast(t('toast.openVideoFailed', { err: e }), 'err');
      });
    });
    $('showFolderBtn').addEventListener('click', function () {
      if (!state.lastOut) return;
      invoke('open_path', { path: state.lastOut }).catch(function (e) {
        logLine('show in folder failed: ' + e, 'err');
        toast(t('toast.openFolderFailed', { err: e }), 'err');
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
        btn.textContent = ok ? t('log.copied') : t('log.copyFailed');
        setTimeout(function () { btn.textContent = t('log.copy'); }, 1400);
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
            title: t('dialog.selectTool', { name: TOOL_FILES[id] }),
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
          toast(t('toast.pickFailed', { err: err }), 'err');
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

    $('queueAddBtn').addEventListener('click', addToQueue);
    $('queueRunBtn').addEventListener('click', startQueue);
    $('queueClear').addEventListener('click', clearQueue);

    $('langSel').addEventListener('change', function () {
      var v = $('langSel').value;
      settings.lang = (v === 'en' || v === 'ru') ? v : '';
      saveSettings();
      applyLanguage();
    });
    $('checkUpdateBtn').addEventListener('click', function () { checkUpdate(true); });
    $('updateBtn').addEventListener('click', openUpdateDialog);
    $('updateClose').addEventListener('click', function () { $('updateDialog').close(); });
    $('updateLaterBtn').addEventListener('click', function () { $('updateDialog').close(); });
    $('updateInstallBtn').addEventListener('click', installUpdate);
    $('updatePageBtn').addEventListener('click', function () {
      var info = state.update.info;
      var url = info ? (info.pageUrl || info.url || '') : '';
      if (!url) return;
      invoke('open_url', { url: url }).catch(function (e) { logLine('open url failed: ' + e, 'err'); });
    });
    $('updateDialog').addEventListener('cancel', function (ev) {
      var s = state.update.status;
      if (s === 'downloading' || s === 'installing' || s === 'restarting') ev.preventDefault();
    });

    setupDragDrop();
  }

  // ------------------------------------------------------------------ init

  async function init() {
    loadSettings();
    wire();
    applyLanguage();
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
      note.textContent = t('err.noBridge');
      return;
    }

    loadVersion();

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

    // Quiet update check a moment after start-up; the result only shows up
    // as a button in the top bar (and in Setup), never as a popup.
    setTimeout(function () {
      if (state.update.status === 'idle') checkUpdate(false);
    }, 2500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
