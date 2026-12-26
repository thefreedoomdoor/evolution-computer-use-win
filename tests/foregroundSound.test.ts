// tests/foregroundSound.test.ts
// “需要前台操作”提示音的检测规则、设置读写、cue 队列、路由与插件接线。
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
// @ts-expect-error -- plugin/lib is plain ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';
import {
  FOREGROUND_SOUND_ASSET_DIR, FOREGROUND_SOUND_PRESETS, DEFAULT_FOREGROUND_SOUND_VOLUME,
  defaultForegroundSoundSettings, normalizeForegroundSoundSettings, readForegroundSoundSettings,
  writeForegroundSoundSettings, customForegroundSoundPath, hasCustomForegroundSound,
  resolveForegroundSoundFile, sniffWav, saveCustomForegroundSound, decodeCustomSoundUpload,
  detectForegroundRequest, toolResultText, recordForegroundCue, latestForegroundCue,
  resetForegroundCuesForTest, installForegroundSound,
// @ts-expect-error -- plugin/lib is plain ESM JavaScript without type declarations
} from '../plugin/lib/foreground-sound.mjs';

const made: string[] = [];
function temp(): string { const dir = mkdtempSync(join(tmpdir(), 'evocu-sound-')); made.push(dir); return dir; }
test.after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

function makeWav(opts: { sampleRate?: number; seconds?: number; channels?: number } = {}): Buffer {
  const sampleRate = opts.sampleRate ?? 8000;
  const channels = opts.channels ?? 1;
  const frames = Math.round(sampleRate * (opts.seconds ?? 0.2));
  const dataBytes = frames * channels * 2;
  const b = Buffer.alloc(44 + dataBytes);
  b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(36 + dataBytes, 4); b.write('WAVE', 8, 'ascii');
  b.write('fmt ', 12, 'ascii'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * channels * 2, 28); b.writeUInt16LE(channels * 2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii'); b.writeUInt32LE(dataBytes, 40);
  return b;
}

type Reply = { status: number; json?: any; headers: Record<string, string>; text: string; raw: Buffer };
function call(handler: (req: any, res: any) => void, opts: { method: string; url?: string; headers?: Record<string, string>; body?: unknown }): Promise<Reply> {
  return new Promise((resolve) => {
    const req = new EventEmitter() as any;
    req.method = opts.method; req.url = opts.url ?? '/'; req.headers = opts.headers ?? {};
    const res: any = {
      statusCode: 0, headersSent: false, headers: {} as Record<string, string>,
      setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; },
      end(text?: any) {
        this.headersSent = true;
        const raw = Buffer.isBuffer(text) ? text : Buffer.from(text ?? '');
        let json: any;
        try { json = text !== undefined && text !== null && (raw.length > 0) ? JSON.parse(raw.toString('utf8')) : undefined; } catch { json = undefined; }
        resolve({ status: this.statusCode, json, headers: this.headers, text: raw.toString('utf8'), raw });
      },
    };
    setImmediate(() => {
      if (opts.body !== undefined) req.emit('data', Buffer.from(JSON.stringify(opts.body)));
      req.emit('end');
    });
    handler(req, res);
  });
}
function route(api: any, path: string) {
  const found = api.routes.find((r: any) => r.path === path);
  assert.ok(found, `route ${path} exists`);
  return found.handler as (req: any, res: any) => void;
}

test('默认设置：启用、内置 chime、音量 0.8', () => {
  assert.deepEqual(defaultForegroundSoundSettings(), { version: 1, enabled: true, mode: 'builtin', preset: 'chime', volume: DEFAULT_FOREGROUND_SOUND_VOLUME });
  assert.equal(DEFAULT_FOREGROUND_SOUND_VOLUME, 0.8);
});

test('归一声明式设置：非法值回默认，音量夹在 0–1', () => {
  assert.deepEqual(normalizeForegroundSoundSettings(null), defaultForegroundSoundSettings());
  assert.deepEqual(normalizeForegroundSoundSettings({ enabled: false, mode: 'custom', preset: 'alert', volume: 0.3 }), { version: 1, enabled: false, mode: 'custom', preset: 'alert', volume: 0.3 });
  assert.equal(normalizeForegroundSoundSettings({ mode: 'nope' }).mode, 'builtin');
  assert.equal(normalizeForegroundSoundSettings({ preset: 'nope' }).preset, 'chime');
  assert.equal(normalizeForegroundSoundSettings({ volume: 9 }).volume, 1);
  assert.equal(normalizeForegroundSoundSettings({ volume: -2 }).volume, 0);
  assert.equal(normalizeForegroundSoundSettings({ volume: 'x' }).volume, 0.8);
  assert.equal(normalizeForegroundSoundSettings({ enabled: 'yes' }).enabled, true);
});

test('设置读写往返，坏文件回默认', () => {
  const dir = temp();
  assert.deepEqual(readForegroundSoundSettings(dir), defaultForegroundSoundSettings());
  writeForegroundSoundSettings(dir, { enabled: false, mode: 'builtin', preset: 'soft', volume: 0.5 });
  assert.deepEqual(readForegroundSoundSettings(dir), { version: 1, enabled: false, mode: 'builtin', preset: 'soft', volume: 0.5 });
  writeFileSync(join(dir, 'foreground-sound.json'), '{broken', 'utf8');
  assert.deepEqual(readForegroundSoundSettings(dir), defaultForegroundSoundSettings());
});

test('内置提示音资源存在且是合法 WAV', () => {
  assert.deepEqual(FOREGROUND_SOUND_PRESETS.map((p: any) => p.id), ['chime', 'soft', 'alert']);
  for (const preset of FOREGROUND_SOUND_PRESETS) {
    const buf = readFileSync(join(FOREGROUND_SOUND_ASSET_DIR, preset.file));
    const info = sniffWav(buf);
    assert.equal(info.ok, true, `${preset.file} 是有效 WAV`);
    assert.ok(info.durationMs >= 50 && info.durationMs <= 15000);
  }
});

test('WAV 嗅探拒绝明显不是提示音的文件', () => {
  assert.equal(sniffWav(Buffer.from('not a wav')).ok, false);
  assert.equal(sniffWav(Buffer.from('not a wav')).reason, '文件太小，不是有效的 WAV 音频。');
  const bad = makeWav(); bad.write('AVI ', 8, 'ascii');
  assert.equal(sniffWav(bad).reason, '只支持 WAV 格式的音频文件。');
  const mp3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64)]);
  assert.equal(sniffWav(mp3).ok, false);
  const huge = Buffer.concat([makeWav(), Buffer.alloc(2 * 1024 * 1024)]);
  assert.equal(sniffWav(huge).reason, '音频文件不能超过 2MB。');
  assert.equal(sniffWav(makeWav({ seconds: 0.01 })).reason, '提示音时长需在 0.05–15 秒之间。');
});

test('自定义上传解码与保存：合法 WAV 落盘，缺数据/非 base64 被拒', () => {
  const dir = temp();
  assert.equal(hasCustomForegroundSound(dir), false);
  assert.equal(decodeCustomSoundUpload(null).reason, '请求体格式不对。');
  assert.equal(decodeCustomSoundUpload({ dataBase64: '' }).reason, '缺少音频数据。');
  const wav = makeWav();
  const decoded = decodeCustomSoundUpload({ name: 'mine.wav', dataBase64: wav.toString('base64') });
  assert.equal(decoded.ok, true);
  const saved = saveCustomForegroundSound(dir, decoded.buffer);
  assert.equal(saved.ok, true);
  assert.equal(saved.bytes, wav.length);
  assert.equal(hasCustomForegroundSound(dir), true);
  assert.deepEqual(readFileSync(customForegroundSoundPath(dir)), wav);
  const bad = saveCustomForegroundSound(dir, Buffer.from('nope'));
  assert.equal(bad.ok, false);
  const resolved = resolveForegroundSoundFile(dir, { mode: 'custom', preset: 'chime' });
  assert.deepEqual(resolved, { kind: 'custom', file: customForegroundSoundPath(dir), preset: undefined });
});

test('前台提示语检测：中文请求命中，否定句和其他话不算', () => {
  assert.equal(detectForegroundRequest('我需要前台操作这个程序，请用户同意切到前台模式。'), '需要前台操作这个程序，请用户同意切到前台模式');
  assert.equal(detectForegroundRequest('请用户同意切到前台模式（或把该应用策略设为“只能前台”）。'), '请用户同意切到前台模式');
  assert.equal(detectForegroundRequest('后台模式够不着，需要你确认前台模式。'), '需要你确认前台模式');
  assert.equal(detectForegroundRequest('这一步需要切到前台模式。'), '需要切到前台模式');
  assert.equal(detectForegroundRequest('不需要前台模式，用后台就行。'), undefined);
  assert.equal(detectForegroundRequest('当前桌面窗口标题：前台小助手'), undefined);
  assert.equal(detectForegroundRequest(''), undefined);
  assert.equal(detectForegroundRequest(undefined), undefined);
});

test('工具结果文本只取字符串与 text，限长', () => {
  assert.equal(toolResultText(null), '');
  assert.equal(toolResultText({ content: ['请用户同意切到前台模式', { text: '第二段' }], text: '尾巴' }), '请用户同意切到前台模式\n第二段\n尾巴');
  assert.ok(toolResultText({ message: 'x'.repeat(9000) }).length <= 8000);
});

test('cue 队列：记录、全局与会话冷却、since 轮询', () => {
  const dir = temp();
  resetForegroundCuesForTest(dir);
  const first = recordForegroundCue(dir, { reason: 'assistant', matched: '需要前台', sessionId: 's1' }, 1_000_000);
  assert.equal(first.id, 1_000_001, '序号缺失时以当前时间为基线，不能从 1 重新开始');
  assert.equal(first.reason, 'assistant');
  assert.equal(first.sessionId, 's1');
  assert.equal(recordForegroundCue(dir, { reason: 'assistant', matched: 'again', sessionId: 's2' }, 1_002_000), undefined);
  const second = recordForegroundCue(dir, { reason: 'tool', matched: '工具', sessionId: 's2' }, 1_005_000);
  assert.equal(second.id, 1_000_002);
  assert.equal(recordForegroundCue(dir, { reason: 'assistant', matched: 'dup', sessionId: 's2' }, 1_010_000), undefined);
  assert.equal(latestForegroundCue(dir, 0).id, second.id);
  assert.equal(latestForegroundCue(dir, first.id).id, second.id);
  assert.equal(latestForegroundCue(dir, second.id), undefined);
});

test('installForegroundSound：助手回复命中写 cue，关闭时静默，dispose 后不再写', () => {
  const dir = temp();
  resetForegroundCuesForTest(dir);
  writeForegroundSoundSettings(dir, { enabled: true, mode: 'builtin', preset: 'chime', volume: 0.8 });
  const listeners = new Map<string, Function[]>();
  const ctx = {
    on(name: string, fn: Function) { const arr = listeners.get(name) || []; arr.push(fn); listeners.set(name, arr); return () => { listeners.set(name, (listeners.get(name) || []).filter((f) => f !== fn)); }; },
  };
  const installed = installForegroundSound(ctx, { dataDir: dir });
  const stream = (frame: any, sessionId = 's1') => { for (const fn of listeners.get('agent/assistant-stream') || []) fn({ agent: { session: { id: sessionId } }, frame }); };
  stream({ type: 'start', attemptId: 'a1' });
  stream({ type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', text: '这一步' } });
  assert.equal(latestForegroundCue(dir, 0), undefined);
  stream({ type: 'chunk', attemptId: 'a1', chunk: { type: 'text-delta', text: '需要你同意切到前台模式。' } });
  const cue = latestForegroundCue(dir, 0);
  assert.ok(cue);
  assert.equal(cue.reason, 'assistant');
  assert.equal(cue.matched, '需要你同意切到前台模式');
  assert.equal(cue.sessionId, 's1');
  stream({ type: 'end', attemptId: 'a1' });
  resetForegroundCuesForTest(dir);
  writeForegroundSoundSettings(dir, { enabled: false, mode: 'builtin', preset: 'chime', volume: 0.8 });
  stream({ type: 'start', attemptId: 'a2' });
  stream({ type: 'chunk', attemptId: 'a2', chunk: { type: 'text-delta', text: '请用户同意切到前台模式。' } });
  assert.equal(latestForegroundCue(dir, 0), undefined, '关闭提示音后不写 cue');
  writeForegroundSoundSettings(dir, { enabled: true, mode: 'builtin', preset: 'chime', volume: 0.8 });
  installed.dispose();
  stream({ type: 'chunk', attemptId: 'a2', chunk: { type: 'text-delta', text: '请用户同意切到前台模式。' } });
  assert.equal(latestForegroundCue(dir, 0), undefined, 'dispose 后不再监听');
});

test('installForegroundSound：桌面工具结果命中写 cue，非桌面工具不算', async () => {
  const dir = temp();
  resetForegroundCuesForTest(dir);
  const listeners = new Map<string, Function[]>();
  const ctx = { on(name: string, fn: Function) { const arr = listeners.get(name) || []; arr.push(fn); listeners.set(name, arr); return () => {}; } };
  const installed = installForegroundSound(ctx, { dataDir: dir });
  const exec = async (name: string, text: string) => { for (const fn of listeners.get('tools/execute') || []) await fn({ name, arguments: '{}', agent: { session: { id: 's9' } } }, async () => ({ isError: false, content: [{ type: 'text', text }] })); };
  const tick = () => new Promise((r) => setTimeout(r, 5));
  await exec('mcp__evolution-computer-use__desktop', '这个窗口是以管理员权限运行的程序，请用户同意切到 session 模式；只有任务依赖主桌面已开的窗口时才请用户同意切到前台模式。');
  await tick();
  const cue = latestForegroundCue(dir, 0);
  assert.ok(cue);
  assert.equal(cue.reason, 'tool');
  assert.equal(cue.sessionId, 's9');
  resetForegroundCuesForTest(dir);
  await exec('read_file', '请用户同意切到前台模式。');
  await tick();
  assert.equal(latestForegroundCue(dir, 0), undefined);
  installed.dispose();
});

test('路由：GET /foreground-sound 回设置/预设/自定义状态，POST 改设置并校验', async () => {
  const dir = temp();
  resetForegroundCuesForTest(dir);
  const api = createSettingsApi({ dataDir: dir });
  const h = route(api, '/foreground-sound');
  const r0 = await call(h, { method: 'GET', url: '/foreground-sound?since=0' });
  assert.equal(r0.status, 200);
  assert.equal(r0.json.ok, true);
  assert.deepEqual(r0.json.value.settings, defaultForegroundSoundSettings());
  assert.equal(r0.json.value.presets.length, 3);
  assert.equal(r0.json.value.hasCustom, false);
  assert.equal(r0.json.value.cue, null);
  const r1 = await call(h, { method: 'POST', body: { enabled: false, preset: 'alert', volume: 0.25 } });
  assert.equal(r1.status, 200);
  assert.equal(r1.json.value.enabled, false);
  assert.equal(r1.json.value.preset, 'alert');
  assert.equal(r1.json.value.volume, 0.25);
  assert.equal(readForegroundSoundSettings(dir).preset, 'alert');
  const r2 = await call(h, { method: 'POST', body: { mode: 'custom' } });
  assert.equal(r2.status, 400);
  assert.equal(r2.json.message, '还没有上传自定义提示音，请先选择 WAV 文件上传。');
  const r3 = await call(h, { method: 'POST', body: { volume: 2 } });
  assert.equal(r3.status, 400);
  assert.equal(r3.json.message, '音量必须在 0 到 1 之间。');
  const r4 = await call(h, { method: 'POST', body: { mode: 'nope' } });
  assert.equal(r4.status, 400);
  assert.equal(r4.json.message, 'mode 只能是 builtin 或 custom。');
  const r5 = await call(h, { method: 'POST', body: [1, 2] });
  assert.equal(r5.status, 400);
  assert.equal(r5.json.message, '请求体必须是 JSON 对象');
  const r6 = await call(h, { method: 'DELETE' });
  assert.equal(r6.status, 405);
});

test('路由：跨站 POST /foreground-sound 被拒，不改设置', async () => {
  const dir = temp();
  const api = createSettingsApi({ dataDir: dir });
  const h = route(api, '/foreground-sound');
  const r = await call(h, { method: 'POST', headers: { origin: 'https://evil.example', host: '127.0.0.1:1234' }, body: { enabled: false } });
  assert.equal(r.status, 403);
  assert.equal(r.json.message, '拒绝跨站请求');
  assert.equal(readForegroundSoundSettings(dir).enabled, true);
});

test('路由：GET /foreground-sound/audio 回 WAV，未知预设 404', async () => {
  const dir = temp();
  const api = createSettingsApi({ dataDir: dir });
  const h = route(api, '/foreground-sound/audio');
  const r = await call(h, { method: 'GET', url: '/foreground-sound/audio?preset=chime' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'audio/wav');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.raw.toString('ascii', 0, 4), 'RIFF');
  const r2 = await call(h, { method: 'GET', url: '/foreground-sound/audio?preset=nope' });
  assert.equal(r2.status, 404);
  assert.equal(r2.json.message, '没有这个内置提示音。');
  const r3 = await call(h, { method: 'GET', url: '/foreground-sound/audio' });
  assert.equal(r3.status, 200);
});

test('路由：POST /foreground-sound/upload 保存自定义 WAV 并切换为 custom', async () => {
  const dir = temp();
  const api = createSettingsApi({ dataDir: dir });
  const h = route(api, '/foreground-sound/upload');
  const wav = makeWav();
  const r = await call(h, { method: 'POST', body: { name: 'mine.wav', dataBase64: wav.toString('base64') } });
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, true);
  assert.equal(r.json.value.settings.mode, 'custom');
  assert.equal(r.json.value.bytes, wav.length);
  assert.equal(r.json.hasCustom, true);
  assert.equal(hasCustomForegroundSound(dir), true);
  const bad = await call(h, { method: 'POST', body: { name: 'mine.mp3', dataBase64: Buffer.from('ID3xxxx').toString('base64') } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);
  const r2 = await call(h, { method: 'GET' });
  assert.equal(r2.status, 405);
});

test('router 在 cue 写入后能通过 since 取到新 cue；lastId 超前时返回最新 cue 供页面重新对齐', async () => {
  const dir = temp();
  resetForegroundCuesForTest(dir);
  const api = createSettingsApi({ dataDir: dir });
  const h = route(api, '/foreground-sound');
  const first = recordForegroundCue(dir, { reason: 'assistant', matched: '需要前台', sessionId: 's1' }, 1_000_000);
  assert.ok(first);
  const r = await call(h, { method: 'GET', url: '/foreground-sound?since=0' });
  assert.equal(r.json.value.cue.id, first.id);
  assert.equal(r.json.value.cue.matched, '需要前台');
  const r2 = await call(h, { method: 'GET', url: '/foreground-sound?since=' + first.id });
  assert.equal(r2.json.value.cue, null);
  const r3 = await call(h, { method: 'GET', url: '/foreground-sound?since=' + (first.id + 10) });
  assert.equal(r3.json.value.cue.id, first.id, '序号回退后旧 lastId 更大的页面也应拿到最新 cue');
});

test('cue 序号落盘：进程内状态清空（模拟宿主重启）后继续递增，旧 lastId 不会吞掉新 cue', async () => {
  const dir = temp();
  resetForegroundCuesForTest(dir);
  const first = recordForegroundCue(dir, { reason: 'assistant', matched: '第一次', sessionId: 's1' }, 1_000_000);
  assert.ok(first);
  assert.equal(first.id, 1_000_001);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'foreground-sound-cue-seq.json'), 'utf8')), { version: 1, seq: first.id });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'foreground-sound-cue-seq.bak.json'), 'utf8')), { version: 1, seq: first.id });

  // 宿主重启：内存里的 store 没了，落盘的序号文件还在。
  resetForegroundCuesForTest(dir);
  const second = recordForegroundCue(dir, { reason: 'assistant', matched: '重启后', sessionId: 's1' }, 1_005_000);
  assert.ok(second);
  assert.equal(second.id, first.id + 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'foreground-sound-cue-seq.json'), 'utf8')), { version: 1, seq: second.id });
  assert.equal(existsSync(join(dir, 'foreground-sound-cue-seq.json.lock')), false, '锁文件用完要清理');

  const api = createSettingsApi({ dataDir: dir });
  const h = route(api, '/foreground-sound');
  const r = await call(h, { method: 'GET', url: '/foreground-sound?since=' + first.id });
  assert.equal(r.json.value.cue.id, second.id, '页面保留旧 lastId 时仍应拿到重启后的新 cue');
  const r2 = await call(h, { method: 'GET', url: '/foreground-sound?since=' + (second.id + 10) });
  assert.equal(r2.json.value.cue.id, second.id, '序号回退时把最新 cue 交回页面重新对齐');
});

test('cue 序号文件损坏时从备份或时间基线恢复，不归零', () => {
  const dir = temp();
  const seqPath = join(dir, 'foreground-sound-cue-seq.json');
  const backupPath = join(dir, 'foreground-sound-cue-seq.bak.json');
  resetForegroundCuesForTest(dir);
  const first = recordForegroundCue(dir, { reason: 'assistant', sessionId: 's1' }, 1_000_000);
  assert.ok(first);
  assert.equal(first.id, 1_000_001);

  // 主文件损坏、备份完好：从备份序号继续。
  writeFileSync(seqPath, '{"version":1,"seq":', 'utf8');
  resetForegroundCuesForTest(dir);
  const second = recordForegroundCue(dir, { reason: 'assistant', sessionId: 's2' }, 2_000_000);
  assert.ok(second);
  assert.equal(second.id, first.id + 1);

  // 主文件与备份都损坏：以当前时间为基线，仍大于旧序号。
  writeFileSync(seqPath, 'not json', 'utf8');
  writeFileSync(backupPath, '{"seq":-1}', 'utf8');
  resetForegroundCuesForTest(dir);
  const third = recordForegroundCue(dir, { reason: 'assistant', sessionId: 's3' }, 3_000_000);
  assert.ok(third);
  assert.equal(third.id, 3_000_001);
  assert.ok(third.id > second.id);
  assert.deepEqual(JSON.parse(readFileSync(seqPath, 'utf8')), { version: 1, seq: third.id });
  assert.deepEqual(JSON.parse(readFileSync(backupPath, 'utf8')), { version: 1, seq: third.id });
});

test('cue 序号文件丢失后以时间基线继续，新 cue 不被旧 lastId 吞掉', () => {
  const dir = temp();
  const seqPath = join(dir, 'foreground-sound-cue-seq.json');
  const backupPath = join(dir, 'foreground-sound-cue-seq.bak.json');
  resetForegroundCuesForTest(dir);
  const first = recordForegroundCue(dir, { reason: 'assistant', sessionId: 's1' }, 1_000_000);
  assert.ok(first);
  rmSync(seqPath, { force: true });
  rmSync(backupPath, { force: true });
  resetForegroundCuesForTest(dir);
  const second = recordForegroundCue(dir, { reason: 'assistant', sessionId: 's2' }, 1_000_500);
  assert.ok(second);
  assert.equal(second.id, 1_000_501);
  assert.ok(second.id > first.id, '文件丢失后序号必须大于旧序号');

  // 只丢主文件：从备份继续递增。
  rmSync(seqPath, { force: true });
  resetForegroundCuesForTest(dir);
  const third = recordForegroundCue(dir, { reason: 'assistant', sessionId: 's3' }, 1_001_000);
  assert.ok(third);
  assert.equal(third.id, second.id + 1);
});

test('cue 序号写盘失败会记录错误，内存继续递增且恢复后不回退', () => {
  const dir = temp();
  const seqPath = join(dir, 'foreground-sound-cue-seq.json');
  resetForegroundCuesForTest(dir);
  mkdirSync(seqPath, { recursive: true }); // 让主文件无法被 rename 替换
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try {
    const first = recordForegroundCue(dir, { reason: 'assistant', sessionId: 's1' }, 1_000_000);
    assert.ok(first);
    assert.ok(first.id > 1_000_000, '写盘失败时仍按时间基线发号');
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes('写提示音 cue 序号失败'));

    rmSync(seqPath, { recursive: true, force: true });
    const second = recordForegroundCue(dir, { reason: 'assistant', sessionId: 's2' }, 1_010_000);
    assert.ok(second);
    assert.ok(second.id > first.id, '恢复写盘后序号不回退');
    assert.deepEqual(JSON.parse(readFileSync(seqPath, 'utf8')), { version: 1, seq: second.id });
    assert.equal(errors.length, 1, '恢复写盘后不再报错');
  } finally {
    console.error = original;
  }
});

test('多进程并发写同一序号文件不重号，锁文件清理干净', async () => {
  const dir = temp();
  const moduleUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin', 'lib', 'foreground-sound.mjs')).href;
  const script = [
    'import { recordForegroundCue } from ' + JSON.stringify(moduleUrl) + ';',
    'const dir = process.argv[1];',
    'const base = Number(process.argv[2]);',
    'const tag = process.argv[3];',
    'const ids = [];',
    'for (let i = 0; i < 3; i += 1) {',
    "  const cue = recordForegroundCue(dir, { reason: 'assistant', sessionId: tag + '-' + i }, base + i * 5000);",
    "  if (!cue) throw new Error('cue skipped');",
    '  ids.push(cue.id);',
    '}',
    'process.stdout.write(JSON.stringify(ids));',
  ].join('\n');
  const runs = await Promise.all([0, 1, 2, 3].map((index) => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, '2000000', 'p' + index], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error('子进程退出 ' + code + '：' + err));
      else if (err.trim()) reject(new Error('并发写盘不应记录错误：' + err.slice(0, 500)));
      else resolve(out);
    });
  })));
  const ids = runs.flatMap((out) => JSON.parse(out) as number[]);
  assert.equal(ids.length, 12);
  assert.equal(new Set(ids).size, 12, '并发写不能重号：' + ids.join(','));
  assert.ok(ids.every((id) => id > 2_000_000));
  const seq = JSON.parse(readFileSync(join(dir, 'foreground-sound-cue-seq.json'), 'utf8'));
  assert.equal(seq.seq, Math.max(...ids));
  assert.equal(existsSync(join(dir, 'foreground-sound-cue-seq.json.lock')), false);
  assert.equal(existsSync(join(dir, 'foreground-sound-cue-seq.bak.json')), true);
});
