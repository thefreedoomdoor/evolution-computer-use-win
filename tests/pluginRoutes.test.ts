// tests/pluginRoutes.test.ts
// 本机写接口的跨站（CSRF）防护：跨站的 POST/DELETE 必须被拒，只读 GET 不受影响，同源/非浏览器仍可写。
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
// 纯 JS 插件模块，无 .d.ts；运行时没问题，tsc 需要个提示。
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';

const made: string[] = [];
function temp(): string { const dir = mkdtempSync(join(tmpdir(), 'evocu-routes-')); made.push(dir); return dir; }
test.after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

type Reply = { status: number; json?: any };
/** 用假的 req（EventEmitter）/ res 调一个路由 handler，返回状态码和 JSON 体。 */
function call(handler: (req: any, res: any) => void, opts: { method: string; url?: string; headers?: Record<string, string>; body?: unknown }): Promise<Reply> {
  return new Promise((resolve) => {
    const req = new EventEmitter() as any;
    req.method = opts.method;
    req.url = opts.url ?? '/';
    req.headers = opts.headers ?? {};
    const res: any = {
      statusCode: 0, headersSent: false, headers: {} as Record<string, string>,
      setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; },
      end(text?: string) { this.headersSent = true; resolve({ status: this.statusCode, json: text ? JSON.parse(text) : undefined }); },
    };
    // handler 的微任务要先跑、readBody 的监听要先挂上，再把请求体推过去。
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

test('跨站 POST /set 被拒绝，不会改动模式', async () => {
  const api = createSettingsApi({ dataDir: temp() });
  const reply = await call(route(api, '/set'), {
    method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: { desktopMode: 'foreground' },
  });
  assert.equal(reply.status, 403);
  assert.equal(api.currentMode(), 'background', '模式没被跨站请求改掉');
});

test('Origin 与 Host 不一致的 POST 被拒绝', async () => {
  const api = createSettingsApi({ dataDir: temp() });
  const reply = await call(route(api, '/set'), {
    method: 'POST', headers: { origin: 'http://evil.example', host: '127.0.0.1:1234' }, body: { desktopMode: 'foreground' },
  });
  assert.equal(reply.status, 403);
  assert.equal(api.currentMode(), 'background');
});

test('不透明来源（Origin: null）的 POST 被拒绝', async () => {
  const api = createSettingsApi({ dataDir: temp() });
  const reply = await call(route(api, '/set'), {
    method: 'POST', headers: { origin: 'null' }, body: { desktopMode: 'foreground' },
  });
  assert.equal(reply.status, 403);
});

test('跨站 DELETE /fonts 被拒绝', async () => {
  const api = createSettingsApi({ dataDir: temp() });
  const reply = await call(route(api, '/fonts'), {
    method: 'DELETE', url: '/fonts?file=whatever.ttf', headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(reply.status, 403);
});

test('同源 POST /set 正常写入', async () => {
  const api = createSettingsApi({ dataDir: temp() });
  const reply = await call(route(api, '/set'), {
    method: 'POST', headers: { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:1234', host: '127.0.0.1:1234' },
    body: { desktopMode: 'foreground' },
  });
  assert.equal(reply.status, 200);
  assert.equal(api.currentMode(), 'foreground');
});

test('没有来源头的非浏览器 POST 仍可写（威胁模型只针对浏览器 CSRF）', async () => {
  const api = createSettingsApi({ dataDir: temp() });
  const reply = await call(route(api, '/set'), { method: 'POST', headers: {}, body: { desktopMode: 'off' } });
  assert.equal(reply.status, 200);
  assert.equal(api.currentMode(), 'off');
});

test('只读 GET /read 即使带跨站头也放行（它不改状态）', async () => {
  const api = createSettingsApi({ dataDir: temp() });
  const reply = await call(route(api, '/read'), { method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(reply.status, 200);
  assert.equal(reply.json?.ok, true);
});
