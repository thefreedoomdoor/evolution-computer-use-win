// tests/wave3Integration.test.ts
// W3-Integrator: cross-process session control bridge (DSH settings page -> child session),
// trace distill / trace visual CLI wiring, and recordVisualDiff's persisted manifest contract.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { execFile, spawnSync, type ChildProcess } from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { promisify } from 'node:util';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { createComputerUse } from '../src/index.ts';
import { recordVisualDiff } from '../src/audit.ts';
import {
  SESSION_CONTROL_FILE,
  SESSION_CONTROL_VERSION,
  SESSION_PREVIEW_CONTROL_FILE,
  resolvePreviewSessionControl,
  resolveSessionControl,
  startSessionControlServer,
} from '../src/desktop/sessionControl.ts';
import {
  buildFrameBufferBridgeArgs,
  createFrameBufferBridgeBackend,
  createSessionPreviewController,
  resolveCurrentUserSid,
  resolveSystemWhoamiPath,
  serializePngCommand,
  type SessionPreviewBackend,
  type SessionPreviewMapRequest,
  type SessionPreviewMapping,
} from '../src/desktop/sessionPreview.ts';
import { encodeTrace, type AuditRecord } from '../src/trace/codec.ts';
import { reconstructVisualFrame } from '../src/trace/visualDiff.ts';
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function tempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function post(port: number, path: string, token: string | undefined, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

type Reply = { status: number; json?: any };
function callRoute(handler: (req: any, res: any) => void, opts: { method: string; body?: unknown; headers?: Record<string, string> }): Promise<Reply> {
  return new Promise((resolve) => {
    const req = new EventEmitter() as any;
    req.method = opts.method;
    req.url = '/';
    req.headers = opts.headers ?? {};
    const res: any = {
      statusCode: 0, headersSent: false, headers: {} as Record<string, string>,
      setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; },
      end(text?: string) { this.headersSent = true; resolve({ status: this.statusCode, json: text ? JSON.parse(text) : undefined }); },
    };
    setImmediate(() => {
      if (opts.body !== undefined) req.emit('data', Buffer.from(JSON.stringify(opts.body)));
      req.emit('end');
    });
    handler(req, res);
  });
}

test('sessionControl: loopback bridge authenticates preview/stop and removes its descriptor on close', async (t) => {
  const dataDir = tempDir(t, 'evocu-session-control-');
  const seen: boolean[] = [];
  let stops = 0;
  const server = await startSessionControlServer({
    dataDir,
    control: {
      preview: async (visible: boolean) => { seen.push(visible); return { visible }; },
      stop: async () => { stops += 1; return { ok: true, status: 'stopped', message: '已停止子会话。' }; },
    },
  });
  t.after(async () => { await server.close(); });
  const file = join(dataDir, SESSION_CONTROL_FILE);
  const descriptor = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(descriptor.version, SESSION_CONTROL_VERSION);
  assert.equal(descriptor.pid, process.pid);
  assert.equal(descriptor.port, server.port);
  assert.match(descriptor.token, /^[0-9a-f]{64}$/);
  const control = await resolveSessionControl({ dataDir });
  assert.ok(control);
  assert.deepEqual(await control.preview(true), { visible: true });
  assert.deepEqual(await control.preview(false), { visible: false });
  assert.deepEqual(await control.stop(), { ok: true, status: 'stopped', message: '已停止子会话。' });
  assert.deepEqual(seen, [true, false]);
  assert.equal(stops, 1);
  const missing = await post(server.port, '/session/preview', undefined, { visible: true });
  assert.equal(missing.status, 401);
  assert.deepEqual(missing.json, { ok: false, status: 'unauthorized', message: '未授权的请求：缺少或错误的令牌。' });
  const wrong = await post(server.port, '/session/preview', 'a'.repeat(64), { visible: true });
  assert.equal(wrong.status, 401);
  const noConfirm = await post(server.port, '/session/stop', descriptor.token, {});
  assert.equal(noConfirm.status, 400);
  assert.deepEqual(noConfirm.json, { ok: false, status: 'refused', message: '停止子会话需要明确确认：请带 confirm: true。' });
  assert.equal(stops, 1);
  const badVisible = await post(server.port, '/session/preview', descriptor.token, { visible: 'yes' });
  assert.equal(badVisible.status, 400);
  assert.deepEqual(badVisible.json, { ok: false, message: 'visible 必须是布尔值' });
  await server.close();
  assert.equal(existsSync(file), false);
  assert.equal(await resolveSessionControl({ dataDir }), undefined);
});

test('preview session control: persistent bridge uses its own descriptor and routes fall back to it when no session is active', async (t) => {
  const dataDir = tempDir(t, 'evocu-preview-control-');
  const seen: Array<{ visible: boolean; fps: number | undefined }> = [];
  const server = await startSessionControlServer({
    dataDir,
    fileName: SESSION_PREVIEW_CONTROL_FILE,
    control: {
      preview: async (visible: boolean, fps?: number) => { seen.push({ visible, fps }); return { visible, running: visible }; },
      stop: async () => ({ ok: true, status: 'stopped', message: '已停止子会话。' }),
    },
  });
  t.after(async () => { await server.close(); });
  assert.equal(existsSync(join(dataDir, SESSION_CONTROL_FILE)), false, '常驻预览控制桥不写活动会话描述符');
  assert.equal(existsSync(join(dataDir, SESSION_PREVIEW_CONTROL_FILE)), true);
  assert.equal(await resolveSessionControl({ dataDir }), undefined, '没有活动子会话时不能当成运行中的会话');
  const control = await resolvePreviewSessionControl({ dataDir });
  assert.ok(control);
  assert.deepEqual(await control.preview(true, 60), { visible: true, running: true });
  assert.deepEqual(seen, [{ visible: true, fps: 60 }]);

  const api = createSettingsApi({ dataDir });
  const previewHandler = api.routes.find((route: any) => route.path === '/session/preview').handler;
  const stopHandler = api.routes.find((route: any) => route.path === '/session/stop').handler;
  const opened = await callRoute(previewHandler, { method: 'POST', body: { visible: true, fps: 60 } });
  assert.equal(opened.status, 200);
  assert.deepEqual(opened.json, { ok: true, value: { visible: true, running: true } });
  const stopped = await callRoute(stopHandler, { method: 'POST', body: { confirm: true } });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.json.ok, true);
  assert.equal(stopped.json.message, '已停止子会话。');

  await server.close();
  assert.equal(existsSync(join(dataDir, SESSION_PREVIEW_CONTROL_FILE)), false);
  assert.equal(await resolvePreviewSessionControl({ dataDir }), undefined);
});

test('sessionControl: malformed or dead descriptors resolve to undefined, stale close keeps the newer descriptor', async (t) => {
  const dataDir = tempDir(t, 'evocu-session-control-stale-');
  assert.equal(await resolveSessionControl({ dataDir }), undefined);
  writeFileSync(join(dataDir, SESSION_CONTROL_FILE), JSON.stringify({ version: 1, pid: 99999999, port: 1, token: 'x' }));
  assert.equal(await resolveSessionControl({ dataDir }), undefined);
  writeFileSync(join(dataDir, SESSION_CONTROL_FILE), '{not json');
  assert.equal(await resolveSessionControl({ dataDir }), undefined);
  const first = await startSessionControlServer({ dataDir, control: { preview: async () => ({}), stop: async () => ({}) } });
  const second = await startSessionControlServer({ dataDir, control: { preview: async () => ({}), stop: async () => ({}) } });
  t.after(async () => { await first.close(); await second.close(); });
  const secondDescriptor = readFileSync(join(dataDir, SESSION_CONTROL_FILE), 'utf8');
  await first.close();
  assert.equal(readFileSync(join(dataDir, SESSION_CONTROL_FILE), 'utf8'), secondDescriptor);
  await second.close();
  assert.equal(existsSync(join(dataDir, SESSION_CONTROL_FILE)), false);
});

test('routes: /session/preview and /session/stop resolve the control bridge from the data dir end to end', async (t) => {
  const dataDir = tempDir(t, 'evocu-session-route-bridge-');
  const seen: boolean[] = [];
  let stops = 0;
  const server = await startSessionControlServer({
    dataDir,
    control: {
      preview: async (visible: boolean) => { seen.push(visible); return { visible }; },
      stop: async () => { stops += 1; return { ok: true, status: 'stopped', message: '已停止子会话。' }; },
    },
  });
  t.after(async () => { await server.close(); });
  const api = createSettingsApi({ dataDir, sessionControlResolver: async (arg: { dataDir: string }) => resolveSessionControl(arg) });
  const preview = api.routes.find((route: any) => route.path === '/session/preview').handler;
  const stop = api.routes.find((route: any) => route.path === '/session/stop').handler;
  const shown = await callRoute(preview, { method: 'POST', body: { visible: true } });
  assert.equal(shown.status, 200);
  assert.deepEqual(shown.json, { ok: true, value: { visible: true } });
  assert.deepEqual(seen, [true]);
  const refused = await callRoute(stop, { method: 'POST', body: {} });
  assert.equal(refused.status, 400);
  assert.equal(refused.json.message, '停止子会话需要明确确认：请带 confirm: true。');
  assert.equal(stops, 0);
  const stopped = await callRoute(stop, { method: 'POST', body: { confirm: true } });
  assert.equal(stopped.status, 200);
  assert.deepEqual(stopped.json, { ok: true, status: 'stopped', message: '已停止子会话。', value: { ok: true, status: 'stopped', message: '已停止子会话。' } });
  assert.equal(stops, 1);
  const cross = await callRoute(preview, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: { visible: true } });
  assert.equal(cross.status, 403);
});

const BASE: AuditRecord = {
  at: '2026-12-16T20:00:00.000+08:00', session: 'sess-1', turn: 1, tool: 'desktop', action: 'click', app: '',
  exe: 'notepad.exe', title: '记事本', x: null, y: null, x2: null, y2: null, double: false, right: false,
  key: '', modifiers: [], text: '', direction: '', seconds: 0, ok: true, result: 'ok', reason: '', shot: '',
};

function runCli(args: string[], auditRoot: string) {
  return spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', CLI, ...args], {
    encoding: 'utf8', timeout: 30000, env: { ...process.env, EVOCU_AUDIT_DIR: auditRoot, EVOLUTION_CU_NO_AUTO_INIT: '1' },
  });
}

test('trace distill CLI: reads a trace file and prints a procedure draft usable by procedure_run', async (t) => {
  const root = tempDir(t, 'evocu-trace-distill-');
  const records: AuditRecord[] = [
    { ...BASE, action: 'open', app: '记事本' },
    { ...BASE, action: 'click', x: 120, y: 80 },
    { ...BASE, action: 'type', x: 120, y: 80, text: '你好' },
  ];
  writeFileSync(join(root, 'trace-2026-12-16.0.trc'), encodeTrace(records, { redact: null }), 'utf8');
  const run = runCli(['trace', 'distill', '--date', '2026-12-16', '--where', 'session', '--name', '测试草稿', '--session', 'sess-1'], root);
  assert.equal(run.status, 0, run.stderr);
  const draft = JSON.parse(run.stdout);
  assert.equal(draft.name, '测试草稿');
  assert.equal(draft.where, 'session');
  assert.equal(draft.steps.length, 3);
  assert.deepEqual(draft.steps[0], { open: '记事本' });
  assert.equal(draft.steps[1].click.x, 120);
  assert.equal(draft.steps[1].click.y, 80);
  assert.equal(draft.steps[2].type.text, '你好');
});

test('trace distill CLI: empty trace dir and a failed trace fail loudly, not as a fake draft', async (t) => {
  const root = tempDir(t, 'evocu-trace-distill-empty-');
  const empty = runCli(['trace', 'distill'], root);
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /没有可蒸馏的轨迹：/);
  writeFileSync(join(root, 'trace-2026-12-16.0.trc'), encodeTrace([{ ...BASE, ok: false }], { redact: null }), 'utf8');
  const failed = runCli(['trace', 'distill', '--date', '2026-12-16'], root);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /轨迹里有失败的动作/);
});

function frameBytes(width: number, height: number, seed: number): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 13 + seed * 7) % 256;
  return data;
}

test('trace visual CLI: builds a manifest, persists CAS blobs, reconstructs a requested step', async (t) => {
  const root = tempDir(t, 'evocu-trace-visual-');
  const framesDir = mkdtempSync(join(root, 'frames-'));
  t.after(() => rmSync(framesDir, { recursive: true, force: true }));
  const first = frameBytes(2, 2, 0); const second = Buffer.from(first); second[0] = (second[0] + 9) % 256; const third = frameBytes(2, 2, 3);
  writeFileSync(join(framesDir, '000.rgba'), first);
  writeFileSync(join(framesDir, '001.rgba'), second);
  writeFileSync(join(framesDir, '002.rgba'), third);
  const out = join(root, 'step-1.rgba');
  const run = runCli(['trace', 'visual', '--frames', framesDir, '--width', '2', '--height', '2', '--interval', '2', '--step', '1', '--out', out, '--persist'], root);
  assert.equal(run.status, 0, run.stderr);
  const manifest = JSON.parse(run.stdout);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.width, 2);
  assert.equal(manifest.height, 2);
  assert.equal(manifest.entries.length, 3);
  assert.equal(manifest.entries[0].kind, 'keyframe');
  assert.equal(manifest.entries[1].kind, 'patch');
  assert.equal(manifest.entries[2].kind, 'keyframe');
  assert.ok(!JSON.stringify(manifest).includes('"data"'));
  assert.ok(manifest.entries[0].shotRef.startsWith('shots/blobs/'));
  const blobs = readdirSync(join(root, 'shots', 'blobs'));
  assert.ok(blobs.length >= 2);
  assert.deepEqual(readFileSync(out), second);
});

test('trace visual CLI: wrong frame size fails with the exact byte-count message', async (t) => {
  const root = tempDir(t, 'evocu-trace-visual-bad-');
  const framesDir = mkdtempSync(join(root, 'frames-'));
  t.after(() => rmSync(framesDir, { recursive: true, force: true }));
  writeFileSync(join(framesDir, '000.rgba'), Buffer.alloc(4));
  const run = runCli(['trace', 'visual', '--frames', framesDir, '--width', '2', '--height', '2'], root);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /帧 000\.rgba 的字节数不对：应是 16，实际 4/);
});

test('recordVisualDiff: builds and verifies a timeline, returns the pixel-free manifest, and persists when asked', async (t) => {
  const root = tempDir(t, 'evocu-record-visual-');
  const frames = [frameBytes(2, 2, 0), frameBytes(2, 2, 1)].map(data => ({ width: 2, height: 2, data: new Uint8Array(data) }));
  const record = recordVisualDiff(root, frames, { persist: true, keyframeInterval: 5 });
  assert.equal(record.timeline.entries.length, 2);
  assert.equal(record.manifest.entries.length, 2);
  assert.equal(record.stored.length, 2);
  assert.equal(record.stored[0].kind, 'keyframe');
  assert.equal(record.stored[1].kind, 'patch');
  assert.ok(existsSync(join(root, record.stored[0].shotRef)));
  assert.deepEqual(reconstructVisualFrame(record.timeline, 1).data, frames[1].data);
  const noPersist = recordVisualDiff(root, frames);
  assert.deepEqual(noPersist.stored, []);
});

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head, data])), 0);
  return Buffer.concat([len, head, data, crc]);
}

function tinyPng(width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const p = row + 1 + x * 4;
      raw[p] = 12; raw[p + 1] = 140; raw[p + 2] = 220; raw[p + 3] = 255;
    }
  }
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

test('sessionPreview lifecycle in computer.ts is 0Hz zero-allocation until enabled, streams shots, and unmaps on hide/disconnect/off', async (t) => {
  const dataDir = tempDir(t, 'evocu-preview-lifecycle-');
  const beforeAudit = process.env.EVOCU_AUDIT_DIR;
  process.env.EVOCU_AUDIT_DIR = join(dataDir, 'audit');
  t.after(() => {
    if (beforeAudit === undefined) delete process.env.EVOCU_AUDIT_DIR;
    else process.env.EVOCU_AUDIT_DIR = beforeAudit;
  });

  const maps: SessionPreviewMapRequest[] = [];
  const unmaps: SessionPreviewMapping[] = [];
  const writtenPngs: { size: number; ts?: number }[] = [];
  const fpsUpdates: number[] = [];
  let hostPreviewCalls: boolean[] = [];
  const hostEvents: { emit: ((ev: { type: string }) => void) | null } = { emit: null };

  const backend: SessionPreviewBackend = {
    map(request) {
      maps.push(request);
      return { buffer: new ArrayBuffer(0), byteLength: request.totalSize };
    },
    unmap(mapping) {
      unmaps.push(mapping);
    },
    writePng(_mapping, png, timestampUs) {
      writtenPngs.push({ size: png.byteLength, ts: timestampUs });
      return true;
    },
    updateFps(_mapping, fps) {
      fpsUpdates.push(fps);
    },
  };

  const host = {
    connect: async () => ({ childSessionId: 91, credentialLevel: 'current-token', termServiceProcessId: 12, reused: false }),
    disconnect: async () => {},
    dispose: () => {},
    preview: async (visible: boolean) => { hostPreviewCalls.push(visible); return { visible }; },
    status: () => ({}),
    getSnapshot: () => ({}),
    onEvent: (fn: (ev: { type: string }) => void) => { hostEvents.emit = fn; return () => { hostEvents.emit = null; }; },
  };
  let lineHandler: ((line: string) => void) | null = null;
  const shotBytes = tinyPng(4, 4);
  const link = {
    write(text: string) {
      const req = JSON.parse(text.trim()) as { id: number; op: string; args?: Record<string, unknown> };
      queueMicrotask(() => {
        if (req.op === 'windows') {
          lineHandler?.(JSON.stringify({ id: req.id, data: { windows: [{ hwnd: 7, owner: 0, pid: 7, exe: 'app.exe', title: 'App', minimized: false, width: 400, height: 300 }], foreground: 7 } }));
        } else if (req.op === 'shot' || req.op === 'screen') {
          writeFileSync(String(req.args?.file), shotBytes);
          lineHandler?.(JSON.stringify({ id: req.id, data: { width: 4, height: 4, clientWidth: 4, clientHeight: 4, left: 0, top: 0 } }));
        } else {
          lineHandler?.(JSON.stringify({ id: req.id, data: {} }));
        }
      });
    },
    end() {},
    onClose() {},
    onLine: (fn: (line: string) => void) => { lineHandler = fn; return () => { lineHandler = null; }; },
  };
  const computer = createComputerUse({
    dataDir,
    platform: 'win32',
    inbox: false,
    browser: { run: async () => '', scratch: async () => '', show: async () => {}, status: () => ({ state: 'stopped' as const, binary: 'msedge.exe' }), stop() {} } as never,
    sessionHost: host as never,
    sessionDeliver: async () => ({ ok: true, tier: 'direct', elevated: false, pid: 1, errorCode: 0, message: '', attempts: [], hello: true, pipeName: 'p', helloKey: 'k', stageDir: '', link } as never),
    sessionPreviewBackend: backend,
    sessionUserSid: 'S-1-5-21-1000-2000-3000-1001',
  } as never);
  t.after(() => { computer.stop(); });

  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  // 0 Hz before preview enable: no shared memory mapped, screen/shot writes nothing to bridge.
  assert.equal(maps.length, 0);
  await computer.call('desktop', { action: 'screen' });
  assert.equal(writtenPngs.length, 0);

  const control = await resolveSessionControl({ dataDir });
  assert.ok(control);

  // Invalid FPS rejected loudly before touching host.preview or mapping memory.
  const desc = JSON.parse(readFileSync(join(dataDir, SESSION_CONTROL_FILE), 'utf8')) as { port: number; token: string };
  const badFps = await post(desc.port, '/session/preview', desc.token, { visible: true, fps: 45 });
  assert.equal(badFps.status, 400);
  assert.deepEqual(badFps.json, { ok: false, message: '预览帧率非法：只允许 0、30、60、120。' });
  assert.equal(maps.length, 0);

  // Enable preview @ 30 fps -> allocates 1280x800 shared memory budget and routes subsequent shot.
  const on = await control.preview(true, 30) as any;
  assert.equal(on.visible, true);
  assert.equal(on.preview.enabled, true);
  assert.equal(on.preview.fps, 30);
  assert.equal(on.preview.allocatedBytes, 4096 + 3 * 1280 * 800 * 4);
  assert.equal(maps.length, 1);
  assert.equal(maps[0]!.userSid, 'S-1-5-21-1000-2000-3000-1001');

  await computer.call('desktop', { action: 'screen' });
  assert.equal(writtenPngs.length, 1);
  assert.equal(writtenPngs[0]!.size, shotBytes.length);

  // Change FPS while active -> updates bridge FPS without reallocating.
  const tuned = await control.preview(true, 120) as any;
  assert.equal(tuned.preview.fps, 120);
  assert.deepEqual(fpsUpdates, [120]);
  assert.equal(maps.length, 1);

  // Setting FPS to 0 disables preview and immediately unmaps shared memory.
  const zero = await control.preview(true, 0) as any;
  assert.equal(zero.visible, false);
  assert.equal(zero.preview.enabled, false);
  assert.equal(zero.preview.allocatedBytes, 0);
  assert.equal(unmaps.length, 1);

  // Re-enable then simulate host disconnect -> auto-unmaps shared memory.
  const reenabled = await control.preview(true, 60) as any;
  assert.equal(reenabled.preview.generation, 2);
  hostEvents.emit?.({ type: 'disconnect' });
  assert.equal(unmaps.length, 2);

  // Enable a 3rd time and shut down session -> stopSession closes controller and unmaps cleanly.
  await control.preview(true, 60);
  assert.equal(maps.length, 3);
  await computer.call('desktop_mode', { mode: 'off' });
  assert.equal(unmaps.length, 3);
  assert.equal(hostPreviewCalls.includes(true) && hostPreviewCalls.includes(false), true);
});

test('sessionPreview lifecycle rolls back host.preview(false) and unmaps if bridge ready rejects', async (t) => {
  const dataDir = tempDir(t, 'evocu-preview-rollback-');
  const beforeAudit = process.env.EVOCU_AUDIT_DIR;
  process.env.EVOCU_AUDIT_DIR = join(dataDir, 'audit');
  t.after(() => {
    if (beforeAudit === undefined) delete process.env.EVOCU_AUDIT_DIR;
    else process.env.EVOCU_AUDIT_DIR = beforeAudit;
  });
  let unmaps = 0;
  const hostPreviewCalls: boolean[] = [];
  const backend: SessionPreviewBackend = {
    map(request) {
      return {
        buffer: new ArrayBuffer(0),
        byteLength: request.totalSize,
        ready: Promise.reject(new Error('bridge failed to bind')),
      };
    },
    unmap() { unmaps += 1; },
  };
  const host = {
    connect: async () => ({ childSessionId: 92, credentialLevel: 'current-token', termServiceProcessId: 13, reused: false }),
    disconnect: async () => {},
    dispose: () => {},
    preview: async (visible: boolean) => { hostPreviewCalls.push(visible); return { visible }; },
    status: () => ({}),
    getSnapshot: () => ({}),
    onEvent: () => () => {},
  };
  const link = { write() {}, end() {}, onClose() {}, onLine: () => () => {} };
  const computer = createComputerUse({
    dataDir,
    platform: 'win32',
    inbox: false,
    browser: { run: async () => '', scratch: async () => '', show: async () => {}, status: () => ({ state: 'stopped' as const, binary: 'msedge.exe' }), stop() {} } as never,
    sessionHost: host as never,
    sessionDeliver: async () => ({ ok: true, tier: 'direct', elevated: false, pid: 1, errorCode: 0, message: '', attempts: [], hello: true, pipeName: 'p', helloKey: 'k', stageDir: '', link } as never),
    sessionPreviewBackend: backend,
    sessionUserSid: 'S-1-5-21-1000-2000-3000-1001',
  } as never);
  t.after(() => { computer.stop(); });
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  const control = await resolveSessionControl({ dataDir });
  assert.ok(control);
  await assert.rejects(() => control.preview(true, 60), /bridge failed to bind/);
  assert.equal(unmaps, 1);
  assert.deepEqual(hostPreviewCalls, [true, false]);
});

test('routes: POST /session/preview forwards valid fps and rejects invalid fps cleanly', async (t) => {
  const dataDir = tempDir(t, 'evocu-session-route-fps-');
  const seen: Array<{ visible: boolean; fps?: number }> = [];
  const api = createSettingsApi({
    dataDir,
    sessionControl: {
      preview: async (visible: boolean, fps?: number) => { seen.push({ visible, fps }); return { visible, ...(fps === undefined ? {} : { fps }) }; },
      stop: async () => ({ ok: true }),
    },
  });
  const preview = api.routes.find((r: any) => r.path === '/session/preview').handler;
  const ok = await callRoute(preview, { method: 'POST', body: { visible: true, fps: 120 } });
  assert.equal(ok.status, 200);
  assert.deepEqual(seen, [{ visible: true, fps: 120 }]);
  const bad = await callRoute(preview, { method: 'POST', body: { visible: true, fps: 75 } });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, { ok: false, message: '预览帧率非法：只允许 0、30、60、120。' });
  assert.equal(seen.length, 1);
});

test('frame-bridge backend: real Windows named section accepts WritePng + SetFps and releases on unmap', {
  skip: process.platform === 'win32' ? false : 'Windows only',
}, async () => {
  const sid = await resolveCurrentUserSid();
  assert.match(sid, /^S-1-[0-9]+(?:-[0-9]+)+$/);
  const backend = createFrameBufferBridgeBackend({ killDelayMs: 200 });
  const id = 'w3_live_' + process.pid;
  const width = 32;
  const height = 16;
  const mapping = backend.map({
    id,
    width,
    height,
    fps: 30,
    userSid: sid,
    framesName: `Global\\evocu_${id}_frames`,
    eventName: `Global\\evocu_${id}_event`,
    sddl: `D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;${sid})`,
    totalSize: 4096 + 3 * width * height * 4,
    layout: {
      headerSize: 4096, slotCount: 3, slotHeaderOffset: 64, slotHeaderSize: 64,
      width, height, stride: width * 4, slotCapacity: width * height * 4,
      dataOffset: 4096, totalSize: 4096 + 3 * width * height * 4,
    },
  });
  let unmapped = false;
  try {
    await mapping.ready;
    const sectionName = mapping.actualFramesName;
    assert.ok(sectionName === `Global\\evocu_${id}_frames` || sectionName === `Local\\evocu_${id}_frames`);
    backend.updateFps?.(mapping, 120);
    backend.writePng?.(mapping, tinyPng(8, 4), 123456);
    const probeScript = [
      'Add-Type -TypeDefinition @"',
      'using System; using System.IO.MemoryMappedFiles; using System.Runtime.InteropServices;',
      'public static class FbProbe {',
      '  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr MapViewOfFile(IntPtr h, uint a, uint hi, uint lo, UIntPtr n);',
      '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool UnmapViewOfFile(IntPtr p);',
      '  public static string Inspect(string name) {',
      '    using (var mmf = MemoryMappedFile.OpenExisting(name)) {',
      '      IntPtr h = mmf.SafeMemoryMappedFileHandle.DangerousGetHandle();',
      '      IntPtr p = MapViewOfFile(h, 4, 0, 0, UIntPtr.Zero);',
      '      try {',
      '        int seq = Marshal.ReadInt32(p, 16); int fps = Marshal.ReadInt32(p, 40);',
      '        int fw = Marshal.ReadInt32(p, 64 + 4); int fh = Marshal.ReadInt32(p, 64 + 8);',
      '        return seq + "," + fps + "," + fw + "," + fh;',
      '      } finally { UnmapViewOfFile(p); }',
      '    }',
      '  }',
      '}',
      '"@',
      '$deadline = (Get-Date).AddSeconds(3)',
      'while ((Get-Date) -lt $deadline) {',
      `  $r = [FbProbe]::Inspect('${sectionName!}')`,
      '  if ($r.StartsWith("1,120,")) { Write-Output $r; exit 0 }',
      '  Start-Sleep -Milliseconds 30',
      '}',
      `Write-Output ([FbProbe]::Inspect('${sectionName!}'))`,
    ].join('\n');
    const check = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', probeScript], {
      encoding: 'utf8', timeout: 15_000, windowsHide: true,
    });
    assert.equal(check.stdout.trim(), '1,120,8,4');
  } finally {
    backend.unmap(mapping);
    unmapped = true;
  }
  assert.equal(unmapped, true);
  assert.throws(() => backend.unmap(mapping), /不能重复释放/);
});

test('frame-bridge backend: rejects an existing named section instead of mapping another process buffer', {
  skip: process.platform === 'win32' ? false : 'Windows only',
}, async () => {
  const sid = await resolveCurrentUserSid();
  const id = 'w3_conflict_' + process.pid;
  const width = 16;
  const height = 8;
  const request = {
    id, width, height, fps: 30 as const, userSid: sid,
    framesName: `Global\\evocu_${id}_frames`, eventName: `Global\\evocu_${id}_event`,
    sddl: `D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;${sid})`,
    totalSize: 4096 + 3 * width * height * 4,
    layout: {
      headerSize: 4096, slotCount: 3, slotHeaderOffset: 64, slotHeaderSize: 64,
      width, height, stride: width * 4, slotCapacity: width * height * 4,
      dataOffset: 4096, totalSize: 4096 + 3 * width * height * 4,
    },
  };
  const owner = createFrameBufferBridgeBackend({ killDelayMs: 10 });
  const intruder = createFrameBufferBridgeBackend({ killDelayMs: 10 });
  const first = owner.map(request);
  try {
    await first.ready;
    const second = intruder.map(request);
    await assert.rejects(second.ready as Promise<void>, /FRAME_BUFFER_NA\s*ME_CONFLICT/);
  } finally {
    try { owner.unmap(first); } catch {}
  }
});

class CaptureStdin extends Writable {
  readonly writes: string[] = [];
  hold = false;
  private held: Array<(error?: Error | null) => void> = [];
  constructor(highWaterMark = 16384) {
    super({ highWaterMark });
  }
  override _write(
    chunk: Buffer | string,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.writes.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    if (this.hold) this.held.push(callback);
    else callback();
  }
  releaseAll(): void {
    this.hold = false;
    const held = this.held.splice(0);
    for (const callback of held) callback();
  }
}

interface FakeBridgeChild {
  child: ChildProcess;
  stdin: CaptureStdin;
  writes: string[];
  stdout: PassThrough;
  stderr: PassThrough;
  emitExit: (code: number | null) => void;
  sendLine: (value: unknown) => void;
}

function createFakeBridgeChild(stdinOptions: { highWaterMark?: number } = {}): FakeBridgeChild {
  const emitter = new EventEmitter();
  const stdin = new CaptureStdin(stdinOptions.highWaterMark);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exitCode: number | null = null;
  let killed = false;
  const child = Object.assign(emitter, { stdin, stdout, stderr }) as unknown as ChildProcess;
  Object.defineProperty(child, 'exitCode', {
    get: () => exitCode,
    set: (value: number | null) => { exitCode = value; },
  });
  Object.defineProperty(child, 'killed', { get: () => killed });
  Object.defineProperty(child, 'kill', {
    value: () => {
      killed = true;
      return true;
    },
  });
  return {
    child,
    stdin,
    writes: stdin.writes,
    stdout,
    stderr,
    emitExit: (code: number | null) => {
      exitCode = code;
      emitter.emit('exit', code);
    },
    sendLine: (value: unknown) => {
      stdout.write(JSON.stringify(value) + '\n');
    },
  };
}

function expectPreviewError(fn: () => unknown, code: string, message: string): void {
  let caught: unknown = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.equal(caught instanceof Error, true);
  const error = caught as Error & { code?: string };
  assert.equal(error.name, 'SessionPreviewError');
  assert.equal(error.code, code);
  assert.equal(error.message, message);
}

test('frame-bridge backend: unexpected exit after ready converges the controller and cleans pending work', async () => {
  const first = createFakeBridgeChild();
  const second = createFakeBridgeChild();
  const children = [first, second];
  const spawnCalls: string[][] = [];
  const raw = createFrameBufferBridgeBackend({
    killDelayMs: 5000,
    namespace: 'Local',
    spawnProcess: (args) => {
      spawnCalls.push(args);
      const next = children[spawnCalls.length - 1];
      if (!next) throw new Error('unexpected extra bridge spawn');
      return next.child;
    },
  });
  let captured: SessionPreviewMapping | null = null;
  const backend: SessionPreviewBackend = {
    map(request) {
      const mapping = raw.map(request);
      captured = mapping;
      return mapping;
    },
    unmap(mapping) { raw.unmap(mapping); },
    writePng(mapping, png, timestampUs) { return raw.writePng?.(mapping, png, timestampUs) ?? false; },
    updateFps(mapping, fps) { raw.updateFps?.(mapping, fps); },
  };
  const controller = createSessionPreviewController({
    id: 'bridge_exit', width: 32, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend,
  });
  assert.deepEqual(controller.enable(30), {
    enabled: true, fps: 30, allocatedBytes: 10240, generation: 1,
    framesName: 'Global\\evocu_bridge_exit_frames', eventName: 'Global\\evocu_bridge_exit_event',
  });
  assert.deepEqual(spawnCalls, [buildFrameBufferBridgeArgs({
    action: 'host', id: 'bridge_exit', width: 32, height: 16, fps: 30,
    userSid: 'S-1-5-21-1', namespace: 'Local',
  })]);
  assert.equal(spawnCalls[0][spawnCalls[0].length - 1], 'Local');
  const firstMapping = captured;
  if (firstMapping === null) throw new Error('expected first mapping');
  assert.equal(controller.publishPng?.(new Uint8Array([1, 2, 3]), 1000), true);
  controller.setFps(60);
  assert.equal(first.writes.length, 0);
  first.sendLine({
    ok: true, action: 'host', state: 'ready', id: 'bridge_exit', namespace: 'Local',
    framesName: 'Local\\evocu_bridge_exit_frames', eventName: 'Local\\evocu_bridge_exit_event',
    width: 32, height: 16, fps: 60, totalSize: 10240,
  });
  await controller.whenReady?.();
  assert.deepEqual(controller.getState(), {
    enabled: true, fps: 60, allocatedBytes: 10240, generation: 1,
    framesName: 'Local\\evocu_bridge_exit_frames', eventName: 'Local\\evocu_bridge_exit_event',
  });
  assert.deepEqual(first.writes, [
    '{"fps":60}\n',
    serializePngCommand(new Uint8Array([1, 2, 3]), 1_000_000) + '\n',
  ]);
  const secondPng = new Uint8Array([0, 1, 2, 253, 254, 255]);
  raw.writePng?.(firstMapping, secondPng, 250000);
  assert.equal(first.writes[2], serializePngCommand(secondPng, 250000) + '\n');
  raw.updateFps?.(firstMapping, 120);
  assert.equal(first.writes[3], '{"fps":120}\n');
  expectPreviewError(
    () => raw.writePng?.(firstMapping, null as unknown as Uint8Array, 0),
    'INVALID_ARGUMENT',
    'PNG 帧必须是 Uint8Array。',
  );
  expectPreviewError(
    () => raw.writePng?.(firstMapping, secondPng, -1),
    'INVALID_ARGUMENT',
    '帧时间戳必须是非负安全整数（微秒）。',
  );
  first.emitExit(1);
  assert.deepEqual(controller.getState(), {
    enabled: false, fps: 0, allocatedBytes: 0, generation: 1, framesName: null, eventName: null,
  });
  assert.deepEqual(controller.getStats(), {
    allocations: 1, unmaps: 1, allocatedBytes: 0, generation: 1, enabled: false, fps: 0,
  });
  assert.equal(controller.shouldWrite(0), false);
  assert.equal(controller.publishPng?.(new Uint8Array([9]), 3000), false);
  controller.disable();
  assert.equal(controller.getStats().unmaps, 1);
  raw.writePng?.(firstMapping, new Uint8Array([7]), 0);
  assert.equal(first.writes.length, 4);
  expectPreviewError(
    () => raw.unmap(firstMapping),
    'INVALID_ARGUMENT',
    '这个预览映射不在活动列表中，不能重复释放。',
  );
  assert.deepEqual(controller.enable(30), {
    enabled: true, fps: 30, allocatedBytes: 10240, generation: 2,
    framesName: 'Global\\evocu_bridge_exit_frames', eventName: 'Global\\evocu_bridge_exit_event',
  });
  assert.equal(spawnCalls.length, 2);
  assert.equal(spawnCalls[1][spawnCalls[1].length - 1], 'Local');
  const secondMapping = captured;
  if (secondMapping === null) throw new Error('expected second mapping');
  controller.close();
  assert.deepEqual(controller.getState(), {
    enabled: false, fps: 0, allocatedBytes: 0, generation: 2, framesName: null, eventName: null,
  });
  assert.deepEqual(controller.getStats(), {
    allocations: 2, unmaps: 2, allocatedBytes: 0, generation: 2, enabled: false, fps: 0,
  });
  assert.deepEqual(second.writes, ['quit\n']);
  second.emitExit(0);
  expectPreviewError(
    () => raw.unmap(secondMapping),
    'INVALID_ARGUMENT',
    '这个预览映射不在活动列表中，不能重复释放。',
  );
});

test('frame-bridge backend: exit before ready rejects ready with stderr detail and converges the controller', async () => {
  const fake = createFakeBridgeChild();
  const spawnArgs: string[][] = [];
  const raw = createFrameBufferBridgeBackend({
    killDelayMs: 5000,
    spawnProcess: (args) => {
      spawnArgs.push(args);
      return fake.child;
    },
  });
  let captured: SessionPreviewMapping | null = null;
  const backend: SessionPreviewBackend = {
    map(request) {
      const mapping = raw.map(request);
      captured = mapping;
      return mapping;
    },
    unmap(mapping) { raw.unmap(mapping); },
    writePng(mapping, png, timestampUs) { return raw.writePng?.(mapping, png, timestampUs) ?? false; },
    updateFps(mapping, fps) { raw.updateFps?.(mapping, fps); },
  };
  const controller = createSessionPreviewController({
    id: 'bridge_early_exit', width: 32, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend,
  });
  controller.enable();
  const mapping = captured;
  if (mapping === null) throw new Error('expected mapping');
  assert.equal(spawnArgs.length, 1);
  assert.equal(spawnArgs[0][spawnArgs[0].length - 1], 'Auto');
  assert.equal(controller.publishPng?.(new Uint8Array([5]), 1000), true);
  const ready = controller.whenReady?.();
  if (ready === undefined) throw new Error('expected whenReady');
  fake.stderr.write('boom');
  await new Promise<void>((resolve) => setImmediate(resolve));
  fake.emitExit(2);
  await assert.rejects(ready, (error: unknown) => {
    assert.equal(error instanceof Error, true);
    assert.equal((error as Error).message, '帧桥进程过早退出（退出码 2）：boom');
    return true;
  });
  assert.deepEqual(controller.getState(), {
    enabled: false, fps: 0, allocatedBytes: 0, generation: 1, framesName: null, eventName: null,
  });
  assert.deepEqual(controller.getStats(), {
    allocations: 1, unmaps: 1, allocatedBytes: 0, generation: 1, enabled: false, fps: 0,
  });
  assert.equal(fake.writes.length, 0);
  assert.equal(raw.writePng?.(mapping, new Uint8Array([6]), 2000), false);
  assert.equal(fake.writes.length, 0);
  await controller.whenReady?.();
  expectPreviewError(
    () => raw.unmap(mapping),
    'INVALID_ARGUMENT',
    '这个预览映射不在活动列表中，不能重复释放。',
  );
  controller.close();
});

test('frame-bridge backend: exit before ready without stderr uses the period-terminated error', async () => {
  const fake = createFakeBridgeChild();
  const raw = createFrameBufferBridgeBackend({ killDelayMs: 5000, spawnProcess: () => fake.child });
  const backend: SessionPreviewBackend = {
    map: (request) => raw.map(request),
    unmap: (mapping) => raw.unmap(mapping),
  };
  const controller = createSessionPreviewController({
    id: 'bridge_silent_exit', width: 32, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend,
  });
  controller.enable();
  const ready = controller.whenReady?.();
  if (ready === undefined) throw new Error('expected whenReady');
  fake.emitExit(3);
  await assert.rejects(ready, (error: unknown) => {
    assert.equal(error instanceof Error, true);
    assert.equal((error as Error).message, '帧桥进程过早退出（退出码 3）。');
    return true;
  });
  assert.deepEqual(controller.getState(), {
    enabled: false, fps: 0, allocatedBytes: 0, generation: 1, framesName: null, eventName: null,
  });
  assert.equal(controller.getStats().unmaps, 1);
  controller.close();
});

test('frame-bridge backend: child error before ready rejects ready and a later exit does not double-count', async () => {
  const fake = createFakeBridgeChild();
  const raw = createFrameBufferBridgeBackend({ killDelayMs: 5000, spawnProcess: () => fake.child });
  const backend: SessionPreviewBackend = {
    map: (request) => raw.map(request),
    unmap: (mapping) => raw.unmap(mapping),
  };
  const controller = createSessionPreviewController({
    id: 'bridge_error', width: 32, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend,
  });
  controller.enable();
  const ready = controller.whenReady?.();
  if (ready === undefined) throw new Error('expected whenReady');
  fake.child.emit('error', new Error('spawn failed'));
  await assert.rejects(ready, (error: unknown) => {
    assert.equal(error instanceof Error, true);
    assert.equal((error as Error).message, 'spawn failed');
    return true;
  });
  assert.equal(controller.getState().enabled, false);
  assert.equal(controller.getStats().unmaps, 1);
  fake.emitExit(1);
  assert.equal(controller.getStats().unmaps, 1);
  assert.equal(fake.writes.length, 0);
  controller.close();
});
test('sessionPreview: system whoami path ignores PATH and resolves the real SID with a poisoned PATH', async () => {
  assert.equal(resolveSystemWhoamiPath({ SystemRoot: 'D:\\WinNT' }), 'D:\\WinNT\\System32\\whoami.exe');
  assert.equal(resolveSystemWhoamiPath({ windir: 'C:\\WIN' }), 'C:\\WIN\\System32\\whoami.exe');
  assert.equal(resolveSystemWhoamiPath({}), 'C:\\Windows\\System32\\whoami.exe');
  assert.equal(resolveSystemWhoamiPath({ SystemRoot: '   ', windir: 'E:\\W' }), 'E:\\W\\System32\\whoami.exe');
  if (process.platform !== 'win32') return;
  const dir = mkdtempSync(join(tmpdir(), 'evocu-whoami-path-'));
  try {
    // 放一个不是 whoami 的可执行文件占住 PATH 首位：依赖 PATH 的实现会拿到非 SID 输出而失败。
    copyFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'hostname.exe'), join(dir, 'whoami.exe'));
    const env: Record<string, string | undefined> = { ...process.env };
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path') delete env[key];
    }
    env.Path = dir;
    const moduleUrl = new URL('../src/desktop/sessionPreview.ts', import.meta.url).href;
    const script = [
      `import(${JSON.stringify(moduleUrl)}).then((m) => m.resolveCurrentUserSid())`,
      '.then((sid) => { process.stdout.write(sid); }, (error) => { process.stderr.write(String(error?.message)); process.exitCode = 1; });',
    ].join('');
    const result = spawnSync(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], {
      cwd: dir, env, encoding: 'utf8', windowsHide: true, timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout.trim(), /^S-1-[0-9]+(?:-[0-9]+)+$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('frame-bridge backend: respects stdin backpressure and only delivers the latest queued frame on drain', async () => {
  const fake = createFakeBridgeChild({ highWaterMark: 1 });
  const raw = createFrameBufferBridgeBackend({ killDelayMs: 5000, spawnProcess: () => fake.child });
  let captured: SessionPreviewMapping | null = null;
  const backend: SessionPreviewBackend = {
    map(request) {
      const mapping = raw.map(request);
      captured = mapping;
      return mapping;
    },
    unmap(mapping) { raw.unmap(mapping); },
    writePng(mapping, png, timestampUs) { return raw.writePng?.(mapping, png, timestampUs) ?? false; },
    updateFps(mapping, fps) { raw.updateFps?.(mapping, fps); },
  };
  const controller = createSessionPreviewController({
    id: 'bridge_backpressure', width: 32, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend,
  });
  controller.enable();
  const mapping = captured;
  if (mapping === null) throw new Error('expected mapping');
  fake.sendLine({
    ok: true, action: 'host', state: 'ready', id: 'bridge_backpressure', namespace: 'Local',
    framesName: 'Local\\evocu_bp_frames', eventName: 'Local\\evocu_bp_event',
    width: 32, height: 16, fps: 30, totalSize: 10240,
  });
  await controller.whenReady?.();
  fake.stdin.hold = true;
  const firstPng = new Uint8Array([1]);
  const secondPng = new Uint8Array([2]);
  const thirdPng = new Uint8Array([3]);
  assert.equal(raw.writePng?.(mapping, firstPng, 11), true);
  assert.deepEqual(fake.writes, [serializePngCommand(firstPng, 11) + '\n']);
  assert.equal(raw.writePng?.(mapping, secondPng, 12), true);
  assert.equal(raw.writePng?.(mapping, thirdPng, 13), true);
  raw.updateFps?.(mapping, 120);
  // 写流返回 false 后进入背压：不再往流里塞，第二帧被第三帧覆盖。
  assert.equal(fake.writes.length, 1);
  fake.stdin.releaseAll();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.writes, [
    serializePngCommand(firstPng, 11) + '\n',
    '{"fps":120}\n',
    serializePngCommand(thirdPng, 13) + '\n',
  ]);
  controller.close();
  fake.emitExit(0);
});
