import { writeFileSync } from 'node:fs';
const url = process.argv[2]; const outDir = process.argv[3];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const list = await (await fetch('http://127.0.0.1:9333/json/list')).json();
const target = list.find((t) => t.type === 'page');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0; const pending = new Map(); const events = []; const requests = [];
ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result); } else if (msg.method) { events.push(msg.method); if (msg.method === 'Network.requestWillBeSent') requests.push({ url: msg.params.request.url, method: msg.params.request.method, postData: msg.params.request.postData }); } };
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
const evalv = async (expression, awaitPromise = true) => { const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true }); if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails)); return r.result.value; };
const shot = async (name) => { const s = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(outDir + '/' + name, Buffer.from(s.data, 'base64')); };
const previewReqs = () => requests.filter(r => r.url.includes('/session/preview') || r.url.includes('/session/stop') || r.url.includes('/session/status')).map(r => ({ method: r.method, url: r.url.split('/api/').pop(), postData: r.postData }));
await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
await send('Page.navigate', { url });
for (let i = 0; i < 150; i++) { if (events.includes('Page.loadEventFired')) break; await sleep(100); }
await sleep(3500);
await evalv(`(async () => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === '插件'); if (!b) throw new Error('插件 nav not found'); b.click(); await new Promise(r => setTimeout(r, 1800)); return true; })()`);
await evalv(`(async () => { const all = [...document.querySelectorAll('*')]; const leaf = all.filter(e => e.children.length === 0 && e.textContent.trim() === 'evolution-computer-use-win').pop(); if (!leaf) throw new Error('plugin item not found'); let n = leaf; for (let i = 0; i < 6 && n; i++) { if (n.tagName === 'BUTTON') break; n = n.parentElement; } if (!n) throw new Error('plugin button not found'); n.click(); await new Promise(r => setTimeout(r, 1800)); return true; })()`);
let ready = false;
for (let i = 0; i < 60; i++) { ready = await evalv(`Boolean([...document.querySelectorAll('button')].find((x) => x.innerText.trim() === '打开预览'))`); if (ready) break; await sleep(250); }
if (!ready) { await shot('yes-no-panel.png'); throw new Error('打开预览 button not found'); }
await evalv(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === '打开预览'); b.scrollIntoView({ block: 'center' }); b.click(); return true; })()`);
let dialog = null;
for (let i = 0; i < 20; i++) { dialog = await evalv(`(() => { const d = document.querySelector('[role=alertdialog]'); if (!d) return null; return { text: d.innerText, buttons: [...d.querySelectorAll('button')].map(b => b.innerText.trim()) }; })()`); if (dialog) break; await sleep(150); }
if (!dialog) throw new Error('dialog did not open');
await evalv(`(() => { const d = document.querySelector('[role=alertdialog]'); const b = [...d.querySelectorAll('button')].find(x => x.innerText.trim() === '是'); if (!b) throw new Error('是 button not found'); b.click(); return true; })()`);
const t0 = Date.now(); let state = null;
for (let i = 0; i < 600; i++) { state = await evalv(`(() => { const btns = [...document.querySelectorAll('button')].map(b => b.innerText.trim()); const text = document.body.innerText; const lines = text.split(String.fromCharCode(10)); return { close: btns.includes('关闭预览'), open: btns.includes('打开预览'), notice: lines.find(l => l.includes('已打开子会话预览')) || null, error: lines.find(l => l.includes('失败') || l.includes('错误')) || null }; })()`); if (state.close || state.notice || (state.error && state.error.includes('当前没有运行中的子会话'))) break; await sleep(250); }
const openElapsed = Date.now() - t0;
await shot('yes-preview-open.png');
const statusAfterOpen = await evalv(`fetch('/api/dsh-evolution-desktop-mode/session/status').then(r => r.json())`);
const openReqs = previewReqs();
let closeResult = null; let closeElapsed = null;
if (state.close) { const t1 = Date.now(); await evalv(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === '关闭预览'); b.scrollIntoView({ block: 'center' }); b.click(); return true; })()`); for (let i = 0; i < 240; i++) { closeResult = await evalv(`(() => { const btns = [...document.querySelectorAll('button')].map(b => b.innerText.trim()); const text = document.body.innerText; const lines = text.split(String.fromCharCode(10)); return { close: btns.includes('关闭预览'), open: btns.includes('打开预览'), notice: lines.find(l => l.includes('已关闭子会话预览')) || null }; })()`); if (closeResult.open && !closeResult.close) break; await sleep(250); } closeElapsed = Date.now() - t1; await sleep(1000); await shot('yes-preview-closed.png'); }
const statusAfterClose = await evalv(`fetch('/api/dsh-evolution-desktop-mode/session/status').then(r => r.json())`);
const finalReqs = previewReqs();
console.log(JSON.stringify({ dialog, openElapsed, state, statusAfterOpen, closeElapsed, closeResult, statusAfterClose, openReqs, finalReqs }, null, 2));
ws.close();