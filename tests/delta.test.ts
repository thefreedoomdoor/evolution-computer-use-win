import assert from 'node:assert/strict';
import test from 'node:test';
import { diffControls, diffTextLines, formatControlDelta, parseUiaElements } from '../src/shared/delta.ts';

test('diffControls reports added, changed, removed and unchanged deterministically', () => {
  const prev = [
    { ref: 1, role: 'button', name: '提交', value: '' },
    { ref: 2, role: 'textbox', name: '搜索', value: 'old', view: true },
    { ref: 3, role: 'link', name: '旧链接', value: '' },
  ];
  const next = [
    { ref: 1, role: 'button', name: '提交', value: '' },
    { ref: 2, role: 'textbox', name: '搜索', value: 'new', view: true },
    { ref: 4, role: 'button', name: '下一步', value: '', view: false },
  ];
  const diff = diffControls(prev, next);
  assert.equal(diff.unchanged, 1);
  assert.deepEqual(diff.added.map(n => n.ref), [4]);
  assert.deepEqual(diff.removed.map(n => n.ref), [3]);
  assert.equal(diff.changed.length, 1);
  assert.equal(diff.changed[0]!.from, 'old');
  assert.equal(diff.changed[0]!.to, 'new');

  const text = formatControlDelta('示例 · https://example.com', diff, {
    titleChanged: { from: 'A', to: 'B' },
  });
  assert.ok(text.includes('@ 标题/位置：A -> B'));
  assert.ok(text.includes('+ [4] button 下一步（屏外）'));
  assert.ok(text.includes('~ [2] textbox 搜索: old -> new'));
  assert.ok(text.includes('- [3] link 旧链接'));
  assert.ok(text.includes('（+1 / ~1 / -1 / 未变 1）'));
});

test('formatControlDelta handles no-change and line cap cleanly', () => {
  const same = diffControls([{ ref: 1, role: 'button', name: '确定' }], [{ ref: 1, role: 'button', name: '确定' }]);
  assert.equal(formatControlDelta('H', same), 'H\n（无控件变化；未变 1）');

  const many = Array.from({ length: 10 }, (_, i) => ({ ref: i + 1, role: 'button', name: `B${i}` }));
  const text = formatControlDelta('H', diffControls([], many), { maxLines: 3 });
  assert.ok(text.includes('另有 7 条变化已省略'));
});

test('parseUiaElements accepts top-level and nested elements', () => {
  assert.deepEqual(parseUiaElements({ elements: [{ ref: '0/1', role: 'Button', name: 'OK' }] }), [
    { ref: '0/1', role: 'Button', name: 'OK' },
  ]);
  assert.deepEqual(parseUiaElements({ uia: { elements: [{ ref: '0/2', type: 'Edit', name: 'Box', value: 'hi' }] } }), [
    { ref: '0/2', role: 'Edit', name: 'Box', value: 'hi' },
  ]);
});

test('diffTextLines tracks newly added lines with frequency accounting and caps', () => {
  const diff = diffTextLines('Header\nOK\n\n', 'Header\nOK\nOK\nTARGET-ALPHA-417\n1 result found\n');
  assert.deepEqual(diff, { added: ['OK', 'TARGET-ALPHA-417', '1 result found'], omitted: 0 });

  const unchanged = diffTextLines('A\nB', '  A  \n\nB\n');
  assert.deepEqual(unchanged, { added: [], omitted: 0 });

  const capped = diffTextLines('', 'L1\nL2\nL3\nL4', { maxLines: 2 });
  assert.deepEqual(capped, { added: ['L1', 'L2'], omitted: 2 });

  const rendered = formatControlDelta(
    'Search · https://example.com',
    diffControls([{ ref: 1, role: 'textbox', name: 'Search' }], [{ ref: 1, role: 'textbox', name: 'Search' }]),
    { textDiff: capped },
  );
  assert.equal(rendered, 'Search · https://example.com\n（无控件变化；未变 1）\n—— 新增文字 ——\nL1\nL2\n（另有 2 行新增文字已省略）');
});
