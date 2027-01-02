import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';

function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-v1-routes-'));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function invokeRoute(
  api: ReturnType<typeof createSettingsApi>,
  urlPath: string,
  options: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const pathname = urlPath.split('?')[0]!;
  const entry = api.routes.find((r: { path: string }) => r.path === pathname);
  assert.ok(entry, `missing route ${pathname}`);
  const method = options.method ?? 'GET';
  const rawBody = options.body !== undefined ? JSON.stringify(options.body) : '';
  const listeners = new Map<string, Array<(arg?: unknown) => void>>();
  const req = {
    method,
    url: urlPath,
    headers: {
      host: '127.0.0.1:3000',
      ...(rawBody ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    on(event: string, fn: (arg?: unknown) => void) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return req;
    },
    destroy() {},
  };
  let resolved = false;
  let chunks = '';
  return new Promise(resolve => {
    const res = {
      statusCode: 200,
      headersSent: false,
      setHeader() {},
      end(chunk?: string) {
        if (resolved) return;
        resolved = true;
        res.headersSent = true;
        if (chunk) chunks += chunk;
        resolve({ status: res.statusCode, json: chunks ? JSON.parse(chunks) as Record<string, unknown> : {} });
      },
    };
    entry.handler(req as never, res as never);
    queueMicrotask(() => {
      if (rawBody) {
        for (const fn of listeners.get('data') ?? []) fn(Buffer.from(rawBody, 'utf8'));
      }
      for (const fn of listeners.get('end') ?? []) fn();
    });
  });
}

test('routines routes handle config, foreground rejection, toggle, runNow, repair-prompt, messages preview, and CSRF', async () => {
  await withTempDir(async dir => {
    const api = createSettingsApi({ dataDir: dir, config: {} });

    // CSRF guard
    const csrf = await invokeRoute(api, '/routines/config', {
      method: 'POST',
      body: { enabled: true },
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(csrf.status, 403);

    // Reject foreground/L3 unattended scheduling
    const bad = await invokeRoute(api, '/routines/config', {
      method: 'POST',
      body: { enabled: true, jobs: [{ id: 'j1', procedure: 'a/b', targetMode: 'foreground', schedule: { kind: 'interval', minutes: 10 } }] },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.json['code'], 'ROUTINE_FOREGROUND_FORBIDDEN');

    // Save valid config
    const saved = await invokeRoute(api, '/routines/config', {
      method: 'POST',
      body: {
        enabled: true,
        maxConcurrentRuns: 3,
        jobs: [{ id: 'orders', procedure: 'erp/orders', targetMode: 'isolated-browser', schedule: { kind: 'interval', minutes: 30 } }],
      },
    });
    assert.equal(saved.status, 200);

    // Status exposes routines summary
    const status = await invokeRoute(api, '/plugin-status');
    assert.equal(status.status, 200);
    const routinesSummary = (status.json['value'] as Record<string, unknown>)['routines'] as Record<string, unknown>;
    assert.equal(routinesSummary['enabled'], true);
    assert.equal(routinesSummary['totalJobs'], 1);

    // Toggle pause / resume
    const paused = await invokeRoute(api, '/routines/toggle', { method: 'POST', body: { jobId: 'orders', enabled: false } });
    assert.equal(paused.status, 200);
    const resumed = await invokeRoute(api, '/routines/toggle', { method: 'POST', body: { jobId: 'orders', enabled: true } });
    assert.equal(resumed.status, 200);

    // Run now writes control file
    const runRes = await invokeRoute(api, '/routines/run', { method: 'POST', body: { jobId: 'orders' } });
    assert.equal(runRes.status, 200);
    const ctrl = JSON.parse(readFileSync(join(dir, 'routines-control.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(ctrl['action'], 'runNow');
    assert.equal(ctrl['jobId'], 'orders');

    // Repair prompt generation
    writeFileSync(join(dir, 'repair-tickets.json'), JSON.stringify([{
      id: 't-1',
      jobId: 'orders',
      procedure: 'erp/orders',
      status: 'open',
      consecutiveFailures: 3,
      error: '找不到表格',
      failedStep: 2,
      artifactPath: join(dir, 'routines-runs', 'orders', 'fail.json'),
    }]), 'utf8');
    const promptRes = await invokeRoute(api, '/routines/repair-prompt', { method: 'POST', body: { ticketId: 't-1' } });
    assert.equal(promptRes.status, 200);
    assert.ok(String(promptRes.json['prompt']).includes('erp/orders'));

    // Messages preview filters plaintext, counts encrypted lines, and supports DELETE clear
    writeFileSync(join(dir, 'messages.jsonl'), [
      JSON.stringify({ id: 'm1', channel: 'slack', speakerName: 'Alice', content: '订单已发货', occurredAt: '2027-01-02T10:00:00Z' }),
      JSON.stringify({ id: 'm2', channel: 'mail', speakerName: 'Bob', content: '周报汇总', occurredAt: '2027-01-02T11:00:00Z' }),
      'ENCRYPTED_OPAQUE_BLOB_LINE',
    ].join('\n') + '\n', 'utf8');
    const msgs = await invokeRoute(api, '/messages/recent?q=%E8%AE%A2%E5%8D%95');
    assert.equal(msgs.status, 200);
    assert.equal((msgs.json['messages'] as unknown[]).length, 1);
    assert.equal(msgs.json['encryptedCount'], 1);

    const cleared = await invokeRoute(api, '/messages/recent', { method: 'DELETE' });
    assert.equal(cleared.status, 200);
    const afterClear = await invokeRoute(api, '/messages/recent');
    assert.equal((afterClear.json['messages'] as unknown[]).length, 0);
  });
});
