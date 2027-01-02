/**
 * 设置页的本机接口：桌面模式、三窗外观、字体上传、窗口捕捉与按应用策略。
 *
 * 路径都在 /api/dsh-evolution-desktop-mode 下，由 lib/index.js 用 exact 路由注册；
 * exact 只按 pathname 匹配，所以 DELETE /fonts?file=... 也能命中 /fonts。
 * 所有写盘都走 settings.js 的原子写，任何错误都回 { ok:false, message }，不往外抛。
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FOREGROUND_SOUND_PRESETS,
  FOREGROUND_SOUND_UPLOAD_MAX_CHARS,
  customForegroundSoundPath,
  decodeCustomSoundUpload,
  foregroundSoundSettingsPath,
  hasCustomForegroundSound,
  latestForegroundCue,
  normalizeForegroundSoundSettings,
  readForegroundSoundSettings,
  resolveForegroundSoundFile,
  saveCustomForegroundSound,
  sniffWav,
  writeForegroundSoundSettings,
} from './foreground-sound.mjs';
import {
  FONT_EXTENSIONS,
  FONT_MAX_BYTES,
  appearanceFromLegacyOverlay,
  atomicWriteJson,
  ensureDir,
  fontFileName,
  generateBridgePairingToken,
  isFreeFamily,
  legacyOverlayFromAppearance,
  legacyOverlayFromConfig,
  mergeAppearance,
  normalizeBrowserBridgePref,
  normalizeLegacyOverlay,
  normalizePolicies,
  parseAppearance,
  parsePolicies,
  preservePolicyMaxMode,
  readJsonFile,
  sanitizeFontName,
  sniffFont,
  validatePoliciesPayload,
} from './settings.js';

const MODES = ['off', 'background', 'session', 'foreground'];
const SCRIPT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts');
const WINDOWS_SCRIPT = join(SCRIPT_DIR, 'window-picker.ps1');
const FONTS_SCRIPT = join(SCRIPT_DIR, 'fonts.ps1');
const WINDOW_CACHE_MS = 3000;
const WINDOW_LIMIT = 60;
const SMALL_BODY = 64 * 1024;
const FONT_BODY = 12 * 1024 * 1024;
const INSTALLED_FONT_CACHE_MS = 5 * 60 * 1000;

/** 数据目录：默认 ~/.evolution-computer-use；EVOCU_DATA_DIR 留给测试注入临时目录。 */
export function defaultDataDir() {
  return process.env.EVOCU_DATA_DIR || join(homedir(), '.evolution-computer-use');
}

/** 统一响应：JSON + 不缓存（设置页每次都要看最新值）。 */
export function writeJson(res, status, payload) {
  try {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(JSON.stringify(payload));
  } catch (error) {
    console.error('[evolution-desktop-mode] 写响应失败：', error);
  }
}

const messageOf = (error) => String((error && error.message) || error || '未知错误').slice(0, 400);

/** 只读方法不改状态，跨站也能回结果（响应受 CORS 限制，读不到内容）。 */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * 写接口的跨站防护。这些接口只在本机回环上，没有会话凭据，所以只要发现「跨站」的明确证据就拒绝：
 *  - Sec-Fetch-Site 为 cross-site / same-site（浏览器对跨站请求一定会带）；
 *  - Origin 存在但与本机 Host 不一致，或为不透明来源 "null"（沙箱 iframe / file://）。
 * 没有这两个头（命令行、同源以外的非浏览器客户端）不算跨站证据，放行——威胁模型是「用户浏览器里的页面发起的 CSRF」。
 */
function isLoopbackHost(rawHost) {
  if (typeof rawHost !== 'string' || !rawHost) return false;
  try {
    const parsed = new URL('http://' + rawHost);
    const h = parsed.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
  } catch {
    return false;
  }
}

function sameOrigin(req) {
  const headers = req.headers || {};
  const hostHeader = typeof headers.host === 'string' ? headers.host : '';
  if (hostHeader && !isLoopbackHost(hostHeader)) return false;
  const site = headers['sec-fetch-site'];
  if (typeof site === 'string') {
    const value = site.toLowerCase();
    if (value === 'cross-site' || value === 'same-site') return false;
  }
  const origin = headers.origin;
  if (typeof origin === 'string' && origin) {
    if (origin === 'null') return false;
    let host;
    try { host = new URL(origin).host; } catch { return false; }
    if (!hostHeader || host !== hostHeader) return false;
  }
  return true;
}

/** 读请求体（带上限，字体上传要能过 8MB）；返回 { ok, value } 或 { ok:false, message, status }。 */
function readBody(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    req.on('data', (chunk) => {
      if (done) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        if (typeof req.resume === 'function') req.resume();
        finish({ ok: false, status: 413, message: '请求体过大' });
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (done) return;
      const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '');
      try {
        finish({ ok: true, value: text ? JSON.parse(text) : {} });
      } catch {
        finish({ ok: false, status: 400, message: '请求体不是合法 JSON' });
      }
    });
    req.on('error', () => finish({ ok: false, status: 400, message: '读取请求体失败' }));
  });
}

/** 跑 PowerShell 脚本；stdout 交给调用方解析，失败带 stderr 片段。 */
function runPowerShell(args, timeoutMs) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      resolve({ ok: false, message: '当前系统不是 Windows' });
      return;
    }
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'].concat(args),
        { timeout: timeoutMs || 20000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' },
        (error, stdout, stderr) => {
          if (error) {
            const detail = String(stderr || error.message || error).trim();
            resolve({ ok: false, message: detail.slice(0, 400) || 'PowerShell 执行失败' });
            return;
          }
          resolve({ ok: true, text: String(stdout || '') });
        }
      );
    } catch (error) {
      resolve({ ok: false, message: messageOf(error) });
    }
  });
}

function parseScriptJson(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim();
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** 原子写二进制（字体文件）：同目录 .tmp + rename。 */
function atomicWriteFile(file, buffer) {
  ensureDir(dirname(file));
  const tmp = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
  try {
    writeFileSync(tmp, buffer);
    renameSync(tmp, file);
    return true;
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 临时文件清不掉就忽略，别掩盖原始错误 */
    }
    throw error;
  }
}

/**
 * 建一套接口。
 * options.config：插件 Config 的值（文件缺失时的兜底默认）；
 * options.dataDir：覆盖数据目录（测试用）；
 * options.onOverlayChanged：浮窗设置写完后的回调（activity.mjs 需要 publish）。
 * options.sessionEnv：测试注入子会话环境模块（默认懒加载 build 产物 lib/desktop/sessionEnv.js）。
   * options.sessionControl：宿主注入的活动子会话控制（preview(visible), stop()）；没有子会话时不要传。
 */
export function createSettingsApi(options) {
  const opts = options || {};
  const config = opts.config || {};
  const dataDir = opts.dataDir || defaultDataDir();
  const appearanceFile = process.env.EVOCU_APPEARANCE_FILE || join(dataDir, 'appearance.json');
  const modeFile = join(dataDir, 'desktop-mode.json');
  const settingsFile = join(dataDir, 'activity-settings.json');
  const policiesFile = join(dataDir, 'app-policies.json');
  const fontsDir = join(dataDir, 'fonts');
  const activityFile = join(dataDir, 'activity.json');
  const foregroundSoundFile = foregroundSoundSettingsPath(dataDir);

  let notify = typeof opts.onOverlayChanged === 'function' ? opts.onOverlayChanged : () => {};

  function readAppearance() {
    return parseAppearance(readJsonFile(appearanceFile));
  }

  function readFileMode() {
    const raw = readJsonFile(modeFile);
    const mode = raw && raw.desktopMode;
    return MODES.includes(mode) ? mode : undefined;
  }

  function currentMode() {
    const file = readFileMode();
    if (file !== undefined) return file;
    return MODES.includes(config.desktopMode) ? config.desktopMode : 'background';
  }

  function readLegacySettings() {
    return readJsonFile(settingsFile);
  }

  function currentOverlay() {
    const raw = readLegacySettings();
    // 兼容旧行为：没有旧设置文件时，浮窗开关沿用 Config 的 overlayEnabled 默认值。
    const enabled =
      raw === undefined || raw === null ? config.overlayEnabled !== false : raw.overlayEnabled !== false;
    return legacyOverlayFromAppearance(readAppearance(), enabled);
  }

  function getPolicies() {
    return normalizePolicies(readJsonFile(policiesFile));
  }

  /** 写 appearance.json，并同步旧的 activity-settings.json（浮窗助手兼容旧版读取）。 */
  function writeAppearance(next) {
    const clean = parseAppearance(next);
    atomicWriteJson(appearanceFile, clean);
    try {
      const enabled = currentOverlay().overlayEnabled;
      atomicWriteJson(settingsFile, legacyOverlayFromAppearance(clean, enabled));
    } catch (error) {
      console.error('[evolution-desktop-mode] 同步 activity-settings.json 失败：', error);
    }
    return clean;
  }

  function writeOverlayLegacy(overlay) {
    const legacy = normalizeLegacyOverlay(overlay);
    const next = appearanceFromLegacyOverlay(readAppearance(), legacy);
    atomicWriteJson(appearanceFile, next);
    atomicWriteJson(settingsFile, legacy);
    return { overlay: legacyOverlayFromAppearance(next, legacy.overlayEnabled), appearance: next };
  }

  function writeMode(mode) {
    atomicWriteJson(modeFile, { desktopMode: mode });
  }

  /** 写不了模式文件就如实回 500，不能把“没保存”说成 saved-only。 */
  function replySavedOnly(res, mode, message) {
    try {
      writeMode(mode);
    } catch (error) {
      console.error('[evolution-desktop-mode] 写模式文件失败：', error);
      writeJson(res, 500, { ok: false, message: '写入模式文件失败' });
      return;
    }
    writeJson(res, 200, { ok: true, value: { desktopMode: mode, overlay: currentOverlay(), transport: 'saved-only', ...(message === undefined ? {} : { message }) } });
  }

  /** 首次运行：补文件。已有文件绝不覆盖用户的选择。 */
  function init() {
    ensureDir(dataDir);
    const legacy = readLegacySettings();
    if (!existsSync(appearanceFile)) {
      // 没有旧设置时沿用 Config 的浮窗默认值，保持 /read 在全新安装上的旧行为。
      const seed = legacy === undefined ? legacyOverlayFromConfig(config) : normalizeLegacyOverlay(legacy);
      atomicWriteJson(appearanceFile, appearanceFromLegacyOverlay(parseAppearance(undefined), seed));
    }
    if (legacy === undefined) {
      atomicWriteJson(settingsFile, currentOverlay());
    }
  }

  // --- 字体 ---------------------------------------------------------------

  function installedFamilies() {
    return runPowerShell([FONTS_SCRIPT, '-Mode', 'installed'], 20000).then((result) => {
      if (!result.ok) return { ok: false, message: result.message, families: [] };
      const parsed = parseScriptJson(result.text);
      const families = Array.isArray(parsed && parsed.families) ? parsed.families.filter((name) => typeof name === 'string' && name.trim()) : [];
      return { ok: true, families };
    });
  }

  function uploadedFiles() {
    try {
      if (!existsSync(fontsDir)) return [];
      return readdirSync(fontsDir)
        .filter((name) => FONT_EXTENSIONS.includes(extname(name).toLowerCase()))
        .map((name) => ({ file: name, path: join(fontsDir, name) }))
        .sort((a, b) => a.file.localeCompare(b.file));
    } catch (error) {
      console.error('[evolution-desktop-mode] 读字体目录失败：', error);
      return [];
    }
  }

  function fallbackFamily(file) {
    const stem = basename(file, extname(file)).replace(/-\d{9,}$/, '').replace(/[-_]+/g, ' ').trim();
    return stem || basename(file);
  }

  /** 上传字体的家族名：PowerShell PrivateFontCollection 解析，失败退回文件名。 */
  function readFontFamily(file) {
    return runPowerShell([FONTS_SCRIPT, '-Mode', 'family', '-File', file], 15000).then((result) => {
      if (!result.ok) return fallbackFamily(file);
      const parsed = parseScriptJson(result.text);
      const family = parsed && typeof parsed.family === 'string' ? parsed.family.trim() : '';
      return family || fallbackFamily(file);
    });
  }

  /** uploaded：[{ file, family }]，逐个调用 -Mode family，避免 PowerShell -File 数组绑定丢弃第 2 个及以后的参数。 */
  async function uploadedFamilies() {
    const files = uploadedFiles();
    if (!files.length) return [];
    const results = [];
    for (const item of files) {
      const family = await readFontFamily(item.path);
      results.push({ file: item.file, family: family || fallbackFamily(item.file) });
    }
    return results;
  }

  // --- 窗口捕捉 -----------------------------------------------------------

  let windowCache = { at: 0, windows: [] };

  function cleanWindow(item) {
    if (!item || typeof item !== 'object') return undefined;
    const hwnd = Number(item.hwnd);
    if (!Number.isFinite(hwnd) || hwnd <= 0) return undefined;
    const toInt = (value) => (Number.isFinite(Number(value)) ? Math.round(Number(value)) : 0);
    return {
      hwnd,
      pid: toInt(item.pid),
      exe: typeof item.exe === 'string' ? item.exe : '',
      title: typeof item.title === 'string' ? item.title : '',
      minimized: item.minimized === true,
      width: toInt(item.width),
      height: toInt(item.height),
      thumbnail: typeof item.thumbnail === 'string' ? item.thumbnail : '',
    };
  }

  async function listWindows(force) {
    const now = Date.now();
    if (!force && windowCache.windows.length && now - windowCache.at < WINDOW_CACHE_MS) {
      return { ok: true, windows: windowCache.windows };
    }
    const result = await runPowerShell([WINDOWS_SCRIPT, '-Thumbs', '-Limit', String(WINDOW_LIMIT)], 25000);
    if (!result.ok) return { ok: false, message: '枚举窗口失败：' + result.message };
    const parsed = parseScriptJson(result.text);
    if (!parsed || !Array.isArray(parsed.windows)) return { ok: false, message: '窗口脚本输出不是预期的 JSON' };
    const windows = parsed.windows.map(cleanWindow).filter(Boolean).slice(0, WINDOW_LIMIT);
    windowCache = { at: now, windows };
    return { ok: true, windows };
  }

  // --- 路由 ---------------------------------------------------------------

  async function readRoute(req, res) {
    if ((req.method || 'GET').toUpperCase() !== 'GET') {
      writeJson(res, 405, { ok: false, message: 'method not allowed' });
      return;
    }
    let runtimeMode;
    try {
      const control = await desktopModeControlOf('get');
      if (control && typeof control.getDesktopMode === 'function') runtimeMode = await control.getDesktopMode();
    } catch { /* runtime mode is optional; the saved mode still answers the settings page */ }
    writeJson(res, 200, { ok: true, value: { desktopMode: currentMode(), overlay: currentOverlay(), ...(runtimeMode === undefined ? {} : { runtimeMode }) } });
  }

  async function setRoute(req, res) {
    if ((req.method || 'GET').toUpperCase() !== 'POST') {
      writeJson(res, 405, { ok: false, message: 'method not allowed' });
      return;
    }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) {
      writeJson(res, body.status || 400, { ok: false, message: body.message });
      return;
    }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : null;
    if (!payload) {
      writeJson(res, 400, { ok: false, message: '请求体必须是 JSON 对象' });
      return;
    }
    const mode = payload.desktopMode;
    if (payload && payload.overlay !== undefined && (typeof payload.overlay !== 'object' || payload.overlay === null)) {
      writeJson(res, 400, { ok: false, message: 'overlay 必须是个对象' });
      return;
    }
    if (payload && payload.overlay !== undefined) {
      let next;
      try {
        next = writeOverlayLegacy(Object.assign({}, currentOverlay(), payload.overlay));
      } catch (error) {
        console.error('[evolution-desktop-mode] 写浮窗设置失败：', error);
        writeJson(res, 500, { ok: false, message: '写入浮窗设置失败' });
        return;
      }
      try {
        notify();
      } catch {
        /* 浮窗刷新失败不影响保存结果 */
      }
      if (mode === undefined) {
        writeJson(res, 200, { ok: true, value: { overlay: next.overlay } });
        return;
      }
    }
    if (mode === undefined) {
      writeJson(res, 200, { ok: true, value: { overlay: currentOverlay() } });
      return;
    }
    if (!MODES.includes(mode)) {
      writeJson(res, 400, { ok: false, message: 'mode 只能是 off、background、session、foreground' });
      return;
    }
    let control;
    try { control = await desktopModeControlOf('set'); } catch { control = undefined; }
    if (control && typeof control.setDesktopMode === 'function') {
      let result;
      const timeoutMs = typeof opts.desktopModeTimeoutMs === 'number' && opts.desktopModeTimeoutMs > 0 ? opts.desktopModeTimeoutMs : 15_000;
      const abort = new AbortController();
      let timer;
      try {
        result = await Promise.race([
          Promise.resolve().then(() => control.setDesktopMode(mode, { signal: abort.signal, timeoutMs })),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              abort.abort();
              reject(Object.assign(new Error('切换桌面模式超时。'), { code: 'ETIMEDOUT' }));
            }, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : undefined;
        const status = error && typeof error === 'object' ? error.statusCode : undefined;
        const bridgeGone = code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENOENT' || code === 'ENOSYS'
          || code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED'
          || status === 404 || status === 405 || status === 501;
        if (bridgeGone) {
          replySavedOnly(res, mode);
          return;
        }
        if (status === 409) {
          replySavedOnly(res, mode, '上一次切换还没结束，请稍后再试。');
          return;
        }
        if (code === 'ETIMEDOUT') {
          replySavedOnly(res, mode, '切换桌面模式超时，请求已中止，真实结果未知；请稍后在设置页查看实际模式。');
          return;
        }
        writeJson(res, 502, { ok: false, message: '切换桌面模式失败：' + messageOf(error) });
        return;
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (!result || result.ok !== true) {
        writeJson(res, 502, { ok: false, message: (result && result.message) || '切换桌面模式失败。', ...(result && result.desktopMode ? { desktopMode: result.desktopMode } : {}) });
        return;
      }
      try { writeMode(mode); } catch (error) { console.error('[evolution-desktop-mode] 写模式文件失败：', error); }
      writeJson(res, 200, { ok: true, value: { desktopMode: result.desktopMode || mode, overlay: currentOverlay(), transport: 'control' } });
      return;
    }
    replySavedOnly(res, mode);
  }

  async function appearanceRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'GET') {
      writeJson(res, 200, { ok: true, value: readAppearance() });
      return;
    }
    if (method !== 'POST') {
      writeJson(res, 405, { ok: false, message: 'method not allowed' });
      return;
    }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) {
      writeJson(res, body.status || 400, { ok: false, message: body.message });
      return;
    }
    if (!body.value || typeof body.value !== 'object' || Array.isArray(body.value)) {
      writeJson(res, 400, { ok: false, message: '请求体必须是 JSON 对象' });
      return;
    }
    let next;
    try {
      next = writeAppearance(mergeAppearance(readAppearance(), body.value));
    } catch (error) {
      console.error('[evolution-desktop-mode] 写 appearance.json 失败：', error);
      writeJson(res, 500, { ok: false, message: '写入外观设置失败：' + messageOf(error) });
      return;
    }
    try {
      notify();
    } catch {
      /* 同 /set：浮窗刷新失败不影响保存结果 */
    }
    writeJson(res, 200, { ok: true, value: next });
  }

  async function fontsRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'DELETE') {
      const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
      const file = url.searchParams.get('file') || '';
      deleteFont(res, file);
      return;
    }
    if (method === 'GET') {
      // GET 也会跑 PowerShell 读系统字体与上传字体的家族名：与 /apps 一样要求同源。
      if (!sameOrigin(req)) {
        writeJson(res, 403, { ok: false, message: 'forbidden' });
        return;
      }
      const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
      const force = url.searchParams.get('refresh') === '1';
      if (force || !installedCache.families.length || Date.now() - installedCache.at > INSTALLED_FONT_CACHE_MS) {
        const installed = await installedFamilies();
        if (!installed.ok) {
          writeJson(res, 500, { ok: false, message: '读取系统字体失败：' + installed.message });
          return;
        }
        const unique = Array.from(new Set(installed.families.map((name) => name.trim()))).sort((a, b) => a.localeCompare(b));
        installedCache = { at: Date.now(), families: unique };
      }
      writeJson(res, 200, {
        ok: true,
        value: {
          installed: installedCache.families.map((family) => ({ family, free: isFreeFamily(family) })),
          uploaded: await uploadedFamilies(),
        },
      });
      return;
    }
    if (method !== 'POST') {
      writeJson(res, 405, { ok: false, message: 'method not allowed' });
      return;
    }
    await uploadFont(req, res);
  }

  function deleteFont(res, rawName) {
    const name = basename(String(rawName || '').replace(/\\/g, '/'));
    if (!name || name === '.' || name === '..' || name.indexOf('/') >= 0 || name.indexOf('\\') >= 0) {
      writeJson(res, 400, { ok: false, message: '缺少要删除的字体文件名' });
      return;
    }
    if (!FONT_EXTENSIONS.includes(extname(name).toLowerCase())) {
      writeJson(res, 400, { ok: false, message: '只允许删除字体文件（.ttf/.otf）' });
      return;
    }
    const file = join(fontsDir, name);
    try {
      if (!existsSync(file) || !statSync(file).isFile()) {
        writeJson(res, 404, { ok: false, message: '字体文件不存在' });
        return;
      }
      unlinkSync(file);
      writeJson(res, 200, { ok: true, value: { deleted: name } });
    } catch (error) {
      writeJson(res, 500, { ok: false, message: '删除字体失败：' + messageOf(error) });
    }
  }

  async function fontsDeleteRoute(req, res) {
    if ((req.method || 'GET').toUpperCase() !== 'POST') {
      writeJson(res, 405, { ok: false, message: 'method not allowed' });
      return;
    }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) {
      writeJson(res, body.status || 400, { ok: false, message: body.message });
      return;
    }
    deleteFont(res, body.value && body.value.file);
  }

  async function uploadFont(req, res) {
    const body = await readBody(req, FONT_BODY);
    if (!body.ok) {
      writeJson(res, body.status || 400, { ok: false, message: body.message });
      return;
    }
    const payload = body.value || {};
    const name = typeof payload.name === 'string' ? payload.name.trim() : '';
    if (!name) {
      writeJson(res, 400, { ok: false, message: '缺少字体文件名' });
      return;
    }
    // 先按原始扩展名把关：sanitizeFontName 会把陌生扩展名兜底成 .ttf，不能拿它做白名单判断。
    if (!FONT_EXTENSIONS.includes(extname(name).toLowerCase())) {
      writeJson(res, 400, { ok: false, message: '只支持 .ttf / .otf 字体' });
      return;
    }
    const sanitized = sanitizeFontName(name);
    if (typeof payload.dataBase64 !== 'string' || !payload.dataBase64.trim()) {
      writeJson(res, 400, { ok: false, message: '缺少字体文件内容' });
      return;
    }
    const comma = payload.dataBase64.indexOf(',');
    const base64 = (comma >= 0 ? payload.dataBase64.slice(comma + 1) : payload.dataBase64).replace(/\s+/g, '');
    if (!base64 || !/^[A-Za-z0-9+/=]+$/.test(base64)) {
      writeJson(res, 400, { ok: false, message: '字体内容不是合法的 base64' });
      return;
    }
    const buffer = Buffer.from(base64, 'base64');
    if (!buffer.length) {
      writeJson(res, 400, { ok: false, message: '字体内容为空' });
      return;
    }
    if (buffer.length > FONT_MAX_BYTES) {
      writeJson(res, 413, { ok: false, message: '字体文件不能超过 8MB' });
      return;
    }
    if (!sniffFont(buffer)) {
      writeJson(res, 400, { ok: false, message: '文件不是有效的 TTF/OTF 字体' });
      return;
    }
    const file = fontFileName(name);
    try {
      atomicWriteFile(join(fontsDir, file), buffer);
    } catch (error) {
      writeJson(res, 500, { ok: false, message: '保存字体失败：' + messageOf(error) });
      return;
    }
    const family = await readFontFamily(join(fontsDir, file));
    writeJson(res, 200, { ok: true, value: { file, family } });
  }

  async function appsRoute(req, res) {
    if ((req.method || 'GET').toUpperCase() !== 'GET') {
      writeJson(res, 405, { ok: false, message: 'method not allowed' });
      return;
    }
    if (!sameOrigin(req)) {
      writeJson(res, 403, { ok: false, message: 'forbidden' });
      return;
    }
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
    const force = url.searchParams.get('refresh') === '1';
    const windows = await listWindows(force);
    if (!windows.ok) {
      writeJson(res, 500, { ok: false, message: windows.message });
      return;
    }
    writeJson(res, 200, { ok: true, value: { windows: windows.windows, policies: getPolicies() } });
  }

  async function policiesRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'GET') {
      writeJson(res, 200, { ok: true, value: getPolicies() });
      return;
    }
    if (method !== 'POST') {
      writeJson(res, 405, { ok: false, message: 'method not allowed' });
      return;
    }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) {
      writeJson(res, body.status || 400, { ok: false, message: body.message });
      return;
    }
    const checked = validatePoliciesPayload(body.value);
    if (!checked.ok) {
      writeJson(res, 400, { ok: false, message: checked.message });
      return;
    }
    let value;
    try {
      value = preservePolicyMaxMode(checked.value, getPolicies());
      atomicWriteJson(policiesFile, value);
    } catch (error) {
      writeJson(res, 500, { ok: false, message: '保存按应用策略失败：' + messageOf(error) });
      return;
    }
    writeJson(res, 200, { ok: true, value });
  }

  /** 子会话环境模块：默认懒加载 build 产物；测试用 options.sessionEnv 注入，不跑真实探测/修复。 */
  async function sessionEnvModule() {
    const injected = opts.sessionEnvModule || opts.sessionEnv;
    if (injected) return injected;
    return import('../../lib/desktop/sessionEnv.js');
  }

  async function sessionStatusRoute(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      writeJson(res, 405, { ok: false, message: 'method not allowed' });
      return;
    }
    // GET 不在 guarded 的写方法跨站检查里，这里自己补上：sub-session 状态也只在同源下可读。
    if (!sameOrigin(req)) {
      writeJson(res, 403, { ok: false, message: '拒绝跨站请求' });
      return;
    }
    try {
      const mod = await sessionEnvModule();
      const report = await mod.probeSessionEnv();
      // running 只认活动子会话自己的控制桥；常驻预览控制桥不算「运行中的子会话」。
      const active = await sessionControlOf(false);
      writeJson(res, 200, { ok: true, value: report, running: Boolean(active) });
    } catch (error) {
      writeJson(res, 500, { ok: false, message: '子会话环境检查失败：' + messageOf(error) });
    }
  }

  async function sessionRepairRoute(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'POST') {
      writeJson(res, 405, { ok: false, message: 'method not allowed' });
      return;
    }
    if (!sameOrigin(req)) {
      writeJson(res, 403, { ok: false, message: '拒绝跨站请求' });
      return;
    }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) {
      writeJson(res, body.status || 400, { ok: false, message: body.message });
      return;
    }
    const payload = body.value;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      writeJson(res, 400, { ok: false, message: '请求体必须是 JSON 对象' });
      return;
    }
    let mod;
    try {
      mod = await sessionEnvModule();
    } catch (error) {
      writeJson(res, 500, { ok: false, message: '子会话环境模块加载失败：' + messageOf(error) });
      return;
    }
    // 显式 confirm:true 门禁：缺 confirm / 不是布尔 true 都在调用 repairSessionEnv 前拒绝。
    if (payload.confirm !== true) {
      writeJson(res, 400, { ok: false, status: 'refused', message: mod.SESSION_ENV_CONFIRM_REQUIRED_MESSAGE });
      return;
    }
    const frameRate = payload.frameRate;
    if (frameRate !== undefined && frameRate !== 30 && frameRate !== 60 && frameRate !== 120) {
      writeJson(res, 400, { ok: false, message: 'frameRate 只能是 30、60 或 120' });
      return;
    }
    try {
      const args = { confirm: true, ...(frameRate === undefined ? {} : { frameRate }) };
      const result = await mod.repairSessionEnv(args);
      writeJson(res, 200, { ok: Boolean(result.ok), status: result.status, message: result.message, value: result });
    } catch (error) {
      writeJson(res, 500, { ok: false, message: '子会话环境修复失败：' + messageOf(error) });
    }
  }

  /** 子会话预览/停止：活动子会话归 computer.ts 的 sessionHost 所有。options.sessionControl 是测试注入；
   * 生产里在同一个 dataDir 的 session-control.json 描述符找到 CLI 进程起的本机控制桥。 */
  async function sessionControlOf(includePreviewFallback = true) {
    if (opts.sessionControl) return opts.sessionControl;
    if (typeof opts.sessionControlResolver === 'function') {
      try { return await opts.sessionControlResolver({ dataDir }); } catch { return undefined; }
    }
    try {
      const mod = await import('../../lib/desktop/sessionControl.js');
      if (typeof mod.resolveSessionControl === 'function') {
        const active = await mod.resolveSessionControl({ dataDir });
        if (active) return active;
      }
      if (includePreviewFallback && typeof mod.resolvePreviewSessionControl === 'function') {
        return await mod.resolvePreviewSessionControl({ dataDir });
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** 切换/读取桌面模式优先走常驻预览桥：它一直持有 computer，且活动会话桥可能只有 preview/stop。
   *  need 指明调用方要用的方法：只有挂上对应方法的桥才会被选中。 */
  async function desktopModeControlOf(need) {
    if (opts.sessionControl) return opts.sessionControl;
    if (typeof opts.sessionControlResolver === 'function') {
      try { return await opts.sessionControlResolver({ dataDir }); } catch { return undefined; }
    }
    const method = need === 'get' ? 'getDesktopMode' : 'setDesktopMode';
    try {
      const mod = await import('../../lib/desktop/sessionControl.js');
      const candidates = [];
      if (typeof mod.resolvePreviewSessionControl === 'function') {
        try { candidates.push(await mod.resolvePreviewSessionControl({ dataDir })); } catch { /* 继续找活动会话桥 */ }
      }
      if (typeof mod.resolveSessionControl === 'function') {
        try { candidates.push(await mod.resolveSessionControl({ dataDir })); } catch { /* 没有可用的桥 */ }
      }
      return candidates.find(control => control && typeof control[method] === 'function');
    } catch {
      return undefined;
    }
  }

  async function sessionPreviewRoute(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    if (!sameOrigin(req)) { writeJson(res, 403, { ok: false, message: '拒绝跨站请求' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { writeJson(res, 400, { ok: false, message: '请求体必须是 JSON 对象' }); return; }
    if (typeof payload.visible !== 'boolean') { writeJson(res, 400, { ok: false, message: 'visible 必须是布尔值' }); return; }
    const hasFps = payload.fps !== undefined;
    if (hasFps && (typeof payload.fps !== 'number' || !Number.isInteger(payload.fps) || (payload.fps !== 0 && payload.fps !== 30 && payload.fps !== 60 && payload.fps !== 120))) {
      writeJson(res, 400, { ok: false, message: '预览帧率非法：只允许 0、30、60、120。' });
      return;
    }
    const control = await sessionControlOf();
    if (!control || typeof control.preview !== 'function') {
      writeJson(res, 400, { ok: false, status: 'not-running', message: '当前没有正在运行的子会话。' });
      return;
    }
    try {
      const value = hasFps ? await control.preview(payload.visible, payload.fps) : await control.preview(payload.visible);
      writeJson(res, 200, { ok: true, value });
    } catch (error) {
      writeJson(res, 400, { ok: false, status: 'invalid-state', message: '子会话预览失败：' + messageOf(error) });
    }
  }

  async function sessionStopRoute(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    if (!sameOrigin(req)) { writeJson(res, 403, { ok: false, message: '拒绝跨站请求' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { writeJson(res, 400, { ok: false, message: '请求体必须是 JSON 对象' }); return; }
    if (payload.confirm !== true) { writeJson(res, 400, { ok: false, status: 'refused', message: '停止子会话需要明确确认：请带 confirm: true。' }); return; }
    const control = await sessionControlOf();
    if (!control || typeof control.stop !== 'function') {
      writeJson(res, 400, { ok: false, status: 'not-running', message: '当前没有正在运行的子会话。' });
      return;
    }
    try {
      const result = await control.stop();
      if (result?.ok === false || result?.status === 'not-running') {
        writeJson(res, 400, { ok: false, status: 'not-running', message: result?.message || '当前没有正在运行的子会话。', value: result });
        return;
      }
      writeJson(res, 200, { ok: Boolean(result?.ok ?? true), ...(result?.status === undefined ? {} : { status: result.status }), ...(result?.message === undefined ? {} : { message: result.message }), value: result });
    } catch (error) {
      writeJson(res, 400, { ok: false, status: 'invalid-state', message: '子会话停止失败：' + messageOf(error) });
    }
  }

  /** “需要前台操作”提示音：读设置、改设置、取当前音频、探测 cue、上传自定义 WAV。 */
  async function foregroundSoundRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
    if (method === 'GET') {
      const since = Number(url.searchParams.get('since') || 0);
      const cue = latestForegroundCue(dataDir, Number.isFinite(since) ? since : 0);
      const settings = readForegroundSoundSettings(dataDir);
      writeJson(res, 200, {
        ok: true,
        value: {
          settings,
          presets: FOREGROUND_SOUND_PRESETS,
          hasCustom: hasCustomForegroundSound(dataDir),
          cue: cue || null,
        },
      });
      return;
    }
    if (method === 'POST') {
      const body = await readBody(req, SMALL_BODY);
      if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
      const value = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : null;
      if (!value) { writeJson(res, 400, { ok: false, message: '请求体必须是 JSON 对象' }); return; }
      if (value.mode === 'custom' && !hasCustomForegroundSound(dataDir)) {
        writeJson(res, 400, { ok: false, message: '还没有上传自定义提示音，请先选择 WAV 文件上传。' });
        return;
      }
      if (value.volume !== undefined && (typeof value.volume !== 'number' || !Number.isFinite(value.volume) || value.volume < 0 || value.volume > 1)) {
        writeJson(res, 400, { ok: false, message: '音量必须在 0 到 1 之间。' });
        return;
      }
      if (value.mode !== undefined && !['builtin', 'custom'].includes(value.mode)) {
        writeJson(res, 400, { ok: false, message: 'mode 只能是 builtin 或 custom。' });
        return;
      }
      if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
        writeJson(res, 400, { ok: false, message: 'enabled 必须是布尔值。' });
        return;
      }
      if (value.preset !== undefined && !FOREGROUND_SOUND_PRESETS.some((p) => p.id === value.preset)) {
        writeJson(res, 400, { ok: false, message: '未知的提示音预设。' });
        return;
      }
      let next;
      try {
        next = writeForegroundSoundSettings(dataDir, { ...readForegroundSoundSettings(dataDir), ...value });
      } catch (error) {
        console.error('[evolution-desktop-mode] 写 foreground-sound.json 失败：', error);
        writeJson(res, 500, { ok: false, message: '写入提示音设置失败：' + messageOf(error) });
        return;
      }
      writeJson(res, 200, { ok: true, value: next, presets: FOREGROUND_SOUND_PRESETS, hasCustom: hasCustomForegroundSound(dataDir) });
      return;
    }
    writeJson(res, 405, { ok: false, message: 'method not allowed' });
  }

  async function foregroundSoundAudioRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    if (!sameOrigin(req)) { writeJson(res, 403, { ok: false, message: 'forbidden' }); return; }
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
    const wanted = url.searchParams.get('preset');
    const settings = readForegroundSoundSettings(dataDir);
    let file;
    if (wanted) {
      const preset = FOREGROUND_SOUND_PRESETS.find((item) => item.id === wanted);
      if (!preset) { writeJson(res, 404, { ok: false, message: '没有这个内置提示音。' }); return; }
      file = resolveForegroundSoundFile(dataDir, { ...settings, mode: 'builtin', preset: preset.id }).file;
    } else {
      file = resolveForegroundSoundFile(dataDir, settings).file;
    }
    let buffer;
    try {
      buffer = existsSync(file) ? readFileSync(file) : null;
    } catch { buffer = null; }
    if (!buffer) { writeJson(res, 404, { ok: false, message: '提示音文件不存在。' }); return; }
    res.statusCode = 200;
    res.setHeader('content-type', 'audio/wav');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-length', String(buffer.length));
    res.end(buffer);
  }

  async function foregroundSoundUploadRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, FOREGROUND_SOUND_UPLOAD_MAX_CHARS + SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const decoded = decodeCustomSoundUpload(body.value);
    if (!decoded.ok) { writeJson(res, 400, { ok: false, message: decoded.reason }); return; }
    const check = sniffWav(decoded.buffer);
    if (!check.ok) { writeJson(res, 400, { ok: false, message: check.reason }); return; }
    try {
      const saved = saveCustomForegroundSound(dataDir, decoded.buffer);
      if (!saved.ok) { writeJson(res, 400, { ok: false, message: saved.reason }); return; }
      const settings = writeForegroundSoundSettings(dataDir, { ...readForegroundSoundSettings(dataDir), mode: 'custom' });
      writeJson(res, 200, { ok: true, value: { settings, bytes: saved.bytes, durationMs: saved.durationMs }, presets: FOREGROUND_SOUND_PRESETS, hasCustom: true });
    } catch (error) {
      console.error('[evolution-desktop-mode] 保存自定义提示音失败：', error);
      writeJson(res, 500, { ok: false, message: '保存自定义提示音失败：' + messageOf(error) });
    }
  }

  // --- 插件状态检测 & 专用浏览器安装/校验 ----------------------------------

  const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const FETCH_CHROMIUM_SCRIPT = join(REPO_ROOT, 'scripts', 'fetch-chromium.mjs');
  const FETCH_CHROMIUM_HEADED_SCRIPT = join(REPO_ROOT, 'scripts', 'fetch-chromium-headed.mjs');
  const BROWSER_UI_PREF_FILE = join(dataDir, 'browser-ui.json');
  const HEADED_SOURCE_URL = 'https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.112/win64/chrome-win64.zip';
  let browserInstallBusy = false;
  let headedInstallBusy = false;
  let quickSelftestBusy = false;
  let browserInstallState = { state: 'idle', kind: '', startedAt: null, finishedAt: null, message: '', output: '' };
// The pinned archive is ~124 MB; slow NAT links can take tens of minutes, so allow 30 minutes
// (the child also retries stalled reads and reports progress to artifacts/chromium-download/download.log).
const BROWSER_INSTALL_TIMEOUT_MS = 1_800_000;
  const injectedRunBrowserScript = typeof opts.runBrowserScript === 'function' ? opts.runBrowserScript : null;

  function headedChromiumRoot() {
    const override = process.env.EVOCU_CHROMIUM_HEADED_ROOT && process.env.EVOCU_CHROMIUM_HEADED_ROOT.trim();
    return override ? override : join(dataDir, 'chromium-headed');
  }
  function bundledBrowserRoot() {
    const override = process.env.EVOCU_CHROMIUM_ROOT && process.env.EVOCU_CHROMIUM_ROOT.trim();
    return override ? override : join(REPO_ROOT, 'vendor', 'chromium');
  }
  /** 内置浏览器是否已有可执行文件（不算哈希，仅用于自动下载判断与状态展示）。 */
  function bundledBrowserInstalled() {
    const root = bundledBrowserRoot();
    const manifestPath = join(root, 'manifest.json');
    if (!existsSync(manifestPath)) return false;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
      const entryRel = typeof manifest.entry === 'string' ? manifest.entry : '';
      return entryRel.length > 0 && existsSync(join(root, entryRel));
    } catch { return false; }
  }
  function readBrowserPrefRaw() {
    try {
      const raw = JSON.parse(readFileSync(BROWSER_UI_PREF_FILE, 'utf8').replace(/^\uFEFF/, ''));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    } catch { /* 缺文件或坏文件都回到默认 */ }
    return {};
  }
  function readBrowserPref() {
    const raw = readBrowserPrefRaw();
    const bridge = raw.bridge && typeof raw.bridge === 'object' && !Array.isArray(raw.bridge) ? raw.bridge : {};
    return {
      headed: raw.headed === true,
      autoInstall: raw.autoInstall !== false,
      source: raw.source === 'system-bridge' ? 'system-bridge' : 'bundled',
      systemFallback: raw.systemFallback === true,
      bridgeConsent: raw.bridgeConsent && typeof raw.bridgeConsent === 'object' ? raw.bridgeConsent : null,
      bridge: {
        port: Number.isSafeInteger(bridge.port) && bridge.port > 0 && bridge.port <= 65535 ? bridge.port : 9222,
        tabId: typeof bridge.tabId === 'string' ? bridge.tabId : '',
      },
    };
  }
  function writeBrowserPref(patch) {
    const raw = readBrowserPrefRaw();
    const next = { ...raw };
    next.headed = patch && patch.headed !== undefined ? patch.headed === true : raw.headed === true;
    next.autoInstall = patch && patch.autoInstall !== undefined ? patch.autoInstall !== false : raw.autoInstall !== false;
    if (patch && patch.source !== undefined) next.source = patch.source === 'system-bridge' ? 'system-bridge' : 'bundled';
    if (patch && patch.systemFallback !== undefined) next.systemFallback = patch.systemFallback === true;
    if (patch && patch.bridgeConsent !== undefined) {
      if (patch.bridgeConsent === null) delete next.bridgeConsent;
      else next.bridgeConsent = patch.bridgeConsent;
    }
    if (patch && patch.bridge !== undefined) next.bridge = { ...(raw.bridge && typeof raw.bridge === 'object' && !Array.isArray(raw.bridge) ? raw.bridge : {}), ...patch.bridge };
    mkdirSync(dataDir, { recursive: true });
    const tmp = BROWSER_UI_PREF_FILE + '.' + process.pid + '.' + Date.now() + '.tmp';
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    renameSync(tmp, BROWSER_UI_PREF_FILE);
    return readBrowserPref();
  }
  function readHeadedPref() {
    return readBrowserPref().headed;
  }
  function writeHeadedPref(headed) {
    writeBrowserPref({ headed: Boolean(headed) });
  }
  function readAutoInstallPref() {
    return readBrowserPref().autoInstall;
  }
  function browserInstallSnapshot() {
    return {
      state: browserInstallState.state,
      kind: browserInstallState.kind,
      startedAt: browserInstallState.startedAt,
      finishedAt: browserInstallState.finishedAt,
      message: browserInstallState.message,
      output: browserInstallState.output,
    };
  }
  /** 安装/卸载的诊断日志（只追加，一行一条 JSON）；写不进去不影响安装本身。 */
  function logBrowserInstall(entry) {
    try {
      mkdirSync(dataDir, { recursive: true });
      appendFileSync(join(dataDir, 'browser-install.log'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8');
    } catch { /* 日志失败不阻断 */ }
  }
  function readHeadedStatus(verifyHashes) {
    const root = headedChromiumRoot();
    const manifestPath = join(root, 'manifest.json');
    const info = { installed: false, version: null, binary: null, sizeMB: null, hashOk: null, root, manifestPath, sourceUrl: HEADED_SOURCE_URL, detail: '未安装（可选：安装后可在设置页开启「显示浏览器窗口」观看 Agent 操作）' };
    if (!existsSync(manifestPath)) return info;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
      info.version = manifest.version || null;
      const entryRel = typeof manifest.entry === 'string' ? manifest.entry : '';
      const entryPath = entryRel ? join(root, entryRel) : '';
      info.binary = entryPath || null;
      if (!entryPath || !existsSync(entryPath)) {
        info.detail = `清单已存在（${info.version || '?'}），但未找到 chrome.exe，请重新安装`;
        return info;
      }
      info.sizeMB = Math.round((statSync(entryPath).size / (1024 * 1024)) * 10) / 10;
      if (verifyHashes && manifest.entrySha256) {
        const actual = fileSha256(entryPath);
        info.hashOk = actual === String(manifest.entrySha256).toLowerCase();
        if (!info.hashOk) {
          info.detail = '已安装图形界面浏览器 SHA-256 不匹配，请重新安装';
          return info;
        }
        info.installed = true;
        info.detail = `已安装 ${info.version}（chrome.exe ${info.sizeMB} MB），SHA-256 校验通过`;
        return info;
      }
      info.installed = true;
      info.detail = `已安装 ${info.version}（chrome.exe ${info.sizeMB} MB）`;
      return info;
    } catch (error) {
      info.detail = '图形界面浏览器清单解析失败：' + messageOf(error);
      return info;
    }
  }

  function readLastSelftestSummary() {
    const candidates = ['init-report.json', 'startup-report.json']
      .map((name) => join(dataDir, name))
      .filter((filePath) => existsSync(filePath));
    if (!candidates.length) return null;
    candidates.sort((a, b) => {
      try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
    });
    const filePath = candidates[0];
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8'));
      const report = raw && raw.selftest ? raw.selftest : raw;
      if (!report || !Array.isArray(report.items)) return null;
      const passed = report.items.filter((item) => item && item.status === 'passed').length;
      const failed = report.items.filter((item) => item && item.status === 'failed').length;
      const skipped = report.items.filter((item) => item && item.status === 'skipped').length;
      const failedNames = report.items
        .filter((item) => item && item.status === 'failed')
        .map((item) => String(item.name || item.id || 'unknown'));
      return {
        source: basename(filePath),
        ok: Boolean(report.ok),
        finishedAt: typeof report.finishedAt === 'string' ? report.finishedAt : null,
        passed,
        failed,
        skipped,
        warnings: Array.isArray(report.warnings) ? report.warnings.length : 0,
        failedNames,
      };
    } catch {
      return null;
    }
  }

  function fileSha256(filePath) {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  }

  function parseNodeMajorMinor(versionText) {
    const m = /^v?(\d+)\.(\d+)/.exec(String(versionText || ''));
    return m ? [Number(m[1]), Number(m[2])] : [0, 0];
  }

  function collectPluginStatus(verifyHashes) {
    const checks = [];
    const nodeVer = process.version;
    const [major, minor] = parseNodeMajorMinor(nodeVer);
    const nodeOk = major > 22 || (major === 22 && minor >= 16);
    checks.push({
      id: 'node',
      label: 'Node.js 运行时',
      status: nodeOk ? 'ok' : 'error',
      detail: nodeOk ? `${nodeVer}（满足 >= 22.16）` : `${nodeVer}（需要 >= 22.16）`,
    });

    const libIndex = join(REPO_ROOT, 'lib', 'index.js');
    const libCli = join(REPO_ROOT, 'lib', 'cli.js');
    const libOk = existsSync(libIndex) && existsSync(libCli);
    checks.push({
      id: 'build',
      label: '构建产物（lib/）',
      status: libOk ? 'ok' : 'error',
      detail: libOk ? 'lib/index.js 与 lib/cli.js 已就绪' : '缺少 lib/ 产物，请运行 npm run build',
    });

    const nativeManifestPath = join(REPO_ROOT, 'scripts', 'native', 'manifest.json');
    const nativeRequired = ['win32', 'session', 'takeover'];
    let nativeOk = false;
    let nativeDetail = '缺少 scripts/native/manifest.json';
    if (existsSync(nativeManifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(nativeManifestPath, 'utf8'));
        const missing = [];
        const mismatched = [];
        for (const name of nativeRequired) {
          const entry = manifest && manifest.helpers && manifest.helpers[name];
          if (!entry || !entry.file) { missing.push(name); continue; }
          const dllPath = join(REPO_ROOT, 'scripts', 'native', entry.file);
          if (!existsSync(dllPath)) { missing.push(entry.file); continue; }
          if (verifyHashes && entry.sha256) {
            const actual = fileSha256(dllPath);
            if (actual !== String(entry.sha256).toLowerCase()) mismatched.push(entry.file);
          }
        }
        if (missing.length) nativeDetail = '缺少 DLL：' + missing.join('、');
        else if (mismatched.length) nativeDetail = 'SHA-256 不匹配：' + mismatched.join('、');
        else { nativeOk = true; nativeDetail = verifyHashes ? '3 个原生 DLL 已就绪且 SHA-256 校验通过' : '3 个原生 DLL 文件已就绪'; }
      } catch (error) {
        nativeDetail = 'manifest 解析失败：' + messageOf(error);
      }
    }
    checks.push({ id: 'native', label: '原生加速 DLL', status: nativeOk ? 'ok' : 'warn', detail: nativeDetail });

    const chromiumRoot = bundledBrowserRoot();
    const browserManifestPath = join(chromiumRoot, 'manifest.json');
    const browser = { ready: false, version: null, binary: null, sizeMB: null, hashOk: null, manifestPath: browserManifestPath, detail: '' };
    if (!existsSync(browserManifestPath)) {
      browser.detail = '缺少 vendor/chromium/manifest.json，请点下方「下载并安装专用浏览器」或运行 npm run fetch:chromium';
    } else {
      try {
        const manifest = JSON.parse(readFileSync(browserManifestPath, 'utf8'));
        browser.version = manifest.version || null;
        const entryRel = typeof manifest.entry === 'string' ? manifest.entry : '';
        const entryPath = entryRel ? join(chromiumRoot, entryRel) : '';
        browser.binary = entryPath || null;
        if (!entryPath || !existsSync(entryPath)) {
          browser.detail = `元数据已就绪（${browser.version || '?'}），但未安装内置浏览器文件：安装插件后会自动后台下载，也可点下方按钮下载安装`;
        } else {
          const stat = statSync(entryPath);
          browser.sizeMB = Math.round((stat.size / (1024 * 1024)) * 10) / 10;
          if (verifyHashes && manifest.entrySha256) {
            const actual = fileSha256(entryPath);
            browser.hashOk = actual === String(manifest.entrySha256).toLowerCase();
            if (browser.hashOk) {
              browser.ready = true;
              browser.detail = `已安装 ${browser.version}（${browser.sizeMB} MB），SHA-256 校验通过`;
            } else {
              browser.detail = `已安装文件 SHA-256 不匹配，请重新下载安装`;
            }
          } else {
            browser.ready = true;
            browser.detail = `已安装 ${browser.version}（${browser.sizeMB} MB）`;
          }
        }
      } catch (error) {
        browser.detail = '浏览器 manifest 解析失败：' + messageOf(error);
      }
    }
    checks.push({ id: 'browser', label: '专用浏览器（Chromium headless shell）', status: browser.ready ? 'ok' : 'error', detail: browser.detail });

    const headedBrowser = readHeadedStatus(verifyHashes);
    const headedEnabled = readHeadedPref();
    checks.push({
      id: 'browser-headed',
      label: '专用浏览器图形界面（有头模式，按需）',
      status: 'ok',
      detail: headedBrowser.installed
        ? `${headedBrowser.detail} · 当前偏好：${headedEnabled ? '有头（显示窗口）' : '无头（静默）'}`
        : headedBrowser.detail,
    });

    const desktopMode = currentMode();
    const stopFile = join(dataDir, 'desktop-stopped');
    const stopped = existsSync(stopFile);
    checks.push({
      id: 'mode',
      label: '当前桌面模式与停机状态',
      status: stopped ? 'warn' : 'ok',
      detail: `模式：${desktopMode}` + (stopped ? ' · 检测到 desktop-stopped 停机标记（启动时不会自动拉起子会话/前台）' : ''),
    });

    const ok = checks.every((item) => item.status !== 'error');
    return {
      ok,
      checkedAt: new Date().toISOString(),
      verifyHashes: Boolean(verifyHashes),
      browser,
      browserInstall: browserInstallSnapshot(),
      autoInstall: readAutoInstallPref(),
      browserSource: (() => { const pref = readBrowserPref(); return { source: pref.source, systemFallback: pref.systemFallback, bridge: pref.bridge, bridgeConsent: pref.bridgeConsent }; })(),
      browserBridge: readBrowserBridgeStatus(),
      routines: readRoutinesSummary(),
      proceduresDrafts: listDraftProcedures().length,
      handoff: readHandoffState(),
      conflicts: detectConflicts(),
      headedBrowser,
      headedEnabled,
      checks,
      lastSelftest: readLastSelftestSummary(),
      canInstallBrowser: existsSync(FETCH_CHROMIUM_SCRIPT),
      canInstallHeaded: existsSync(FETCH_CHROMIUM_HEADED_SCRIPT),
    };
  }

  async function quickSelftestRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    if (quickSelftestBusy) {
      writeJson(res, 409, { ok: false, code: 'busy', message: '正在运行快速自检，请稍候。' });
      return;
    }
    const libIndex = join(REPO_ROOT, 'lib', 'index.js');
    if (!existsSync(libIndex)) {
      writeJson(res, 500, { ok: false, message: '缺少 lib/index.js，请先运行 npm run build。' });
      return;
    }
    quickSelftestBusy = true;
    const tempDir = join(tmpdir(), 'evocu-quick-selftest-' + process.pid + '-' + Date.now());
    mkdirSync(tempDir, { recursive: true });
    try {
      const code = [
        "import { createBrowser } from './lib/browser/browser.js';",
        "import { Faults } from './lib/shared/faults.js';",
        "import { runSelftest } from './lib/selftest.js';",
        'const dataDir = process.env.EVOCU_QUICK_DIR;',
        'const browser = createBrowser({ profileDir: dataDir + "/browser", faults: new Faults() });',
        'try {',
        "  const report = await runSelftest({ dataDir, browser, allowNetwork: false, only: ['environment', 'browser-local', 'l3-auth'] });",
        '  process.stdout.write(JSON.stringify(report));',
        '} finally {',
        '  try { await browser.dispose(); } catch {}',
        '}',
      ].join('\n');
      const outcome = await new Promise((resolve) => {
        execFile(
          process.execPath,
          ['--input-type=module', '-e', code],
          {
            cwd: REPO_ROOT,
            env: { ...process.env, EVOCU_DATA_DIR: tempDir, EVOCU_QUICK_DIR: tempDir },
            windowsHide: true,
            timeout: 60_000,
            maxBuffer: 2 * 1024 * 1024,
          },
          (error, stdout, stderr) => {
            if (!error) resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || '') });
            else resolve({ ok: false, stdout: String(stdout || ''), stderr: String(stderr || '') || messageOf(error) });
          },
        );
      });
      if (!outcome.ok) {
        writeJson(res, 500, { ok: false, message: '快速自检执行失败：' + outcome.stderr.slice(-400) });
        return;
      }
      let report = null;
      try { report = JSON.parse(outcome.stdout.trim()); } catch { /* ignore */ }
      if (!report || !Array.isArray(report.items)) {
        writeJson(res, 500, { ok: false, message: '快速自检输出无法解析。' });
        return;
      }
      const passed = report.items.filter((item) => item && item.status === 'passed').length;
      const failed = report.items.filter((item) => item && item.status === 'failed').length;
      const skipped = report.items.filter((item) => item && item.status === 'skipped').length;
      const failedNames = report.items.filter((item) => item && item.status === 'failed').map((item) => String(item.name || item.id));
      writeJson(res, report.ok ? 200 : 500, {
        ok: Boolean(report.ok),
        message: report.ok
          ? `快速自检通过（${passed} 通过 / ${skipped} 跳过）。`
          : `快速自检发现失败（${failedNames.join('、') || failed + ' 项'}）。`,
        summary: {
          source: 'quick-selftest',
          ok: Boolean(report.ok),
          finishedAt: report.finishedAt || new Date().toISOString(),
          passed,
          failed,
          skipped,
          warnings: Array.isArray(report.warnings) ? report.warnings.length : 0,
          failedNames,
        },
        items: report.items.map((item) => ({ id: item.id, name: item.name, status: item.status, detail: item.detail })),
      });
    } finally {
      quickSelftestBusy = false;
      try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
  }

  async function pluginStatusRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    if (!sameOrigin(req)) { writeJson(res, 403, { ok: false, message: 'forbidden' }); return; }
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
    const verify = url.searchParams.get('verify') === '1';
    writeJson(res, 200, { ok: true, value: collectPluginStatus(verify) });
  }

  /** 跑 fetch-chromium.mjs（安装/校验/卸载共用）：实时收集输出尾 4000 字，把结果写进 browserInstallState。 */
  function runBrowserScript(kind, args, messages) {
    return new Promise((resolve) => {
      let output = '';
      let settled = false;
      let timer = null;
      const finish = (ok, overrideMessage) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const message = overrideMessage || (ok ? messages.successMessage : messages.failMessage);
        browserInstallState = { ...browserInstallState, state: ok ? 'done' : 'failed', finishedAt: Date.now(), message, output };
        logBrowserInstall({ kind, state: ok ? 'done' : 'failed', message, output: output.slice(-2000) });
        resolve({ ok, output, message });
      };
      if (!existsSync(FETCH_CHROMIUM_SCRIPT)) {
        browserInstallState = { ...browserInstallState, state: 'failed', finishedAt: Date.now(), message: '找不到 scripts/fetch-chromium.mjs，无法安装或校验专用浏览器。', output: '' };
        resolve({ ok: false, output: '', message: browserInstallState.message });
        return;
      }
      let child = null;
      try {
        child = spawn(process.execPath, [FETCH_CHROMIUM_SCRIPT, ...args], { cwd: REPO_ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        const message = messages.failMessage + '：' + messageOf(error);
        browserInstallState = { ...browserInstallState, state: 'failed', finishedAt: Date.now(), message, output: '' };
        resolve({ ok: false, output: '', message });
        return;
      }
      const append = (chunk) => {
        output = (output + String(chunk)).slice(-4000);
        browserInstallState.output = output;
      };
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);
      timer = setTimeout(() => {
        if (settled) return;
        append('下载或校验超时，已终止进程');
        try { child.kill(); } catch { /* ignore */ }
        finish(false, messages.failMessage + '（超时）');
      }, BROWSER_INSTALL_TIMEOUT_MS);
      timer.unref?.();
      child.on('error', (error) => finish(false, messages.failMessage + '：' + messageOf(error)));
      child.on('close', (code) => finish(code === 0));
    });
  }
  async function executeBrowserScript(kind, args, messages) {
    if (!injectedRunBrowserScript) return await runBrowserScript(kind, args, messages);
    const result = (await injectedRunBrowserScript(kind, args, messages)) || {};
    const ok = result.ok === true;
    const output = typeof result.output === 'string' ? result.output : '';
    const message = ok ? messages.successMessage : messages.failMessage;
    browserInstallState = { ...browserInstallState, state: ok ? 'done' : 'failed', finishedAt: Date.now(), message, output };
    return { ok, output, message };
  }
  function startBrowserInstall(kind, args, messages) {
    if (browserInstallBusy) return Promise.resolve({ ok: false, busy: true, output: '', message: '正在下载或校验专用浏览器，请稍候。' });
    browserInstallBusy = true;
    browserInstallState = { state: 'running', kind, startedAt: Date.now(), finishedAt: null, message: '', output: '' };
    logBrowserInstall({ kind, state: 'running', args });
    return Promise.resolve()
      .then(() => executeBrowserScript(kind, args, messages))
      .catch((error) => {
        const message = messages.failMessage + '：' + messageOf(error);
        browserInstallState = { ...browserInstallState, state: 'failed', finishedAt: Date.now(), message, output: browserInstallState.output };
        logBrowserInstall({ kind, state: 'failed', message, output: browserInstallState.output.slice(-2000) });
        return { ok: false, output: browserInstallState.output, message };
      })
      .finally(() => { browserInstallBusy = false; });
  }
  /** 插件加载后若内置浏览器还不可用，就在后台自动下载（可被偏好或 EVOCU_BROWSER_AUTO_INSTALL=0 关闭）。 */
  function maybeAutoInstallBrowser() {
    if (browserInstallBusy) return Promise.resolve({ started: false, reason: 'busy' });
    if (String(process.env.EVOCU_BROWSER_AUTO_INSTALL || '').trim() === '0') return Promise.resolve({ started: false, reason: 'disabled-env' });
    if (!readAutoInstallPref()) return Promise.resolve({ started: false, reason: 'disabled-pref' });
    if (!existsSync(FETCH_CHROMIUM_SCRIPT)) return Promise.resolve({ started: false, reason: 'no-script' });
    if (bundledBrowserInstalled()) return Promise.resolve({ started: false, reason: 'ready' });
    return startBrowserInstall('auto', [], {
      successMessage: '内置浏览器已自动下载完成。',
      failMessage: '自动下载内置浏览器失败，可在下方「下载并安装专用浏览器」重试。',
    }).then((result) => ({ started: true, ...result }));
  }

  async function browserInstallRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    if (browserInstallBusy) {
      writeJson(res, 409, { ok: false, code: 'busy', message: '正在下载或校验专用浏览器，请稍候。' });
      return;
    }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    const verifyOnly = payload.verifyOnly === true;
    const force = payload.force === true;
    const remove = payload.remove === true;
    if (!existsSync(FETCH_CHROMIUM_SCRIPT)) {
      writeJson(res, 500, { ok: false, message: '找不到 scripts/fetch-chromium.mjs，无法安装或校验专用浏览器。' });
      return;
    }
    const args = remove ? ['--remove'] : verifyOnly ? ['--verify'] : force ? ['--force'] : [];
    const kind = remove ? 'remove' : 'manual';
    const messages = remove
      ? { successMessage: '卸载内置浏览器完成。', failMessage: '卸载内置浏览器失败。' }
      : verifyOnly
        ? { successMessage: '专用浏览器校验通过。', failMessage: '专用浏览器校验失败。' }
        : { successMessage: '专用浏览器已就绪。', failMessage: '专用浏览器安装失败。' };
    const installedBefore = remove ? bundledBrowserInstalled() : true;
    const outcome = await startBrowserInstall(kind, args, messages);
    let message = outcome.message;
    if (remove && outcome.ok && !installedBefore) {
      message = '内置浏览器未安装，无需卸载。';
      browserInstallState = { ...browserInstallState, message };
    }
    const status = collectPluginStatus(true);
    if (outcome.ok) {
      writeJson(res, 200, { ok: true, message, output: outcome.output, status });
    } else {
      writeJson(res, 500, { ok: false, code: 'install-failed', message: outcome.message, output: outcome.output, status });
    }
  }

  async function browserAutoInstallRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    if (typeof payload.enabled !== 'boolean') {
      writeJson(res, 400, { ok: false, message: 'autoInstall 必须是 true 或 false。' });
      return;
    }
    try {
      const pref = writeBrowserPref({ autoInstall: payload.enabled });
      let triggered = false;
      if (pref.autoInstall) {
        const pending = maybeAutoInstallBrowser();
        triggered = browserInstallBusy;
        if (pending && typeof pending.catch === 'function') pending.catch(() => { /* 状态已记录在 browserInstall */ });
      }
      writeJson(res, 200, { ok: true, autoInstall: pref.autoInstall, triggered, status: collectPluginStatus(false) });
    } catch (error) {
      writeJson(res, 500, { ok: false, message: '保存自动下载偏好失败：' + messageOf(error) });
    }
  }

  async function browserHeadedInstallRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    if (headedInstallBusy) {
      writeJson(res, 409, { ok: false, code: 'busy', message: '正在下载、校验或移除图形界面浏览器，请稍候。' });
      return;
    }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    const verifyOnly = payload.verifyOnly === true;
    const force = payload.force === true;
    const remove = payload.remove === true;
    if (!existsSync(FETCH_CHROMIUM_HEADED_SCRIPT)) {
      writeJson(res, 500, { ok: false, message: '找不到 scripts/fetch-chromium-headed.mjs，无法安装图形界面浏览器。' });
      return;
    }
    const dest = headedChromiumRoot();
    const args = [FETCH_CHROMIUM_HEADED_SCRIPT, '--dest', dest];
    if (remove) args.push('--remove');
    else if (verifyOnly) args.push('--verify');
    else if (force) args.push('--force');

    headedInstallBusy = true;
    try {
      const outcome = await new Promise((resolve) => {
        execFile(
          process.execPath,
          args,
          { cwd: REPO_ROOT, windowsHide: true, timeout: 600_000, maxBuffer: 4 * 1024 * 1024 },
          (error, stdout, stderr) => {
            const output = [String(stdout || ''), String(stderr || '')].filter(Boolean).join('\n').trim().slice(-4000);
            if (!error) resolve({ ok: true, code: 0, output });
            else resolve({ ok: false, code: typeof error.code === 'number' ? error.code : 1, output: output || messageOf(error) });
          },
        );
      });
      if (outcome.ok && remove) {
        try { writeHeadedPref(false); } catch { /* best effort */ }
      }
      const status = collectPluginStatus(!remove);
      if (outcome.ok) {
        writeJson(res, 200, {
          ok: true,
          message: remove ? '已移除图形界面浏览器并切回无头模式。' : verifyOnly ? '图形界面浏览器校验通过。' : '图形界面浏览器已安装，可开启「显示浏览器窗口」。',
          output: outcome.output,
          status,
        });
      } else {
        writeJson(res, 500, {
          ok: false,
          code: 'headed-install-failed',
          message: remove ? '移除图形界面浏览器失败。' : verifyOnly ? '图形界面浏览器校验失败。' : '图形界面浏览器安装失败。',
          output: outcome.output,
          status,
        });
      }
    } finally {
      headedInstallBusy = false;
    }
  }

  async function browserHeadedModeRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    if (typeof payload.headed !== 'boolean') {
      writeJson(res, 400, { ok: false, message: '参数 headed 必须是布尔值。' });
      return;
    }
    if (payload.headed) {
      const headed = readHeadedStatus(false);
      if (!headed.installed) {
        writeJson(res, 400, { ok: false, message: '尚未安装图形界面浏览器，请先点击「安装图形界面浏览器」。' });
        return;
      }
    }
    writeHeadedPref(payload.headed);
    const status = collectPluginStatus(false);
    writeJson(res, 200, {
      ok: true,
      message: payload.headed
        ? '已开启「显示浏览器窗口（有头模式）」，将在下次网页操作时生效（保留同一份 profile 与登录态）。'
        : '已切回无头模式，将在下次网页操作时生效。',
      status,
    });
  }


  // ---------------- v0.8: 操作草稿审阅 / 人工盲接管 / 浏览器来源与只读桥接 / 冲突检测 ----------------
  const proceduresDir = join(dataDir, 'procedures');
  const AUTO_DRAFT_DIR = '_drafts';
  const PROCEDURE_ENTRY_NAME = /^[\p{L}\p{N}_-]{1,40}$/u;
  const PROCEDURE_GUIDE_NAME = '目录';
  const PROCEDURE_UNSORTED = '未分类';
  const AUTO_DRAFT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
  const HANDOFF_FILE = join(dataDir, 'handoff.json');
  const HANDOFF_CONTROL_FILE = join(dataDir, 'handoff-control.json');

  function readJsonIfAny(file) {
    try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return undefined; }
  }
  function atomicJson(file, value) {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = file + '.' + process.pid + '.' + Date.now() + '.tmp';
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
    renameSync(tmp, file);
  }
  function procedureEntries() {
    const out = [];
    const ls = (dir) => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
    const isOwn = (name) => name.endsWith('.json') && !name.startsWith('.') && !/\.v\d+\.json$/.test(name);
    const root = ls(proceduresDir);
    for (const dir of root.filter(entry => entry.isDirectory() && entry.name !== AUTO_DRAFT_DIR)) {
      for (const file of ls(join(proceduresDir, dir.name))) {
        if (file.isFile() && isOwn(file.name)) out.push({ category: dir.name, name: file.name.slice(0, -5), folder: join(proceduresDir, dir.name), file: join(proceduresDir, dir.name, file.name), path: `${dir.name}/${file.name.slice(0, -5)}` });
      }
    }
    for (const file of root.filter(entry => entry.isFile() && isOwn(entry.name))) {
      out.push({ category: '未分类', name: file.name.slice(0, -5), folder: proceduresDir, file: join(proceduresDir, file.name), path: `未分类/${file.name.slice(0, -5)}` });
    }
    return out;
  }
  function fileRevision(file) {
    try { const s = statSync(file); return `${s.mtimeMs}:${s.size}`; } catch { return ''; }
  }
  function backupVersionOf(name, file) {
    const prefix = name + '.v';
    if (!file.startsWith(prefix) || !file.endsWith('.json')) return 0;
    const middle = file.slice(prefix.length, -5);
    if (!/^\d+$/.test(middle)) return 0;
    return Number(middle) || 0;
  }
  function newestProcedureBackup(folder, name) {
    let best;
    try {
      for (const entry of readdirSync(folder)) {
        const version = backupVersionOf(name, entry);
        if (!version) continue;
        if (!best || version > best.version) best = { version, file: join(folder, entry) };
      }
    } catch { /* 文件夹不存在 */ }
    if (!best) return undefined;
    const obj = readJsonIfAny(best.file);
    return obj && typeof obj === 'object' ? { ...best, obj } : undefined;
  }
  function summarizeDraftDiff(currentSteps, oldSteps) {
    const clip = (value) => { const text = JSON.stringify(value); return text.length > 80 ? text.slice(0, 80) + '…' : text; };
    const now = Array.isArray(currentSteps) ? currentSteps : [];
    if (!Array.isArray(oldSteps)) return ['（没有旧版本可对比）'];
    const lines = [];
    const max = Math.max(now.length, oldSteps.length);
    for (let i = 0; i < max && lines.length < 8; i += 1) {
      const a = now[i], b = oldSteps[i];
      if (i >= oldSteps.length) lines.push(`+ 第 ${i + 1} 步 ${clip(a)}`);
      else if (i >= now.length) lines.push(`- 第 ${i + 1} 步 ${clip(b)}`);
      else if (JSON.stringify(a) !== JSON.stringify(b)) lines.push(`~ 第 ${i + 1} 步 ${clip(b)} → ${clip(a)}`);
    }
    if (max > 8 && lines.length >= 8) lines.push('…');
    return lines.length ? lines : ['（步骤没有变化）'];
  }
  function listDraftProcedures() {
    const drafts = [];
    for (const entry of procedureEntries()) {
      const obj = readJsonIfAny(entry.file);
      if (!obj || obj.draft !== true) continue;
      const backup = newestProcedureBackup(entry.folder, entry.name);
      drafts.push({
        path: entry.path, category: entry.category, name: entry.name,
        description: typeof obj.description === 'string' ? obj.description : '',
        where: typeof obj.where === 'string' ? obj.where : 'page',
        draftNote: typeof obj.draftNote === 'string' ? obj.draftNote : '',
        steps: Array.isArray(obj.steps) ? obj.steps.length : 0,
        revision: fileRevision(entry.file),
        diff: summarizeDraftDiff(obj.steps, backup ? backup.obj.steps : undefined),
      });
      if (drafts.length >= 20) break;
    }
    return drafts;
  }
  function findProcedureEntry(path) { return procedureEntries().find(entry => entry.path === path); }
  async function proceduresDraftsRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    writeJson(res, 200, { ok: true, drafts: listDraftProcedures() });
  }
  async function proceduresApproveRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    const path = typeof payload.path === 'string' ? payload.path.trim() : '';
    const entry = findProcedureEntry(path);
    if (!entry) { writeJson(res, 404, { ok: false, message: `没有 ${path || '（空）'} 这个操作。` }); return; }
    if (payload.revision !== undefined && payload.revision !== fileRevision(entry.file)) { writeJson(res, 409, { ok: false, message: '这个操作刚被改过，请刷新后再看。' }); return; }
    const obj = readJsonIfAny(entry.file);
    if (!obj || obj.draft !== true) { writeJson(res, 400, { ok: false, message: '这个操作不是草稿，不用批准。' }); return; }
    let highest = 0;
    try { for (const name of readdirSync(entry.folder)) highest = Math.max(highest, backupVersionOf(entry.name, name)); } catch { /* ignore */ }
    writeFileSync(join(entry.folder, `${entry.name}.v${highest + 1}.json`), readFileSync(entry.file, 'utf8'), 'utf8');
    const clean = { ...obj };
    delete clean.draft;
    delete clean.draftNote;
    atomicJson(entry.file, clean);
    writeJson(res, 200, { ok: true, path: entry.path, message: `已批准 ${entry.path}，现在可以用 procedure_run 跑了。`, drafts: listDraftProcedures() });
  }
  async function proceduresRejectRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    const path = typeof payload.path === 'string' ? payload.path.trim() : '';
    const entry = findProcedureEntry(path);
    if (!entry) { writeJson(res, 404, { ok: false, message: `没有 ${path || '（空）'} 这个操作。` }); return; }
    if (payload.revision !== undefined && payload.revision !== fileRevision(entry.file)) { writeJson(res, 409, { ok: false, message: '这个操作刚被改过，请刷新后再看。' }); return; }
    const obj = readJsonIfAny(entry.file);
    if (!obj || obj.draft !== true) { writeJson(res, 400, { ok: false, message: '这个操作不是草稿，不能用拒绝。' }); return; }
    const versions = [];
    try { for (const name of readdirSync(entry.folder)) { const version = backupVersionOf(entry.name, name); if (version) versions.push({ version, file: join(entry.folder, name) }); } } catch { /* ignore */ }
    versions.sort((a, b) => b.version - a.version);
    let restored = null;
    for (const item of versions) {
      const candidate = readJsonIfAny(item.file);
      if (!candidate || candidate.draft === true) continue;
      writeFileSync(entry.file, readFileSync(item.file, 'utf8'), 'utf8');
      restored = item.version;
      break;
    }
    if (restored === null) unlinkSync(entry.file);
    writeJson(res, 200, { ok: true, path: entry.path, restored, message: restored === null ? `已拒绝并删除 ${entry.path}（没有旧版本可恢复）。` : `已拒绝 ${entry.path}，已恢复第 ${restored} 版。`, drafts: listDraftProcedures() });
  }

  // ---------------- v0.9: 自动蒸馏流程草稿（<proceduresDir>/_drafts/<id>.json）待人工批准入库 ----------------
  function autoDraftsDir() { return join(proceduresDir, AUTO_DRAFT_DIR); }
  function autoDraftIdValid(id) {
    return typeof id === 'string' && AUTO_DRAFT_ID.test(id) && !id.includes('..') && !id.includes('/') && !id.includes('\\') && basename(id) === id;
  }
  function autoDraftPath(id) { return join(autoDraftsDir(), id + '.json'); }
  function isOwnAutoDraftFile(name) { return name.endsWith('.json') && !name.startsWith('.') && !/\.v\d+\.json$/.test(name); }
  function plainRecord(value) { return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
  function readAutoDraft(id) {
    const obj = readJsonIfAny(autoDraftPath(id));
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : undefined;
  }
  function listAutoDrafts() {
    const dir = autoDraftsDir();
    let names = [];
    try { names = readdirSync(dir).filter(isOwnAutoDraftFile); } catch { return []; }
    const drafts = [];
    for (const name of names) {
      const obj = readJsonIfAny(join(dir, name));
      if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.draft !== true) continue;
      const examples = {};
      for (const [key, value] of Object.entries(plainRecord(obj.examples))) if (typeof value === 'string') examples[key] = value;
      drafts.push({
        id: name.slice(0, -5),
        name: typeof obj.name === 'string' ? obj.name : '',
        category: typeof obj.category === 'string' && obj.category.trim() ? obj.category.trim() : PROCEDURE_UNSORTED,
        where: typeof obj.where === 'string' && obj.where.trim() ? obj.where.trim() : 'page',
        description: typeof obj.description === 'string' ? obj.description : '',
        stepCount: Array.isArray(obj.steps) ? obj.steps.length : 0,
        params: plainRecord(obj.params),
        riskFlags: Array.isArray(obj.riskFlags) ? obj.riskFlags.filter(flag => typeof flag === 'string') : [],
        tainted: obj.tainted === true,
        createdAt: typeof obj.createdAt === 'string' ? obj.createdAt : '',
        examples,
      });
    }
    drafts.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || a.id.localeCompare(b.id));
    return drafts;
  }
  async function procedureDraftsRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    writeJson(res, 200, { ok: true, drafts: listAutoDrafts() });
  }
  async function readDraftPayload(req, res) {
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return undefined; }
    return body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
  }
  async function procedureDraftApproveRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const payload = await readDraftPayload(req, res);
    if (payload === undefined) return;
    const id = typeof payload.id === 'string' ? payload.id.trim() : '';
    if (!id) { writeJson(res, 400, { ok: false, message: '缺少草稿编号。' }); return; }
    if (!autoDraftIdValid(id)) { writeJson(res, 400, { ok: false, message: '草稿编号不合法。' }); return; }
    const draft = readAutoDraft(id);
    if (!draft) { writeJson(res, 404, { ok: false, message: `没有 ${id} 这个流程草稿。` }); return; }
    if (draft.draft !== true) { writeJson(res, 400, { ok: false, message: '这个文件不是待批准的流程草稿。' }); return; }
    const rawName = payload.name !== undefined ? payload.name : draft.name;
    if (typeof rawName !== 'string' || rawName.trim() === '') { writeJson(res, 400, { ok: false, message: '名称不能为空。' }); return; }
    const name = rawName.trim();
    if (!PROCEDURE_ENTRY_NAME.test(name) || name === PROCEDURE_GUIDE_NAME) { writeJson(res, 400, { ok: false, message: '名称只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」。' }); return; }
    const fallbackCategory = typeof draft.category === 'string' && draft.category.trim() ? draft.category : PROCEDURE_UNSORTED;
    const rawCategory = payload.category !== undefined ? payload.category : fallbackCategory;
    if (typeof rawCategory !== 'string' || rawCategory.trim() === '') { writeJson(res, 400, { ok: false, message: '分类不能为空。' }); return; }
    const category = rawCategory.trim();
    if (!PROCEDURE_ENTRY_NAME.test(category) || category === PROCEDURE_GUIDE_NAME || category === AUTO_DRAFT_DIR) { writeJson(res, 400, { ok: false, message: '分类只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」或「_drafts」。' }); return; }
    const rawDescription = payload.description !== undefined ? payload.description : draft.description;
    const description = typeof rawDescription === 'string' ? rawDescription.trim() : '';
    const steps = draft.steps;
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > 40) { writeJson(res, 400, { ok: false, message: '草稿的步骤为空或超过 40 步，不能入库。' }); return; }
    const rawWhere = typeof draft.where === 'string' ? draft.where.trim() : '';
    if (rawWhere && rawWhere !== 'page' && !['desktop', 'screen', 'session', 'mixed'].includes(rawWhere)) { writeJson(res, 400, { ok: false, message: '草稿的 where 不合法，不能入库。' }); return; }
    const target = join(proceduresDir, category, name + '.json');
    if (existsSync(target)) { writeJson(res, 409, { ok: false, message: `已经有一个叫 ${category}/${name} 的操作了，换个名字或分类再试。` }); return; }
    const approved = { name, category, description, params: plainRecord(draft.params), ...(rawWhere && rawWhere !== 'page' ? { where: rawWhere } : {}), steps };
    try {
      atomicJson(target, approved);
      unlinkSync(autoDraftPath(id));
    } catch (error) {
      writeJson(res, 500, { ok: false, message: '批准流程草稿失败：' + messageOf(error) });
      return;
    }
    const path = `${category}/${name}`;
    writeJson(res, 200, { ok: true, path, message: `已批准 ${path} 并入库，现在可以用 procedure_run 跑了。`, drafts: listAutoDrafts() });
  }
  async function procedureDraftDiscardRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const payload = await readDraftPayload(req, res);
    if (payload === undefined) return;
    const id = typeof payload.id === 'string' ? payload.id.trim() : '';
    if (!id) { writeJson(res, 400, { ok: false, message: '缺少草稿编号。' }); return; }
    if (!autoDraftIdValid(id)) { writeJson(res, 400, { ok: false, message: '草稿编号不合法。' }); return; }
    const file = autoDraftPath(id);
    if (!existsSync(file)) { writeJson(res, 404, { ok: false, message: `没有 ${id} 这个流程草稿。` }); return; }
    try { unlinkSync(file); } catch (error) { writeJson(res, 500, { ok: false, message: '丢弃流程草稿失败：' + messageOf(error) }); return; }
    writeJson(res, 200, { ok: true, id, message: `已丢弃流程草稿 ${id}。`, drafts: listAutoDrafts() });
  }

  function readHandoffState() {
    const raw = readJsonIfAny(HANDOFF_FILE);
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || typeof raw.prompt !== 'string') return null;
    const deadline = Date.parse(String(raw.deadlineAt || ''));
    const remainingSeconds = Number.isFinite(deadline) ? Math.max(0, Math.round((deadline - Date.now()) / 1000)) : 0;
    return { id: raw.id, prompt: raw.prompt, path: typeof raw.path === 'string' ? raw.path : '', step: typeof raw.step === 'number' ? raw.step : null, surface: typeof raw.surface === 'string' ? raw.surface : '', startedAt: raw.startedAt || null, deadlineAt: raw.deadlineAt || null, remainingSeconds, status: 'waiting' };
  }
  async function handoffRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const handoff = readHandoffState();
    writeJson(res, 200, { ok: true, active: Boolean(handoff), handoff });
  }
  async function handoffControl(req, res, action) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    const state = readHandoffState();
    if (!state) { writeJson(res, 409, { ok: false, message: '当前没有等待你手动操作的步骤。' }); return; }
    if (payload.id !== undefined && payload.id !== state.id) { writeJson(res, 409, { ok: false, message: '这次手动接管已经过期或不是同一个。' }); return; }
    try { atomicJson(HANDOFF_CONTROL_FILE, { id: state.id, action, at: new Date().toISOString() }); }
    catch (error) { writeJson(res, 500, { ok: false, message: '写手动接管控制文件失败：' + messageOf(error) }); return; }
    writeJson(res, 200, { ok: true, action, message: action === 'continue' ? '已继续；接下来会做只读校验。' : '已取消这次手动接管。' });
  }
  function handoffContinueRoute(req, res) { return handoffControl(req, res, 'continue'); }
  function handoffCancelRoute(req, res) { return handoffControl(req, res, 'cancel'); }

  async function browserSourceRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    if (payload.source !== 'bundled' && payload.source !== 'system-bridge') { writeJson(res, 400, { ok: false, message: 'source 只能是 bundled 或 system-bridge。' }); return; }
    if (payload.source === 'system-bridge' && payload.confirmRisk !== true) { writeJson(res, 409, { ok: false, code: 'confirm-required', message: '切换到系统默认浏览器（只读桥接）前，需要先确认风险弹窗。' }); return; }
    const next = writeBrowserPref(payload.source === 'system-bridge' ? { source: 'system-bridge', bridgeConsent: { at: new Date().toISOString(), version: '0.8.0' } } : { source: 'bundled', bridgeConsent: null, bridge: { tabId: '' } });
    logBrowserInstall({ kind: 'browser-source', state: 'done', message: next.source });
    writeJson(res, 200, { ok: true, source: next.source, message: next.source === 'system-bridge' ? '已切换到系统默认浏览器（只读桥接）：只读、单标签，请在下方选择标签页。' : '已切回专用浏览器。', status: collectPluginStatus(false) });
  }
  async function browserSystemFallbackRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    if (typeof payload.enabled !== 'boolean') { writeJson(res, 400, { ok: false, message: 'enabled 必须是 true 或 false。' }); return; }
    const next = writeBrowserPref({ systemFallback: payload.enabled });
    writeJson(res, 200, { ok: true, systemFallback: next.systemFallback, message: next.systemFallback ? '已开启「临时借用本机 Edge/Chrome（独立 profile）」。' : '已关闭「临时借用本机 Edge/Chrome」。', status: collectPluginStatus(false) });
  }
  async function browserBridgeTabsRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    let payload = {};
    if (method === 'POST') {
      const body = await readBody(req, SMALL_BODY);
      if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
      payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    }
    const pref = readBrowserPref();
    const port = payload.port === undefined ? pref.bridge.port : payload.port;
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) { writeJson(res, 400, { ok: false, message: 'port 应该是 1 到 65535 的整数。' }); return; }
    let response;
    try { response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) }); } catch { response = undefined; }
    if (!response || !response.ok) {
      writeJson(res, 502, { ok: false, code: 'BRIDGE_NOT_READY', message: `连不上本机浏览器的调试端口（127.0.0.1:${port}）。请先用调试端口启动浏览器（例如 chrome.exe --remote-debugging-port=${port}）；插件不会启动或修改你的浏览器。` });
      return;
    }
    let list = [];
    try { list = await response.json(); } catch { list = []; }
    const tabs = (Array.isArray(list) ? list : []).filter(item => item && item.type === 'page' && typeof item.id === 'string').map(item => ({ id: item.id, title: typeof item.title === 'string' ? item.title : '', url: typeof item.url === 'string' ? item.url : '' }));
    const next = writeBrowserPref({ bridge: { port } });
    writeJson(res, 200, { ok: true, port: next.bridge.port, tabs, selected: next.bridge.tabId });
  }
  async function browserBridgeSelectRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    if (typeof payload.tabId !== 'string' || !payload.tabId.trim()) { writeJson(res, 400, { ok: false, message: 'tabId 必须是非空字符串。' }); return; }
    const next = writeBrowserPref({ bridge: { tabId: payload.tabId.trim() } });
    writeJson(res, 200, { ok: true, tabId: next.bridge.tabId, message: `已绑定标签页（只读）：${next.bridge.tabId}` });
  }
  async function browserBridgeDisconnectRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const next = writeBrowserPref({ bridge: { tabId: '' } });
    writeJson(res, 200, { ok: true, tabId: next.bridge.tabId, message: '已断开只读桥接（保留端口设置）。' });
  }

  // ---- v0.10.0 日常浏览器桥接（MV3 扩展 + 回环 Broker）配置与状态 ----
  const BROWSER_BRIDGE_FILE = join(dataDir, 'browser-bridge.json');
  const BRIDGE_PORT_FILE = join(dataDir, 'bridge-port.json');
  const BRIDGE_STATE_FILE = join(dataDir, 'bridge-state.json');
  const BRIDGE_CONTROL_FILE = join(dataDir, 'bridge-control.json');
  const BRIDGE_EXT_DIR = join(REPO_ROOT, 'bridge-ext');

  function readBrowserBridgePref() {
    return normalizeBrowserBridgePref(readJsonFile(BROWSER_BRIDGE_FILE));
  }
  function writeBrowserBridgePref(patch) {
    const current = readBrowserBridgePref();
    const next = normalizeBrowserBridgePref({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
    if (next.enabled && !next.pairingToken) {
      next.pairingToken = generateBridgePairingToken();
    }
    atomicWriteJson(BROWSER_BRIDGE_FILE, { version: 1, ...next });
    return next;
  }
  function isPidAlive(pid) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch (err) { return Boolean(err && err.code === 'EPERM'); }
  }
  function targetBrokerPid() {
    const portInfo = readJsonIfAny(BRIDGE_PORT_FILE);
    const pid = portInfo && Number.isSafeInteger(portInfo.pid) && portInfo.pid > 0 ? portInfo.pid : null;
    return pid && isPidAlive(pid) ? pid : undefined;
  }
  function readBrowserBridgeStatus() {
    const pref = readBrowserBridgePref();
    const portInfo = readJsonIfAny(BRIDGE_PORT_FILE);
    const stateInfo = readJsonIfAny(BRIDGE_STATE_FILE);
    const portPidAlive = Boolean(portInfo && Number.isSafeInteger(portInfo.pid) && isPidAlive(portInfo.pid));
    const port = portInfo && portInfo.host === '127.0.0.1' && Number.isSafeInteger(portInfo.port) && portPidAlive ? portInfo.port : null;
    // Prefer pref.pairingToken so rotating the token immediately reflects the authoritative value in UI
    // before the broker consumes bridge-control.json and adopts the exact same token.
    const pairingToken = pref.pairingToken
      || (portInfo && typeof portInfo.pairingToken === 'string' ? portInfo.pairingToken : '');
    const nowMs = Date.now();
    const authorizedTabs = stateInfo && Array.isArray(stateInfo.tabs)
      ? stateInfo.tabs.filter(item => {
          if (!item || typeof item.id !== 'string') return false;
          if (item.locked) return true;
          if (item.access !== 'readonly' && item.access !== 'readwrite') return false;
          if (item.expiresAt !== null && item.expiresAt !== undefined) {
            const exp = typeof item.expiresAt === 'number' ? item.expiresAt : Date.parse(String(item.expiresAt));
            if (Number.isFinite(exp) && exp <= nowMs) return false;
          }
          return true;
        }).map(item => ({
          id: String(item.id),
          title: typeof item.title === 'string' ? item.title : '',
          origin: typeof item.origin === 'string' ? item.origin : '',
          access: item.access === 'readwrite' ? 'readwrite' : item.access === 'readonly' ? 'readonly' : 'none',
          expiresAt: item.expiresAt || null,
          locked: Boolean(item.locked),
          lockedReason: typeof item.lockedReason === 'string' ? item.lockedReason : '',
        }))
      : [];
    return {
      enabled: pref.enabled,
      allowEval: pref.allowEval,
      ttlMinutes: pref.ttlMinutes,
      pairingToken,
      running: Boolean(port),
      connected: Boolean(port && stateInfo && stateInfo.connected),
      halted: Boolean(pref.halted || (stateInfo && stateInfo.halted)),
      port,
      authorizedTabs,
      extensionDir: BRIDGE_EXT_DIR,
    };
  }
  async function browserBridgeConfigRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'GET') {
      writeJson(res, 200, { ok: true, browserBridge: readBrowserBridgeStatus() });
      return;
    }
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    const patch = {};
    if (typeof payload.enabled === 'boolean') patch.enabled = payload.enabled;
    if (typeof payload.allowEval === 'boolean') patch.allowEval = payload.allowEval;
    if (payload.ttlMinutes !== undefined) {
      if (typeof payload.ttlMinutes !== 'number' || !Number.isFinite(payload.ttlMinutes)) {
        writeJson(res, 400, { ok: false, message: 'ttlMinutes 必须是 1 到 240 的数字。' });
        return;
      }
      patch.ttlMinutes = payload.ttlMinutes;
    }
    writeBrowserBridgePref(patch);
    const snapshot = readBrowserBridgeStatus();
    writeJson(res, 200, {
      ok: true,
      browserBridge: snapshot,
      message: patch.enabled === true
        ? '已开启日常浏览器桥接（MV3 扩展）。请复制配对码并在扩展弹窗完成连接。'
        : patch.enabled === false
          ? '已关闭日常浏览器桥接。'
          : '已更新日常浏览器桥接设置。',
    });
  }
  async function browserBridgeTokenRotateRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const token = generateBridgePairingToken();
    const targetPid = targetBrokerPid();
    writeBrowserBridgePref({ pairingToken: token });
    atomicWriteJson(BRIDGE_CONTROL_FILE, {
      version: 1,
      action: 'rotateToken',
      pairingToken: token,
      ...(targetPid ? { targetPid } : {}),
      at: new Date().toISOString(),
    });
    const stateInfo = readJsonIfAny(BRIDGE_STATE_FILE);
    if (stateInfo && typeof stateInfo === 'object') {
      atomicWriteJson(BRIDGE_STATE_FILE, { ...stateInfo, updatedAt: new Date().toISOString(), connected: false, tabs: [] });
    }
    writeJson(res, 200, { ok: true, pairingToken: token, browserBridge: readBrowserBridgeStatus(), message: '已重置一次性配对码并撤销旧授权，请在浏览器扩展重新配对。' });
  }
  async function browserBridgeRevokeRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    const tabId = typeof payload.tabId === 'string' && payload.tabId.trim() ? payload.tabId.trim() : '';
    if (!tabId) { writeJson(res, 400, { ok: false, message: 'tabId 必须是非空字符串。' }); return; }
    const targetPid = targetBrokerPid();
    atomicWriteJson(BRIDGE_CONTROL_FILE, {
      version: 1,
      action: 'revoke',
      tabId,
      ...(targetPid ? { targetPid } : {}),
      at: new Date().toISOString(),
    });
    const stateInfo = readJsonIfAny(BRIDGE_STATE_FILE);
    if (stateInfo && Array.isArray(stateInfo.tabs)) {
      const nextTabs = stateInfo.tabs.filter(item => item && String(item.id) !== tabId);
      atomicWriteJson(BRIDGE_STATE_FILE, { ...stateInfo, updatedAt: new Date().toISOString(), tabs: nextTabs });
    }
    writeJson(res, 200, { ok: true, tabId, browserBridge: readBrowserBridgeStatus(), message: `已请求收回标签页 ${tabId} 的授权。` });
  }
  async function browserBridgeHaltRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const targetPid = targetBrokerPid();
    writeBrowserBridgePref({ halted: true });
    atomicWriteJson(BRIDGE_CONTROL_FILE, {
      version: 1,
      action: 'halt',
      ...(targetPid ? { targetPid } : {}),
      at: new Date().toISOString(),
    });
    const stateInfo = readJsonIfAny(BRIDGE_STATE_FILE);
    if (stateInfo && typeof stateInfo === 'object') {
      atomicWriteJson(BRIDGE_STATE_FILE, { ...stateInfo, updatedAt: new Date().toISOString(), halted: true, tabs: [] });
    }
    writeJson(res, 200, { ok: true, browserBridge: readBrowserBridgeStatus(), message: '已触发浏览器桥接全局急停，所有标签页授权已收回。' });
  }
  async function browserBridgeClearHaltRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const targetPid = targetBrokerPid();
    writeBrowserBridgePref({ halted: false });
    atomicWriteJson(BRIDGE_CONTROL_FILE, {
      version: 1,
      action: 'clearHalt',
      ...(targetPid ? { targetPid } : {}),
      at: new Date().toISOString(),
    });
    const stateInfo = readJsonIfAny(BRIDGE_STATE_FILE);
    if (stateInfo && typeof stateInfo === 'object') {
      atomicWriteJson(BRIDGE_STATE_FILE, { ...stateInfo, updatedAt: new Date().toISOString(), halted: false });
    }
    writeJson(res, 200, { ok: true, browserBridge: readBrowserBridgeStatus(), message: '已解除浏览器桥接急停，请在扩展弹窗重新授权标签页。' });
  }

  // ---- v1.0.0 例行任务（Routines）配置、运行历史、修复工单与归档消息预览 ----
  const ROUTINES_FILE = join(dataDir, 'routines.json');
  const ROUTINES_RUNS_DIR = join(dataDir, 'routines-runs');
  const ROUTINES_CONTROL_FILE = join(dataDir, 'routines-control.json');
  const REPAIR_TICKETS_FILE = join(dataDir, 'repair-tickets.json');
  const MESSAGES_FILE = join(dataDir, 'messages.jsonl');

  function readRoutinesConfigRaw() {
    const raw = readJsonIfAny(ROUTINES_FILE);
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const rawJobs = Array.isArray(src.jobs) ? src.jobs : [];
    const seen = new Set();
    const jobs = [];
    for (const item of rawJobs) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      const procedure = typeof item.procedure === 'string' ? item.procedure.trim() : '';
      if (!id || !procedure || seen.has(id) || /[/\\]/.test(id)) continue;
      seen.add(id);
      const sched = item.schedule && typeof item.schedule === 'object' ? item.schedule : {};
      const schedule = sched.kind === 'cron' && typeof sched.expression === 'string' && sched.expression.trim().split(/\s+/).length === 5
        ? { kind: 'cron', expression: sched.expression.trim() }
        : { kind: 'interval', minutes: Math.max(1, Math.min(7 * 24 * 60, Math.round(Number(sched.minutes) || 30))) };
      // Safety invariant: unattended routines never enter foreground/L3 mode.
      const targetMode = item.targetMode === 'background' || item.targetMode === 'session' ? item.targetMode : 'isolated-browser';
      jobs.push({
        id,
        procedure,
        schedule,
        targetMode,
        enabled: item.enabled !== false,
        timeoutSec: Math.max(5, Math.min(3600, Math.round(Number(item.timeoutSec) || 90))),
        maxConsecutiveFailures: Math.max(1, Math.min(20, Math.round(Number(item.maxConsecutiveFailures) || 3))),
        catchUp: item.catchUp === 'skip' ? 'skip' : 'once',
        ...(item.quietHours && typeof item.quietHours === 'object' ? { quietHours: item.quietHours } : {}),
        ...(typeof item.pausedReason === 'string' && item.pausedReason.trim() ? { pausedReason: item.pausedReason.trim() } : {}),
      });
    }
    return {
      schemaVersion: 1,
      version: 1,
      enabled: src.enabled === true,
      maxConcurrentRuns: Math.max(1, Math.min(8, Math.round(Number(src.maxConcurrentRuns) || 2))),
      jobs,
    };
  }
  function readRepairTicketsRaw() {
    const raw = readJsonIfAny(REPAIR_TICKETS_FILE);
    return Array.isArray(raw) ? raw.filter(item => item && typeof item === 'object' && !Array.isArray(item)) : [];
  }
  function readRoutineRunsRaw(jobId, limit = 50) {
    let dirs = [];
    if (jobId) {
      const safe = String(jobId).replace(/[^a-zA-Z0-9._-]/g, '_');
      dirs = [join(ROUTINES_RUNS_DIR, safe)];
    } else {
      try {
        dirs = readdirSync(ROUTINES_RUNS_DIR, { withFileTypes: true })
          .filter(d => d.isDirectory())
          .map(d => join(ROUTINES_RUNS_DIR, d.name));
      } catch { dirs = []; }
    }
    const list = [];
    for (const dir of dirs) {
      let files = [];
      try { files = readdirSync(dir).filter(f => f.endsWith('.json')); } catch { continue; }
      for (const file of files) {
        const parsed = readJsonIfAny(join(dir, file));
        if (parsed && typeof parsed.jobId === 'string' && typeof parsed.startedAt === 'string') list.push(parsed);
      }
    }
    list.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
    return list.slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));
  }
  function readRoutinesSummary() {
    const cfg = readRoutinesConfigRaw();
    const tickets = readRepairTicketsRaw();
    const openTickets = tickets.filter(t => t.status === 'open').length;
    return {
      enabled: cfg.enabled,
      maxConcurrentRuns: cfg.maxConcurrentRuns,
      totalJobs: cfg.jobs.length,
      enabledJobs: cfg.jobs.filter(j => j.enabled).length,
      openTickets,
    };
  }
  async function routinesConfigRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'GET') {
      const config = readRoutinesConfigRaw();
      const tickets = readRepairTicketsRaw();
      const latestByJob = {};
      for (const run of readRoutineRunsRaw(undefined, 200)) {
        if (!latestByJob[run.jobId]) latestByJob[run.jobId] = run;
      }
      writeJson(res, 200, { ok: true, config, tickets, latestByJob });
      return;
    }
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    if (Array.isArray(payload.jobs) && payload.jobs.some(j => j && j.targetMode === 'foreground')) {
      writeJson(res, 400, { ok: false, code: 'ROUTINE_FOREGROUND_FORBIDDEN', message: '定时任务严禁无人值守切入 L3 前台模式，仅允许 isolated-browser / background / session。' });
      return;
    }
    const current = readRoutinesConfigRaw();
    const merged = {
      schemaVersion: 1,
      version: 1,
      enabled: typeof payload.enabled === 'boolean' ? payload.enabled : current.enabled,
      maxConcurrentRuns: payload.maxConcurrentRuns !== undefined ? payload.maxConcurrentRuns : current.maxConcurrentRuns,
      jobs: Array.isArray(payload.jobs) ? payload.jobs : current.jobs,
    };
    atomicWriteJson(ROUTINES_FILE, merged);
    const saved = readRoutinesConfigRaw();
    atomicWriteJson(ROUTINES_FILE, saved);
    writeJson(res, 200, { ok: true, config: saved, message: '已保存例行任务调度配置。' });
  }
  async function routinesRunsRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
    const jobId = url.searchParams.get('jobId') || undefined;
    const runs = readRoutineRunsRaw(jobId, 50);
    const tickets = readRepairTicketsRaw().filter(t => !jobId || t.jobId === jobId);
    writeJson(res, 200, { ok: true, runs, tickets });
  }
  async function routinesRunRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    const jobId = typeof payload.jobId === 'string' && payload.jobId.trim() ? payload.jobId.trim() : '';
    if (!jobId) { writeJson(res, 400, { ok: false, message: 'jobId 必须是非空字符串。' }); return; }
    const cfg = readRoutinesConfigRaw();
    if (!cfg.jobs.some(j => j.id === jobId)) {
      writeJson(res, 404, { ok: false, message: `找不到例行任务：${jobId}` });
      return;
    }
    atomicWriteJson(ROUTINES_CONTROL_FILE, { version: 1, action: 'runNow', jobId, at: new Date().toISOString() });
    writeJson(res, 200, { ok: true, jobId, message: `已下发立即试跑指令：${jobId}` });
  }
  async function routinesToggleRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    const jobId = typeof payload.jobId === 'string' && payload.jobId.trim() ? payload.jobId.trim() : '';
    if (!jobId || typeof payload.enabled !== 'boolean') {
      writeJson(res, 400, { ok: false, message: '需要提供 jobId 和布尔值 enabled。' });
      return;
    }
    const cfg = readRoutinesConfigRaw();
    const target = cfg.jobs.find(j => j.id === jobId);
    if (!target) { writeJson(res, 404, { ok: false, message: `找不到例行任务：${jobId}` }); return; }
    target.enabled = payload.enabled;
    if (payload.enabled) delete target.pausedReason;
    atomicWriteJson(ROUTINES_FILE, cfg);
    writeJson(res, 200, { ok: true, config: cfg, message: payload.enabled ? `已启用例行任务：${jobId}` : `已暂停例行任务：${jobId}` });
  }
  async function routinesRepairPromptRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const body = await readBody(req, SMALL_BODY);
    if (!body.ok) { writeJson(res, body.status || 400, { ok: false, message: body.message }); return; }
    const payload = body.value && typeof body.value === 'object' && !Array.isArray(body.value) ? body.value : {};
    const ticketId = typeof payload.ticketId === 'string' && payload.ticketId.trim() ? payload.ticketId.trim() : '';
    const ticket = readRepairTicketsRaw().find(t => t.id === ticketId);
    if (!ticket) { writeJson(res, 404, { ok: false, message: `找不到待修复工单：${ticketId}` }); return; }
    const prompt = [
      `请修复已自动熔断暂停的例行任务「${ticket.jobId}」对应的流程 \`${ticket.procedure}\`。`,
      `- 失败原因：${ticket.error}`,
      ...(ticket.failedStep !== undefined ? [`- 失败步骤：第 ${ticket.failedStep} 步`] : []),
      `- 连续失败次数：${ticket.consecutiveFailures}`,
      `- 现场包路径：\`${ticket.artifactPath}\``,
      '请先读取现场包与目标页面/窗口，修复后用 `procedure_save` 生成新版本，再回到设置页「例行任务」恢复调度。',
    ].join('\n');
    writeJson(res, 200, { ok: true, ticketId, prompt });
  }
  async function messagesRecentRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method === 'DELETE') {
      try { rmSync(MESSAGES_FILE, { force: true }); } catch { /* ignore */ }
      writeJson(res, 200, { ok: true, message: '已清空归档消息记录。' });
      return;
    }
    if (method !== 'GET') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1');
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    let lines = [];
    try { lines = readFileSync(MESSAGES_FILE, 'utf8').split(/\r?\n/).filter(Boolean); } catch { lines = []; }
    const seen = new Set();
    const messages = [];
    let encryptedCount = 0;
    for (let i = lines.length - 1; i >= 0 && messages.length < 50; i--) {
      const line = lines[i];
      let rec = null;
      try { rec = JSON.parse(line); } catch { encryptedCount += 1; continue; }
      if (!rec || typeof rec !== 'object') continue;
      const id = typeof rec.id === 'string' ? rec.id : String(i);
      if (seen.has(id)) continue;
      seen.add(id);
      if (q) {
        const hay = [rec.channel, rec.content, rec.speakerName, rec.conversationName, rec.procedure].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(q)) continue;
      }
      messages.push({
        id,
        channel: String(rec.channel || ''),
        procedure: String(rec.procedure || ''),
        speakerName: String(rec.speakerName || rec.speakerId || ''),
        conversationName: String(rec.conversationName || rec.conversationId || ''),
        content: String(rec.content || '').slice(0, 300),
        occurredAt: String(rec.occurredAt || ''),
      });
    }
    writeJson(res, 200, { ok: true, messages, encryptedCount });
  }

  const CONFLICT_PATTERNS = [/computer[-_]?use/i, /desktop[-_]?use/i, /gui[-_]?agent/i];
  const SELF_PLUGIN_NAMES = new Set(['evolution-computer-use-win', 'evolution-computer-use-win/plugin', 'evolution-desktop-mode', 'evolution-computer-use']);
  function resolveProfileDir() {
    return opts.profileDir || process.env.DSH_PROFILE_DIR || join(homedir(), '.dsh', 'profiles', 'desktop');
  }
  function detectConflicts() {
    const profileDir = resolveProfileDir();
    const found = new Map();
    const add = (name, source) => {
      if (typeof name !== 'string' || !name.trim() || SELF_PLUGIN_NAMES.has(name)) return;
      if (!CONFLICT_PATTERNS.some(re => re.test(name))) return;
      if (!found.has(name)) found.set(name, source);
    };
    const pkg = readJsonIfAny(join(profileDir, 'package.json'));
    if (pkg && typeof pkg === 'object') {
      if (pkg.dependencies && typeof pkg.dependencies === 'object') for (const name of Object.keys(pkg.dependencies)) add(name, 'dependencies');
      if (pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)) for (const name of pkg.dsh.profile.bundles) add(name, 'bundles');
    }
    try {
      const patch = readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8');
      for (const line of patch.split(/\r?\n/)) {
        const nameMatch = /^\s*(?:-\s*)?name:\s*['"]?([^'"\s#]+)['"]?/.exec(line);
        if (nameMatch) add(nameMatch[1], 'cordis.patch.yml');
        const idMatch = /^\s*-\s*id:\s*['"]?([^'"\s#]+)['"]?/.exec(line);
        if (idMatch) add(idMatch[1], 'cordis.patch.yml');
      }
    } catch { /* 没有 patch 文件 */ }
    return [...found.entries()].map(([name, source]) => ({ name, source })).sort((a, b) => a.name.localeCompare(b.name));
  }
  async function conflictsDisableSelfRoute(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'POST') { writeJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    try { writeMode('off'); } catch (error) { writeJson(res, 500, { ok: false, message: '停用本插件失败：' + messageOf(error) }); return; }
    writeJson(res, 200, { ok: true, message: '已停用本插件（桌面模式写为 off）。请在 DSH 插件页停用其他电脑操控插件，然后重启 DSH。', status: collectPluginStatus(false) });
  }

  const guarded = (handler) =>
    function guardedHandler(req, res) {
      const method = String(req.method || 'GET').toUpperCase();
      // 写接口先过跨站检查：跨站页面在用户浏览器里发起的 POST/DELETE 一律拒绝，避免被 CSRF 切模式/传字体/删文件。
      if (!SAFE_METHODS.has(method) && !sameOrigin(req)) {
        writeJson(res, 403, { ok: false, message: '拒绝跨站请求' });
        return;
      }
      Promise.resolve()
        .then(() => handler(req, res))
        .catch((error) => {
          console.error('[evolution-desktop-mode] 接口出错：', error);
          if (!res.headersSent) writeJson(res, 500, { ok: false, message: messageOf(error) });
          else if (typeof res.end === 'function') res.end();
        });
    };

  return {
    dataDir,
    activityFile,
    appearanceFile,
    modeFile,
    settingsFile,
    policiesFile,
    fontsDir,
    foregroundSoundFile,
    init,
    currentMode,
    currentOverlay,
    getAppearance: readAppearance,
    getPolicies,
    maybeAutoInstallBrowser,
    setNotify(fn) {
      notify = typeof fn === 'function' ? fn : () => {};
    },
    routes: [
      { path: '/read', handler: guarded(readRoute) },
      { path: '/set', handler: guarded(setRoute) },
      { path: '/appearance', handler: guarded(appearanceRoute) },
      { path: '/fonts', handler: guarded(fontsRoute) },
      { path: '/fonts/delete', handler: guarded(fontsDeleteRoute) },
      { path: '/apps', handler: guarded(appsRoute) },
      { path: '/policies', handler: guarded(policiesRoute) },
      { path: '/session/status', handler: guarded(sessionStatusRoute) },
      { path: '/session/repair', handler: guarded(sessionRepairRoute) },
      { path: '/session/preview', handler: guarded(sessionPreviewRoute) },
      { path: '/session/stop', handler: guarded(sessionStopRoute) },
      { path: '/foreground-sound', handler: guarded(foregroundSoundRoute) },
      { path: '/foreground-sound/audio', handler: guarded(foregroundSoundAudioRoute) },
      { path: '/foreground-sound/upload', handler: guarded(foregroundSoundUploadRoute) },
      { path: '/plugin-status', handler: guarded(pluginStatusRoute) },
      { path: '/browser/install', handler: guarded(browserInstallRoute) },
      { path: '/browser/auto-install', handler: guarded(browserAutoInstallRoute) },
      { path: '/browser/headed/install', handler: guarded(browserHeadedInstallRoute) },
      { path: '/browser/headed/mode', handler: guarded(browserHeadedModeRoute) },
      { path: '/procedures/drafts', handler: guarded(proceduresDraftsRoute) },
      { path: '/procedures/approve', handler: guarded(proceduresApproveRoute) },
      { path: '/procedures/reject', handler: guarded(proceduresRejectRoute) },
      { path: '/procedure-drafts', handler: guarded(procedureDraftsRoute) },
      { path: '/procedure-drafts/approve', handler: guarded(procedureDraftApproveRoute) },
      { path: '/procedure-drafts/discard', handler: guarded(procedureDraftDiscardRoute) },
      { path: '/handoff', handler: guarded(handoffRoute) },
      { path: '/handoff/continue', handler: guarded(handoffContinueRoute) },
      { path: '/handoff/cancel', handler: guarded(handoffCancelRoute) },
      { path: '/browser/source', handler: guarded(browserSourceRoute) },
      { path: '/browser/system-fallback', handler: guarded(browserSystemFallbackRoute) },
      { path: '/browser/bridge/tabs', handler: guarded(browserBridgeTabsRoute) },
      { path: '/browser/bridge/select', handler: guarded(browserBridgeSelectRoute) },
      { path: '/browser/bridge/disconnect', handler: guarded(browserBridgeDisconnectRoute) },
      { path: '/browser/bridge/config', handler: guarded(browserBridgeConfigRoute) },
      { path: '/browser/bridge/token/rotate', handler: guarded(browserBridgeTokenRotateRoute) },
      { path: '/browser/bridge/revoke', handler: guarded(browserBridgeRevokeRoute) },
      { path: '/browser/bridge/halt', handler: guarded(browserBridgeHaltRoute) },
      { path: '/browser/bridge/clear-halt', handler: guarded(browserBridgeClearHaltRoute) },
      { path: '/routines/config', handler: guarded(routinesConfigRoute) },
      { path: '/routines/runs', handler: guarded(routinesRunsRoute) },
      { path: '/routines/run', handler: guarded(routinesRunRoute) },
      { path: '/routines/toggle', handler: guarded(routinesToggleRoute) },
      { path: '/routines/repair-prompt', handler: guarded(routinesRepairPromptRoute) },
      { path: '/messages/recent', handler: guarded(messagesRecentRoute) },
      { path: '/conflicts/disable-self', handler: guarded(conflictsDisableSelfRoute) },
      { path: '/quick-selftest', handler: guarded(quickSelftestRoute) },
    ],
  };
}

let installedCache = { at: 0, families: [] };
