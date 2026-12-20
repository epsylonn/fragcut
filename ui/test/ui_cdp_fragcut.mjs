// ui_cdp_fragcut.mjs - drive the FragCut UI through the WebView2 CDP endpoint.
// Usage:
//   node ui_cdp_fragcut.mjs <port> analyze <demo.dem> <shot.png>
//   node ui_cdp_fragcut.mjs <port> ux            (frontend checks on the open picker, no CS2)
//   node ui_cdp_fragcut.mjs <port> render <out.mp4> <shot.png> [clipId]
//   node ui_cdp_fragcut.mjs <port> eval "<js expression>"
import fs from 'node:fs';

const [port, mode, a1, a2, a3] = process.argv.slice(2);

async function connect() {
  const list = await (await fetch(`http://localhost:${port}/json`)).json();
  const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = nextId++;
    pending.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) {
      throw new Error('eval failed: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 500));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const shot = async (file) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
    console.log('screenshot:', file, fs.statSync(file).size, 'bytes');
  };
  return { ws, send, evaluate, shot };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cdp, expr, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await cdp.evaluate(expr);
    if (v) return v;
    await sleep(250);
  }
  throw new Error('timeout waiting for ' + (label || expr));
}

const cdp = await connect();

if (mode === 'eval') {
  const v = await cdp.evaluate(a1);
  console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  process.exit(0);
}

if (mode === 'analyze') {
  const demo = a1;
  const shotFile = a2;
  // Seed the saved settings (keep tools from detection) with lastDemo, then reload
  // so the real startup path (init -> auto-open last demo) runs.
  await cdp.evaluate(`(function(){
    var k = 'fragcut-ui/v2';
    var s = {};
    try { s = JSON.parse(localStorage.getItem(k) || '{}') || {}; } catch (e) {}
    s.lastDemo = ${JSON.stringify(demo)};
    s.lang = 'en';
    localStorage.setItem(k, JSON.stringify(s));
    return true;
  })()`);
  await cdp.send('Page.reload', {});
  await sleep(800);
  await waitFor(cdp, `!document.getElementById('viewPicker').hidden`, 30000, 'picker view');
  await sleep(300);
  const info = await cdp.evaluate(`(function(){
    var q = function (s) { return document.querySelector(s); };
    var rows = document.querySelectorAll('#clipList .clip');
    var sel = document.querySelectorAll('#clipList .clip.sel');
    return {
      map: q('#matchMap').textContent,
      mapId: q('#matchMapId').textContent,
      scoreHidden: q('#matchScore').hidden,
      score: q('#scoreCt').textContent + '-' + q('#scoreT').textContent,
      meta: q('#matchMeta').textContent,
      shownCount: q('#shownCount').textContent,
      rows: rows.length,
      selected: sel.length,
      selCount: q('#selCount').textContent,
      selSummary: q('#selSummary').textContent,
      renderBtn: q('#renderBtn').textContent + (q('#renderBtn').disabled ? ' [disabled]' : ''),
      outPath: q('#outPath').value,
      players: q('#playerFilter').options.length,
      player: q('#playerFilter').value,
      playerLabel: q('#playerFilter').selectedOptions.length ? q('#playerFilter').selectedOptions[0].textContent : '',
      stats: q('#playerStats').hidden ? null : q('#playerStats').textContent,
      openingTags: Array.prototype.filter.call(document.querySelectorAll('#clipList .tag'), function (e) { return e.textContent === 'Opening'; }).length,
      tradeTags: Array.prototype.filter.call(document.querySelectorAll('#clipList .tag'), function (e) { return e.textContent === 'Trade'; }).length,
      firstRow: rows.length ? rows[0].getAttribute('data-id') : null,
      firstRowText: rows.length ? rows[0].innerText.replace(/\\s+/g, ' ').slice(0, 140) : null,
      cutRows: document.querySelectorAll('#clipList .clip-cut').length,
      cutTexts: Array.prototype.slice.call(document.querySelectorAll('#clipList .clip-cut')).slice(0, 4).map(function (e) { return e.textContent; }),
      cutSeps: document.querySelectorAll('#clipList .kv-sep.cut').length,
      missingNoteHidden: q('#missingNote').hidden,
      toolsDot: q('#toolsDot').className
    };
  })()`);
  console.log(JSON.stringify(info, null, 2));
  await cdp.shot(shotFile);

  // --- interaction checks ---
  // 1. search (over all players, so clear the default "you" filter first)
  const searchRes = await cdp.evaluate(`(function(){
    var p = document.getElementById('playerFilter');
    p.value = ''; p.dispatchEvent(new Event('change', { bubbles: true }));
    var s = document.getElementById('search');
    var out = {};
    ['awp', 'opening', 'r4', 'trade'].forEach(function (q) {
      s.value = q; s.dispatchEvent(new Event('input', { bubbles: true }));
      out[q] = document.querySelectorAll('#clipList .clip').length;
    });
    s.value = ''; s.dispatchEvent(new Event('input', { bubbles: true }));
    out.shownText = document.getElementById('shownCount').textContent;
    out.statsHidden = document.getElementById('playerStats').hidden;
    return out;
  })()`);
  console.log('search:', JSON.stringify(searchRes));

  // 1b. keyboard: "/" focuses search, Esc clears and leaves it
  const keyRes = await cdp.evaluate(`(function(){
    document.body.focus();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
    var focused = document.activeElement && document.activeElement.id;
    var s = document.getElementById('search');
    s.value = 'ace'; s.dispatchEvent(new Event('input', { bubbles: true }));
    var before = document.querySelectorAll('#clipList .clip').length;
    s.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    var after = document.querySelectorAll('#clipList .clip').length;
    return { focused: focused, beforeEsc: before, afterEsc: after, value: s.value };
  })()`);
  console.log('keys:', JSON.stringify(keyRes));

  // 2. player filter
  const playerRes = await cdp.evaluate(`(function(){
    var p = document.getElementById('playerFilter');
    var name = p.options.length > 1 ? p.options[1].value : '';
    p.value = name; p.dispatchEvent(new Event('change', { bubbles: true }));
    var n = document.querySelectorAll('#clipList .clip').length;
    var shown = document.getElementById('shownCount').textContent;
    var stats = document.getElementById('playerStats').hidden ? null : document.getElementById('playerStats').textContent;
    p.value = ''; p.dispatchEvent(new Event('change', { bubbles: true }));
    return { player: name, rows: n, shownText: shown, stats: stats };
  })()`);
  console.log('player filter:', JSON.stringify(playerRes));

  // 3. sort toggle
  const sortRes = await cdp.evaluate(`(function(){
    var seg = document.getElementById('sortSeg');
    seg.querySelector('[data-sort="timeline"]').click();
    var rows = document.querySelectorAll('#clipList .clip');
    var tl = [rows[0].getAttribute('data-id'), rows[0].querySelector('.clip-player').textContent, rows[0].querySelector('.clip-when').textContent];
    seg.querySelector('[data-sort="score"]').click();
    rows = document.querySelectorAll('#clipList .clip');
    var sc = [rows[0].getAttribute('data-id'), rows[0].querySelector('.clip-player').textContent, rows[0].querySelector('.clip-when').textContent];
    return { timelineFirst: tl, scoreFirst: sc };
  })()`);
  console.log('sort:', JSON.stringify(sortRes));

  // 4. quick pick
  const qpRes = await cdp.evaluate(`(function(){
    var out = {};
    document.querySelector('[data-qp="5"]').click();
    out.top5 = document.getElementById('selCount').textContent;
    out.top5sum = document.getElementById('selSummary').textContent;
    out.top5btn = document.getElementById('renderBtn').textContent;
    document.querySelector('[data-qp="none"]').click();
    out.cleared = document.getElementById('selCount').textContent;
    out.clearedBtn = document.getElementById('renderBtn').textContent + (document.getElementById('renderBtn').disabled ? ' [disabled]' : '');
    document.querySelector('[data-qp="all"]').click();
    out.all = document.getElementById('selCount').textContent;
    return out;
  })()`);
  console.log('quick pick:', JSON.stringify(qpRes));

  // 5. tick the top row (best-scoring highlight) through a real click on its checkbox
  const pickRes = await cdp.evaluate(`(function(){
    document.querySelector('[data-qp="none"]').click();
    var row = document.querySelector('#clipList .clip');
    if (!row) return { error: 'no rows' };
    var cb = row.querySelector('.clip-check');
    cb.click();
    return {
      id: row.getAttribute('data-id'),
      checked: cb.checked,
      rowSel: row.classList.contains('sel'),
      selCount: document.getElementById('selCount').textContent,
      selSummary: document.getElementById('selSummary').textContent,
      renderBtn: document.getElementById('renderBtn').textContent + (document.getElementById('renderBtn').disabled ? ' [disabled]' : ''),
      rowText: row.innerText.replace(/\\s+/g, ' ').slice(0, 200),
      rowTitle: row.title
    };
  })()`);
  console.log('pick top row:', JSON.stringify(pickRes));
  process.exit(0);
}

if (mode === 'ux') {
  // Frontend UX checks on the picker that is already open. No CS2 is started:
  // the overwrite prompt is exercised with the render script path pointed at a
  // file that does not exist, so even a bug cannot launch anything.
  const os = await import('node:os');
  const path = await import('node:path');
  const tmpFile = path.join(os.tmpdir(), 'fragcut-ux-exists.mp4');
  fs.writeFileSync(tmpFile, 'old video');
  const run = (expr) => cdp.evaluate(expr);
  const results = [];
  const ok = (name, pass, extra) => { results.push(pass); console.log((pass ? '  PASS  ' : '  FAIL  ') + name + (extra !== undefined ? '  (' + JSON.stringify(extra) + ')' : '')); };

  await waitFor(cdp, `!document.getElementById('viewPicker').hidden`, 15000, 'picker view');

  const r1 = await run(`(function(){
    var p = document.getElementById('playerFilter');
    p.value = ''; p.dispatchEvent(new Event('change', { bubbles: true }));
    var s = document.getElementById('search'), c = document.getElementById('searchClear');
    function rowsFor(q) {
      s.value = q; s.dispatchEvent(new Event('input', { bubbles: true }));
      var rows = Array.prototype.slice.call(document.querySelectorAll('#clipList .clip'));
      return rows.map(function (r) { var m = / R(\\d+) · /.exec(r.innerText.replace(/\\s+/g, ' ')); return m ? +m[1] : -1; });
    }
    var out = { r1: rowsFor('r1'), r4: rowsFor('r4'), clearShown: !c.hidden };
    c.click();
    out.afterClear = { value: s.value, rows: document.querySelectorAll('#clipList .clip').length, hidden: c.hidden, focus: document.activeElement && document.activeElement.id };
    return out;
  })()`);
  ok('search "r1" only matches round 1', r1.r1.length > 0 && r1.r1.every((x) => x === 1), r1.r1);
  ok('search "r4" only matches round 4', r1.r4.length > 0 && r1.r4.every((x) => x === 4), r1.r4);
  ok('search clear button clears and keeps focus', r1.clearShown && r1.afterClear.value === '' && r1.afterClear.hidden && r1.afterClear.focus === 'search', r1.afterClear);

  const empty = await run(`(function(){
    var p = document.getElementById('playerFilter'), s = document.getElementById('search');
    var me = p.options.length ? Array.prototype.find.call(p.options, function (o) { return /you/.test(o.textContent); }) : null;
    if (me) { p.value = me.value; p.dispatchEvent(new Event('change', { bubbles: true })); }
    s.value = 'awp'; s.dispatchEvent(new Event('input', { bubbles: true }));
    var list = document.getElementById('clipList'), emptyEl = document.getElementById('listEmpty');
    var out = { rows: list.querySelectorAll('.clip').length, text: emptyEl.innerText.replace(/\\s+/g, ' ').trim(),
                noneDisabled: document.querySelector('[data-qp="none"]').disabled };
    var all = Array.prototype.find.call(emptyEl.querySelectorAll('button'), function (b) { return /all players/i.test(b.textContent); });
    out.hasAll = !!all;
    if (all && out.rows === 0) all.click();
    out.afterRows = list.querySelectorAll('.clip').length;
    out.afterPlayer = p.value;
    s.value = 'zzzzq'; s.dispatchEvent(new Event('input', { bubbles: true }));
    out.noneText = emptyEl.innerText.replace(/\\s+/g, ' ').trim();
    var clr = Array.prototype.find.call(emptyEl.querySelectorAll('button'), function (b) { return /clear search/i.test(b.textContent); });
    out.hasClear = !!clr;
    if (clr) clr.click();
    out.restored = list.querySelectorAll('.clip').length;
    return out;
  })()`);
  ok('empty state explains other players match / offers search-all / clear search', empty.hasAll && /other players/i.test(empty.text) && empty.hasClear && /zzzzq/.test(empty.noneText), empty.text);
  ok('quick-pick Clear stays enabled in an empty list', empty.noneDisabled === false);
  ok('empty-state buttons restore the list', empty.afterPlayer === '' && empty.afterRows > 0 && empty.restored > 0, { afterRows: empty.afterRows, restored: empty.restored });

  const sel = await run(`(function(){
    document.querySelector('[data-qp="all"]').click();
    var p = document.getElementById('playerFilter');
    var out = { total: document.getElementById('selCount').textContent, allSummary: document.getElementById('selSummary').textContent };
    var second = p.options.length > 1 ? p.options[1].value : '';
    p.value = second; p.dispatchEvent(new Event('change', { bubbles: true }));
    out.hiddenSummary = document.getElementById('selSummary').textContent;
    p.value = ''; p.dispatchEvent(new Event('change', { bubbles: true }));
    document.querySelector('[data-qp="none"]').click();
    out.noneTitle = document.getElementById('renderBtn').title;
    out.noneDisabled = document.getElementById('renderBtn').disabled;
    return out;
  })()`);
  ok('selection hidden by the player filter is reported', !/not shown/.test(sel.allSummary) && /not shown by the filter/.test(sel.hiddenSummary), sel.hiddenSummary);
  ok('disabled Render button says why', sel.noneDisabled === true && /Tick at least one highlight/.test(sel.noneTitle), sel.noneTitle);

  const logCls = await run(`(async function(){
    var t = window.__TAURI__.event;
    var lines = ['[render] launching HLAE (timeout 45s)', '[render] warning: cs2.exe has not written a frame for 15s - the game may be frozen', '[render] error: boom'];
    for (var i = 0; i < lines.length; i++) await t.emit('render-log', {line: lines[i]});
    await new Promise(function (r) { setTimeout(r, 300); });
    return Array.prototype.slice.call(document.getElementById('log').children).slice(-3).map(function (s) { return s.className; });
  })()`);
  ok('log colours: HLAE launch plain, warning gold, error red', logCls[0] === '' && logCls[1] === 'warn' && logCls[2] === 'err', logCls);

  // overwrite prompt with a broken render script as a safety belt
  const origScript = await run(`JSON.parse(localStorage.getItem('fragcut-ui/v2') || '{}').tools.renderScript || ''`);
  const origOut = await run(`JSON.parse(localStorage.getItem('fragcut-ui/v2') || '{}').render.outPath || ''`);
  await run(`document.getElementById('toolsBtn').click()`);
  await sleep(200);
  const badPath = tmpFile.replace(/\.mp4$/, '.no-such-render-script.mjs');
  await run(`(function(){ var i = document.getElementById('t_renderScript'); i.value = ${JSON.stringify(badPath)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(600);
  const setupBad = await run(`(function(){ var i = document.getElementById('t_renderScript'); return { bad: i.classList.contains('bad'), title: i.title, status: document.getElementById('setupStatus').textContent }; })()`);
  ok('Setup marks a path that does not exist', setupBad.bad === true && setupBad.title === 'File not found' && /File not found: Render script/.test(setupBad.status), setupBad);
  await run(`document.querySelector('#setupDialog .dlg-foot button[type="submit"]').click()`);
  await sleep(150);
  await run(`(function(){ document.querySelector('#clipList .clip .clip-check').click(); var o = document.getElementById('outPath'); o.value = ${JSON.stringify(tmpFile)}; o.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(100);
  await run(`document.getElementById('renderBtn').click()`);
  await sleep(500);
  const prompt = await run(`(function(){ return { open: document.getElementById('confirmDialog').open, title: document.getElementById('confirmTitle').textContent, btnDisabled: document.getElementById('renderBtn').disabled }; })()`);
  ok('existing output file asks before replacing', prompt.open === true && prompt.title === 'Replace the existing video?' && prompt.btnDisabled === true, prompt);
  await run(`document.getElementById('confirmCancel').click()`);
  await sleep(300);
  const kept = await run(`(function(){ return { open: document.getElementById('confirmDialog').open, running: !document.getElementById('cancelBtn').hidden, prog: !document.getElementById('progress').hidden, btnDisabled: document.getElementById('renderBtn').disabled }; })()`);
  ok('"Keep it" cancels without starting a render', kept.open === false && kept.running === false && kept.prog === false && kept.btnDisabled === false, kept);
  await run(`document.getElementById('toolsBtn').click()`);
  await sleep(200);
  await run(`(function(){ var i = document.getElementById('t_renderScript'); i.value = ${JSON.stringify(origScript)}; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  await sleep(600);
  await run(`document.querySelector('#setupDialog .dlg-foot button[type="submit"]').click()`);
  await run(`(function(){ var o = document.getElementById('outPath'); o.value = ${JSON.stringify(origOut)}; o.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
  try { fs.unlinkSync(tmpFile); } catch (e) { /* ignore */ }
  const passed = results.filter(Boolean).length;
  console.log(`UX CHECKS: ${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

if (mode === 'render') {
  const outPath = a1;
  const shotFile = a2;
  const clipId = a3 || '';
  // fresh selection: only the requested highlight (default: the first row)
  const prep = await cdp.evaluate(`(function(){
    document.querySelector('[data-qp="none"]').click();
    var sel = ${JSON.stringify(clipId)};
    var row = sel ? document.querySelector('#clipList .clip[data-id="' + sel + '"]') : document.querySelector('#clipList .clip');
    if (!row) return { error: 'highlight not found: ' + sel };
    sel = row.getAttribute('data-id');
    row.querySelector('.clip-check').click();
    var op = document.getElementById('outPath');
    op.value = ${JSON.stringify(outPath)};
    op.dispatchEvent(new Event('input', { bubbles: true }));
    return {
      id: sel,
      selCount: document.getElementById('selCount').textContent,
      renderBtn: document.getElementById('renderBtn').textContent,
      out: op.value,
      rowText: row.innerText.replace(/\\s+/g, ' ').slice(0, 200)
    };
  })()`);
  console.log('prep:', JSON.stringify(prep));
  if (prep.error) process.exit(1);
  await cdp.evaluate(`document.getElementById('renderBtn').click()`);
  const start = Date.now();
  let last = '';
  let midShot = false;
  while (Date.now() - start < 420000) {
    const s = await cdp.evaluate(`(function(){
      var q = function (id) { return document.getElementById(id); };
      return {
        running: !q('cancelBtn').hidden,
        progressHidden: q('progress').hidden,
        title: q('progTitle').textContent,
        pct: q('progPct').textContent,
        sub: q('progSub').textContent,
        ok: !q('resultOk').hidden,
        err: !q('resultErr').hidden,
        errText: q('resultErr').hidden ? '' : (q('resultErrTitle').textContent + ': ' + q('resultErrText').textContent)
      };
    })()`);
    const line = `${s.title} | ${s.pct} | ${s.sub}`;
    if (line !== last) { console.log(`[${((Date.now() - start) / 1000).toFixed(1)}s]`, line); last = line; }
    if (!midShot && s.running && s.title === 'Recording in CS2' && parseInt(s.pct, 10) >= 35) {
      midShot = true;
      await cdp.shot(shotFile.replace(/\.png$/, '_progress.png'));
    }
    if (s.ok || s.err) {
      console.log('RESULT:', JSON.stringify(s));
      await sleep(400);
      await cdp.shot(shotFile);
      process.exit(s.ok ? 0 : 1);
    }
    await sleep(400);
  }
  console.log('TIMEOUT waiting for render');
  process.exit(2);
}

console.error('unknown mode', mode);
process.exit(1);
