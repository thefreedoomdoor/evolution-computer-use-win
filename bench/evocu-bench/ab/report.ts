// bench/evocu-bench/ab/report.ts
// Renders AB-THINKING.md from an AbResults JSON. Everything in the report is derived from the data:
// the same function backs `--from-results <json> --md-only` regeneration.

import { aggregateGroups, aggregateRuns, aggregateTaskGroups, evaluateGate, WALL_TIME_REDUCTION_GATE_PCT, SUCCESS_DROP_GATE_PP, type AbAggregate, type GateDecision } from './aggregate.ts';
import { AB_MODEL, GROUPS, THINKING_EFFORT_FILE_CONFIG } from './config.ts';
import { AB_TASK_IDS, GROUP_IDS, type AbResults, type AbRunRecord, type AbTaskId, type GroupId } from './types.ts';

const TASK_LABELS: Record<AbTaskId, string> = {
  t1: 'T1 浏览器批量答题（100/100）',
  t3: 'T3 WinForms 纯后台 UIA 录入',
  t4: 'T4 Canvas 卡牌残局（≤3 回合击杀）',
  t5: 'T5 网页 → 桌面跨端回填 15 条',
  t7: 'T7 网页改版自愈（工单创建 + 备份）',
};

const fmtMs = (v: number | null | undefined): string => (v === null || v === undefined ? '-' : String(Math.round(v)));
const fmtPct = (rate: number | null | undefined, digits = 1): string => (rate === null || rate === undefined ? '-' : `${(rate * 100).toFixed(digits)}%`);
const fmtHit = (rate: number | null | undefined): string => (rate === null || rate === undefined ? 'null（分母 0）' : `${(rate * 100).toFixed(1)}%`);
const fmtNum = (v: number | null | undefined, digits = 0): string => {
  if (v === null || v === undefined) return '-';
  const fixed = v.toFixed(digits);
  return digits === 0 ? String(Math.round(v)) : fixed;
};
const fmtInt = (v: number | null | undefined): string => (v === null || v === undefined ? '-' : String(Math.round(v)));
const fmtDict = (dict: Record<string, number>): string => {
  const entries = Object.entries(dict);
  return entries.length === 0 ? '无' : entries.map(([k, v]) => `${k}=${v}`).join('、');
};

function validGroups(results: AbResults): GroupId[] {
  const listed = results.meta.groups.filter((g): g is GroupId => (GROUP_IDS as string[]).includes(g));
  const present = GROUP_IDS.filter((g) => listed.includes(g) || results.runs.some((run) => run.group === g));
  return present;
}

function validTasks(results: AbResults): AbTaskId[] {
  const listed = results.meta.tasks.filter((t): t is AbTaskId => (AB_TASK_IDS as string[]).includes(t));
  return listed.length > 0 ? listed : AB_TASK_IDS.filter((t) => results.runs.some((run) => run.task === t));
}

function groupMeta(group: GroupId, results: AbResults) {
  return results.groups[group] ?? { id: group, label: GROUPS[group].label, description: GROUPS[group].description, env: GROUPS[group].env, allowedEfforts: [], fastEffort: null, elevatedEffort: null };
}

function fmtSelection(sel: { provider: string; model: string; reasoningEffort: string | null }): string {
  const effort = sel.reasoningEffort === null ? '默认' : sel.reasoningEffort;
  const model = sel.model ? `${sel.model}:${effort}` : effort;
  return `{${model}}`;
}

function fmtEffortSequence(run: AbRunRecord, max = 16): string {
  const efforts = run.steps.map((step) => step.effort ?? '?');
  if (efforts.length === 0) return '（无步骤数据）';
  if (efforts.length <= max) return efforts.join(' → ');
  return `${efforts.slice(0, max).join(' → ')} …（共 ${efforts.length} 步）`;
}

function runLine(run: AbRunRecord): string {
  const selections = run.modelSelections.sequence.map(fmtSelection);
  const selectionText = selections.length === 0
    ? '0 次'
    : `${selections.length} 次（${selections.slice(0, 4).join(' → ')}${selections.length > 4 ? ` …` : ''}）`;
  const lanes = fmtDict(run.audit.laneCounts);
  const reasons = fmtDict(run.audit.reasonCounts);
  return `- r${run.repeat}：${run.success ? '成功' : '失败'}，耗时 ${fmtInt(run.durationMs)} ms；effort 序列 ${fmtEffortSequence(run)}；lane：${lanes}；reason：${reasons}；model/selection ${selectionText}；审计：${run.audit.detail}；会话：${run.sessionDetail}；判分：${run.detail}`;
}

function taskGroupTable(aggs: AbAggregate[]): string[] {
  const lines: string[] = [];
  lines.push('| 题 | 组 | 次数 | 成功 | 成功率 | 端到端中位耗时 (ms) | 成功中位耗时 (ms) | 平均 reasoningTokens | 平均重试次数 | Cache 命中率 | 未命中 input 总量 |');
  lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const a of aggs) {
    lines.push(`| ${a.task === 'ALL' ? '合计' : TASK_LABELS[a.task as AbTaskId]} | ${a.group} | ${a.runs} | ${a.successes} | ${fmtPct(a.successRate)} | ${fmtMs(a.medianWallMsAll)} | ${fmtMs(a.medianWallMsSuccess)} | ${fmtNum(a.avgReasoningTokens)} | ${fmtNum(a.avgRetries, 2)} | ${fmtHit(a.cacheHitRate)} | ${fmtInt(a.missInputTokens)} |`);
  }
  return lines;
}

export function buildReport(results: AbResults): string {
  const { meta, runs } = results;
  const groups = validGroups(results);
  const tasks = validTasks(results);
  const taskAggs = aggregateTaskGroups(runs, tasks, groups);
  const { byGroup, overall } = aggregateGroups(runs, groups);
  const followHost = aggregateRuns(runs, 'follow-host', 'ALL');
  const adaptive = aggregateRuns(runs, 'adaptive', 'ALL');
  const fast = aggregateRuns(runs, 'fast', 'ALL');
  const haveGateData = followHost.runs > 0 && adaptive.runs > 0;
  const gate: GateDecision = evaluateGate(adaptive, followHost);

  const lines: string[] = [];
  lines.push('# AB-THINKING：v0.9 自适应思考强度真实 LLM A/B 报告');
  lines.push('');
  lines.push('> 本报告由 `bench/evocu-bench/ab/run-ab.ts` 根据运行结果自动生成（`--from-results <json> --md-only` 可重新生成）；所有数字与结论只来自数据。');
  lines.push('');
  lines.push(`- 生成时间：\`${meta.generatedAt}\``);
  lines.push(`- 门槛结论：${haveGateData ? (gate.ok ? '**达标**' : '**未达标**') : '数据不足，无法判定'}（adaptive vs follow-host）`);
  lines.push(`- 样本：${runs.length} 次运行（${tasks.length} 题 × ${groups.length} 组 × 每组 N=${meta.repeats}）`);
  lines.push('');

  lines.push('## 模型声明档位');
  lines.push('');
  lines.push(`- 模型：${meta.model || AB_MODEL.name}（DeepSeek 官方适配器）`);
  lines.push(`- 声明档位：${(meta.declaredEfforts.length > 0 ? meta.declaredEfforts : [...AB_MODEL.declaredEfforts]).join(' / ')}（默认 ${AB_MODEL.defaultEffort}）`);
  lines.push(`- 未声明档位：${AB_MODEL.undeclaredEfforts.join('、')}`);
  lines.push('- 映射说明：`minimal` 未被 DeepSeek-V4.1-Flash 声明。`fast` 组原定预设「极速双档（minimal + high）」在 `allowUnsupportedEfforts=false` 下会把最小档过滤成单档，因此 `fast` 组按映射使用 `off + high`（`EVOCU_THINKING_ALLOWED=off,high`，快档=off、高档=high），不等同于原始「minimal + high」预设。');
  lines.push('');

  lines.push('## 三组配置与映射');
  lines.push('');
  lines.push('| 组 | 环境变量 | allowedEfforts | 快档 | 高档 | 说明 |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const group of groups) {
    const view = groupMeta(group, results);
    const envText = Object.entries(view.env).map(([k, v]) => `${k}=${v}`).join('；');
    lines.push(`| ${group}（${view.label}） | ${envText || '-'} | ${view.allowedEfforts.length > 0 ? view.allowedEfforts.join(', ') : '[]（跟随宿主）'} | ${view.fastEffort ?? 'null'} | ${view.elevatedEffort ?? 'null'} | ${view.description} |`);
  }
  lines.push('');
  const fileCfg = THINKING_EFFORT_FILE_CONFIG;
  lines.push(`- 公共 \`<EVOCU_DATA_DIR>/thinking-effort.json\`（每组首次运行前写入）：\`autoSwitch=${fileCfg.autoSwitch}\`、\`allowUnsupportedEfforts=${fileCfg.allowUnsupportedEfforts}\`、\`downshiftAfterSteadySteps=${fileCfg.downshiftAfterSteadySteps}\`、\`upshiftCooldownSteps=${fileCfg.upshiftCooldownSteps}\`、\`maxOtherLaneDeltaTokens=${fileCfg.maxOtherLaneDeltaTokens}\`、8 个触发器全 true（${Object.keys(fileCfg.triggers).join('、')}）。`);
  lines.push('- 每组独立 HOME：`USERPROFILE`/`HOME`=`<dataRoot>/<group>`（其 `.dsh` junction 指向真实 `~/.dsh`），`EVOCU_DATA_DIR=<dataRoot>/<group>/.evolution-computer-use`（MCP 子进程只认 `~/.evolution-computer-use`，故用 HOME 隔离），并设 `EVOCU_THINKING_DEBUG=1`；三组只通过上述环境变量区分，提示词逐字相同。');
  lines.push('');

  lines.push('## 环境');
  lines.push('');
  lines.push('| 项 | 值 |');
  lines.push('| --- | --- |');
  lines.push(`| 运行环境 | ${meta.envNote ? `${meta.envNote}（${meta.os}）` : meta.os} |`);
  lines.push(`| DSH 版本 | ${meta.dshVersion} |`);
  lines.push(`| dsh 可执行文件 | \`${meta.dshPath}\` |`);
  lines.push(`| profile | \`${meta.profile}\` |`);
  lines.push(`| overlays（--patch） | ${meta.patches.length > 0 ? meta.patches.map((p) => `\`${p}\``).join('、') : '（无）'} |`);
  lines.push(`| permission-mode / approval-policy | ${meta.permissionMode ?? '（未传）'} / ${meta.approvalPolicy} |`);
  lines.push(`| N（每组每题重复数） | ${meta.repeats} |`);
  lines.push(`| 任务 | ${tasks.join(', ')} |`);
  lines.push(`| 组 | ${groups.join(', ')} |`);
  lines.push(`| 运行顺序 | ${meta.order} |`);
  lines.push(`| 靶场 | \`${meta.baseUrl}\`（runner 自启 targets/server.mjs，每次 run 前 POST /api/ab/reset） |`);
  lines.push(`| 数据根 / 会话根 | \`${meta.dataRoot}\` / \`${meta.sessionsDir}\` |`);
  const hashText = Object.entries(meta.promptHashes).map(([task, sha]) => `${task}=\`${String(sha).slice(0, 12)}\``).join('、');
  lines.push(`| 提示词 | 三组逐字相同（中文，模板见 bench/evocu-bench/ab/prompts.ts；sha256 前缀：${hashText || '-'}） |`);
  lines.push('');

  lines.push('## 逐题表');
  lines.push('');
  lines.push(...taskGroupTable(taskAggs));
  lines.push('');
  lines.push('> 判分以靶场终态为准：T1/T4/T7 读 `GET /api/ab/state`（保序事件数组末条）；T3/T5 读 runner 自启的 WinForms 靶场 `-OutFile` 输出（T5 期望值来自 `targets/data.mjs generateLedgerRows(15)` 的 15 条）。');
  lines.push('');

  lines.push('## 分组合计');
  lines.push('');
  lines.push(...taskGroupTable([...byGroup, overall]));
  lines.push('');

  lines.push('## 门槛判定（adaptive vs follow-host）');
  lines.push('');
  lines.push(`- 判据：adaptive 端到端中位耗时降幅 ≥ ${WALL_TIME_REDUCTION_GATE_PCT}% 且成功率跌幅 ≤ ${SUCCESS_DROP_GATE_PP} 个百分点（两者同时满足才达标）。`);
  lines.push(`- follow-host：${followHost.runs} 次，成功率 ${fmtPct(followHost.successRate)}，端到端中位耗时 ${fmtMs(followHost.medianWallMsAll)} ms。`);
  lines.push(`- adaptive：${adaptive.runs} 次，成功率 ${fmtPct(adaptive.successRate)}，端到端中位耗时 ${fmtMs(adaptive.medianWallMsAll)} ms。`);
  lines.push(`- 判定详情：${gate.detail}。`);
  lines.push(`- 降幅：${gate.wallTimeReductionPct === null ? '数据不足' : `${gate.wallTimeReductionPct.toFixed(1)}%`}（${gate.wallTimeOk ? '满足' : '不满足'}）；成功率跌幅：${gate.successDropPp === null ? '数据不足' : `${gate.successDropPp.toFixed(1)} 个百分点`}（${gate.successOk ? '满足' : '不满足'}）。`);
  lines.push('');

  lines.push('## fast 组数据');
  lines.push('');
  lines.push('> `fast` 组仅提供数据参考，不参与门槛判定；其快档为映射后的 `off`（见「模型声明档位」）。');
  lines.push('');
  lines.push('| 组 | 次数 | 成功 | 成功率 | 端到端中位耗时 (ms) | 成功中位耗时 (ms) | 平均 reasoningTokens | 平均重试次数 | Cache 命中率 | 未命中 input 总量 | 相对 follow-host 中位耗时降幅 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  const refGroups = [followHost, adaptive, fast];
  for (const agg of refGroups) {
    const reduction = agg.medianWallMsAll !== null && followHost.medianWallMsAll !== null && followHost.medianWallMsAll > 0
      ? `${(((followHost.medianWallMsAll - agg.medianWallMsAll) / followHost.medianWallMsAll) * 100).toFixed(1)}%`
      : '-';
    lines.push(`| ${agg.group} | ${agg.runs} | ${agg.successes} | ${fmtPct(agg.successRate)} | ${fmtMs(agg.medianWallMsAll)} | ${fmtMs(agg.medianWallMsSuccess)} | ${fmtNum(agg.avgReasoningTokens)} | ${fmtNum(agg.avgRetries, 2)} | ${fmtHit(agg.cacheHitRate)} | ${fmtInt(agg.missInputTokens)} | ${reduction} |`);
  }
  lines.push('');
  if (fast.runs > 0) {
    const fastByTask = tasks.map((task) => aggregateRuns(runs, 'fast', task));
    lines.push(...taskGroupTable(fastByTask));
    lines.push('');
  }

  lines.push('## 每步 effort 序列摘要');
  lines.push('');
  lines.push('> `steps[i].effort` 来自会话日志 `request/header` 的 `data.header.config.reasoningEffort`（缺省记 `default`）；`lane`/`reason` 来自 `audit-live.tsv` 本 run 新增行（第 10–12 列），按索引对齐。');
  lines.push('');
  for (const task of tasks) {
    for (const group of groups) {
      const taskRuns = runs.filter((run) => run.task === task && run.group === group).sort((a, b) => a.repeat - b.repeat);
      if (taskRuns.length === 0) continue;
      lines.push(`### ${TASK_LABELS[task]} / ${group}`);
      for (const run of taskRuns) lines.push(runLine(run));
      lines.push('');
    }
  }

  lines.push('## 指标口径');
  lines.push('');
  lines.push('- 成功率：判分通过的 run 数 / 总 run 数；判分只看靶场终态（见「逐题表」注释），不采用模型自述。');
  lines.push('- 端到端中位耗时：每次 run 从 spawn `dsh` 到进程退出的墙钟毫秒数；表内给出全部 run 的中位数与仅成功 run 的中位数（偶数个取中间两值平均；无样本记 `-`）。');
  lines.push('- 平均 reasoningTokens：每次 run 的 `--json` `status/step_end` 事件 `usage.reasoningTokens` 之和的平均值；没有任何事件带该字段时记 `-`。');
  lines.push('- 平均重试次数：每次 run 的 `audit-live.tsv` 新增行中 `ok=0` 的行数（一次失败的工具/桌面动作计一次重试）的平均值。');
  lines.push('- Cache 命中率：`cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`（按 (题, 组) 先汇总 token 再相除；分母为 0 记 `null（分母 0）`）。');
  lines.push('- 未命中 input 总量：`Σ inputTokens`（未命中缓存的输入 token）。');
  lines.push('- 达标门槛：follow-host 与 adaptive 两组汇总后的端到端中位耗时降幅 ≥ 20% 且成功率跌幅 ≤ 2 个百分点（边界值算达标）。');
  lines.push('');

  lines.push('## 结论与限制');
  lines.push('');
  if (haveGateData) {
    lines.push(`- 结论（由数据自动判定）：adaptive vs follow-host → ${gate.ok ? '**达标**' : '**未达标**'}。`);
    lines.push(`  - ${gate.detail}。`);
    if (fast.runs > 0) {
      const fastReduction = fast.medianWallMsAll !== null && followHost.medianWallMsAll !== null && followHost.medianWallMsAll > 0
        ? `${(((followHost.medianWallMsAll - fast.medianWallMsAll) / followHost.medianWallMsAll) * 100).toFixed(1)}%`
        : '数据不足';
      lines.push(`  - fast 组（仅供参考）：${fast.runs} 次，成功率 ${fmtPct(fast.successRate)}（相对 follow-host 变化 ${fast.successRate !== null && followHost.successRate !== null ? `${((fast.successRate - followHost.successRate) * 100).toFixed(1)} 个百分点` : '-'}），端到端中位耗时 ${fmtMs(fast.medianWallMsAll)} ms（相对 follow-host 降幅 ${fastReduction}），Cache 命中率 ${fmtHit(fast.cacheHitRate)}，未命中 input ${fmtInt(fast.missInputTokens)}。`);
    } else {
      lines.push('- fast 组：本次未采集数据。');
    }
  } else {
    lines.push('- 结论：数据不足（缺少 follow-host 或 adaptive 组的运行数据），本轮无法判定门槛；请补跑后再用 `--from-results <json> --md-only` 重新生成本报告。');
  }
  lines.push('- 限制：');
  lines.push(`  1. 重复次数有限：每题每组 N=${meta.repeats}（共 ${runs.length} 次运行），中位数只描述样本，不做统计显著性推断。`);
  lines.push('  2. 端到端耗时包含 `dsh` 启动、模型推理/工具往返与任务本身；不含靶场启动与 WinForms 窗口预热（runner 在 spawn `dsh` 前已启动它们）。');
  lines.push('  3. 会话日志（`<sessionId>/session.v4.jsonl.zstd`）或 `audit-live.tsv` 缺失/解帧失败不判失败，只记入对应 run 的 `sessionDetail` / 审计说明；此时 effort 序列或 lane/reason 为空。');
  lines.push(`  4. \`audit-live.tsv\` 只保留最近 40 行（\`src/audit.ts\` LIVE_ROWS=40），单 run 新增动作超过 40 行时重试次数只能得到下界（该 run 的审计说明会标注）。`);
  lines.push('  5. `audit-live.tsv` 的列名与 `thinking-effort-state.json` 对应：第 10 列 = lane（effortMode，如 fast/elevated/follow-host）、第 11 列 = 实际下发的 effort、第 12 列 = 决策 reason；`follow-host` 组插件不写这三列，故 lane/reason 为空。');
  lines.push('  6. `steps[i]` 的 effort 与 lane/reason 分别来自会话 `request/header` 与审计新增行，按索引对齐而非严格时序对齐；两者数量不同时缺的一侧为 `null`。');
  lines.push('  7. 单次运行判分只读靶场终态：T1 取 `GET /api/ab/state` 的 `exam` 末条、T4 取 `card` 末条、T7 取 `ticket` 末条并另查程序库备份文件（`procedures/工单协作/创建研发工单.v<n>.json`）；若模型在靶场之外伪造“成功”描述，不影响判分。');
  lines.push('  8. 模型声明档位按 VM 上 DeepSeek 官方适配器（DeepSeek-V4.1-Flash）记录；若实际模型/声明变化，请以 `results.json` 的 `meta.model` / `meta.declaredEfforts` 为准重新解读。');
  lines.push('');
  return lines.join('\n');
}

/** One-line gate summary for stdout. */
export function gateSummary(results: AbResults): string {
  const followHost = aggregateRuns(results.runs, 'follow-host', 'ALL');
  const adaptive = aggregateRuns(results.runs, 'adaptive', 'ALL');
  const gate = evaluateGate(adaptive, followHost);
  return gate.detail;
}
