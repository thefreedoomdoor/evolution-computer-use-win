import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const here = fileURLToPath(new URL('.', import.meta.url));
const runDir = join(here, 'run-openurl-shot-' + Date.now());
const dataDir = join(runDir, 'data');
mkdirSync(dataDir, { recursive: true });
process.env.EVOCU_AUDIT_DIR = join(runDir, 'audit');
process.env.EVOLUTION_CU_NO_AUTO_INIT = '1';
const log = (...args) => writeFileSync(join(runDir, 'log.txt'), args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ') + '\n', { flag: 'a' });
let c;
try {
  const m = await import('../lib/index.js');
  c = m.createComputerUse({ dataDir, sessionIdleMs: 900000 });
  const why = await c.setDesktopMode('session');
  if (why || c.desktopMode() !== 'session') throw new Error('session mode failed: ' + (why || c.desktopMode()));
  log('session started');
  const opened = await c.call('desktop', { action: 'open', url: 'https://www.bilibili.com', reason: 'E2E screenshot: open bilibili in child session' });
  log('open', opened.text);
  let listText = '';
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 500));
    const listed = await c.call('desktop', { action: 'open', reason: 'E2E screenshot: list windows' });
    listText = listed.text || '';
    if (listText.includes('哔哩哔哩')) break;
  }
  log('windows', listText);
  const shot = await c.call('desktop', { action: 'shot', app: '哔哩哔哩', reason: 'E2E screenshot: child-session browser' });
  log('shot text', shot.text);
  if (shot.image && shot.image.data) { writeFileSync(join(runDir, 'bilibili-child.png'), Buffer.from(shot.image.data)); log('saved shot', shot.image.data.length); } else { log('NO IMAGE', Object.keys(shot || {})); }
  const descPath = join(dataDir, 'session-control.json');
  if (existsSync(descPath)) {
    const d = JSON.parse(readFileSync(descPath, 'utf8'));
    const call = async (path, body) => {
      const res = await fetch('http://127.0.0.1:' + d.port + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + d.token }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    const on = await call('/session/preview', { visible: true, fps: 60 });
    log('preview on', JSON.stringify({ status: on.status, ok: on.body.ok, visible: on.body.value && on.body.value.visible, enabled: on.body.value && on.body.value.preview && on.body.value.preview.enabled }));
    writeFileSync(join(runDir, 'preview-on.json'), JSON.stringify(on, null, 2));
    await new Promise(r => setTimeout(r, 2000));
    const psScript = 'Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $bmp=New-Object System.Drawing.Bitmap $b.Width,$b.Height; $g=[System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.Location,[System.Drawing.Point]::Empty,$b.Size); $bmp.Save("' + join(runDir, 'main-preview-openurl.png').replace(/'/g, "''") + '",[System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()';
    try { execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command', psScript], { timeout: 20000 }); log('saved main screen'); } catch (e) { log('main screen failed', String(e)); }
    const off = await call('/session/preview', { visible: false });
    log('preview off', JSON.stringify({ status: off.status, visible: off.body.value && off.body.value.visible }));
    const stop = await call('/session/stop', { confirm: true });
    log('stop', JSON.stringify({ status: stop.status, ok: stop.body.ok, message: stop.body.message }));
  } else { log('NO DESCRIPTOR'); }
  await new Promise(r => setTimeout(r, 2000));
  log('DONE mode=' + c.desktopMode());
  await c.release();
} catch (e) {
  log('ERROR', e && e.stack || String(e));
  if (c) { try { await c.release(); } catch {} }
  process.exitCode = 1;
}
