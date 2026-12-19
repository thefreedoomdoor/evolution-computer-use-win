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
await send('Page.enable'); await send('Runtime.enable'); await send('Network.enable');
await send('Page.navigate', { url });
for (let i = 0; i < 150; i++) { if (events.includes('Page.loadEventFired')) break; await sleep(100); }
await sleep(3500);
await evalv(`(async () => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === '插件'); if (!b) throw new Error('插件 nav not found'); b.click(); await new Promise(r => setTimeout(r, 1800)); return true; })()`);
await evalv(`(async () => { const all = [...document.querySelectorAll('*')]; const leaf = all.filter(e => e.children.length === 0 && e.textContent.trim() === 'evolution-computer-use-win').pop(); if (!leaf) throw new Error('plugin item not found'); let n = leaf; for (let i = 0; i < 6 && n; i++) { if (n.tagName === 'BUTTON') break; n = n.parentElement; } if (!n) throw new Error('plugin button not found'); n.click(); await new Promise(r => setTimeout(r, 1800)); return true; })()`);
let ready = false;
for (let i = 0; i < 60; i++) { ready = await evalv(`Boolean([...document.querySelectorAll('button')].find((x) => x.innerText.trim() === '打开预览'))`); if (ready) break; await sleep(250); }
if (!ready) { await shot('no-panel.png'); throw new Error('打开预览 button not found'); }
const before = await evalv(`({ buttons: [...document.querySelectorAll('button')].map(b => b.innerText.trim()).filter(Boolean), dialog: Boolean(document.querySelector('[role=alertdialog]')) })`);
await evalv(`(() => { const b = [...document.querySelectorAll('button')].find((x) => x.innerText.trim() === '打开预览'); b.scrollIntoView({ block: 'center' }); b.click(); return true; })()`);
let dialog = null;
for (let i = 0; i < 20; i++) { dialog = await evalv(`(() => { const d = document.querySelector('[role=alertdialog]'); if (!d) return null; return { text: d.innerText, buttons: [...d.querySelectorAll('button')].map(b => b.innerText.trim()) }; })()`); if (dialog) break; await sleep(150); }
await shot('dialog-open.png');
const reqBefore = requests.filter(r => r.url.includes('/session/preview')).length;
if (!dialog) throw new Error('dialog did not open');
await evalv(`(() => { const d = document.querySelector('[role=alertdialog]'); const b = [...d.querySelectorAll('button')].find(x => x.innerText.trim() === '否'); if (!b) throw new Error('否 button not found'); b.click(); return true; })()`);
await sleep(500);
const afterNo = await evalv(`({ dialog: Boolean(document.querySelector('[role=alertdialog]')), button: [...document.querySelectorAll('button')].map(b => b.innerText.trim()).find(t => t === '打开预览' || t === '关闭预览') || null })`);
const reqAfter = requests.filter(r => r.url.includes('/session/preview'));
await shot('dialog-after-no.png');
console.log(JSON.stringify({ before, dialog, reqBefore, afterNo, previewRequests: reqAfter, requests: requests.filter(r => r.url.includes('/session/')).map(r => ({ method: r.method, url: r.url, postData: r.postData })) }, null, 2));
ws.close();