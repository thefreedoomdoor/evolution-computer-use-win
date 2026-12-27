import assert from 'node:assert/strict';
import test from 'node:test';
import { compileMicroMacro, listMicroMacros } from '../src/desktop/microMacro.ts';

test('listMicroMacros exposes built-in non-outward fast-loop macros', () => {
  const ids = listMicroMacros().map(m => m.id);
  assert.ok(ids.includes('dismiss-modal'));
  assert.ok(ids.includes('focus-and-type'));
  assert.ok(ids.includes('search-submit'));
  assert.ok(ids.includes('uia-set-and-invoke'));
});

test('compileMicroMacro builds valid batch steps and rejects missing params or unknown id', () => {
  const modal = compileMicroMacro('dismiss-modal');
  assert.deepEqual(modal, [{ action: 'press', key: 'escape', optional: true }]);

  const search = compileMicroMacro('search-submit', { x: 100, y: 40, query: 'codex' });
  assert.equal(search.length, 3);
  assert.equal(search[0]!.action, 'click');
  assert.equal(search[1]!.text, 'codex');
  assert.equal(search[1]!.submit, true);

  const uia = compileMicroMacro('uia-set-and-invoke', { inputRef: '0/1', value: 'hi', buttonRef: '0/2' });
  assert.equal(uia.length, 2);
  assert.equal(uia[0]!.op, 'setValue');
  assert.equal(uia[1]!.op, 'invoke');

  assert.throws(() => compileMicroMacro('nope'), /不认识微宏/);
  assert.throws(() => compileMicroMacro('search-submit', { x: 100, y: 40 }), /缺少参数 query/);
});
