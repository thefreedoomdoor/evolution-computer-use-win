// bench/dsh-agent/render.mjs
// Reads the two DSH agent rounds (result.before.json / result.after.json) and writes a before/after comparison
// chart to compare.svg. No dependencies: plain SVG so it opens in any browser. Nulls render as "待填".
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function load(name, fallback) {
  try { return { ...fallback, ...JSON.parse(readFileSync(join(here, name), 'utf8')) }; }
  catch { return fallback; }
}
const before = load('result.before.json', { label: '改前', commit: '6200a6b' });
const after = load('result.after.json', { label: '改后', commit: 'eb7eadf' });

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const show = (value) => (num(value) === null ? '待填' : String(value));
const esc = (text) => String(text ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const rows = [before, after];
const maxSeconds = Math.max(1, ...rows.map((r) => num(r.seconds) ?? 0));
const BAR_MAX = 460;
const barColor = ['#5b8def', '#4ade80']; // before, after

function badge(completion) {
  if (completion === 'pass') return { text: '✓ 完成', fill: '#12351f', stroke: '#4ade80', color: '#8ef0b0' };
  if (completion === 'fail') return { text: '✗ 未完成', fill: '#3a1418', stroke: '#f87171', color: '#ffb4b4' };
  return { text: '待测', fill: '#2a2f3a', stroke: '#8a93a3', color: '#c7cdd8' };
}

const width = 920;
const top = 108;
const rowH = 150;
const chart = rows.map((r, i) => {
  const y = top + i * rowH;
  const seconds = num(r.seconds);
  const barW = seconds === null ? 0 : Math.max(4, Math.round((seconds / maxSeconds) * BAR_MAX));
  const b = badge(r.completion);
  return `
  <g transform="translate(0,${y})">
    <text x="40" y="24" fill="#eef2f8" font-size="18" font-weight="700">${esc(r.label)}</text>
    <text x="40" y="46" fill="#9aa4b2" font-size="12">commit ${esc(r.commit)}</text>
    <rect x="300" y="10" width="${b.text.length * 15 + 26}" height="26" rx="13" fill="${b.fill}" stroke="${b.stroke}"/>
    <text x="${300 + (b.text.length * 15 + 26) / 2}" y="28" text-anchor="middle" fill="${b.color}" font-size="13" font-weight="700">${esc(b.text)}</text>

    <text x="40" y="86" fill="#c7cdd8" font-size="12">耗时（秒）</text>
    <rect x="150" y="72" width="${BAR_MAX}" height="18" rx="4" fill="#1b2028"/>
    ${seconds === null
      ? `<rect x="150" y="72" width="${BAR_MAX}" height="18" rx="4" fill="none" stroke="#3a4048" stroke-dasharray="4 4"/><text x="160" y="86" fill="#8a93a3" font-size="12">待填</text>`
      : `<rect x="150" y="72" width="${barW}" height="18" rx="4" fill="${barColor[i]}"/><text x="${150 + barW + 8}" y="86" fill="#eef2f8" font-size="13" font-weight="700">${seconds}s</text>`}

    <text x="150" y="120" fill="#9aa4b2" font-size="12">步数 <tspan fill="#eef2f8" font-weight="700">${show(r.steps)}</tspan>　·　附图步数 <tspan fill="#eef2f8" font-weight="700">${show(r.screenshots)}</tspan>　·　错误/重试 <tspan fill="#eef2f8" font-weight="700">${show(r.errors)}</tspan></text>
    ${r.notes ? `<text x="150" y="140" fill="#8a93a3" font-size="11">${esc(r.notes)}</text>` : ''}
  </g>`;
}).join('');

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="440" viewBox="0 0 ${width} 440" font-family="Segoe UI, sans-serif">
  <rect width="${width}" height="440" fill="#0f131a"/>
  <text x="40" y="44" fill="#eef2f8" font-size="22" font-weight="700">DSH agent 前后对比（同一固定任务）</text>
  <text x="40" y="70" fill="#9aa4b2" font-size="12">任务：ECU Demo 输入两行文字 + 勾选 + 选项目三 + 点击+1；判据：读回一致且 点击=1。越短越好；附图步数越少越省 token。</text>
  <line x1="40" y1="86" x2="${width - 40}" y2="86" stroke="#2a3038"/>
  ${chart}
  <text x="40" y="424" fill="#6b7482" font-size="11">由 bench/dsh-agent/render.mjs 生成 · 数据来自 result.before.json / result.after.json</text>
</svg>
`;

writeFileSync(join(here, 'compare.svg'), svg, 'utf8');

const line = (r) => `${r.label.padEnd(12)} 完成=${r.completion ?? '待测'} 耗时=${show(r.seconds)}s 步数=${show(r.steps)} 附图=${show(r.screenshots)} 错误=${show(r.errors)}`;
console.log(line(before));
console.log(line(after));
console.log('written: ' + join(here, 'compare.svg'));
