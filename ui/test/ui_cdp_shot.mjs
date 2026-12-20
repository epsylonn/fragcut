// ui_cdp_shot.mjs - capture a PNG screenshot of the running UI's webview via CDP.
// Usage: node ui_cdp_shot.mjs <port> <out.png>
import fs from 'node:fs';
const [port, out] = process.argv.slice(2);
const list = await (await fetch(`http://localhost:${port}/json`)).json();
const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
if (!page) { console.error('no page target'); process.exit(1); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
const res = await new Promise((resolve) => {
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id === 1) resolve(m);
  });
  ws.send(JSON.stringify({ id: 1, method: 'Page.captureScreenshot', params: { format: 'png' } }));
});
if (!res.result || !res.result.data) { console.error(JSON.stringify(res).slice(0, 300)); process.exit(1); }
fs.writeFileSync(out, Buffer.from(res.result.data, 'base64'));
console.log('saved', out, fs.statSync(out).size, 'bytes');
ws.close();
process.exit(0);
