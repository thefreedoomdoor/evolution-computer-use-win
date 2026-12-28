import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { applyProcedurePatch, parseProcedure, ProcedureError } from '../src/procedures/format.ts';
import { buildRepairPack, repairPackText, runProcedure, type Driver } from '../src/procedures/run.ts';
import { createProcedureLibrary } from '../src/procedures/library.ts';
import { computerTools } from '../src/tools.ts';
import { encodeTrace, type AuditRecord } from '../src/trace/codec.ts';

const signal = new AbortController().signal;

const basePageProc = parseProcedure({
  name: 'search_item',
  category: 'shop',
  description: '搜索商品',
  params: { q: { type: 'string', required: true } },
  steps: [
    { open: 'https://example.com/' },
    { type: { into: { role: 'textbox', name: '搜索' }, text: '{{q}}' } },
    { click: { role: 'button', name: '查找' } },
    { check: { text: '结果' } },
  ],
});

function fakeDriver(overrides: Partial<Driver> = {}): Driver {
  return {
    open: async () => {},
    click: async () => {},
    type: async () => {},
    press: async () => {},
    wait: async () => {},
    has: async () => true,
    extract: async () => [],
    evaluate: async () => 'ok',
    brief: async () => '商品页 · https://example.com/\n[1] button 搜索商品\n[2] textbox 搜索',
    ...overrides,
  };
}

function makeRecord(partial: Partial<AuditRecord>): AuditRecord {
  return {
    at: '2026-12-28T13:30:00.000+08:00',
    session: 's1',
    turn: 1,
    tool: 'desktop',
    action: '',
    app: '',
    exe: '',
    title: '',
    x: null,
    y: null,
    x2: null,
    y2: null,
    double: false,
    right: false,
    key: '',
    modifiers: [],
    text: '',
    direction: '',
    seconds: 0,
    ok: true,
    result: '',
    reason: '',
    shot: '',
    ...partial,
  };
}

test('applyProcedurePatch supports replace, insert, and delete in descending index order', () => {
  const patched = applyProcedurePatch(basePageProc, {
    description: '搜索商品（已修）',
    steps: [
      { step: 3, op: 'insert', value: { wait: { text: '搜索', seconds: 5 } } },
      { step: 3, op: 'replace', value: { click: { role: 'button', name: '搜索商品' } } },
      { step: 4, op: 'delete' },
    ],
  });
  assert.equal(patched.description, '搜索商品（已修）');
  assert.equal(patched.steps.length, 4);
  assert.deepEqual(patched.steps[2], { wait: { text: '搜索', seconds: 5 } });
  assert.deepEqual(patched.steps[3], { click: { role: 'button', name: '搜索商品' } });
});

test('applyProcedurePatch rejects invalid ops, indices, duplicates, and schema violations', () => {
  const bad = (patch: unknown, re: RegExp) =>
    assert.throws(() => applyProcedurePatch(basePageProc, patch), (err: Error) => err instanceof ProcedureError && re.test(err.message));

  bad({ steps: [] }, /patch\.steps：应该是非空数组/);
  bad({ steps: [{ step: 1, op: 'boom' }] }, /只能是 replace、insert 或 delete/);
  bad({ steps: [{ step: 99, op: 'replace', value: { press: 'Enter' } }] }, /应该是 1 到 4 的整数/);
  bad({ steps: [{ step: 2, op: 'replace' }] }, /replace 操作必须提供 value/);
  bad({ steps: [{ step: 2, op: 'delete', value: { press: 'Enter' } }] }, /delete 操作不能传 value/);
  bad({ steps: [{ step: 2, op: 'replace', value: { press: 'Enter' } }, { step: 2, op: 'delete' }] }, /不能对第 2 步重复执行 replace\/delete/);
  bad({ steps: [{ step: 3, op: 'replace', value: { press: 'NopeKey' } }] }, /不认识按键 NopeKey/);
  bad({ extra: true, steps: [{ step: 1, op: 'delete' }] }, /patch：不认识 extra/);
});

test('buildRepairPack captures step, expected, semantic delta, and ±1 snippet window', async () => {
  const res = await runProcedure(
    basePageProc,
    { q: '键盘' },
    fakeDriver({
      click: async () => { throw new Error('页面上找不到 button「查找」'); },
      delta: async () => '~ [1] button 搜索商品: 查找 -> 搜索商品\n（+0 / ~1 / -0 / 未变 1）',
    }),
  );
  assert.equal(res.ok, false);
  if (res.ok) return;
  const pack = buildRepairPack(basePageProc, res);
  assert.equal(pack.step, 3);
  assert.equal(pack.expected, '{"role":"button","name":"查找"}');
  assert.equal(pack.wanted, '查找');
  assert.match(pack.delta ?? '', /~ \[1\] button 搜索商品/);
  assert.equal(pack.snippet.startStep, 2);
  assert.equal(pack.snippet.steps.length, 3);

  const text = repairPackText('shop/search_item', pack);
  assert.match(text, /【修复现场包】/);
  assert.match(text, /procedure_save\(path="shop\/search_item"/);
});

test('procedure_run attaches repair pack on non-outward failure, omits on outwardDone, and procedure_save patches with versioning', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'self-heal-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary(dir);
  library.save(JSON.stringify(basePageProc));

  let buttonName = '搜索商品';
  const driver = fakeDriver({
    click: async target => {
      if ('anchor' in target && target.anchor.name !== buttonName) {
        throw new Error(`页面上找不到 button「${target.anchor.name}」`);
      }
    },
    delta: async () => '~ [1] button 搜索商品: 查找 -> 搜索商品',
  });
  const tools = computerTools({
    browser: { run: async fn => fn(driver as never, signal) },
    library,
    routines: async () => undefined,
    health: () => [],
  });
  const runTool = tools.find(tool => tool.name === 'procedure_run')!;
  const saveTool = tools.find(tool => tool.name === 'procedure_save')!;

  // 1) Initial run fails before outward action -> includes repair pack + semantic delta.
  const failed = await runTool.execute({ path: 'shop/search_item', args: { q: '鼠标' } }, { signal });
  assert.match(failed.text, /【修复现场包】/);
  assert.match(failed.text, /~ \[1\] button 搜索商品/);

  // 2) Patch only step 3 via procedure_save -> bumps to v2 and keeps v1 backup.
  const saved = await saveTool.execute({
    path: 'shop/search_item',
    patch: JSON.stringify({
      steps: [{ step: 3, op: 'replace', value: { click: { role: 'button', name: '搜索商品' } } }],
    }),
  }, { signal });
  assert.match(saved.text, /已保存 shop\/search_item（第 2 版）/);
  assert.equal(library.kept('shop/search_item').length, 1);

  // 3) Re-run succeeds immediately.
  const ok = await runTool.execute({ path: 'shop/search_item', args: { q: '鼠标' } }, { signal });
  assert.equal(ok.text, '完成。');

  // 4) Outward failure does NOT emit a repair pack (never nudge blind re-run).
  library.save(JSON.stringify({
    ...basePageProc,
    name: 'send_order',
    steps: [{ click: { role: 'button', name: '提交' }, outward: true }],
  }));
  buttonName = '已改名';
  const outwardFail = await runTool.execute({ path: 'shop/send_order', args: { q: 'x' } }, { signal });
  assert.doesNotMatch(outwardFail.text, /【修复现场包】/);
});

test('procedure_save fromTrace distills raw trace, JSON config, and hook; rejects invalid modes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'self-heal-trace-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary(dir);
  const traceText = encodeTrace([
    makeRecord({ action: 'open', app: '记事本' }),
    makeRecord({ action: 'press', key: 'return' }),
    makeRecord({ action: 'click', x: 120, y: 80 }),
  ]);
  const hookCalled: unknown[] = [];
  const tools = computerTools({
    browser: { run: async () => { throw new Error('unused'); } },
    library,
    routines: async () => undefined,
    health: () => [],
    distillRecentTrace: async opts => {
      hookCalled.push(opts);
      return parseProcedure({
        name: opts.name ?? 'recent_op',
        category: opts.category ?? 'demo',
        description: 'hook distilled',
        where: 'desktop',
        params: {},
        steps: [{ open: '计算器' }],
      });
    },
  });
  const saveTool = tools.find(tool => tool.name === 'procedure_save')!;

  // Raw compact trace text + path
  const rawSaved = await saveTool.execute({ path: 'notes/write_hello', fromTrace: traceText }, { signal });
  assert.match(rawSaved.text, /已保存 notes\/write_hello（第 1 版）/);
  assert.equal(library.get('notes/write_hello')?.steps.length, 3);

  // JSON config omitting inline trace -> calls hook
  const hookSaved = await saveTool.execute({
    path: 'calc/open_calc',
    fromTrace: JSON.stringify({ where: 'desktop', session: 's1' }),
  }, { signal });
  assert.match(hookSaved.text, /已保存 calc\/open_calc（第 1 版）/);
  assert.equal(hookCalled.length, 1);

  // Mutually exclusive mode rejection
  await assert.rejects(
    saveTool.execute({ json: '{}', patch: '{"steps":[{"step":1,"op":"delete"}]}', path: 'notes/write_hello' }, { signal }),
    /json、patch 和 fromTrace 只能三选一/,
  );
  // Missing path on patch rejection
  await assert.rejects(
    saveTool.execute({ patch: '{"steps":[{"step":1,"op":"delete"}]}' }, { signal }),
    /patch 模式必须传 path/,
  );
  // Failed trace record rejection
  const failedTrace = encodeTrace([makeRecord({ action: 'click', x: 10, y: 20, ok: false, result: 'boom' })]);
  await assert.rejects(
    saveTool.execute({ path: 'notes/bad_trace', fromTrace: failedTrace }, { signal }),
    /轨迹里有失败的动作/,
  );
});
