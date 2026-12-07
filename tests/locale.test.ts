// tests/locale.test.ts
// The plugin's locale files (plugin/locale/zh.json, en.json) must stay structurally identical: the same keys, every
// value a non-empty string, and the same meta.title. A translation may differ, a key may not go missing.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const load = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`../plugin/locale/${name}`, import.meta.url)), 'utf8')) as Record<string, unknown>;
const zh = load('zh.json');
const en = load('en.json');

/** Every leaf path in an object, dotted. */
function leaves(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object') return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key));
}
const valueAt = (root: Record<string, unknown>, path: string): unknown => path.split('.').reduce<unknown>((node, key) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined), root);

test('zh and en define exactly the same keys', () => {
  assert.deepEqual(leaves(zh).sort(), leaves(en).sort());
});

test('every locale value is a non-empty string', () => {
  for (const [name, root] of [['zh', zh], ['en', en]] as const) {
    for (const path of leaves(root)) {
      const value = valueAt(root, path);
      assert.equal(typeof value, 'string', `${name}:${path} should be a string`);
      assert.ok((value as string).trim().length > 0, `${name}:${path} should not be empty`);
    }
  }
});

test('the plugin title is the same in both languages (a package name is not translated)', () => {
  assert.equal(valueAt(zh, 'meta.title'), valueAt(en, 'meta.title'));
  assert.equal(valueAt(zh, 'meta.title'), 'evolution-computer-use-win');
});

test('the description is actually translated, not copied verbatim', () => {
  assert.notEqual(valueAt(zh, 'meta.description'), valueAt(en, 'meta.description'));
});
