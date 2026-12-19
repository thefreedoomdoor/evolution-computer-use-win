import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const here = fileURLToPath(new URL('.', import.meta.url));
const runDir = join(here, 'run-openurl-' + Date.now());
const dataDir = join(runDir, 'data');
const auditDir = join(runDir, 'audit');
mkdirSync(dataDir, { recursive: true }); mkdirSync(auditDir, { recursive: true });
process.env.EVOCU_AUDIT_DIR = auditDir;
process.env.EVOLUTION_CU_NO_AUTO_INIT = '1';
const log = (...args) => writeFileSync(join(runDir, 'log.txt'), args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ') + '\n', { flag: 'a' });
const ps = (command) => { try { return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: 20000 }); } catch (e) { return 'ERR ' + e.message; } };
const procs = () => ps("Get-CimInstance Win32_Process -Filter \"Name='msedge.exe' OR Name='chrome.exe' OR Name='firefox.exe'\" | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; sid=$_.SessionId; cmd=$_.CommandLine } } | ConvertTo-Json -Compress");
let c;
const result = { runDir, steps: [] };
try {
  const m = await import('../lib/index.js');
  c = m.createComputerUse({ dataDir, sessionIdleMs: 900000 });
  const t0 = Date.now();
  const why = await c.setDesktopMode('session');
  log('setDesktopMode', why, 'elapsedMs', Date.now()-t0, 'mode', c.desktopMode());
  result.setMode = { why: why ?? null, elapsedMs: Date.now()-t0, mode: c.desktopMode() };
  if (why || c.desktopMode() !== 'session') throw new Error('session mode failed: ' + (why || c.desktopMode()));
  const opened = await c.call('desktop', { action: 'open', url: 'https://www.bilibili.com', reason: 'E2E: open bilibili in child-session isolated default browser' });
  log('open url result', JSON.stringify(opened));
  result.openUrl = opened;
  const beforeWindows = await c.call('desktop', { action: 'open' });
  log('windows before', JSON.stringify(beforeWindows));
  const snapshots = [];
  let found = false;
  for (let i = 0; i < 24; i++) {
    await new Promise(r => setTimeout(r, 500));
    const snapshot = procs();
    snapshots.push({ t: Date.now()-t0, procs: snapshot });
    if (snapshot && snapshot.includes('session-browser')) { found = true; break; }
  }
  const windowsAfter = await c.call('desktop', { action: 'open' });
  log('windows after', JSON.stringify(windowsAfter));
  result.windows = { before: beforeWindows, after: windowsAfter };
  const snap2 = procs();
  const lines = String(snap2 || '').split(/\r?\n/);
  const isolated = lines.filter(l => l.includes('session-browser'));
  log('isolated process lines', JSON.stringify(isolated));
  result.isolatedProcesses = isolated;
  if (!found) { log('no session-browser process observed'); }
  await new Promise(r => setTimeout(r, 2500));
  const shot = await c.call('desktop', { action: 'shot', reason: 'E2E: child-session browser screenshot' });
  result.shotText = shot.text;
  if (shot.image && shot.image.data) { writeFileSync(join(runDir, 'openurl-child.png'), Buffer.from(shot.image.data)); log('wrote screenshot', shot.image.data.length); }
  else { log('shot result keys', Object.keys(shot || {}), JSON.stringify(shot).slice(0, 500)); }
  const windowsFinal = await c.call('desktop', { action: 'open', app: 'Edge' }).catch(e => ({ error: String(e) }));
  log('edge windows', JSON.stringify(windowsFinal));
  result.edgeWindows = windowsFinal;
  const stop = await c.call('desktop_mode', { mode: 'off' }).catch(e => ({ error: String(e) }));
  log('set off', JSON.stringify(stop));
  await new Promise(r => setTimeout(r, 2000));
  result.finalMode = c.desktopMode();
  writeFileSync(join(runDir, 'result.json'), JSON.stringify(result, null, 2));
  writeFileSync(join(runDir, 'process-snapshots.json'), JSON.stringify(snapshots, null, 2));
  log('DONE', result.finalMode);
  await c.release();
} catch (e) {
  result.error = e && e.stack || String(e);
  try { writeFileSync(join(runDir, 'result.json'), JSON.stringify(result, null, 2)); } catch {}
  log('ERROR', result.error);
  if (c) { try { await c.release(); } catch {} }
  process.exitCode = 1;
}
