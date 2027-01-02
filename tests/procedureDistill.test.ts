// tests/procedureDistill.test.ts
// v0.9.0 自动蒸馏核心：清洗、折叠、参数化、风险标注与 _drafts 落盘隔离。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  AutoDistillError, AUTO_DRAFT_DIR, distillAutoDraft, draftIdFor, listAutoDrafts, readAutoDraft,
  removeAutoDraft, shouldAutoDistill, writeAutoDraft, validateDraftId, describeDraft, autoDraftsDir,
} from '../src/procedures/distill.ts';
import { parseProcedure } from '../src/procedures/format.ts';
import type { AuditRecord } from '../src/trace/codec.ts';

function rec(over: Partial<AuditRecord> & Record<string, unknown> = {}): AuditRecord {
  return {
    at: '2027-01-01T10:00:00.000+08:00', session: 's1', turn: 1, tool: 'page_click', action: 'page_click 1', app: '', exe: '', title: '',
    x: null, y: null, x2: null, y2: null, double: false, right: false, key: '', modifiers: [], text: '', direction: '', seconds: 0,
    ok: true, result: '', reason: '', shot: '', ...over,
  } as AuditRecord;
}

const click = (ref: number, anchor: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  rec({ tool: 'page_click', action: `page_click ${ref}`, ...over, ...(over as object), ref, anchor } as any);
const typeStep = (ref: number, anchor: Record<string, unknown>, text: string, over: Record<string, unknown> = {}) =>
  rec({ tool: 'page_type', action: `page_type ${ref}`, ...over, ref, anchor, text } as any);

test('shouldAutoDistill needs 3+ successful state-changing actions and a successful last action', () => {
  const two = [click(1, { role: 'button', name: 'A' }), click(2, { role: 'button', name: 'B' })];
  assert.equal(shouldAutoDistill(two), false);
  const three = [...two, click(3, { role: 'button', name: 'C' })];
  assert.equal(shouldAutoDistill(three), true);
  assert.equal(shouldAutoDistill(three, { minActions: 4 }), false);
  const failedLast = [...two, click(3, { role: 'button', name: 'C' }, { ok: false })];
  assert.equal(shouldAutoDistill(failedLast), false);
  // pure reads are not state changes
  assert.equal(shouldAutoDistill([rec({ tool: 'page_read', action: 'page_read' }), rec({ tool: 'page_read', action: 'page_read' }), rec({ tool: 'page_read', action: 'page_read' })]), false);
});

test('cleaning drops failed retries, repeated clicks and older type input for the same target', () => {
  const records = [
    click(1, { role: 'button', name: '登录' }, { ok: false }),
    click(1, { role: 'button', name: '登录' }),
    click(1, { role: 'button', name: '登录' }),
    typeStep(2, { role: 'textbox', name: '账号' }, 'old'),
    typeStep(2, { role: 'textbox', name: '账号' }, 'new'),
    click(3, { role: 'button', name: '提交' }),
  ];
  const draft = distillAutoDraft(records as any);
  assert.equal(draft.steps.length, 3, 'one login click, one type, one submit');
  assert.deepEqual(draft.steps[0], { click: { role: 'button', name: '登录' } });
  assert.deepEqual(draft.steps[1], { type: { into: { role: 'textbox', name: '账号' }, text: '{{arg_1}}' } });
  assert.deepEqual(draft.examples, { arg_1: 'new' });
  assert.deepEqual(draft.steps[2], { click: { role: 'button', name: '提交' } });
});

test('anchors keep semantic fields and drop hashed css classes; open with query becomes {{query}}', () => {
  const records = [
    rec({ tool: 'page_open', action: 'page_open', url: 'https://example.test/list?page=2' } as any),
    click(1, { role: 'link', name: '详情', css: '.css-abc123 .item ._9f8e7d' }),
    click(2, { role: 'button', name: '下一步', css: 'div.item .btn-primary' }),
  ];
  const draft = distillAutoDraft(records as any);
  assert.deepEqual(draft.steps[0], { open: 'https://example.test/list?{{query}}' });
  assert.deepEqual(draft.examples, { query: 'page=2' });
  assert.equal((draft.steps[1] as any).click.css, '.item', 'hashed classes removed, stable class kept');
  assert.equal((draft.steps[2] as any).click.css, 'div.item .btn-primary');
  assert.deepEqual(draft.riskFlags, []);
});

test('tainted session or outward steps are flagged and never become a normal procedure', () => {
  const base = [click(1, { role: 'button', name: 'A' }), click(2, { role: 'button', name: 'B' }), click(3, { role: 'button', name: '发送' }, { outward: true })];
  const outwardDraft = distillAutoDraft(base as any);
  assert.equal(outwardDraft.tainted, false);
  assert.deepEqual(outwardDraft.riskFlags, ['outward']);
  assert.equal((outwardDraft.steps[2] as any).outward, true);
  const taintedDraft = distillAutoDraft(base as any, { tainted: true });
  assert.equal(taintedDraft.tainted, true);
  assert.deepEqual(taintedDraft.riskFlags, ['tainted', 'outward']);
  assert.equal(taintedDraft.draft, true);
  assert.equal(taintedDraft.autoDistilled, true);
});

test('drafts are written under procedures/_drafts, listed, read and removed; ids cannot traverse paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-distill-'));
  try {
    const draft = distillAutoDraft([
      click(1, { role: 'button', name: 'A' }), click(2, { role: 'button', name: 'B' }), click(3, { role: 'button', name: 'C' }),
    ] as any, { now: new Date('2027-01-01T02:00:00Z'), id: 'auto-test-1', name: '示例流程', category: '示例' });
    const file = writeAutoDraft(dir, draft);
    assert.equal(file, join(autoDraftsDir(dir), 'auto-test-1.json'));
    assert.equal(existsSync(file), true);
    assert.deepEqual(listAutoDrafts(dir).map(item => item.id), ['auto-test-1']);
    assert.equal(readAutoDraft(dir, 'auto-test-1')?.name, '示例流程');
    assert.equal(readAutoDraft(dir, '../escape'), undefined);
    assert.throws(() => validateDraftId('../escape'), AutoDistillError);
    assert.throws(() => validateDraftId('a/b'), AutoDistillError);
    assert.throws(() => writeAutoDraft(dir, { ...draft, id: '..' }), AutoDistillError);
    assert.equal(removeAutoDraft(dir, 'auto-test-1'), true);
    assert.equal(removeAutoDraft(dir, 'auto-test-1'), false);
    assert.deepEqual(listAutoDrafts(dir), []);
    // 草稿不进正常操作目录
    assert.equal(existsSync(join(dir, 'procedures', '示例')), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the distilled draft passes parseProcedure and describes itself', () => {
  const draft = distillAutoDraft([
    click(1, { role: 'button', name: 'A' }), click(2, { role: 'button', name: 'B' }), click(3, { role: 'button', name: 'C' }),
  ] as any, { name: '流程一', category: '测试' });
  const procedure = parseProcedure({ name: draft.name, category: draft.category, description: draft.description, params: draft.params, steps: draft.steps }, draft.category);
  assert.equal(procedure.name, '流程一');
  assert.equal(procedure.steps.length, 3);
  assert.match(describeDraft(draft), /测试\/流程一（3 步，page，无风险标记）/);
  assert.match(draftIdFor('x', new Date('2027-01-01T02:03:04Z')), /^auto-\d{8}-\d{6}-[0-9a-f]{6}$/);
  assert.equal(AUTO_DRAFT_DIR, '_drafts');
});

test('desktop steps keep anchors, mark pixel-only steps, and refuse non-distillable traces', () => {
  const records = [
    rec({ tool: 'desktop', action: 'click', ok: true, x: 10, y: 20, anchor: { automationId: 'btnOk', controlType: 'Button', name: '确定' } } as any),
    rec({ tool: 'desktop', action: 'click', ok: true, x: 300, y: 400, screen: { width: 1920, height: 1080 } } as any),
    rec({ tool: 'desktop', action: 'type', ok: true, text: 'hello', anchor: { name: '输入框' } } as any),
  ];
  const draft = distillAutoDraft(records as any);
  assert.equal(draft.where, 'desktop');
  assert.deepEqual((draft.steps[0] as any).click.anchor, { automationId: 'btnOk', controlType: 'Button', name: '确定' });
  assert.match((draft.steps[1] as any).reason, /相对坐标 \(0\.156, 0\.370\)，分辨率 1920x1080/);
  assert.deepEqual(draft.riskFlags, ['pixel-only']);
  assert.throws(() => distillAutoDraft([rec({ tool: 'desktop', action: 'shot', ok: true }), rec({ tool: 'desktop', action: 'shot', ok: true }), rec({ tool: 'desktop', action: 'shot', ok: true })] as any), AutoDistillError);
});

test('page_batch ref steps use resolved anchors, keep only successful substeps and retain scripts', () => {
  const records = [
    rec({ tool: 'page_open', action: 'page_open', url: 'https://example.test/approval' } as any),
    rec({
      tool: 'page_batch', action: 'page_batch', ok: true,
      steps: JSON.stringify([
        { action: 'type', ref: 1, text: '林远' },
        { action: 'click', ref: 2 },
        { action: 'eval', script: 'return 1;' },
        { action: 'wait', seconds: 1 },
      ]),
      batchAnchors: [
        { role: 'textbox', name: '申请人' },
        { role: 'button', name: '紧急采购' },
        undefined, undefined,
      ],
      batchStepOk: [true, true, true, true],
    } as any),
    rec({
      tool: 'page_batch', action: 'page_batch', ok: false,
      steps: JSON.stringify([
        { action: 'type', ref: 5, text: 'BUD-2026-09' },
        { action: 'click', ref: 4 },
      ]),
      batchAnchors: [{ role: 'textbox', name: '预算编号' }, undefined],
      batchStepOk: [true, false],
    } as any),
    click(6, { role: 'button', name: '提交' }),
  ];
  const draft = distillAutoDraft(records as any);
  assert.deepEqual(draft.steps, [
    { open: 'https://example.test/approval' },
    { type: { into: { role: 'textbox', name: '申请人' }, text: '{{arg_1}}' } },
    { click: { role: 'button', name: '紧急采购' } },
    { script: 'return 1;' },
    { wait: { seconds: 1 } },
    { type: { into: { role: 'textbox', name: '预算编号' }, text: '{{arg_2}}' } },
    { click: { role: 'button', name: '提交' } },
  ]);
  assert.deepEqual(draft.examples, { arg_1: '林远', arg_2: 'BUD-2026-09' });
  assert.equal(draft.riskFlags.includes('script'), true, '脚本步骤保留时必须带 script 风险标记');
});

test('page_eval stays as a replayable script step and is risk-flagged', () => {
  const records = [
    rec({ tool: 'page_open', action: 'page_open', url: 'https://example.test/x' } as any),
    click(1, { role: 'button', name: 'A' }),
    rec({ tool: 'page_eval', action: 'page_eval', ok: true, script: 'return document.title;' } as any),
    click(2, { role: 'button', name: 'B' }),
  ];
  const draft = distillAutoDraft(records as any);
  assert.deepEqual(draft.steps.map(step => Object.keys(step)[0]), ['open', 'click', 'script', 'click']);
  assert.deepEqual((draft.steps[2] as any).script, 'return document.title;');
  assert.equal(draft.riskFlags.includes('script'), true);
});

test('wait/expect steps distil into wait steps and do not count toward the 3-action threshold', () => {
  const base = [
    rec({ tool: 'page_open', action: 'page_open', url: 'https://example.test/x' } as any),
    click(1, { role: 'button', name: 'A' }),
    rec({
      tool: 'page_batch', action: 'page_batch', ok: true,
      steps: JSON.stringify([
        { action: 'expect', condition: { text: '动态字段' }, seconds: 6 },
        { action: 'wait', condition: { text: '再等等' }, seconds: 2 },
      ]),
      batchStepOk: [true, true],
    } as any),
  ];
  assert.equal(shouldAutoDistill(base as any), false, '等待不是状态变更，不能凑数');
  const records = [
    ...base,
    rec({ tool: 'page_wait', action: 'page_wait', ok: true, text: '预算编号', seconds: 8 } as any),
    click(2, { role: 'button', name: 'B' }),
  ];
  const draft = distillAutoDraft(records as any);
  assert.deepEqual(draft.steps, [
    { open: 'https://example.test/x' },
    { click: { role: 'button', name: 'A' } },
    { wait: { text: '动态字段', seconds: 6 } },
    { wait: { text: '再等等', seconds: 2 } },
    { wait: { text: '预算编号', seconds: 8 } },
    { click: { role: 'button', name: 'B' } },
  ]);
});

test('a trailing failed expect does not block the draft when the last state action succeeded', () => {
  const records = [
    rec({ tool: 'page_open', action: 'page_open', url: 'https://example.test/x' } as any),
    click(1, { role: 'button', name: 'A' }),
    typeStep(2, { role: 'textbox', name: 'T' }, 'v'),
    rec({
      tool: 'page_batch', action: 'page_batch', ok: false,
      steps: JSON.stringify([
        { action: 'click', ref: 3 },
        { action: 'expect', condition: { text: '提交成功' }, seconds: 5 },
      ]),
      batchAnchors: [{ role: 'button', name: '提交' }, undefined],
      batchStepOk: [true, false],
    } as any),
  ];
  assert.equal(shouldAutoDistill(records as any), true);
  const draft = distillAutoDraft(records as any);
  assert.deepEqual(draft.steps[draft.steps.length - 1], { click: { role: 'button', name: '提交' } });
});

test('desktop open by path distills to path instead of {"open":"open"}, and bare verb without target is dropped', () => {
  const records = [
    rec({ tool: 'desktop', action: 'open', path: 'C:\\Windows\\System32\\notepad.exe' } as any),
    rec({ tool: 'desktop', action: 'open' } as any),
    rec({ tool: 'desktop', action: 'type', text: 'ORD-1001', x: 300, y: 200 } as any),
    rec({ tool: 'desktop', action: 'type', text: 'ORD-1002', x: 300, y: 220 } as any),
  ];
  const draft = distillAutoDraft(records as any);
  assert.deepEqual(draft.steps[0], { open: 'C:\\Windows\\System32\\notepad.exe' });
  assert.equal(draft.steps.some(step => 'open' in step && (step as { open: string }).open === 'open'), false);
});
