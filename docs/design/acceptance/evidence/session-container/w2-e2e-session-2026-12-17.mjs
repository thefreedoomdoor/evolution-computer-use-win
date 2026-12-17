import { mkdirSync, writeFileSync, cpSync } from 'node:fs';
const out = "D:/evolution-computer-use/artifacts/w2-e2e-2026-12-17";
for (const d of ['data6','audit6','temp6']) mkdirSync(out + '/' + d, { recursive: true });
process.env.EVOCU_AUDIT_DIR = out + '/audit6';
process.env.EVOCU_ACTIVITY_FILE = out + '/activity6.json';
process.env.EVOCU_POLICIES_FILE = out + '/policies6.json';
process.env.EVOCU_APPEARANCE_FILE = out + '/appearance6.json';
process.env.TEMP = out + '/temp6'; process.env.TMP = out + '/temp6';
const { createComputerUse } = await import('file:///D:/evolution-computer-use/src/computer.ts');
const log = { steps: [] };
const c = createComputerUse({ dataDir: out + '/data6' });
const t0 = Date.now();
try { log.setResult = await c.setDesktopMode('session'); log.mode = c.desktopMode(); } catch (e) { log.setError = String(e && e.message || e); log.mode = c.desktopMode(); }
log.setElapsed = Date.now() - t0;
try { log.open = await c.call('desktop', { action: 'open' }); } catch (e) { log.openErr = String(e && e.message || e); }
try { const r = await c.call('desktop', { action: 'shot' }); log.shotOk = true; log.shotKeys = typeof r; } catch (e) { log.shotErr = String(e && e.message || e); }
try { const r = await c.call('desktop', { action: 'uia', op: 'list', max: 5 }); log.uia = JSON.stringify(r).slice(0, 400); } catch (e) { log.uiaErr = String(e && e.message || e); }
try { log.off = await c.setDesktopMode('off'); log.modeAfterOff = c.desktopMode(); } catch (e) { log.offErr = String(e && e.message || e); }
writeFileSync(out + '/12-e2e-session.json', JSON.stringify(log, null, 2));
process.exit(0);