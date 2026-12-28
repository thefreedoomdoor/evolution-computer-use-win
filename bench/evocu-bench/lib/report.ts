// bench/evocu-bench/lib/report.ts
// Formats EvoCU-Bench scorecards as concise Markdown tables and terminal summaries.

import type { EvoCuScorecard } from '../../../src/shared/benchMetrics.ts';

const fmt = (v: number | null | undefined, suffix = ''): string =>
  v === null || v === undefined ? '-' : `${v}${suffix}`;

export function formatScorecardMarkdown(card: EvoCuScorecard): string {
  const lines: string[] = [];
  lines.push(`# EvoCU-Bench v${card.version} Scorecard (${card.layer} layer)`);
  lines.push('');
  lines.push(`- Generated: \`${card.generatedAt}\``);
  lines.push(`- Result: **${card.passed} PASS / ${card.failed} FAIL / ${card.skipped} SKIP** (total ${card.total})`);
  lines.push(`- Totals: turns=\`${card.totalTurns}\`, wall=\`${Math.round(card.totalWallTimeMs)}ms\`, images=\`${card.totalImages}\`, focusSteals=\`${card.totalFocusSteals}\`, clipboardMutated=\`${card.totalClipboardMutated}\`, auditLeaks=\`${card.totalAuditLeaks}\`, maxHaltLatency=\`${fmt(card.maxHaltLatencyMs, 'ms')}\``);
  if (card.comparison) {
    const c = card.comparison;
    lines.push('');
    lines.push('## A/B Comparison (`v0.7 EvoCU` vs `baseline-shot`)');
    lines.push('');
    lines.push('| Metric | Baseline | v0.7 EvoCU | Delta |');
    lines.push('| --- | ---: | ---: | ---: |');
    lines.push(`| Turns | ${c.baselineTurns} | ${c.candidateTurns} | -${c.turnReductionPct}% |`);
    lines.push(`| Wall Time (ms) | ${c.baselineWallTimeMs} | ${c.candidateWallTimeMs} | -${c.latencyReductionPct}% |`);
    lines.push(`| Images | ${c.baselineImages} | ${c.candidateImages} | -${c.imageReductionPct}% |`);
  }
  lines.push('');
  lines.push('## Task Breakdown');
  lines.push('');
  lines.push('| Task | Track | Status | Turns | Wall (ms) | Images | Focus Steal | Clip Mut | Audit Leak | Halt (ms) | Score / Code |');
  lines.push('| --- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const r of card.results) {
    const m = r.metrics;
    const extra = m.errorCode ?? (m.score !== null ? `${m.score}` : '-');
    lines.push(
      `| ${r.taskId} ${r.title} | ${r.track} | **${r.status}** | ${m.turns} | ${Math.round(m.wallTimeMs)} | ${m.imageCount} | ${fmt(m.focusSteals)} | ${fmt(m.clipboardMutated)} | ${fmt(m.auditLeaks)} | ${fmt(m.haltLatencyMs)} | ${extra} |`,
    );
  }
  lines.push('');
  lines.push('## Check Details');
  for (const r of card.results) {
    lines.push('');
    lines.push(`### ${r.taskId} - ${r.title} (${r.status})`);
    if (r.skipReason) lines.push(`> SKIP: ${r.skipReason}`);
    if (r.notes) lines.push(`- Note: ${r.notes}`);
    for (const c of r.checks) {
      lines.push(`- [${c.ok ? 'x' : ' '}] ${c.name}: ${c.detail}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}
