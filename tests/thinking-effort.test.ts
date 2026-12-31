import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALL_TRIGGERS,
  DEFAULT_THINKING_CONFIG,
  EXTRA_TRIGGERS,
  PRESETS,
  THINKING_TIERS,
  THINKING_TIER_IDS,
  TRIGGER_LABELS,
  TRIGGERS,
  applyPreset,
  decideEffort,
  effectiveEfforts,
  laneAdvice,
  mapEffort,
  normalizeThinkingConfig,
  parseThinkingConfig,
  reconcileRoles,
  type EffortMapping,
  type ModelEffortsInfo,
  type ThinkingConfig,
  type ThinkingState,
  type ThinkingStepContext,
  type TriggerId,
} from '../src/core/thinking-effort.ts';

// ---------- 测试夹具 ----------

function modelOf(ids: string[]): ModelEffortsInfo {
  return { provider: 'deepseek-official', model: 'deepseek-flash', efforts: ids.map(id => ({ id })) };
}
const DEEPSEEK = modelOf(['off', 'low', 'high', 'max']);
const NO_META = modelOf([]);

function cfg(patch: Partial<ThinkingConfig> = {}): ThinkingConfig {
  return {
    allowedEfforts: [...DEFAULT_THINKING_CONFIG.allowedEfforts],
    allowUnsupportedEfforts: DEFAULT_THINKING_CONFIG.allowUnsupportedEfforts,
    autoSwitch: DEFAULT_THINKING_CONFIG.autoSwitch,
    fastEffort: DEFAULT_THINKING_CONFIG.fastEffort,
    elevatedEffort: DEFAULT_THINKING_CONFIG.elevatedEffort,
    downshiftAfterSteadySteps: DEFAULT_THINKING_CONFIG.downshiftAfterSteadySteps,
    upshiftCooldownSteps: DEFAULT_THINKING_CONFIG.upshiftCooldownSteps,
    maxOtherLaneDeltaTokens: DEFAULT_THINKING_CONFIG.maxOtherLaneDeltaTokens,
    triggers: { ...DEFAULT_THINKING_CONFIG.triggers },
    allowSubagentOverride: DEFAULT_THINKING_CONFIG.allowSubagentOverride,
    ...patch,
  };
}

function triggersWith(id: TriggerId, enabled: boolean): Record<TriggerId, boolean> {
  const out: Record<TriggerId, boolean> = { ...DEFAULT_THINKING_CONFIG.triggers };
  out[id] = enabled;
  return out;
}

function st(patch: Partial<ThinkingState> = {}): ThinkingState {
  return { elevatedRemaining: 0, lane: null, steadyStreak: 0, laneLastPromptTokens: {}, ...patch };
}

function cx(patch: Partial<ThinkingStepContext> = {}): ThinkingStepContext {
  return {
    effectiveEfforts: ['low', 'high'],
    fastEffort: 'low',
    elevatedEffort: 'high',
    triggers: { ...DEFAULT_THINKING_CONFIG.triggers },
    triggerHits: [],
    steadyMechanical: true,
    currentPromptTokens: 1000,
    modelEfforts: DEEPSEEK,
    ...patch,
  };
}

function ns(patch: Partial<ThinkingState> & { lane: ThinkingState['lane']; lastReason: string }): ThinkingState {
  return { elevatedRemaining: 0, steadyStreak: 0, laneLastPromptTokens: {}, lastApplied: undefined, ...patch };
}

function expectOk(input: unknown): ThinkingConfig {
  const res = normalizeThinkingConfig(input);
  if (!res.ok) assert.fail(`期望合法，实际报错：${res.message}`);
  return res.value;
}

function expectErr(input: unknown): string {
  const res = normalizeThinkingConfig(input);
  if (res.ok) assert.fail('期望非法，实际校验通过');
  return res.message;
}

// ---------- 常量与元数据 ----------

test('THINKING_TIERS：固定 7 档的顺序/英文/中文/色系/说明', () => {
  assert.deepEqual(THINKING_TIERS.map(t => t.id), ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(THINKING_TIER_IDS, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(THINKING_TIERS.map(t => t.label), ['Off', 'Minimal', 'Low', 'Medium', 'High', 'XHigh', 'Max']);
  assert.deepEqual(THINKING_TIERS.map(t => t.cn), ['关闭', '极简', '低', '中', '高', '超高', '极限']);
  assert.deepEqual(THINKING_TIERS.map(t => t.color), ['#94a3b8', '#22d3ee', '#34d399', '#60a5fa', '#fbbf24', '#fb923c', '#c084fc']);
  for (const tier of THINKING_TIERS) {
    assert.equal(typeof tier.desc, 'string');
    assert.ok(tier.desc.length > 0);
  }
});

test('触发器常量：5 主 + 3 补充 + 8 个中文标签', () => {
  assert.deepEqual(TRIGGERS, ['l3_foreground', 'procedure_repair', 'last_step_failed', 'stagnant_screen', 'outward_action']);
  assert.deepEqual(EXTRA_TRIGGERS, ['tainted_session', 'handoff_resume', 'pixel_guess']);
  assert.deepEqual(ALL_TRIGGERS, [...TRIGGERS, ...EXTRA_TRIGGERS]);
  assert.deepEqual(TRIGGER_LABELS, {
    l3_foreground: 'L3 前台接管',
    procedure_repair: 'procedure_save 与修复',
    last_step_failed: '上一步失败重试',
    stagnant_screen: '连续 2 步画面无变化',
    outward_action: '外部提交 (outward)',
    tainted_session: '污点会话',
    handoff_resume: '人工接管恢复',
    pixel_guess: '桌面纯像素定位',
  });
});

test('PRESETS：5 个预设的 id/label/allowedEfforts', () => {
  assert.equal(PRESETS.length, 5);
  assert.deepEqual(PRESETS.map(p => p.id), ['dual', 'fast-dual', 'triple', 'all', 'none']);
  assert.deepEqual(PRESETS.map(p => p.label), ['推荐双车道 (low + high)', '极速双档 (minimal + high)', '三档阶梯 (low/med/high)', '全部点亮', '清空 (跟随宿主)']);
  assert.deepEqual(PRESETS[0].allowedEfforts, ['low', 'high']);
  assert.deepEqual(PRESETS[1].allowedEfforts, ['minimal', 'high']);
  assert.deepEqual(PRESETS[2].allowedEfforts, ['low', 'medium', 'high']);
  assert.deepEqual(PRESETS[3].allowedEfforts, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(PRESETS[4].allowedEfforts, []);
});

test('DEFAULT_THINKING_CONFIG：v4 默认值（8 个触发器全 true）', () => {
  assert.deepEqual(DEFAULT_THINKING_CONFIG, {
    allowedEfforts: [],
    allowUnsupportedEfforts: false,
    autoSwitch: true,
    fastEffort: null,
    elevatedEffort: null,
    downshiftAfterSteadySteps: 2,
    upshiftCooldownSteps: 3,
    maxOtherLaneDeltaTokens: 60000,
    triggers: {
      l3_foreground: true, procedure_repair: true, last_step_failed: true, stagnant_screen: true, outward_action: true,
      tainted_session: true, handoff_resume: true, pixel_guess: true,
    },
    allowSubagentOverride: true,
  });
});

// ---------- parseThinkingConfig ----------

test('parseThinkingConfig：无文件、无 env 返回默认配置', () => {
  assert.deepEqual(parseThinkingConfig(undefined, {}), DEFAULT_THINKING_CONFIG);
  assert.deepEqual(parseThinkingConfig(null, {}), DEFAULT_THINKING_CONFIG);
  assert.deepEqual(parseThinkingConfig({}, {}), DEFAULT_THINKING_CONFIG);
  assert.deepEqual(parseThinkingConfig({ thinkingEffort: {} }, {}), DEFAULT_THINKING_CONFIG);
});

test('parseThinkingConfig：读取 thinkingEffort 字段并按档位升序校正角色', () => {
  const parsed = parseThinkingConfig({ thinkingEffort: {
    allowedEfforts: ['high', 'low'],
    downshiftAfterSteadySteps: 4,
    upshiftCooldownSteps: 5,
    maxOtherLaneDeltaTokens: 30000,
    autoSwitch: false,
    allowUnsupportedEfforts: true,
    allowSubagentOverride: false,
    triggers: { l3_foreground: false, pixel_guess: false },
  } }, {});
  assert.deepEqual(parsed.allowedEfforts, ['high', 'low']);
  assert.equal(parsed.fastEffort, 'low');
  assert.equal(parsed.elevatedEffort, 'high');
  assert.equal(parsed.downshiftAfterSteadySteps, 4);
  assert.equal(parsed.upshiftCooldownSteps, 5);
  assert.equal(parsed.maxOtherLaneDeltaTokens, 30000);
  assert.equal(parsed.autoSwitch, false);
  assert.equal(parsed.allowUnsupportedEfforts, true);
  assert.equal(parsed.allowSubagentOverride, false);
  assert.equal(parsed.triggers.l3_foreground, false);
  assert.equal(parsed.triggers.pixel_guess, false);
  assert.equal(parsed.triggers.outward_action, true);
});

test('parseThinkingConfig：显式且仍在池内的角色被保留', () => {
  const parsed = parseThinkingConfig({ thinkingEffort: { allowedEfforts: ['low', 'high', 'max'], fastEffort: 'high', elevatedEffort: 'max' } }, {});
  assert.equal(parsed.fastEffort, 'high');
  assert.equal(parsed.elevatedEffort, 'max');
});

test('parseThinkingConfig：非法字段逐项回退默认，不抛错', () => {
  const parsed = parseThinkingConfig({ thinkingEffort: {
    allowedEfforts: ['low', 'high'],
    fastEffort: 'medium',
    elevatedEffort: 7,
    downshiftAfterSteadySteps: 99,
    upshiftCooldownSteps: '3',
    maxOtherLaneDeltaTokens: 100,
    triggers: { l3_foreground: false, last_step_failed: 'yes', bogus: false },
    autoSwitch: 'no',
    allowUnsupportedEfforts: 1,
    allowSubagentOverride: 0,
  } }, {});
  assert.deepEqual(parsed.allowedEfforts, ['low', 'high']);
  assert.equal(parsed.fastEffort, 'low');
  assert.equal(parsed.elevatedEffort, 'high');
  assert.equal(parsed.downshiftAfterSteadySteps, 2);
  assert.equal(parsed.upshiftCooldownSteps, 3);
  assert.equal(parsed.maxOtherLaneDeltaTokens, 60000);
  assert.equal(parsed.triggers.l3_foreground, false);
  assert.equal(parsed.triggers.last_step_failed, true);
  assert.equal(parsed.triggers.pixel_guess, true);
  assert.equal(parsed.autoSwitch, true);
  assert.equal(parsed.allowUnsupportedEfforts, false);
  assert.equal(parsed.allowSubagentOverride, true);
  assert.equal('bogus' in parsed.triggers, false);
});

test('parseThinkingConfig：raw 结构非法时回退默认', () => {
  for (const raw of ['x', 42, [], { thinkingEffort: 'x' }, { thinkingEffort: { allowedEfforts: 'low' } }, { thinkingEffort: { triggers: 'nope' } }]) {
    assert.deepEqual(parseThinkingConfig(raw, {}), DEFAULT_THINKING_CONFIG);
  }
});

test('parseThinkingConfig：EVOCU_THINKING_MODE 三种映射，其它字段不受影响', () => {
  const file = { thinkingEffort: { allowedEfforts: ['max'], autoSwitch: false, downshiftAfterSteadySteps: 4 } };

  const follow = parseThinkingConfig(file, { EVOCU_THINKING_MODE: 'follow-host' });
  assert.deepEqual(follow.allowedEfforts, []);
  assert.equal(follow.fastEffort, null);
  assert.equal(follow.elevatedEffort, null);
  assert.equal(follow.autoSwitch, false);
  assert.equal(follow.downshiftAfterSteadySteps, 4);

  const adaptive = parseThinkingConfig(file, { EVOCU_THINKING_MODE: 'adaptive' });
  assert.deepEqual(adaptive.allowedEfforts, ['low', 'high']);
  assert.equal(adaptive.fastEffort, 'low');
  assert.equal(adaptive.elevatedEffort, 'high');
  assert.equal(adaptive.autoSwitch, false);
  assert.equal(adaptive.downshiftAfterSteadySteps, 4);

  const fastMode = parseThinkingConfig(file, { EVOCU_THINKING_MODE: 'fast' });
  assert.deepEqual(fastMode.allowedEfforts, ['minimal', 'high']);
  assert.equal(fastMode.fastEffort, 'minimal');
  assert.equal(fastMode.elevatedEffort, 'high');

  const spaced = parseThinkingConfig(undefined, { EVOCU_THINKING_MODE: ' Adaptive ' });
  assert.deepEqual(spaced.allowedEfforts, ['low', 'high']);

  const unknown = parseThinkingConfig(file, { EVOCU_THINKING_MODE: 'turbo' });
  assert.deepEqual(unknown.allowedEfforts, ['max']);
  assert.equal(unknown.fastEffort, 'max');
  assert.equal(unknown.elevatedEffort, 'max');
});

test('parseThinkingConfig：MODE 覆盖档位池后角色重新校正（保留仍有效角色）', () => {
  const file = { thinkingEffort: { allowedEfforts: ['low', 'high', 'max'], fastEffort: 'high', elevatedEffort: 'max', downshiftAfterSteadySteps: 4 } };
  const parsed = parseThinkingConfig(file, { EVOCU_THINKING_MODE: 'adaptive' });
  assert.deepEqual(parsed.allowedEfforts, ['low', 'high']);
  assert.equal(parsed.fastEffort, 'high');
  assert.equal(parsed.elevatedEffort, 'high');
  assert.equal(parsed.downshiftAfterSteadySteps, 4);
});

test('parseThinkingConfig：EVOCU_THINKING_ALLOWED 在 MODE 之后覆盖并做去重/校验', () => {
  const fromAllowed = parseThinkingConfig(undefined, { EVOCU_THINKING_MODE: 'fast', EVOCU_THINKING_ALLOWED: 'low,high' });
  assert.deepEqual(fromAllowed.allowedEfforts, ['low', 'high']);
  assert.equal(fromAllowed.fastEffort, 'low');
  assert.equal(fromAllowed.elevatedEffort, 'high');

  const trimmed = parseThinkingConfig(undefined, { EVOCU_THINKING_ALLOWED: ' High , low , high ' });
  assert.deepEqual(trimmed.allowedEfforts, ['high', 'low']);
  assert.equal(trimmed.fastEffort, 'low');
  assert.equal(trimmed.elevatedEffort, 'high');

  const extra = parseThinkingConfig({ thinkingEffort: { allowedEfforts: ['low'] } }, { EVOCU_THINKING_ALLOWED: 'ultra' });
  assert.deepEqual(extra.allowedEfforts, ['ultra']);
  assert.equal(extra.fastEffort, 'ultra');
  assert.equal(extra.elevatedEffort, 'ultra');

  const invalid = parseThinkingConfig({ thinkingEffort: { allowedEfforts: ['low'] } }, { EVOCU_THINKING_MODE: 'adaptive', EVOCU_THINKING_ALLOWED: '9bad,!!' });
  assert.deepEqual(invalid.allowedEfforts, ['low', 'high']);

  const empty = parseThinkingConfig(undefined, { EVOCU_THINKING_MODE: 'adaptive', EVOCU_THINKING_ALLOWED: '' });
  assert.deepEqual(empty.allowedEfforts, ['low', 'high']);
});

test('parseThinkingConfig：返回新对象，不污染 DEFAULT_THINKING_CONFIG', () => {
  const parsed = parseThinkingConfig(undefined, {});
  parsed.triggers.l3_foreground = false;
  parsed.allowedEfforts.push('low');
  assert.equal(DEFAULT_THINKING_CONFIG.triggers.l3_foreground, true);
  assert.deepEqual(DEFAULT_THINKING_CONFIG.allowedEfforts, []);
});

// ---------- normalizeThinkingConfig ----------

test('normalizeThinkingConfig：空对象与 undefined 返回默认值', () => {
  assert.deepEqual(normalizeThinkingConfig({}), { ok: true, value: DEFAULT_THINKING_CONFIG });
  assert.deepEqual(normalizeThinkingConfig(undefined), { ok: true, value: DEFAULT_THINKING_CONFIG });
});

test('normalizeThinkingConfig：部分字段合并默认值并校正角色（按升序池）', () => {
  const value = expectOk({ allowedEfforts: ['high', 'low'] });
  assert.deepEqual(value.allowedEfforts, ['high', 'low']);
  assert.equal(value.fastEffort, 'low');
  assert.equal(value.elevatedEffort, 'high');
  assert.equal(value.downshiftAfterSteadySteps, 2);
  assert.equal(value.triggers.pixel_guess, true);
  const sorted = expectOk({ allowedEfforts: ['high', 'low'] });
  assert.equal(sorted.fastEffort, 'low');
});

test('normalizeThinkingConfig：合法完整对象原样通过', () => {
  const input: ThinkingConfig = {
    allowedEfforts: ['low', 'high', 'max'],
    allowUnsupportedEfforts: true,
    autoSwitch: false,
    fastEffort: 'high',
    elevatedEffort: 'max',
    downshiftAfterSteadySteps: 5,
    upshiftCooldownSteps: 6,
    maxOtherLaneDeltaTokens: 200000,
    triggers: {
      l3_foreground: false, procedure_repair: true, last_step_failed: true, stagnant_screen: true, outward_action: true,
      tainted_session: true, handoff_resume: false, pixel_guess: true,
    },
    allowSubagentOverride: false,
  };
  assert.deepEqual(expectOk(input), input);
});

test('normalizeThinkingConfig：allowedEfforts 去重并保持顺序', () => {
  const value = expectOk({ allowedEfforts: ['low', 'low', 'high', 'low'] });
  assert.deepEqual(value.allowedEfforts, ['low', 'high']);
  assert.equal(value.fastEffort, 'low');
  assert.equal(value.elevatedEffort, 'high');
});

test('normalizeThinkingConfig：allowedEfforts 非法形状/非法 id/超上限', () => {
  assert.equal(expectErr({ allowedEfforts: 'low' }), 'allowedEfforts 必须是字符串数组');
  assert.equal(expectErr({ allowedEfforts: ['low', 3] }), 'allowedEfforts 必须是字符串数组');
  assert.equal(expectErr({ allowedEfforts: ['Low'] }), 'allowedEfforts 含非法档位 id：Low');
  assert.equal(expectErr({ allowedEfforts: ['9low'] }), 'allowedEfforts 含非法档位 id：9low');
  assert.equal(expectErr({ allowedEfforts: ['low!'] }), 'allowedEfforts 含非法档位 id：low!');
  assert.equal(expectErr({ allowedEfforts: ['a'.repeat(25)] }), `allowedEfforts 含非法档位 id：${'a'.repeat(25)}`);
  const many = Array.from({ length: 17 }, (_, i) => `e${i}`);
  assert.equal(expectErr({ allowedEfforts: many }), 'allowedEfforts 最多 16 个档位');
  assert.equal(expectOk({ allowedEfforts: many.slice(0, 16) }).allowedEfforts.length, 16);
});

test('normalizeThinkingConfig：角色必须是 null 或 allowedEfforts 成员', () => {
  assert.equal(expectErr({ allowedEfforts: ['low', 'high'], fastEffort: 'medium' }), '快档必须是空或 allowedEfforts 中的档位');
  assert.equal(expectErr({ allowedEfforts: ['low', 'high'], fastEffort: 7 }), '快档必须是空或 allowedEfforts 中的档位');
  assert.equal(expectErr({ allowedEfforts: ['low', 'high'], elevatedEffort: 'off' }), '高档必须是空或 allowedEfforts 中的档位');
  assert.equal(expectErr({ allowedEfforts: [], fastEffort: 'low' }), '快档必须是空或 allowedEfforts 中的档位');
  const nulls = expectOk({ allowedEfforts: ['low', 'high'], fastEffort: null, elevatedEffort: null });
  assert.equal(nulls.fastEffort, 'low');
  assert.equal(nulls.elevatedEffort, 'high');
});

test('normalizeThinkingConfig：滞回 3 个整数参数的范围/整数校验', () => {
  assert.equal(expectErr({ downshiftAfterSteadySteps: 0 }), 'downshiftAfterSteadySteps 必须是 1–5 的整数');
  assert.equal(expectErr({ downshiftAfterSteadySteps: 6 }), 'downshiftAfterSteadySteps 必须是 1–5 的整数');
  assert.equal(expectErr({ downshiftAfterSteadySteps: 2.5 }), 'downshiftAfterSteadySteps 必须是 1–5 的整数');
  assert.equal(expectErr({ downshiftAfterSteadySteps: '2' }), 'downshiftAfterSteadySteps 必须是 1–5 的整数');
  assert.equal(expectErr({ upshiftCooldownSteps: 0 }), 'upshiftCooldownSteps 必须是 1–6 的整数');
  assert.equal(expectErr({ upshiftCooldownSteps: 7 }), 'upshiftCooldownSteps 必须是 1–6 的整数');
  assert.equal(expectErr({ maxOtherLaneDeltaTokens: 4999 }), 'maxOtherLaneDeltaTokens 必须是 5000–200000 的整数');
  assert.equal(expectErr({ maxOtherLaneDeltaTokens: 200001 }), 'maxOtherLaneDeltaTokens 必须是 5000–200000 的整数');
  assert.equal(expectErr({ maxOtherLaneDeltaTokens: 18000.5 }), 'maxOtherLaneDeltaTokens 必须是 5000–200000 的整数');
  assert.equal(expectOk({ downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1, maxOtherLaneDeltaTokens: 5000 }).maxOtherLaneDeltaTokens, 5000);
  assert.equal(expectOk({ downshiftAfterSteadySteps: 5, upshiftCooldownSteps: 6, maxOtherLaneDeltaTokens: 200000 }).upshiftCooldownSteps, 6);
  assert.equal(expectOk({ maxOtherLaneDeltaTokens: 200000 }).maxOtherLaneDeltaTokens, 200000);
});

test('normalizeThinkingConfig：triggers 校验（对象/未知键/布尔值/缺省 true）', () => {
  assert.equal(expectErr({ triggers: 'all' }), 'triggers 必须是对象');
  assert.equal(expectErr({ triggers: [] }), 'triggers 必须是对象');
  assert.equal(expectErr({ triggers: null }), 'triggers 必须是对象');
  assert.equal(expectErr({ triggers: { bogus: true } }), '未知触发器：bogus');
  assert.equal(expectErr({ triggers: { l3_foreground: 'yes' } }), '触发器 l3_foreground 必须是布尔值');
  const value = expectOk({ triggers: { pixel_guess: false, l3_foreground: false } });
  assert.deepEqual(value.triggers, {
    l3_foreground: false, procedure_repair: true, last_step_failed: true, stagnant_screen: true, outward_action: true,
    tainted_session: true, handoff_resume: true, pixel_guess: false,
  });
});

test('normalizeThinkingConfig：布尔字段与非对象输入', () => {
  assert.equal(expectErr({ autoSwitch: 'yes' }), 'autoSwitch 必须是布尔值');
  assert.equal(expectErr({ allowUnsupportedEfforts: 1 }), 'allowUnsupportedEfforts 必须是布尔值');
  assert.equal(expectErr({ allowSubagentOverride: null }), 'allowSubagentOverride 必须是布尔值');
  assert.equal(expectErr(null), '配置必须是对象');
  assert.equal(expectErr('x'), '配置必须是对象');
  assert.equal(expectErr(42), '配置必须是对象');
  assert.equal(expectErr([]), '配置必须是对象');
});

test('normalizeThinkingConfig：忽略未知顶层键且不修改入参', () => {
  const input = { allowedEfforts: ['high', 'low'], triggers: { l3_foreground: false }, extraKey: 1 };
  const snapshot = JSON.stringify(input);
  const value = expectOk(input);
  assert.equal(JSON.stringify(input), snapshot);
  assert.equal('extraKey' in value, false);
});

// ---------- effectiveEfforts ----------

test('effectiveEfforts：按档位升序、去重，并过滤未声明档位', () => {
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['high', 'low', 'low', 'max'] }), DEEPSEEK), ['low', 'high', 'max']);
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['minimal', 'low', 'high'] }), modelOf(['low', 'high'])), ['low', 'high']);
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['low', 'high'] }), modelOf(['high', 'low'])), ['low', 'high']);
});

test('effectiveEfforts：allowUnsupportedEfforts=true 保留未声明档位', () => {
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['minimal', 'high', 'max'], allowUnsupportedEfforts: true }), modelOf(['low', 'high'])), ['minimal', 'high', 'max']);
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['max'], allowUnsupportedEfforts: true }), modelOf(['off', 'low', 'high'])), ['max']);
});

test('effectiveEfforts：模型未声明任何档位时恒为空（即使允许强行点亮）', () => {
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['low', 'high'] }), NO_META), []);
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['low', 'high'], allowUnsupportedEfforts: true }), NO_META), []);
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['low'], allowUnsupportedEfforts: true }), { efforts: [] }), []);
});

test('effectiveEfforts：额外档位排在 max 之上，按声明顺序', () => {
  const model = modelOf(['off', 'low', 'high', 'max', 'ultra']);
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['ultra', 'max', 'low'] }), model), ['low', 'max', 'ultra']);
  const twoExtras = modelOf(['off', 'low', 'ultra', 'hyper']);
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['hyper', 'ultra', 'low', 'off'] }), twoExtras), ['off', 'low', 'ultra', 'hyper']);
});

test('effectiveEfforts：未声明的非标准 id 在允许强行点亮时排最后', () => {
  const model = modelOf(['off', 'low', 'high', 'ultra']);
  assert.deepEqual(effectiveEfforts(cfg({ allowedEfforts: ['zeta', 'ultra', 'high', 'off'], allowUnsupportedEfforts: true }), model), ['off', 'high', 'ultra', 'zeta']);
});

// ---------- reconcileRoles ----------

test('reconcileRoles：空池 → 两角色 null', () => {
  assert.deepEqual(reconcileRoles(cfg({ fastEffort: 'low', elevatedEffort: 'high' }), []), { fastEffort: null, elevatedEffort: null });
});

test('reconcileRoles：缺省角色取首/尾；单档时快=高（锁定）', () => {
  assert.deepEqual(reconcileRoles(cfg(), ['low']), { fastEffort: 'low', elevatedEffort: 'low' });
  assert.deepEqual(reconcileRoles(cfg(), ['low', 'high']), { fastEffort: 'low', elevatedEffort: 'high' });
  assert.deepEqual(reconcileRoles(cfg(), ['low', 'medium', 'high']), { fastEffort: 'low', elevatedEffort: 'high' });
});

test('reconcileRoles：仍有效的角色保留，失效角色取首/尾', () => {
  assert.deepEqual(reconcileRoles(cfg({ fastEffort: 'medium', elevatedEffort: 'high' }), ['low', 'medium', 'high']), { fastEffort: 'medium', elevatedEffort: 'high' });
  assert.deepEqual(reconcileRoles(cfg({ fastEffort: 'low', elevatedEffort: 'medium' }), ['low', 'high']), { fastEffort: 'low', elevatedEffort: 'high' });
  assert.deepEqual(reconcileRoles(cfg({ fastEffort: 'high', elevatedEffort: 'low' }), ['low', 'high']), { fastEffort: 'high', elevatedEffort: 'low' });
  assert.deepEqual(reconcileRoles(cfg({ fastEffort: 'max', elevatedEffort: 'max' }), ['low', 'high']), { fastEffort: 'low', elevatedEffort: 'high' });
});

// ---------- laneAdvice ----------

test('laneAdvice：follow-host / single / dual / multi', () => {
  assert.deepEqual(laneAdvice(cfg(), [], DEEPSEEK), { kind: 'follow-host', count: 0, lit: [] });
  assert.deepEqual(laneAdvice(cfg({ allowedEfforts: ['low'] }), ['low'], DEEPSEEK), { kind: 'single', count: 1, lit: ['low'] });
  assert.deepEqual(laneAdvice(cfg({ allowedEfforts: ['low', 'high'] }), ['low', 'high'], DEEPSEEK), { kind: 'dual', count: 2, lit: ['low', 'high'] });
  assert.deepEqual(laneAdvice(cfg({ allowedEfforts: ['low', 'medium', 'high'] }), ['low', 'medium', 'high'], DEEPSEEK), { kind: 'multi', count: 3, lit: ['low', 'medium', 'high'] });
});

test('laneAdvice：模型未声明档位或有效池为空 → unsupported', () => {
  assert.deepEqual(laneAdvice(cfg({ allowedEfforts: ['low', 'high'] }), [], NO_META), { kind: 'unsupported', count: 0, lit: [] });
  assert.deepEqual(laneAdvice(cfg({ allowedEfforts: ['low', 'high'] }), ['low'], NO_META), { kind: 'unsupported', count: 1, lit: ['low'] });
  assert.deepEqual(laneAdvice(cfg({ allowedEfforts: ['max'] }), [], DEEPSEEK), { kind: 'unsupported', count: 0, lit: [] });
});

// ---------- mapEffort ----------

test('mapEffort：无元数据 → null + model_no_reasoning_metadata', () => {
  assert.deepEqual(mapEffort('low', NO_META), { mapped: null, note: 'model_no_reasoning_metadata' });
  assert.deepEqual(mapEffort('low', { efforts: [] }), { mapped: null, note: 'model_no_reasoning_metadata' });
  assert.deepEqual(mapEffort('low', undefined as unknown as ModelEffortsInfo), { mapped: null, note: 'model_no_reasoning_metadata' });
  assert.deepEqual(mapEffort(null, NO_META), { mapped: null, note: 'model_no_reasoning_metadata' });
});

test('mapEffort：未指定目标 → null + no_target', () => {
  assert.deepEqual(mapEffort(null, DEEPSEEK), { mapped: null, note: 'no_target' });
  assert.deepEqual(mapEffort(undefined, DEEPSEEK), { mapped: null, note: 'no_target' });
});

test('mapEffort：模型已声明 → 原样返回（note 统一 A → A）', () => {
  assert.deepEqual(mapEffort('off', DEEPSEEK), { mapped: 'off', note: 'off → off' });
  assert.deepEqual(mapEffort('low', DEEPSEEK), { mapped: 'low', note: 'low → low' });
  assert.deepEqual(mapEffort('high', DEEPSEEK), { mapped: 'high', note: 'high → high' });
  assert.deepEqual(mapEffort('max', DEEPSEEK), { mapped: 'max', note: 'max → max' });
  assert.deepEqual(mapEffort('ultra', modelOf(['off', 'low', 'ultra'])), { mapped: 'ultra', note: 'ultra → ultra' });
});

test('mapEffort：向下取不高于目标的最高可用档（排除 off）', () => {
  assert.deepEqual(mapEffort('xhigh', DEEPSEEK), { mapped: 'high', note: 'xhigh → high（本模型无 xhigh，取不高于它的最高可用档）' });
  assert.deepEqual(mapEffort('medium', DEEPSEEK), { mapped: 'low', note: 'medium → low（本模型无 medium，取不高于它的最高可用档）' });
  assert.deepEqual(mapEffort('xhigh', modelOf(['off', 'low', 'high'])), { mapped: 'high', note: 'xhigh → high（本模型无 xhigh，取不高于它的最高可用档）' });
  assert.deepEqual(mapEffort('max', modelOf(['low', 'high'])), { mapped: 'high', note: 'max → high（本模型无 max，取不高于它的最高可用档）' });
});

test('mapEffort：没有更低可用档 → 取最低非 off 档兜底', () => {
  assert.deepEqual(mapEffort('minimal', DEEPSEEK), { mapped: 'low', note: 'minimal → low（本模型无 minimal，取最低可用 low）' });
  assert.deepEqual(mapEffort('minimal', modelOf(['low', 'high'])), { mapped: 'low', note: 'minimal → low（本模型无 minimal，取最低可用 low）' });
});

test('mapEffort：requested=off 且模型不支持关闭 → 取最低非 off 档', () => {
  assert.deepEqual(mapEffort('off', modelOf(['low', 'high'])), { mapped: 'low', note: 'off → low（本模型不支持关闭思考，取最低可用 low）' });
  assert.deepEqual(mapEffort('off', modelOf(['minimal', 'high'])), { mapped: 'minimal', note: 'off → minimal（本模型不支持关闭思考，取最低可用 minimal）' });
});

test('mapEffort：声明里只有 off → 非 off 目标返回 null + no_usable_effort', () => {
  assert.deepEqual(mapEffort('low', modelOf(['off'])), { mapped: null, note: 'no_usable_effort' });
  assert.deepEqual(mapEffort('off', modelOf(['off'])), { mapped: 'off', note: 'off → off' });
});

test('mapEffort：额外档位排在 max 之上（按声明顺序）', () => {
  const model = modelOf(['off', 'low', 'ultra']);
  assert.deepEqual(mapEffort('max', model), { mapped: 'low', note: 'max → low（本模型无 max，取不高于它的最高可用档）' });
  assert.deepEqual(mapEffort('xhigh', model), { mapped: 'low', note: 'xhigh → low（本模型无 xhigh，取不高于它的最高可用档）' });
  assert.deepEqual(mapEffort('ultra', model), { mapped: 'ultra', note: 'ultra → ultra' });
  const twoExtras = modelOf(['off', 'low', 'ultra', 'hyper']);
  assert.deepEqual(mapEffort('max', twoExtras), { mapped: 'low', note: 'max → low（本模型无 max，取不高于它的最高可用档）' });
  assert.deepEqual(mapEffort('hyper', twoExtras), { mapped: 'hyper', note: 'hyper → hyper' });
  // 模型未声明的非标准 id 视为高于所有已声明档位
  assert.deepEqual(mapEffort('warp', twoExtras), { mapped: 'hyper', note: 'warp → hyper（本模型无 warp，取不高于它的最高可用档）' });
});

test('mapEffort：映射结果永远是声明成员或 null', () => {
  const models = [
    modelOf(['off', 'low', 'high', 'max']),
    modelOf(['low', 'high']),
    modelOf(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    modelOf(['off', 'low', 'ultra', 'hyper']),
    modelOf(['off']),
    NO_META,
  ];
  const requests: (string | null)[] = [null, 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'hyper', 'warp'];
  for (const model of models) {
    const declared = model.efforts.map(e => e.id);
    for (const requested of requests) {
      const { mapped }: EffortMapping = mapEffort(requested, model);
      assert.ok(mapped === null || declared.includes(mapped), `${requested} → ${mapped} 不在声明的 ${declared.join(',')} 内`);
    }
  }
});

// ---------- applyPreset ----------

function presetBase(): ThinkingConfig {
  return cfg({
    allowedEfforts: ['low', 'high'],
    fastEffort: 'low',
    elevatedEffort: 'high',
    downshiftAfterSteadySteps: 4,
    upshiftCooldownSteps: 2,
    maxOtherLaneDeltaTokens: 20000,
    allowUnsupportedEfforts: true,
    autoSwitch: false,
    allowSubagentOverride: false,
    triggers: { ...DEFAULT_THINKING_CONFIG.triggers, pixel_guess: false, l3_foreground: false },
  });
}

test('applyPreset：dual/fast-dual/triple 的档位池与角色校正，其它字段不变', () => {
  const base = presetBase();
  const dual = applyPreset('dual', base, DEEPSEEK);
  assert.deepEqual(dual.allowedEfforts, ['low', 'high']);
  assert.equal(dual.fastEffort, 'low');
  assert.equal(dual.elevatedEffort, 'high');
  const fastDual = applyPreset('fast-dual', base, DEEPSEEK);
  assert.deepEqual(fastDual.allowedEfforts, ['minimal', 'high']);
  assert.equal(fastDual.fastEffort, 'minimal');
  assert.equal(fastDual.elevatedEffort, 'high');
  const triple = applyPreset('triple', base, DEEPSEEK);
  assert.deepEqual(triple.allowedEfforts, ['low', 'medium', 'high']);
  assert.equal(triple.fastEffort, 'low');
  assert.equal(triple.elevatedEffort, 'high');
  for (const next of [dual, fastDual, triple]) {
    assert.equal(next.downshiftAfterSteadySteps, 4);
    assert.equal(next.upshiftCooldownSteps, 2);
    assert.equal(next.maxOtherLaneDeltaTokens, 20000);
    assert.equal(next.allowUnsupportedEfforts, true);
    assert.equal(next.autoSwitch, false);
    assert.equal(next.allowSubagentOverride, false);
    assert.deepEqual(next.triggers, base.triggers);
  }
  // 角色仍有效时保留（即使不是首/尾）
  const keep = applyPreset('triple', cfg({ allowedEfforts: ['high'], fastEffort: 'high', elevatedEffort: 'high' }), DEEPSEEK);
  assert.equal(keep.fastEffort, 'high');
  assert.equal(keep.elevatedEffort, 'high');
});

test('applyPreset：all 预设 = 标准 7 档 + 当前模型声明的额外 id（去重升序）', () => {
  const withExtra = modelOf(['off', 'low', 'high', 'max', 'ultra']);
  const next = applyPreset('all', cfg(), withExtra);
  assert.deepEqual(next.allowedEfforts, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.equal(next.fastEffort, 'off');
  assert.equal(next.elevatedEffort, 'ultra');
  const noExtra = applyPreset('all', cfg(), DEEPSEEK);
  assert.deepEqual(noExtra.allowedEfforts, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  const dupExtras = applyPreset('all', cfg(), modelOf(['off', 'low', 'ultra', 'ultra', 'hyper']));
  assert.deepEqual(dupExtras.allowedEfforts, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'hyper']);
  const noMeta = applyPreset('all', cfg(), NO_META);
  assert.deepEqual(noMeta.allowedEfforts, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
});

test('applyPreset：none 清空档位池并把角色置 null，其它字段不变', () => {
  const next = applyPreset('none', presetBase(), DEEPSEEK);
  assert.deepEqual(next.allowedEfforts, []);
  assert.equal(next.fastEffort, null);
  assert.equal(next.elevatedEffort, null);
  assert.equal(next.downshiftAfterSteadySteps, 4);
  assert.equal(next.autoSwitch, false);
  assert.equal(next.allowUnsupportedEfforts, true);
  assert.equal(next.triggers.pixel_guess, false);
});

test('applyPreset：未知 presetId 返回等价拷贝（不校正角色、不改原对象）', () => {
  const original = cfg({ allowedEfforts: ['low', 'high'], fastEffort: 'medium', elevatedEffort: 'max' });
  const snapshot = JSON.stringify(original);
  const copy = applyPreset('bogus', original, DEEPSEEK);
  assert.notEqual(copy, original);
  assert.deepEqual(copy, original);
  assert.equal(copy.fastEffort, 'medium');
  assert.equal(copy.elevatedEffort, 'max');
  copy.allowedEfforts.push('max');
  copy.triggers.l3_foreground = false;
  assert.equal(JSON.stringify(original), snapshot);
});

test('applyPreset：不修改传入的 config', () => {
  const original = presetBase();
  const snapshot = JSON.stringify(original);
  applyPreset('dual', original, DEEPSEEK);
  applyPreset('none', original, DEEPSEEK);
  applyPreset('all', original, modelOf(['off', 'low', 'ultra']));
  assert.equal(JSON.stringify(original), snapshot);
});

// ---------- decideEffort：硬门禁 ----------

test('decideEffort：allowedEfforts 为空 → follow-host 并复位状态', () => {
  const decision = decideEffort(cx(), st({ lane: 'elevated', elevatedRemaining: 5, steadyStreak: 4, laneLastPromptTokens: { fast: 120, baseline: 900 } }), cfg());
  assert.equal(decision.lane, 'follow-host');
  assert.equal(decision.effort, null);
  assert.equal(decision.reason, 'follow_host');
  assert.equal(decision.mappedFrom, undefined);
  assert.equal('mappedFrom' in decision, false);
  assert.deepEqual(decision.nextState, ns({ lane: null, elevatedRemaining: 0, steadyStreak: 0, laneLastPromptTokens: { fast: 120, baseline: 900 }, lastReason: 'follow_host' }));
});

test('decideEffort：autoSwitch=false / 无元数据 / 有效池为空 三个门禁', () => {
  const autoOff = decideEffort(cx(), st(), cfg({ allowedEfforts: ['low', 'high'], autoSwitch: false }));
  assert.equal(autoOff.lane, 'follow-host');
  assert.equal(autoOff.effort, null);
  assert.equal(autoOff.reason, 'auto_switch_off');
  assert.deepEqual(autoOff.nextState, ns({ lane: null, lastReason: 'auto_switch_off' }));

  const noMeta = decideEffort(cx({ modelEfforts: NO_META, effectiveEfforts: [] }), st(), cfg({ allowedEfforts: ['low', 'high'] }));
  assert.equal(noMeta.lane, 'follow-host');
  assert.equal(noMeta.effort, null);
  assert.equal(noMeta.reason, 'model_no_reasoning_metadata');

  const noEffective = decideEffort(cx({ effectiveEfforts: [] }), st(), cfg({ allowedEfforts: ['low', 'high'] }));
  assert.equal(noEffective.lane, 'follow-host');
  assert.equal(noEffective.effort, null);
  assert.equal(noEffective.reason, 'no_effective_efforts');
  assert.deepEqual(noEffective.nextState, ns({ lane: null, lastReason: 'no_effective_efforts' }));
});

test('decideEffort：硬门禁优先级（allowed 为空 → autoSwitch → 无元数据 → 池为空）', () => {
  assert.equal(decideEffort(cx({ modelEfforts: NO_META, effectiveEfforts: [] }), st(), cfg({ allowedEfforts: [], autoSwitch: false })).reason, 'follow_host');
  assert.equal(decideEffort(cx({ modelEfforts: NO_META, effectiveEfforts: [] }), st(), cfg({ allowedEfforts: ['low'], autoSwitch: false })).reason, 'auto_switch_off');
  assert.equal(decideEffort(cx({ modelEfforts: NO_META, effectiveEfforts: [] }), st(), cfg({ allowedEfforts: ['low'] })).reason, 'model_no_reasoning_metadata');
});

test('decideEffort：门禁返回时 lastApplied 复位为 undefined、lastReason 更新', () => {
  const stale = decideEffort(cx(), st({ lastApplied: 'high', lastReason: 'cooldown' }), cfg());
  assert.equal(stale.nextState.lastApplied, undefined);
  assert.equal(stale.nextState.lastReason, 'follow_host');
});

// ---------- decideEffort：单车道 ----------

test('decideEffort：单车道固定档位，触发器命中也不换档', () => {
  const singleCfg = cfg({ allowedEfforts: ['low'], fastEffort: 'low', elevatedEffort: 'low' });
  const decision = decideEffort(cx({ effectiveEfforts: ['low'], fastEffort: 'low', elevatedEffort: 'low' }), st({ lane: 'fast', elevatedRemaining: 2, steadyStreak: 3, laneLastPromptTokens: { fast: 500, elevated: 700 } }), singleCfg);
  assert.equal(decision.lane, 'single');
  assert.equal(decision.effort, 'low');
  assert.equal(decision.reason, 'single_lane');
  assert.equal(decision.mappedFrom, undefined);
  assert.equal('mappedFrom' in decision, false);
  assert.deepEqual(decision.nextState, ns({ lane: 'single', elevatedRemaining: 0, steadyStreak: 0, laneLastPromptTokens: { fast: 500, elevated: 700 }, lastReason: 'single_lane', lastApplied: 'low' }));

  const triggered = decideEffort(cx({ effectiveEfforts: ['low'], fastEffort: 'low', elevatedEffort: 'low', triggerHits: ['l3_foreground'] }), st(), singleCfg);
  assert.equal(triggered.lane, 'single');
  assert.equal(triggered.effort, 'low');
  assert.equal(triggered.reason, 'single_lane');
  assert.deepEqual(triggered.nextState, ns({ lane: 'single', lastReason: 'single_lane', lastApplied: 'low' }));
});

test('decideEffort：fastEffort===elevatedEffort 时也按单车道（即使有效池多档）', () => {
  const decision = decideEffort(cx({ effectiveEfforts: ['low', 'high'], fastEffort: 'low', elevatedEffort: 'low' }), st(), cfg({ allowedEfforts: ['low', 'high'], fastEffort: 'low', elevatedEffort: 'low' }));
  assert.equal(decision.lane, 'single');
  assert.equal(decision.effort, 'low');
  assert.equal(decision.reason, 'single_lane');
});

test('decideEffort：单车道未声明档位按 mapEffort 映射并标记 mappedFrom', () => {
  const decision = decideEffort(
    cx({ effectiveEfforts: ['low'], fastEffort: 'minimal', elevatedEffort: 'minimal' }),
    st(),
    cfg({ allowedEfforts: ['minimal'], fastEffort: 'minimal', elevatedEffort: 'minimal', allowUnsupportedEfforts: true }),
  );
  assert.equal(decision.lane, 'single');
  assert.equal(decision.effort, 'low');
  assert.equal(decision.mappedFrom, 'minimal');
  assert.equal(decision.reason, 'single_lane');
  assert.equal(decision.nextState.lastApplied, 'low');
});

// ---------- decideEffort：触发器 ----------

test('decideEffort：8 个触发器逐个命中即升档（冷却=upshiftCooldownSteps，streak 清零）', () => {
  for (const id of [...TRIGGERS, ...EXTRA_TRIGGERS]) {
    const decision = decideEffort(cx({ triggerHits: [id] }), st({ lane: null, steadyStreak: 3 }), cfg({ allowedEfforts: ['low', 'high'] }));
    assert.equal(decision.lane, 'elevated', id);
    assert.equal(decision.effort, 'high', id);
    assert.equal(decision.reason, `trigger_${id}`, id);
    assert.equal(decision.mappedFrom, undefined, id);
    assert.deepEqual(decision.nextState, ns({ lane: 'elevated', elevatedRemaining: 3, steadyStreak: 0, lastReason: `trigger_${id}`, lastApplied: 'high' }), id);
  }
});

test('decideEffort：8 个触发器关闭后不触发', () => {
  for (const id of [...TRIGGERS, ...EXTRA_TRIGGERS]) {
    const decision = decideEffort(cx({ triggers: triggersWith(id, false), triggerHits: [id], steadyMechanical: false }), st(), cfg({ allowedEfforts: ['low', 'high'] }));
    assert.equal(decision.lane, 'follow-host', id);
    assert.equal(decision.effort, null, id);
    assert.equal(decision.reason, 'steady_wait', id);
    assert.equal(decision.nextState.steadyStreak, 0, id);
    assert.equal(decision.nextState.lastApplied, undefined, id);
  }
});

test('decideEffort：多个触发器同时命中按 主触发器 → 补充触发器 顺序取第一个', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'] });
  assert.equal(decideEffort(cx({ triggerHits: ['outward_action', 'l3_foreground'] }), st(), config).reason, 'trigger_l3_foreground');
  assert.equal(decideEffort(cx({ triggerHits: ['handoff_resume', 'l3_foreground'] }), st(), config).reason, 'trigger_l3_foreground');
  assert.equal(decideEffort(cx({ triggerHits: ['pixel_guess', 'tainted_session'] }), st(), config).reason, 'trigger_tainted_session');
  assert.equal(decideEffort(cx({ triggerHits: ['pixel_guess'] }), st(), config).reason, 'trigger_pixel_guess');
  assert.equal(decideEffort(cx({ triggers: triggersWith('tainted_session', false), triggerHits: ['tainted_session', 'handoff_resume'] }), st(), config).reason, 'trigger_handoff_resume');
});

test('decideEffort：触发器绕过闸门与冷却，并可重置冷却', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'] });
  const bypass = decideEffort(cx({ triggerHits: ['l3_foreground'], currentPromptTokens: 999999, steadyMechanical: false }), st({ lane: 'fast', steadyStreak: 9, elevatedRemaining: 0, laneLastPromptTokens: {} }), config);
  assert.equal(bypass.lane, 'elevated');
  assert.equal(bypass.effort, 'high');
  assert.equal(bypass.reason, 'trigger_l3_foreground');
  assert.equal(bypass.nextState.elevatedRemaining, 3);

  const reset = decideEffort(cx({ triggerHits: ['stagnant_screen'] }), st({ lane: 'elevated', elevatedRemaining: 2, steadyStreak: 1 }), cfg({ allowedEfforts: ['low', 'high'], upshiftCooldownSteps: 6 }));
  assert.equal(reset.lane, 'elevated');
  assert.equal(reset.reason, 'trigger_stagnant_screen');
  assert.deepEqual(reset.nextState, ns({ lane: 'elevated', elevatedRemaining: 6, steadyStreak: 0, lastReason: 'trigger_stagnant_screen', lastApplied: 'high' }));
});

test('decideEffort：升档目标被映射时标记 mappedFrom', () => {
  const decision = decideEffort(
    cx({ effectiveEfforts: ['low', 'xhigh'], fastEffort: 'low', elevatedEffort: 'xhigh', triggerHits: ['last_step_failed'] }),
    st(),
    cfg({ allowedEfforts: ['low', 'xhigh'], fastEffort: 'low', elevatedEffort: 'xhigh', allowUnsupportedEfforts: true }),
  );
  assert.equal(decision.lane, 'elevated');
  assert.equal(decision.effort, 'high');
  assert.equal(decision.mappedFrom, 'xhigh');
  assert.equal(decision.reason, 'trigger_last_step_failed');
});

test('decideEffort：triggerHits 含未知 id 不触发', () => {
  const decision = decideEffort(cx({ triggerHits: ['bogus' as TriggerId], steadyMechanical: false }), st(), cfg({ allowedEfforts: ['low', 'high'] }));
  assert.equal(decision.reason, 'steady_wait');
  assert.equal(decision.lane, 'follow-host');
});

// ---------- decideEffort：冷却 ----------

test('decideEffort：冷却期保持高档并每步递减（默认 3 步），到期后满足稳态才降档', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'] });
  let state = decideEffort(cx({ triggerHits: ['l3_foreground'] }), st(), config).nextState;
  assert.deepEqual(state, ns({ lane: 'elevated', elevatedRemaining: 3, steadyStreak: 0, lastReason: 'trigger_l3_foreground', lastApplied: 'high' }));

  for (let remaining = 2; remaining >= 0; remaining -= 1) {
    const decision = decideEffort(cx(), state, config);
    assert.equal(decision.lane, 'elevated');
    assert.equal(decision.effort, 'high');
    assert.equal(decision.reason, 'cooldown');
    assert.equal(decision.nextState.elevatedRemaining, remaining);
    assert.equal(decision.nextState.lane, 'elevated');
    state = decision.nextState;
  }
  assert.equal(state.steadyStreak, 3);
  const down = decideEffort(cx(), state, config);
  assert.equal(down.lane, 'fast');
  assert.equal(down.effort, 'low');
  assert.equal(down.reason, 'steady_downshift');
  assert.deepEqual(down.nextState, ns({ lane: 'fast', elevatedRemaining: 0, steadyStreak: 0, lastReason: 'steady_downshift', lastApplied: 'low' }));
});

test('decideEffort：冷却=1 边界：触发后 1 步保持，随后进入稳态判断', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'], upshiftCooldownSteps: 1, downshiftAfterSteadySteps: 5 });
  const afterTrigger = decideEffort(cx({ triggerHits: ['l3_foreground'] }), st(), config).nextState;
  assert.equal(afterTrigger.elevatedRemaining, 1);
  const step1 = decideEffort(cx(), afterTrigger, config);
  assert.equal(step1.reason, 'cooldown');
  assert.equal(step1.lane, 'elevated');
  assert.equal(step1.nextState.elevatedRemaining, 0);
  assert.deepEqual(step1.nextState, ns({ lane: 'elevated', elevatedRemaining: 0, steadyStreak: 1, lastReason: 'cooldown', lastApplied: 'high' }));
  const step2 = decideEffort(cx(), step1.nextState, config);
  assert.equal(step2.reason, 'steady_wait');
  assert.equal(step2.lane, 'elevated');
  assert.equal(step2.effort, 'high');
  assert.deepEqual(step2.nextState, ns({ lane: 'elevated', elevatedRemaining: 0, steadyStreak: 2, lastReason: 'steady_wait', lastApplied: 'high' }));
});

test('decideEffort：冷却=6 边界：冷却步数逐次递减到 0', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'], upshiftCooldownSteps: 6 });
  let state = decideEffort(cx({ triggerHits: ['l3_foreground'] }), st(), config).nextState;
  assert.equal(state.elevatedRemaining, 6);
  for (let i = 0; i < 6; i += 1) {
    const decision = decideEffort(cx(), state, config);
    assert.equal(decision.reason, 'cooldown');
    assert.equal(decision.nextState.elevatedRemaining, 5 - i);
    state = decision.nextState;
  }
  assert.equal(decideEffort(cx(), state, config).reason, 'steady_downshift');
});

test('decideEffort：state.lane=fast 但仍有冷却余额时先走冷却', () => {
  const decision = decideEffort(cx(), st({ lane: 'fast', elevatedRemaining: 1, steadyStreak: 0 }), cfg({ allowedEfforts: ['low', 'high'] }));
  assert.equal(decision.lane, 'elevated');
  assert.equal(decision.effort, 'high');
  assert.equal(decision.reason, 'cooldown');
  assert.deepEqual(decision.nextState, ns({ lane: 'elevated', elevatedRemaining: 0, steadyStreak: 1, lastReason: 'cooldown', lastApplied: 'high' }));
});

test('decideEffort：非机械步时冷却仍递减但 streak 清零', () => {
  const decision = decideEffort(cx({ steadyMechanical: false }), st({ lane: 'elevated', elevatedRemaining: 2, steadyStreak: 4 }), cfg({ allowedEfforts: ['low', 'high'] }));
  assert.equal(decision.reason, 'cooldown');
  assert.equal(decision.nextState.elevatedRemaining, 1);
  assert.equal(decision.nextState.steadyStreak, 0);
});

// ---------- decideEffort：稳态计数与降档 ----------

test('decideEffort：稳态计数 N-1 不降档、N 达标才降档（基线车道，默认 N=2）', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'] });
  const wait = decideEffort(cx(), st({ lane: null, steadyStreak: 0 }), config);
  assert.equal(wait.lane, 'follow-host');
  assert.equal(wait.effort, null);
  assert.equal(wait.reason, 'steady_wait');
  assert.deepEqual(wait.nextState, ns({ lane: null, elevatedRemaining: 0, steadyStreak: 1, lastReason: 'steady_wait' }));

  const down = decideEffort(cx(), wait.nextState, config);
  assert.equal(down.lane, 'fast');
  assert.equal(down.effort, 'low');
  assert.equal(down.reason, 'steady_downshift');
  assert.deepEqual(down.nextState, ns({ lane: 'fast', elevatedRemaining: 0, steadyStreak: 0, lastReason: 'steady_downshift', lastApplied: 'low' }));
});

test('decideEffort：稳态计数在车道 elevated 与 N=5 边界（N-1 等待、N 降档清零）', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'], downshiftAfterSteadySteps: 5 });
  let state = st({ lane: 'elevated', elevatedRemaining: 0, steadyStreak: 0 });
  for (let step = 1; step <= 4; step += 1) {
    const decision = decideEffort(cx(), state, config);
    assert.equal(decision.reason, 'steady_wait');
    assert.equal(decision.lane, 'elevated');
    assert.equal(decision.effort, 'high');
    assert.equal(decision.nextState.steadyStreak, step);
    assert.equal(decision.nextState.lane, 'elevated');
    state = decision.nextState;
  }
  const down = decideEffort(cx(), state, config);
  assert.equal(down.reason, 'steady_downshift');
  assert.equal(down.lane, 'fast');
  assert.equal(down.nextState.steadyStreak, 0);
});

test('decideEffort：非机械步清零 streak（失败/非机械/非电脑工具）', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'] });
  const elevated = decideEffort(cx({ steadyMechanical: false }), st({ lane: 'elevated', elevatedRemaining: 0, steadyStreak: 4 }), config);
  assert.equal(elevated.reason, 'steady_wait');
  assert.equal(elevated.lane, 'elevated');
  assert.equal(elevated.nextState.steadyStreak, 0);

  const baseline = decideEffort(cx({ steadyMechanical: false }), st({ lane: null, steadyStreak: 4 }), config);
  assert.equal(baseline.reason, 'steady_wait');
  assert.equal(baseline.lane, 'follow-host');
  assert.equal(baseline.nextState.steadyStreak, 0);

  const fastReset = decideEffort(cx({ steadyMechanical: false }), st({ lane: 'fast', steadyStreak: 4 }), config);
  assert.equal(fastReset.reason, 'steady_fast');
  assert.equal(fastReset.nextState.steadyStreak, 0);
});

// ---------- decideEffort：闸门 ----------

test('decideEffort：闸门 > 阻塞（基线车道）并保持 streak、reason=cache_gate_blocked', () => {
  const blocked = decideEffort(cx({ currentPromptTokens: 60001 }), st({ lane: null, steadyStreak: 1, laneLastPromptTokens: {} }), cfg({ allowedEfforts: ['low', 'high'] }));
  assert.equal(blocked.lane, 'follow-host');
  assert.equal(blocked.effort, null);
  assert.equal(blocked.reason, 'cache_gate_blocked');
  assert.deepEqual(blocked.nextState, ns({ lane: null, elevatedRemaining: 0, steadyStreak: 2, lastReason: 'cache_gate_blocked' }));
});

test('decideEffort：闸门 <= 放行（60000 恰好通过；有快档历史时比较增量）', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'] });
  const exact = decideEffort(cx({ currentPromptTokens: 60000 }), st({ lane: null, steadyStreak: 1, laneLastPromptTokens: {} }), config);
  assert.equal(exact.lane, 'fast');
  assert.equal(exact.reason, 'steady_downshift');

  const history = decideEffort(cx({ currentPromptTokens: 70000 }), st({ lane: null, steadyStreak: 1, laneLastPromptTokens: { fast: 10000 } }), config);
  assert.equal(history.lane, 'fast');
  assert.equal(history.reason, 'steady_downshift');

  const historyBlocked = decideEffort(cx({ currentPromptTokens: 70001 }), st({ lane: null, steadyStreak: 1, laneLastPromptTokens: { fast: 10000 } }), config);
  assert.equal(historyBlocked.lane, 'follow-host');
  assert.equal(historyBlocked.reason, 'cache_gate_blocked');
});

test('decideEffort：从未用过快档时闸门按当前 prompt 总量比较（保留 elevated 车道）', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'] });
  const pass = decideEffort(cx({ currentPromptTokens: 60000 }), st({ lane: 'elevated', steadyStreak: 1, laneLastPromptTokens: { baseline: 17000 } }), config);
  assert.equal(pass.reason, 'steady_downshift');
  const block = decideEffort(cx({ currentPromptTokens: 60001 }), st({ lane: 'elevated', steadyStreak: 1, laneLastPromptTokens: { baseline: 17000 } }), config);
  assert.equal(block.lane, 'elevated');
  assert.equal(block.effort, 'high');
  assert.equal(block.reason, 'cache_gate_blocked');
  assert.deepEqual(block.nextState, ns({ lane: 'elevated', elevatedRemaining: 0, steadyStreak: 2, laneLastPromptTokens: { baseline: 17000 }, lastReason: 'cache_gate_blocked', lastApplied: 'high' }));
});

test('decideEffort：currentPromptTokens 为 0/负数/缺失时按 0 处理', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'] });
  for (const current of [0, -500, undefined as unknown as number]) {
    const decision = decideEffort(cx({ currentPromptTokens: current }), st({ lane: null, steadyStreak: 1, laneLastPromptTokens: { fast: 5000 } }), config);
    assert.equal(decision.reason, 'steady_downshift');
    assert.equal(decision.lane, 'fast');
  }
  const zeroNoHistory = decideEffort(cx({ currentPromptTokens: 0 }), st({ lane: null, steadyStreak: 1, laneLastPromptTokens: {} }), config);
  assert.equal(zeroNoHistory.reason, 'steady_downshift');
});

// ---------- decideEffort：快档保持与状态保真 ----------

test('decideEffort：已在快档保持快档（streak 继续累计，不进入降档判断）', () => {
  const config = cfg({ allowedEfforts: ['low', 'high'] });
  const first = decideEffort(cx(), st({ lane: 'fast', steadyStreak: 0 }), config);
  assert.equal(first.lane, 'fast');
  assert.equal(first.effort, 'low');
  assert.equal(first.reason, 'steady_fast');
  assert.equal(first.mappedFrom, undefined);
  assert.deepEqual(first.nextState, ns({ lane: 'fast', elevatedRemaining: 0, steadyStreak: 1, lastReason: 'steady_fast', lastApplied: 'low' }));

  const long = decideEffort(cx({ currentPromptTokens: 999999 }), st({ lane: 'fast', steadyStreak: 10 }), config);
  assert.equal(long.lane, 'fast');
  assert.equal(long.reason, 'steady_fast');
  assert.equal(long.nextState.steadyStreak, 11);
});

test('decideEffort：nextState 保留 laneLastPromptTokens 原值且不改原对象', () => {
  const tokens = { fast: 5000, baseline: 17000, elevated: 18000 };
  const state = st({ lane: 'elevated', elevatedRemaining: 0, steadyStreak: 1, laneLastPromptTokens: tokens });
  const decision = decideEffort(cx({ currentPromptTokens: 18000 }), state, cfg({ allowedEfforts: ['low', 'high'] }));
  assert.equal(decision.reason, 'steady_downshift');
  assert.deepEqual(decision.nextState.laneLastPromptTokens, { fast: 5000, baseline: 17000, elevated: 18000 });
  assert.deepEqual(tokens, { fast: 5000, baseline: 17000, elevated: 18000 });
  assert.notEqual(decision.nextState.laneLastPromptTokens, tokens);
});

test('decideEffort：降档到未声明的快档按 mapEffort 映射并标记 mappedFrom', () => {
  const config = cfg({ allowedEfforts: ['minimal', 'high'], fastEffort: 'minimal', elevatedEffort: 'high', allowUnsupportedEfforts: true });
  const decision = decideEffort(cx({ effectiveEfforts: ['minimal', 'high'], fastEffort: 'minimal', elevatedEffort: 'high' }), st({ lane: null, steadyStreak: 1, laneLastPromptTokens: {} }), config);
  assert.equal(decision.lane, 'fast');
  assert.equal(decision.effort, 'low');
  assert.equal(decision.mappedFrom, 'minimal');
  assert.equal(decision.reason, 'steady_downshift');
  assert.equal(decision.nextState.lastApplied, 'low');
  assert.equal(decision.nextState.lastReason, 'steady_downshift');
});

test('decideEffort：保持 elevated 车道时 effort 走高档映射（含 mappedFrom）', () => {
  const decision = decideEffort(cx({ effectiveEfforts: ['low', 'xhigh'], fastEffort: 'low', elevatedEffort: 'xhigh', steadyMechanical: false }), st({ lane: 'elevated', elevatedRemaining: 0, steadyStreak: 0 }), cfg({ allowedEfforts: ['low', 'xhigh'], fastEffort: 'low', elevatedEffort: 'xhigh', allowUnsupportedEfforts: true }));
  assert.equal(decision.lane, 'elevated');
  assert.equal(decision.effort, 'high');
  assert.equal(decision.mappedFrom, 'xhigh');
  assert.equal(decision.reason, 'steady_wait');
  assert.equal(decision.nextState.lastApplied, 'high');
});
