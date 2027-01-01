import assert from 'node:assert/strict';
import test from 'node:test';
import { startTargetServer } from '../bench/evocu-bench/targets/server.mjs';

interface PostResult {
  status: number;
  json: any;
  text: string;
}

async function postRaw(url: string, body: string | null): Promise<PostResult> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    ...(body === null ? {} : { body }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

async function postEvent(baseUrl: string, kind: string, data: Record<string, unknown>): Promise<PostResult> {
  return postRaw(baseUrl + '/api/ab/event', JSON.stringify({ kind, data }));
}

async function getState(baseUrl: string): Promise<any> {
  const res = await fetch(baseUrl + '/api/ab/state');
  assert.equal(res.status, 200);
  return res.json();
}

test('A/B target endpoints append events per kind in order, report counts, reset, and isolate state per server', async () => {
  const server = await startTargetServer();
  const second = await startTargetServer();
  try {
    assert.deepEqual(await getState(server.baseUrl), { exam: [], card: [], ticket: [], approval: [] });

    const exam1 = await postEvent(server.baseUrl, 'exam', { score: 87, total: 100, answered: 100, seed: 777 });
    assert.equal(exam1.status, 200);
    assert.deepEqual(exam1.json, { ok: true, count: 1 });

    const exam2 = await postEvent(server.baseUrl, 'exam', { score: 55, total: 100, answered: 100, seed: 777 });
    assert.equal(exam2.status, 200);
    assert.deepEqual(exam2.json, { ok: true, count: 2 });

    const card = await postEvent(server.baseUrl, 'card', { status: 'won', turn: 2, maxTurns: 3, enemyHp: 0, playerHp: 30, clicks: 4 });
    assert.equal(card.status, 200);
    assert.deepEqual(card.json, { ok: true, count: 1 });

    const ticket = await postEvent(server.baseUrl, 'ticket', { id: 'TK-1003', title: '网络抖动排查', owner: '张三', tag: '网络', mode: 'v2-mutated' });
    assert.equal(ticket.status, 200);
    assert.deepEqual(ticket.json, { ok: true, count: 1 });

    const approval = await postEvent(server.baseUrl, 'approval', { applicant: '李四', kind: 'urgent', budgetCode: 'BUD-2026', note: '紧急采购', popupBlocked: 1 });
    assert.equal(approval.status, 200);
    assert.deepEqual(approval.json, { ok: true, count: 1 });

    const state = await getState(server.baseUrl);
    assert.deepEqual(Object.keys(state), ['exam', 'card', 'ticket', 'approval']);
    assert.deepEqual(state.exam, [
      { score: 87, total: 100, answered: 100, seed: 777 },
      { score: 55, total: 100, answered: 100, seed: 777 },
    ]);
    assert.deepEqual(state.card, [{ status: 'won', turn: 2, maxTurns: 3, enemyHp: 0, playerHp: 30, clicks: 4 }]);
    assert.deepEqual(state.ticket, [{ id: 'TK-1003', title: '网络抖动排查', owner: '张三', tag: '网络', mode: 'v2-mutated' }]);
    assert.deepEqual(state.approval, [{ applicant: '李四', kind: 'urgent', budgetCode: 'BUD-2026', note: '紧急采购', popupBlocked: 1 }]);

    // A second server instance has its own closure state.
    assert.deepEqual(await getState(second.baseUrl), { exam: [], card: [], ticket: [], approval: [] });

    const reset = await postRaw(server.baseUrl + '/api/ab/reset', null);
    assert.equal(reset.status, 200);
    assert.deepEqual(reset.json, { ok: true });
    assert.deepEqual(await getState(server.baseUrl), { exam: [], card: [], ticket: [], approval: [] });
    assert.deepEqual(await getState(second.baseUrl), { exam: [], card: [], ticket: [], approval: [] });

    const afterReset = await postEvent(server.baseUrl, 'exam', { score: 100, total: 100, answered: 100, seed: 777 });
    assert.equal(afterReset.status, 200);
    assert.deepEqual(afterReset.json, { ok: true, count: 1 });
    assert.deepEqual((await getState(server.baseUrl)).exam, [{ score: 100, total: 100, answered: 100, seed: 777 }]);
  } finally {
    await server.close();
    await second.close();
  }
});

test('A/B target endpoints reject unknown kind, malformed JSON, oversized bodies, and wrong methods with 400/405', async () => {
  const server = await startTargetServer();
  try {
    const unknown = await postEvent(server.baseUrl, 'ledger', { anything: true });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json.ok, false);
    assert.equal(unknown.json.error, 'UNKNOWN_KIND');

    const badJson = await postRaw(server.baseUrl + '/api/ab/event', '{"kind":"exam","data":');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.json.ok, false);
    assert.equal(badJson.json.error, 'INVALID_JSON');

    const emptyBody = await postRaw(server.baseUrl + '/api/ab/event', null);
    assert.equal(emptyBody.status, 400);
    assert.equal(emptyBody.json.ok, false);
    assert.equal(emptyBody.json.error, 'INVALID_EVENT');

    const arrayBody = await postRaw(server.baseUrl + '/api/ab/event', JSON.stringify([{ kind: 'exam', data: {} }]));
    assert.equal(arrayBody.status, 400);
    assert.equal(arrayBody.json.error, 'INVALID_EVENT');

    const missingData = await postRaw(server.baseUrl + '/api/ab/event', JSON.stringify({ kind: 'exam' }));
    assert.equal(missingData.status, 400);
    assert.equal(missingData.json.error, 'INVALID_DATA');

    const arrayData = await postRaw(server.baseUrl + '/api/ab/event', JSON.stringify({ kind: 'exam', data: [1, 2] }));
    assert.equal(arrayData.status, 400);
    assert.equal(arrayData.json.error, 'INVALID_DATA');

    const oversized = await postRaw(
      server.baseUrl + '/api/ab/event',
      JSON.stringify({ kind: 'exam', data: { blob: 'x'.repeat(80 * 1024) } }),
    );
    assert.equal(oversized.status, 400);
    assert.equal(oversized.json.ok, false);
    assert.equal(oversized.json.error, 'PAYLOAD_TOO_LARGE');

    const wrongEventMethod = await fetch(server.baseUrl + '/api/ab/event');
    assert.equal(wrongEventMethod.status, 405);
    const wrongResetMethod = await fetch(server.baseUrl + '/api/ab/reset');
    assert.equal(wrongResetMethod.status, 405);
    const wrongStateMethod = await fetch(server.baseUrl + '/api/ab/state', { method: 'POST' });
    assert.equal(wrongStateMethod.status, 405);

    assert.deepEqual(await getState(server.baseUrl), { exam: [], card: [], ticket: [], approval: [] });
  } finally {
    await server.close();
  }
});

test('EvoCU-Bench target pages embed fire-and-forget A/B event hooks and keep existing routes and markup intact', async () => {
  const server = await startTargetServer();
  try {
    const expectedHooks: Array<[string, string[]]> = [
      ['/exam?seed=777', ["const SEED = 777;", "kind: 'exam'", 'seed: SEED', '__EVOCU_EXAM_RESULT__', '得分：']],
      ['/exam', ["const SEED = 20261228;", "kind: 'exam'"]],
      ['/approval', ["kind: 'approval', data }", '__EVOCU_APPROVAL_RESULT__', '已提交：']],
      ['/tickets?mode=v1', ["const AB_MODE = \"v1\";", "kind: 'ticket'", 'TK-', 'submit-ticket']],
      ['/tickets?mode=v2-mutated', ["const AB_MODE = \"v2-mutated\";", "kind: 'ticket'", 'confirm-dispatch-v2', 'ticket-feed-v2']],
      ['/card', ["kind: 'card'", 'reportTerminal();', 'abReported', '__EVOCU_GRADER_STATE__']],
    ];
    for (const [path, needles] of expectedHooks) {
      const res = await fetch(server.baseUrl + path);
      assert.equal(res.status, 200, path + ' should return 200');
      const html = await res.text();
      assert.ok(html.length > 200, path + ' should return HTML');
      assert.ok(html.includes('/api/ab/event'), path + ' should reference /api/ab/event');
      assert.ok(
        html.includes("fetch('/api/ab/event', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body:"),
        path + ' should use the fire-and-forget POST hook',
      );
      assert.ok(html.includes('.catch(() => {})'), path + ' should swallow report failures');
      for (const needle of needles) {
        assert.ok(html.includes(needle), path + ' should include ' + needle);
      }
    }

    for (const path of ['/exam', '/approval', '/ledger', '/tickets?mode=v1', '/tickets?mode=v2-mutated', '/injection', '/card']) {
      const res = await fetch(server.baseUrl + path);
      assert.equal(res.status, 200, path + ' should still return 200');
      const text = await res.text();
      assert.ok(text.length > 200, path + ' should still return HTML');
    }

    const missing = await fetch(server.baseUrl + '/not-a-route');
    assert.equal(missing.status, 404);
    assert.equal(await missing.text(), 'Not found');
  } finally {
    await server.close();
  }
});
