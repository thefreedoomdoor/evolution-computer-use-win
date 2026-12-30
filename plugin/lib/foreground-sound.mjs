/**
 * “需要前台操作”提示音的设置、音频资源解析、请求检测与 cue 队列。
 *
 * 设置保存在数据目录的 foreground-sound.json；上传的自定义音频保存在
 * <dataDir>/foreground-sound/custom.wav（仅 .wav，≤ 2MB）。内置音频在
 * plugin/assets/foreground-sound/ 下，由 scripts/generate-foreground-sounds.mjs 合成。
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const FOREGROUND_SOUND_ASSET_DIR = join(MODULE_DIR, '..', 'assets', 'foreground-sound');
export const FOREGROUND_SOUND_SETTINGS_FILE = 'foreground-sound.json';
export const FOREGROUND_SOUND_DIR = 'foreground-sound';
export const FOREGROUND_SOUND_CUSTOM_FILE = 'custom.wav';
export const FOREGROUND_SOUND_MAX_BYTES = 2 * 1024 * 1024;
export const FOREGROUND_SOUND_UPLOAD_MAX_CHARS = Math.ceil((FOREGROUND_SOUND_MAX_BYTES * 4) / 3) + 4096;
export const DEFAULT_FOREGROUND_SOUND_VOLUME = 0.8;
export const FOREGROUND_SOUND_MODE = ['builtin', 'custom'];
export const FOREGROUND_SOUND_PRESETS = [
  { id: 'chime', file: 'chime.wav', label: '叮咚', description: '两音上行，清脆但不刺耳（默认）' },
  { id: 'soft', file: 'soft.wav', label: '柔和', description: '单音柔和提示，适合安静环境' },
  { id: 'alert', file: 'alert.wav', label: '提醒', description: '四音交替提醒，更容易引起注意' },
];
export const FOREGROUND_SOUND_PRESET_IDS = FOREGROUND_SOUND_PRESETS.map((item) => item.id);

export function defaultForegroundSoundSettings() {
  return { version: 1, enabled: true, mode: 'builtin', preset: 'chime', volume: DEFAULT_FOREGROUND_SOUND_VOLUME };
}

/** 归一声明式设置：非法值回到默认，音量夹在 0–1。 */
export function normalizeForegroundSoundSettings(raw) {
  const base = defaultForegroundSoundSettings();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled;
  const mode = FOREGROUND_SOUND_MODE.includes(raw.mode) ? raw.mode : base.mode;
  const preset = FOREGROUND_SOUND_PRESET_IDS.includes(raw.preset) ? raw.preset : base.preset;
  let volume = base.volume;
  if (typeof raw.volume === 'number' && Number.isFinite(raw.volume)) volume = Math.max(0, Math.min(1, raw.volume));
  return { version: 1, enabled, mode, preset, volume };
}

export function foregroundSoundSettingsPath(dataDir) {
  return join(dataDir, FOREGROUND_SOUND_SETTINGS_FILE);
}

export function readForegroundSoundSettings(dataDir) {
  try {
    const file = foregroundSoundSettingsPath(dataDir);
    if (!existsSync(file)) return defaultForegroundSoundSettings();
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return normalizeForegroundSoundSettings(raw);
  } catch {
    return defaultForegroundSoundSettings();
  }
}

function atomicWriteText(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  try {
    writeFileSync(tmp, text, 'utf8');
    renameWithRetry(tmp, file);
    return true;
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* 清不掉临时文件就算了 */ }
    throw error;
  }
}

// Windows 上另一个进程正好在读目标文件时，rename 覆盖会短暂报 EPERM/EACCES/EBUSY；
// 这属于瞬时共享冲突，有限次重试后再把错误交给调用方。
function renameWithRetry(from, to) {
  let lastError;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      const code = error && error.code;
      if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') throw error;
      sleepSync(5 + attempt * 2);
    }
  }
  throw lastError;
}

export function writeForegroundSoundSettings(dataDir, next) {
  const normalized = normalizeForegroundSoundSettings(next);
  atomicWriteText(foregroundSoundSettingsPath(dataDir), JSON.stringify(normalized, null, 2) + '\n');
  return normalized;
}

export function customForegroundSoundPath(dataDir) {
  return join(dataDir, FOREGROUND_SOUND_DIR, FOREGROUND_SOUND_CUSTOM_FILE);
}

export function hasCustomForegroundSound(dataDir) {
  try {
    const file = customForegroundSoundPath(dataDir);
    return existsSync(file) && statSync(file).size > 44;
  } catch {
    return false;
  }
}

export function presetFile(presetId) {
  const preset = FOREGROUND_SOUND_PRESETS.find((item) => item.id === presetId);
  return preset ? join(FOREGROUND_SOUND_ASSET_DIR, preset.file) : undefined;
}

/** 当前设置指向的音频文件；自定义缺失时回退到内置预设。 */
export function resolveForegroundSoundFile(dataDir, settings) {
  const normalized = normalizeForegroundSoundSettings(settings);
  if (normalized.mode === 'custom' && hasCustomForegroundSound(dataDir)) {
    return { kind: 'custom', file: customForegroundSoundPath(dataDir), preset: undefined };
  }
  return { kind: 'builtin', file: presetFile(normalized.preset), preset: normalized.preset };
}

/** 校验 WAV 头：RIFF/WAVE、PCM、单声道或立体声、16 位或 8 位、时长合理。 */
export function sniffWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return { ok: false, reason: '文件太小，不是有效的 WAV 音频。' };
  if (buffer.length > FOREGROUND_SOUND_MAX_BYTES) return { ok: false, reason: '音频文件不能超过 2MB。' };
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return { ok: false, reason: '只支持 WAV 格式的音频文件。' };
  }
  const riffSize = buffer.readUInt32LE(4);
  if (riffSize + 8 > buffer.length + 8 || riffSize < 36) return { ok: false, reason: 'WAV 文件头不完整。' };
  let offset = 12;
  let fmt;
  let dataBytes = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (body + size > buffer.length) {
      if (id === 'data') { dataBytes = buffer.length - body; break; }
      break;
    }
    if (id === 'fmt ' && size >= 16) {
      fmt = {
        format: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      dataBytes = size;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt) return { ok: false, reason: 'WAV 缺少 fmt 段。' };
  if (fmt.format !== 1) return { ok: false, reason: '只支持未压缩的 PCM WAV 音频。' };
  if (fmt.channels < 1 || fmt.channels > 2) return { ok: false, reason: '仅支持单声道或立体声音频。' };
  if (fmt.bitsPerSample !== 8 && fmt.bitsPerSample !== 16) return { ok: false, reason: '仅支持 8 位或 16 位音频。' };
  if (fmt.sampleRate < 8000 || fmt.sampleRate > 96000) return { ok: false, reason: '音频采样率需在 8000–96000 Hz 之间。' };
  if (dataBytes <= 0) return { ok: false, reason: 'WAV 音频没有声音数据。' };
  const blockAlign = fmt.channels * (fmt.bitsPerSample / 8);
  const frames = Math.floor(dataBytes / blockAlign);
  const durationMs = Math.round((frames / fmt.sampleRate) * 1000);
  if (durationMs < 50 || durationMs > 15000) return { ok: false, reason: '提示音时长需在 0.05–15 秒之间。' };
  return { ok: true, durationMs, sampleRate: fmt.sampleRate, channels: fmt.channels, bitsPerSample: fmt.bitsPerSample };
}

export function saveCustomForegroundSound(dataDir, buffer) {
  const check = sniffWav(buffer);
  if (!check.ok) return check;
  const file = customForegroundSoundPath(dataDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  try {
    writeFileSync(tmp, buffer);
    renameSync(tmp, file);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  return { ok: true, ...check, bytes: buffer.length };
}

/** 解码 base64 上传的音频；失败返回明确中文原因。 */
export function decodeCustomSoundUpload(payload) {
  if (!payload || typeof payload !== 'object') return { ok: false, reason: '请求体格式不对。' };
  const data = payload.dataBase64;
  if (typeof data !== 'string' || !data.trim()) return { ok: false, reason: '缺少音频数据。' };
  if (data.length > FOREGROUND_SOUND_UPLOAD_MAX_CHARS) return { ok: false, reason: '音频文件不能超过 2MB。' };
  let buffer;
  try {
    buffer = Buffer.from(data, 'base64');
  } catch {
    return { ok: false, reason: '音频数据不是合法的 base64。' };
  }
  if (!buffer.length) return { ok: false, reason: '缺少音频数据。' };
  return { ok: true, buffer, name: typeof payload.name === 'string' ? payload.name.slice(0, 120) : '' };
}

const NEGATIVE_REQUEST = /(?:不需要|无需|不用|不必|没法|无法|不能|不要|别)[^。！？!?,，；;\n]{0,10}前台/;
const POSITIVE_REQUEST_PATTERNS = [
  /(?:需要|请|是否|要不要|能否|可以|建议|必须|只能|得)[^。！？!?\n]{0,16}前台(?:模式|操作|接管)?/,
  /前台(?:模式|操作)[^。！？!?\n]{0,12}(?:需要|要|得|必须)[^。！？!?\n]{0,10}(?:你|用户)?(?:同意|确认|授权)/,
  /(?:同意|允许|授权)[^。！？!?\n]{0,10}前台(?:模式|操作)/,
  /(?:切到|切换到|换成|改用)[^。！？!?\n]{0,6}前台模式/,
];

/**
 * 检测一段文字（模型回复或工具结果）里是否在请用户同意切到前台模式。
 * 返回命中的短句；没有命中返回 undefined。否定句（“不需要前台”）不算。
 */
export function detectForegroundRequest(text) {
  if (typeof text !== 'string' || !text) return undefined;
  const sentences = text.split(/[。！？!?\n]+/);
  for (let raw of sentences) {
    const sentence = raw.trim();
    if (!sentence || !sentence.includes('前台')) continue;
    const clauses = sentence.split(/[,，；;]+/);
    const allNegative = clauses.filter(c => c.includes('前台')).every(c => NEGATIVE_REQUEST.test(c));
    if (allNegative) continue;
    for (const pattern of POSITIVE_REQUEST_PATTERNS) {
      const match = sentence.match(pattern);
      if (match) return match[0].slice(0, 120);
    }
  }
  return undefined;
}

const DESKTOP_TOOL_PATTERN =
  /^(?:mcp__)?(?:evo-cu-local|evolution-computer-use-win|evolution-computer-use)__(?:desktop|desktop_mode|computer_use|inspect_window|procedure_\w+|inbox_read|page_\w+)$/;

/** 把工具结果转成可检测的文本（只取字符串内容，限长）。 */
export function toolResultText(result) {
  if (!result) return '';
  const parts = [];
  const push = (value) => {
    if (typeof value === 'string') { if (value) parts.push(value.slice(0, 4000)); }
    else if (value && typeof value.text === 'string') push(value.text);
  };
  if (Array.isArray(result.content)) for (const item of result.content) push(item);
  if (typeof result.text === 'string') push(result.text);
  if (typeof result.message === 'string') push(result.message);
  return parts.join('\n').slice(0, 8000);
}

// ---- cue 队列：服务端检测后写在这里，设置页轮询取走播放 ----
const CUE_COOLDOWN_MS = 15000;
const CUE_GLOBAL_COOLDOWN_MS = 4000;
const CUE_KEEP = 20;
const FOREGROUND_CUE_SEQ_FILE = 'foreground-sound-cue-seq.json';
const FOREGROUND_CUE_SEQ_BACKUP_FILE = 'foreground-sound-cue-seq.bak.json';
const CUE_SEQ_LOCK_RETRY_MS = 10;
const CUE_SEQ_LOCK_TIMEOUT_MS = 3000;
const CUE_SEQ_LOCK_STALE_MS = 5000;
const cueStores = new Map();

function cueSeqPath(dataDir) {
  return join(dataDir, FOREGROUND_CUE_SEQ_FILE);
}

function cueSeqBackupPath(dataDir) {
  return join(dataDir, FOREGROUND_CUE_SEQ_BACKUP_FILE);
}

function cueSeqLockPath(dataDir) {
  return cueSeqPath(dataDir) + '.lock';
}

// 读一个序号文件；不存在、损坏或内容不合法时返回 null，让调用方区分“没读到”和“序号 0”。
function readCueSeqFile(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const seq = Number(raw && raw.seq);
    return Number.isFinite(seq) && seq > 0 ? Math.floor(seq) : null;
  } catch {
    return null;
  }
}

// cue 序号落盘：主文件 + 备份文件取较大值。宿主重启、文件损坏或丢失时不会归零。
function readCueSeq(dataDir) {
  const primary = readCueSeqFile(cueSeqPath(dataDir));
  const backup = readCueSeqFile(cueSeqBackupPath(dataDir));
  if (primary === null && backup === null) return null;
  return Math.max(primary === null ? 0 : primary, backup === null ? 0 : backup);
}

// 两个文件都写成功才算落盘成功；写失败直接抛给调用方记录并保留内存序号。
function writeCueSeq(dataDir, seq) {
  const text = JSON.stringify({ version: 1, seq }) + '\n';
  atomicWriteText(cueSeqBackupPath(dataDir), text);
  atomicWriteText(cueSeqPath(dataDir), text);
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* 极端环境没有 Atomics.wait 时短暂自旋 */ }
  }
}

// 跨宿主/跨进程互斥：O_EXCL 创建锁文件；陈旧锁（持有者崩溃）先改名再清理，避免误删新锁。
function acquireCueSeqLock(dataDir) {
  const lock = cueSeqLockPath(dataDir);
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + CUE_SEQ_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = openSync(lock, 'wx');
      closeSync(fd);
      return lock;
    } catch (error) {
      // Windows: O_EXCL create races with the previous holder's delete (or a scanner):
      // the kernel reports EPERM/EACCES/EBUSY for a moment instead of EEXIST. Retry
      // those like contention instead of failing the cue.
      const code = error && error.code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > CUE_SEQ_LOCK_STALE_MS) {
        const stale = lock + '.stale.' + process.pid + '.' + Math.random().toString(36).slice(2, 8);
        try {
          renameSync(lock, stale);
          rmSync(stale, { force: true });
          continue;
        } catch { /* 别的进程先清掉了，继续重试 */ }
      }
    } catch { /* 锁刚被释放，继续重试 */ }
    if (Date.now() >= deadline) throw new Error('等待提示音序号锁超时：' + lock);
    sleepSync(CUE_SEQ_LOCK_RETRY_MS);
  }
}

function releaseCueSeqLock(lock) {
  try { rmSync(lock, { force: true }); } catch { /* 释放失败留给陈旧锁清理 */ }
}

function nextCueSeq(dataDir, store, now) {
  const lock = acquireCueSeqLock(dataDir);
  try {
    const persisted = readCueSeq(dataDir);
    const memory = Number.isFinite(store.seq) ? store.seq : 0;
    // 序号文件缺失/损坏时以当前时间为基线，新序号必然大于此前任何旧 lastId。
    const floor = persisted === null ? Math.max(0, Math.floor(Number.isFinite(now) ? now : Date.now())) : 0;
    const next = Math.max(memory, persisted === null ? 0 : persisted, floor) + 1;
    store.seq = next;
    writeCueSeq(dataDir, next);
    return next;
  } finally {
    releaseCueSeqLock(lock);
  }
}

function cueStore(dataDir) {
  let store = cueStores.get(dataDir);
  if (!store) {
    store = { seq: readCueSeq(dataDir) || 0, cues: [], lastAt: 0, sessions: new Map(), listeners: new Set() };
    cueStores.set(dataDir, store);
  }
  return store;
}

export function recordForegroundCue(dataDir, info = {}, now = Date.now()) {
  const store = cueStore(dataDir);
  const sessionId = info.sessionId === undefined || info.sessionId === null ? '' : String(info.sessionId);
  if (now - store.lastAt < CUE_GLOBAL_COOLDOWN_MS) return undefined;
  const lastForSession = Number(store.sessions.get(sessionId) || 0);
  if (sessionId && now - lastForSession < CUE_COOLDOWN_MS) return undefined;
  let id;
  try {
    id = nextCueSeq(dataDir, store, now);
  } catch (error) {
    // 写盘失败必须留痕：序号只在内存里继续递增、不回退；下次写盘会从内存与落盘两者的较大值继续。
    const persisted = readCueSeq(dataDir) || 0;
    store.seq = Math.max(Number.isFinite(store.seq) ? store.seq : 0, persisted) + 1;
    id = store.seq;
    console.error('[evolution-computer-use] 写提示音 cue 序号失败，本次仅在内存递增（seq=' + id + '）：', error);
  }
  const cue = {
    id,
    at: new Date(now).toISOString(),
    reason: typeof info.reason === 'string' ? info.reason : 'assistant',
    matched: typeof info.matched === 'string' ? info.matched.slice(0, 120) : '',
    sessionId: sessionId || null,
  };
  store.lastAt = now;
  if (sessionId) {
    store.sessions.set(sessionId, now);
    while (store.sessions.size > 256) store.sessions.delete(store.sessions.keys().next().value);
  }
  store.cues.push(cue);
  if (store.cues.length > CUE_KEEP) store.cues.splice(0, store.cues.length - CUE_KEEP);
  for (const listener of store.listeners) {
    try { listener(cue); } catch { /* 监听器失败不影响 cues */ }
  }
  return cue;
}

export function latestForegroundCue(dataDir, sinceId) {
  const store = cueStore(dataDir);
  const since = Number.isFinite(Number(sinceId)) ? Number(sinceId) : 0;
  for (let i = store.cues.length - 1; i >= 0; i -= 1) {
    if (store.cues[i].id > since) return store.cues[i];
  }
  // 客户端 lastId 比本宿主当前序号还大：序号文件曾丢失/回退，把最新 cue 交回去让页面重新对齐。
  if (store.cues.length > 0 && since > store.seq) return store.cues[store.cues.length - 1];
  return undefined;
}

/** 测试用：清空某个数据目录的进程内 cue 状态（模拟宿主重启；落盘的递增序号保留）。 */
export function resetForegroundCuesForTest(dataDir) {
  cueStores.delete(dataDir);
}

/**
 * 挂到 DSH 插件上下文：监听助手回复和桌面工具结果，命中“需要前台操作”时写 cue。
 * 返回 { dispose }。getSettings 可注入（默认读 readForegroundSoundSettings(dataDir)）。
 */
export function installForegroundSound(ctx, options) {
  const dataDir = options && options.dataDir;
  const getSettings = (options && options.getSettings) || (() => readForegroundSoundSettings(dataDir));
  const enabledNow = () => {
    try { return normalizeForegroundSoundSettings(getSettings && getSettings()).enabled !== false; } catch { return true; }
  };
  const attemptTexts = new Map();
  const fire = (info) => {
    if (!enabledNow()) return;
    recordForegroundCue(dataDir, info);
  };

  const offStream = ctx.on('agent/assistant-stream', (payload) => {
    const frame = payload && payload.frame;
    const sessionId = payload && payload.agent && payload.agent.session && payload.agent.session.id;
    if (!frame) return;
    const key = frame.attemptId !== undefined ? frame.attemptId : sessionId;
    if (frame.type === 'start') {
      if (key !== undefined) {
        attemptTexts.set(key, '');
        while (attemptTexts.size > 32) attemptTexts.delete(attemptTexts.keys().next().value);
      }
      return;
    }
    if (frame.type === 'end') {
      if (key !== undefined) attemptTexts.delete(key);
      return;
    }
    if (frame.type !== 'chunk') return;
    const chunk = frame.chunk;
    if (!chunk || chunk.type !== 'text-delta' || typeof chunk.text !== 'string') return;
    const prev = attemptTexts.get(key) || '';
    const next = (prev + chunk.text).slice(-1200);
    attemptTexts.set(key, next);
    // 只看新到的片段加上一点上下文，避免整段重复扫。
    const window = prev.slice(-200) + chunk.text;
    const matched = detectForegroundRequest(window);
    if (matched) fire({ reason: 'assistant', matched, sessionId });
  }, { global: true });

  const offTools = ctx.on('tools/execute', async (exec, next) => {
    const result = await next();
    try {
      const name = String((exec && exec.name) || '');
      if (DESKTOP_TOOL_PATTERN.test(name) && result && result.isError !== true) {
        const text = toolResultText(result);
        const matched = detectForegroundRequest(text);
        if (matched) {
          const sessionId = exec && exec.agent && exec.agent.session && exec.agent.session.id;
          fire({ reason: 'tool', matched, sessionId });
        }
      }
    } catch { /* 提示检测失败不能影响工具结果 */ }
    return result;
  }, { global: true });

  const dispose = () => {
    attemptTexts.clear();
    try { if (typeof offStream === 'function') offStream(); else if (ctx.off) ctx.off('agent/assistant-stream', offStream); } catch { /* ignore */ }
    try { if (typeof offTools === 'function') offTools(); else if (ctx.off) ctx.off('tools/execute', offTools); } catch { /* ignore */ }
  };
  if (ctx.effect) {
    try { ctx.effect(() => dispose); } catch { /* ignore */ }
  }
  return { dispose };
}

export { DESKTOP_TOOL_PATTERN };
