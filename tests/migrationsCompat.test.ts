import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SCHEMA_VERSION,
  migrateAppearance,
  migrateBrowserBridge,
  migrateProcedure,
  migrateRoutinesConfig,
} from '../src/migrations.ts';

test('v0.7-v0.10 procedures, appearance, bridge prefs, and routines migrate losslessly to schemaVersion 1', () => {
  // v0.7/v0.8 procedure with no schemaVersion and custom fields preserved
  const legacyProc = {
    name: '查订单',
    category: 'erp',
    description: 'legacy v0.7 procedure',
    params: {},
    steps: [{ open: 'https://erp.example' }],
    customMeta: { owner: 'ops' },
  };
  const migratedProc = migrateProcedure(legacyProc);
  assert.equal(migratedProc.migrated, true);
  assert.equal(migratedProc.fromVersion, 0);
  assert.equal(migratedProc.toVersion, SCHEMA_VERSION);
  assert.equal(migratedProc.value['schemaVersion'], 1);
  assert.deepEqual(migratedProc.value['customMeta'], { owner: 'ops' });

  // Already v1 -> migrated=false
  const again = migrateProcedure(migratedProc.value);
  assert.equal(again.migrated, false);

  // Rejects non-object
  assert.throws(() => migrateProcedure('not-an-object'), /JSON 对象/);

  // Appearance preserves custom fields
  const migratedApp = migrateAppearance({ banner: { height: 42 }, futureFlag: true });
  assert.equal(migratedApp.value['schemaVersion'], 1);
  assert.equal(migratedApp.value['version'], 1);
  assert.equal(migratedApp.value['futureFlag'], true);
  assert.deepEqual(migratedApp.value['banner'], { height: 42 });

  // v0.10 browser-bridge.json missing `halted` defaults safely to false
  const migratedBridge = migrateBrowserBridge({ version: 1, enabled: true, allowEval: false, ttlMinutes: 45, pairingToken: 'tok' });
  assert.equal(migratedBridge.migrated, true);
  assert.equal(migratedBridge.value.halted, false);
  assert.equal(migratedBridge.value.ttlMinutes, 45);
  assert.equal(migratedBridge.value.pairingToken, 'tok');

  // Routines migration never permits foreground/L3
  const migratedRoutines = migrateRoutinesConfig({
    enabled: true,
    jobs: [{ id: 'j1', procedure: 'a/b', targetMode: 'foreground', schedule: { kind: 'interval', minutes: 15 } }],
  });
  assert.equal(migratedRoutines.migrated, true);
  assert.equal(migratedRoutines.value.schemaVersion, 1);
  assert.equal(migratedRoutines.value.jobs[0]!.targetMode, 'isolated-browser');
});
