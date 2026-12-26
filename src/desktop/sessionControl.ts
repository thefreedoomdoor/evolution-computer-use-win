// src/desktop/sessionControl.ts
// 跨进程子会话控制桥：DSH 插件设置页（plugin/lib/routes.js）跑在 DSH 宿主进程里，
// computer.ts 的活动子会话在 CLI/MCP 进程里。这里开一个只绑 127.0.0.1 的小 HTTP 服务，
// 把描述符（pid/port/token）写到数据目录，路由侧用 resolveSessionControl 读回来。
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { isDesktopMode, type DesktopMode } from './mode.ts';

export const SESSION_CONTROL_FILE = 'session-control.json';
export const SESSION_PREVIEW_CONTROL_FILE = 'session-preview-control.json';
export const SESSION_CONTROL_VERSION = 1;
const MAX_BODY = 64 * 1024;

export interface SessionControlDescriptor {
  version: number;
  pid: number;
  port: number;
  token: string;
  updatedAt: string;
  /** 这个桥实际能做的操作；旧进程没有这个字段时只能当作只有 preview/stop。 */
  capabilities?: string[];
}

export interface SessionControlOperations {
  preview(visible: boolean, fps?: number): Promise<unknown>;
  stop(): Promise<unknown>;
  /** signal 在调用方放弃等待（HTTP 连接断开）时中止；底层实现可以据此取消或尽早收手。 */
  setDesktopMode?(mode: DesktopMode, signal?: AbortSignal): Promise<DesktopModeSwitchResult>;
  getDesktopMode?(): DesktopMode;
}

export interface DesktopModeSwitchResult {
  ok: boolean;
  desktopMode: DesktopMode;
  message?: string;
}

export interface SessionControlServer {
  port: number;
  descriptorPath: string;
  close(): Promise<void>;
}

/** 调用方等待一次桌面模式切换时的选项。 */
export interface SessionControlDesktopModeOptions {
  /** 路由超时时用它中止这次 HTTP 请求，别让请求在后台继续占着桥。 */
  signal?: AbortSignal;
  /** 这次切换最多等多久（毫秒）；默认 310 秒，前台授权和拉起子会话都可能很慢。 */
  timeoutMs?: number;
}

export interface SessionControl {
  preview(visible: boolean, fps?: number): Promise<unknown>;
  stop(): Promise<unknown>;
  setDesktopMode?(mode: DesktopMode, options?: SessionControlDesktopModeOptions): Promise<DesktopModeSwitchResult>;
  getDesktopMode?(): Promise<DesktopMode>;
}

function tokenMatches(given: string | undefined, token: string): boolean {
  const a = createHash('sha256').update(given ?? '').digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b) && typeof given === 'string' && given.length === token.length;
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  try {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(value));
  } catch { /* the peer already went away */ }
}

function readJsonBody(req: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; status: number; message: string }> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (result: { ok: true; value: unknown } | { ok: false; status: number; message: string }) => { if (!done) { done = true; resolve(result); } };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) { finish({ ok: false, status: 413, message: '请求体太大' }); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { finish({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }); }
      catch { finish({ ok: false, status: 400, message: '请求体必须是 JSON' }); }
    });
    req.on('error', () => finish({ ok: false, status: 400, message: '请求体读取失败' }));
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 在 dataDir 里写描述符并用一个只绑 127.0.0.1 的 HTTP 服务对外提供 preview/stop。 */
export async function startSessionControlServer(options: { dataDir: string; control: SessionControlOperations; fileName?: string }): Promise<SessionControlServer> {
  const token = randomBytes(32).toString('hex');
  const descriptorPath = join(options.dataDir, options.fileName ?? SESSION_CONTROL_FILE);
  const server = createServer((req, res) => { void handle(req, res); });
  let desktopSwitchPending = false;
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method || 'GET').toUpperCase();
    const path = (req.url || '').split('?')[0];
    if (method !== 'POST' && !(method === 'GET' && path === '/desktop-mode')) { sendJson(res, 405, { ok: false, message: 'method not allowed' }); return; }
    const header = req.headers['authorization'];
    const given = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!tokenMatches(given, token)) { sendJson(res, 401, { ok: false, status: 'unauthorized', message: '未授权的请求：缺少或错误的令牌。' }); return; }
    if (method === 'GET') {
      if (typeof options.control.getDesktopMode !== 'function') { sendJson(res, 404, { ok: false, message: 'not found' }); return; }
      try { sendJson(res, 200, { ok: true, desktopMode: options.control.getDesktopMode() }); }
      catch (error) { sendJson(res, 500, { ok: false, message: error instanceof Error ? error.message : String(error) }); }
      return;
    }
    const parsed = await readJsonBody(req);
    if (!parsed.ok) { sendJson(res, parsed.status, { ok: false, message: parsed.message }); return; }
    if (!isObject(parsed.value)) { sendJson(res, 400, { ok: false, message: '请求体必须是 JSON 对象' }); return; }
    try {
      if (path === '/desktop-mode') {
        const candidate = parsed.value.mode;
        if (candidate !== 'off' && candidate !== 'background' && candidate !== 'session' && candidate !== 'foreground') {
          sendJson(res, 400, { ok: false, code: 'bad-mode', message: '桌面模式只能是 off、background、session、foreground。' });
          return;
        }
        if (typeof options.control.setDesktopMode !== 'function') { sendJson(res, 404, { ok: false, message: 'not found' }); return; }
        if (desktopSwitchPending) { sendJson(res, 409, { ok: false, code: 'busy', message: '正在切换桌面模式，请等当前切换结束。' }); return; }
        desktopSwitchPending = true;
        const switchAbort = new AbortController();
        let released = false;
        const release = () => { if (!released) { released = true; desktopSwitchPending = false; } };
        // 路由超时会中止 HTTP 请求：底层切换没法强制取消，但桥不能被它一直占着，
        // 所以调用方一断开就释放占用，并把中止信号交给底层实现。
        const onClose = () => { if (!res.writableEnded) { switchAbort.abort(); release(); } };
        res.on('close', onClose);
        try {
          const result = await options.control.setDesktopMode(candidate as DesktopMode, switchAbort.signal);
          if (!result.ok) { sendJson(res, 502, { ok: false, code: 'switch-failed', message: result.message || '切换桌面模式失败。', desktopMode: result.desktopMode }); return; }
          sendJson(res, 200, { ok: true, desktopMode: result.desktopMode, applied: true, ...(result.message === undefined ? {} : { message: result.message }) });
        } catch (error) {
          if (!switchAbort.signal.aborted) sendJson(res, 502, { ok: false, code: 'switch-failed', message: error instanceof Error ? error.message : String(error) });
        } finally {
          res.removeListener('close', onClose);
          release();
        }
        return;
      }
      if (path === '/session/preview') {
        if (typeof parsed.value.visible !== 'boolean') { sendJson(res, 400, { ok: false, message: 'visible 必须是布尔值' }); return; }
        const hasFps = parsed.value.fps !== undefined;
        if (hasFps && (typeof parsed.value.fps !== 'number' || !Number.isInteger(parsed.value.fps) || (parsed.value.fps !== 0 && parsed.value.fps !== 30 && parsed.value.fps !== 60 && parsed.value.fps !== 120))) {
          sendJson(res, 400, { ok: false, message: '预览帧率非法：只允许 0、30、60、120。' });
          return;
        }
        const value = hasFps
          ? await options.control.preview(parsed.value.visible, parsed.value.fps as number)
          : await options.control.preview(parsed.value.visible);
        sendJson(res, 200, { ok: true, value });
        return;
      }
      if (path === '/session/stop') {
        if (parsed.value.confirm !== true) { sendJson(res, 400, { ok: false, status: 'refused', message: '停止子会话需要明确确认：请带 confirm: true。' }); return; }
        const value = await options.control.stop();
        const record = isObject(value) ? value as Record<string, unknown> : {};
        sendJson(res, 200, { ok: record.ok !== false, ...(record.status === undefined ? {} : { status: record.status }), ...(record.message === undefined ? {} : { message: record.message }), value });
        return;
      }
      sendJson(res, 404, { ok: false, message: 'not found' });
    } catch (error) {
      sendJson(res, 400, { ok: false, status: 'invalid-state', message: error instanceof Error ? error.message : String(error) });
    }
  };
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  server.unref?.();
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const capabilities = ['preview', 'stop'];
  const canGetDesktopMode = typeof options.control.getDesktopMode === 'function';
  const canSetDesktopMode = typeof options.control.setDesktopMode === 'function';
  if (canGetDesktopMode) capabilities.push('desktop-mode-get');
  if (canSetDesktopMode) capabilities.push('desktop-mode-set');
  // 聚合名留给只认它的旧插件：只有读写都在时才声明，免得只读的桥被调用 set 得到 404。
  if (canGetDesktopMode && canSetDesktopMode) capabilities.push('desktop-mode');
  const descriptor: SessionControlDescriptor = { version: SESSION_CONTROL_VERSION, pid: process.pid, port, token, updatedAt: new Date().toISOString(), capabilities };
  try {
    mkdirSync(options.dataDir, { recursive: true });
    const tmp = descriptorPath + '.' + process.pid + '.tmp';
    writeFileSync(tmp, JSON.stringify(descriptor), 'utf8');
    renameSync(tmp, descriptorPath);
  } catch (error) {
    await new Promise<void>(resolve => server.close(() => resolve()));
    throw error;
  }
  let closed = false;
  return {
    port,
    descriptorPath,
    async close() {
      if (closed) return;
      closed = true;
      try {
        const current = JSON.parse(readFileSync(descriptorPath, 'utf8')) as Partial<SessionControlDescriptor>;
        if (current && current.token === token) rmSync(descriptorPath, { force: true });
      } catch { /* missing/corrupt descriptor: leave it to the next start */ }
      await new Promise<void>(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        server.close(finish);
        (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
        const timer = setTimeout(() => { (server as { closeAllConnections?: () => void }).closeAllConnections?.(); finish(); }, 200);
        timer.unref?.();
      });
    },
  };
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

function requestControl(descriptor: SessionControlDescriptor, path: '/session/preview' | '/session/stop', body: Record<string, unknown>, timeoutMs = 5000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const req = httpRequest({ host: '127.0.0.1', port: descriptor.port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': payload.length, authorization: 'Bearer ' + descriptor.token } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        let parsed: unknown;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { reject(new Error('子会话控制通道返回的不是 JSON。')); return; }
        if (!isObject(parsed)) { reject(new Error('子会话控制通道返回了无效响应。')); return; }
        if (res.statusCode !== 200 || parsed.ok !== true) { reject(new Error(typeof parsed.message === 'string' ? parsed.message : '子会话控制通道拒绝了请求。')); return; }
        resolve(parsed.value);
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('子会话控制通道超时。')));
    req.on('error', reject);
    req.end(payload);
  });
}

function requestDesktopMode(descriptor: SessionControlDescriptor, mode: DesktopMode, options: SessionControlDesktopModeOptions = {}): Promise<DesktopModeSwitchResult> {
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : 310_000;
  const signal = options.signal;
  const timeoutError = () => Object.assign(new Error('桌面模式控制通道超时。'), { code: 'ETIMEDOUT' });
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(timeoutError()); return; }
    let done = false;
    let req: ClientRequest | undefined;
    const onAbort = () => { req?.destroy(timeoutError()); };
    const settle = (finish: () => void) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      finish();
    };
    const payload = Buffer.from(JSON.stringify({ mode }), 'utf8');
    req = httpRequest({ host: '127.0.0.1', port: descriptor.port, path: '/desktop-mode', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': payload.length, authorization: 'Bearer ' + descriptor.token } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        let parsed: unknown;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { settle(() => reject(new Error('桌面模式控制通道返回的不是 JSON。'))); return; }
        if (!isObject(parsed)) { settle(() => reject(new Error('桌面模式控制通道返回了无效响应。'))); return; }
        if (res.statusCode !== 200 || parsed.ok !== true) {
          const error = new Error(typeof parsed.message === 'string' ? parsed.message : '桌面模式切换失败。') as NodeJS.ErrnoException & { statusCode?: number };
          error.statusCode = res.statusCode;
          if (res.statusCode === 404 || res.statusCode === 405 || res.statusCode === 501) error.code = 'ENOSYS';
          settle(() => reject(error));
          return;
        }
        if (typeof parsed.desktopMode !== 'string' || !isDesktopMode(parsed.desktopMode)) { settle(() => reject(new Error('桌面模式控制通道返回了无效模式。'))); return; }
        settle(() => resolve({ ok: true, desktopMode: parsed.desktopMode as DesktopMode, ...(typeof parsed.message === 'string' ? { message: parsed.message } : {}) }));
      });
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    req.setTimeout(timeoutMs, () => req?.destroy(timeoutError()));
    req.on('error', error => settle(() => reject(error)));
    req.end(payload);
  });
}

function requestDesktopModeState(descriptor: SessionControlDescriptor, timeoutMs = 5000): Promise<DesktopMode> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: descriptor.port, path: '/desktop-mode', method: 'GET', headers: { authorization: 'Bearer ' + descriptor.token } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        let parsed: unknown;
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { reject(new Error('桌面模式控制通道返回的不是 JSON。')); return; }
        if (!isObject(parsed)) { reject(new Error('桌面模式控制通道返回了无效响应。')); return; }
        if (res.statusCode !== 200 || parsed.ok !== true || typeof parsed.desktopMode !== 'string' || !isDesktopMode(parsed.desktopMode)) {
          const error = new Error(typeof parsed.message === 'string' ? parsed.message : '读取桌面模式失败。') as NodeJS.ErrnoException & { statusCode?: number };
          error.statusCode = res.statusCode;
          if (res.statusCode === 404 || res.statusCode === 405 || res.statusCode === 501) error.code = 'ENOSYS';
          reject(error);
          return;
        }
        resolve(parsed.desktopMode as DesktopMode);
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('桌面模式控制通道超时。'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end();
  });
}

/** 读 dataDir 里的描述符；没有、pid 已死或格式坏都算没有活动子会话（返回 undefined）。 */
export async function resolveSessionControl(options: { dataDir: string; fileName?: string; timeoutMs?: number }): Promise<SessionControl | undefined> {
  const descriptorPath = join(options.dataDir, options.fileName ?? SESSION_CONTROL_FILE);
  if (!existsSync(descriptorPath)) return undefined;
  let descriptor: SessionControlDescriptor;
  try {
    const parsed = JSON.parse(readFileSync(descriptorPath, 'utf8')) as Partial<SessionControlDescriptor>;
    if (!isObject(parsed) || parsed.version !== SESSION_CONTROL_VERSION || typeof parsed.pid !== 'number' || typeof parsed.port !== 'number' || typeof parsed.token !== 'string') return undefined;
    if (!alive(parsed.pid)) return undefined;
    descriptor = parsed as SessionControlDescriptor;
  } catch { return undefined; }
  const capabilities = Array.isArray(descriptor.capabilities) ? descriptor.capabilities.filter((item): item is string => typeof item === 'string') : [];
  // 'desktop-mode' 是旧桥的聚合名，读写都声明时才算；新桥按 get/set 分开声明。
  const supportsDesktopModeGet = capabilities.includes('desktop-mode-get') || capabilities.includes('desktop-mode');
  const supportsDesktopModeSet = capabilities.includes('desktop-mode-set') || capabilities.includes('desktop-mode');
  const control: SessionControl = {
    preview: (visible, fps) => requestControl(descriptor, '/session/preview', fps === undefined ? { visible } : { visible, fps }, options.timeoutMs),
    stop: () => requestControl(descriptor, '/session/stop', { confirm: true }, options.timeoutMs),
  };
  if (supportsDesktopModeSet) control.setDesktopMode = (mode, switchOptions) => requestDesktopMode(descriptor, mode, switchOptions);
  if (supportsDesktopModeGet) control.getDesktopMode = () => requestDesktopModeState(descriptor);
  return control;
}

/** CLI 常驻的预览控制桥：没有活动子会话时也能接设置页的预览开关；拉起临时子会话可能超过 5 秒，默认等 180 秒。 */
export async function resolvePreviewSessionControl(options: { dataDir: string; timeoutMs?: number }): Promise<SessionControl | undefined> {
  return resolveSessionControl({ dataDir: options.dataDir, fileName: SESSION_PREVIEW_CONTROL_FILE, timeoutMs: options.timeoutMs ?? 180_000 });
}
