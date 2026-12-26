import assert from 'node:assert/strict';
import test from 'node:test';
import { backgroundModifierHint } from '../src/desktop/desktop.ts';
import { preflightDesktopProcedure } from '../src/procedures/run.ts';
import type { DesktopProcedure } from '../src/procedures/format.ts';

test('backgroundModifierHint gives actionable zero-focus guidance for everyday combos', () => {
  assert.match(backgroundModifierHint('ctrl+a') ?? '', /setValue/);
  assert.match(backgroundModifierHint('Ctrl+C') ?? '', /getText/);
  assert.match(backgroundModifierHint('ctrl+v') ?? '', /paste/);
  assert.match(backgroundModifierHint('ctrl+x') ?? '', /setValue/);
  assert.match(backgroundModifierHint('ctrl+s') ?? '', /uia/);
  assert.match(backgroundModifierHint('ctrl+z') ?? '', /uia/);
  assert.equal(backgroundModifierHint('ctrl+shift+p'), undefined);
  assert.equal(backgroundModifierHint('f9'), undefined);
});

test('preflightDesktopProcedure flags modifier keys in background mode only', () => {
  const procedure = {
    name: 'edit',
    category: 'apps',
    where: 'notepad',
    params: {},
    steps: [
      { open: '记事本' },
      { press: 'f9' },
      { press: 'ctrl+a' },
      { press: 'ctrl+s' },
    ],
  } as unknown as DesktopProcedure;

  const bgWarnings = preflightDesktopProcedure(procedure, 'background');
  assert.equal(bgWarnings.length, 2);
  assert.deepEqual(bgWarnings.map(w => w.step), [3, 4]);
  assert.ok(bgWarnings.every(w => w.code === 'MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND'));
  assert.deepEqual(preflightDesktopProcedure(procedure, 'session'), []);
  assert.deepEqual(preflightDesktopProcedure(procedure, 'foreground'), []);
});
