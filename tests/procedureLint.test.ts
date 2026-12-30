// tests/procedureLint.test.ts
// v0.8.0：Selector Linter、testId 锚点与保存时的体检输出。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isHashedClassToken, lintProcedure, lintText } from '../src/procedures/lint.ts';
import { parseProcedure } from '../src/procedures/format.ts';
import { createProcedureLibrary } from '../src/procedures/library.ts';
import { describeAnchor } from '../src/browser/page.ts';
import { computerTools } from '../src/tools.ts';
import type { Page } from '../src/browser/page.ts';

const proc = (steps: unknown[]) => parseProcedure({ name: '看', category: 'web', description: '看', params: {}, steps });

test('isHashedClassToken: generated class names are caught, semantic ones are not', () => {
  for (const token of ['css-1dbjc4n', 'sc-bdVaJa', 'emotion-1x2y3z', 'styled-abc123', '_1a2b3c', 'Button_root__3xYz9', 'a1b2c3d4']) assert.equal(isHashedClassToken(token), true, token);
  for (const token of ['btn-primary', 'nav', 'container', 'mt-4', 'card', 'h2-title']) assert.equal(isHashedClassToken(token), false, token);
});

test('lintProcedure: hashed class and css-only anchor are reported with exact messages', () => {
  const findings = lintProcedure(proc([{ click: { css: '.css-1dbjc4n' } }]));
  assert.deepEqual(findings.map(f => f.code), ['SELECTOR_HASHED_CLASS', 'SELECTOR_BRITTLE_CSS']);
  assert.equal(findings[0]!.message, '第 1 步 click：选择器 .css-1dbjc4n 像构建生成的哈希类名，改版就失效；改用 role+name、text 或 testId');
  assert.equal(findings[1]!.message, '第 1 步 click：锚点只有 css 选择器（.css-1dbjc4n），没有 role/name/text/testId 可退；再加一个稳定锚点');
  const withRole = lintProcedure(proc([{ click: { role: 'button', name: '保存', css: '.css-1dbjc4n' } }]));
  assert.deepEqual(withRole.map(f => f.code), ['SELECTOR_HASHED_CLASS']);
});

test('lintProcedure: deep nth-child chains and deep descendant selectors are flagged; stable anchors are clean', () => {
  const nth = lintProcedure(proc([{ click: { css: 'div:nth-child(2) span:nth-child(3)' } }]));
  assert.equal(nth[0]!.code, 'SELECTOR_DEEP_NTH');
  assert.equal(nth[0]!.message, '第 1 步 click：选择器 div:nth-child(2) span:nth-child(3) 依赖深层 nth-child/层级（2 处），改版就失效；改用 role+name、text 或 testId');
  const deep = lintProcedure(proc([{ click: { css: 'div > ul > li > span' } }]));
  assert.equal(deep[0]!.code, 'SELECTOR_DEEP_NTH');
  assert.match(deep[0]!.message, /层级（4 处）/);
  const tailwind = lintProcedure(proc([{ click: { css: '.w-[13px]' } }]));
  assert.equal(tailwind[0]!.code, 'SELECTOR_HASHED_CLASS');
  assert.deepEqual(lintProcedure(proc([{ click: { role: 'button', name: '保存' } }, { type: { into: { testId: 'kw' }, text: 'x' } }, { open: 'https://a.cn/' }])), []);
});

test('testId anchors parse, describe and match by data-testid', () => {
  const parsed = proc([{ click: { testId: 'submit-btn' } }]);
  assert.deepEqual((parsed.steps[0] as { click: unknown }).click, { testId: 'submit-btn' });
  assert.equal(describeAnchor({ testId: 'submit-btn' }), 'testId submit-btn');
  assert.throws(() => proc([{ click: {} }]), /至少要有 role、name、text、css、testId 中的一个/);
  assert.equal(lintText(lintProcedure(proc([{ click: { testId: 'submit-btn', css: '.css-1dbjc4n' } }]))).length, 1, 'testId 可退，不报只有 css');
});

test('procedure_save reports selector lint warnings after a normal save', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-lint-save-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary(dir);
  const page = { open: async () => {}, read: async () => '', brief: async () => '', location: async () => 't · https://a.cn/', takeDialogs: () => [] } as unknown as Page;
  const browser = { run: <T>(work: (p: Page, signal: AbortSignal) => Promise<T>) => work(page, new AbortController().signal) };
  const tools = computerTools({ browser, library, routines: async () => undefined, health: () => [] });
  const save = tools.find(tool => tool.name === 'procedure_save')!;
  const said = (await save.execute({ json: JSON.stringify({ name: '点按钮', category: 'web', description: '点按钮', params: {}, steps: [{ open: 'https://a.cn/' }, { click: { css: '.css-1dbjc4n' } }] }) }, { signal: new AbortController().signal })).text;
  assert.match(said, /^已保存 web\/点按钮（第 1 版），可以用 procedure_run 跑了。\n先看看这几处：\n/);
  assert.equal(said.includes('- 第 2 步 click：选择器 .css-1dbjc4n 像构建生成的哈希类名，改版就失效；改用 role+name、text 或 testId'), true, said);
  assert.equal(said.includes('- 第 2 步 click：锚点只有 css 选择器（.css-1dbjc4n），没有 role/name/text/testId 可退；再加一个稳定锚点'), true, said);
});
