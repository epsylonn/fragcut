// ui_cdp_fragcut.mjs - drive the FragCut UI through the WebView2 CDP endpoint.
// Usage:
//   node ui_cdp_fragcut.mjs <port> analyze <demo.dem> <shot.png>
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
