// src/doctor.ts
// One-command redacted diagnostic report (`evolution-computer-use-win doctor`).
// Summarizes Node runtime, bundled Chromium status, desktop mode, browser bridge connection,
// unattended routines health / open repair tickets, and faults — never emits secrets or tokens.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeStatus, type RuntimeStatus } from './browser/runtime.ts';
import { BRIDGE_STATE_FILE, readBridgePortFile, type BridgeStateFile } from './browser/bridgeBroker.ts';
import { readBrowserBridgePref } from './browser/bridgeHost.ts';
import { readRepairTickets, readRoutinesConfig } from './routines/store.ts';
import { readSavedDesktopMode } from './desktop/modeFile.ts';

export type DoctorCheckStatus = 'ok' | 'warn' | 'error';

export interface DoctorCheck {
  id: string;
  name: string;
  status: DoctorCheckStatus;
  detail: string;
  hint?: string;
}

export interface DoctorReport {
  schemaVersion: 1;
  version: string;
  generatedAt: string;
  ok: boolean;
  platform: string;
  arch: string;
  nodeVersion: string;
  dataDir: string;
  checks: DoctorCheck[];
  summary: {
    ok: number;
    warn: number;
    error: number;
  };
}

export interface DoctorOptions {
  dataDir: string;
  version?: string;
  faults?: string[];
  runtimeStatusImpl?: () => RuntimeStatus;
  nodeVersion?: string;
  platform?: string;
  arch?: string;
  now?: () => Date;
}

const SECRET_PATTERNS = [
  /pairingToken["']?\s*[:=]\s*["']?[^\s"',}]+["']?/gi,
  /(?:api[_-]?key|token|secret|password|cookie)["']?\s*[:=]\s*["']?[^\s"',}]+["']?/gi,
];

export function redactText(input: string): string {
  let out = String(input ?? '');
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, match => {
      const sep = match.includes(':') ? ':' : '=';
      return `${match.slice(0, match.indexOf(sep) + 1)}[redacted]`;
    });
  }
  return out;
}

function parseNodeMajor(version: string): number {
  const m = /^v?(\d+)/.exec(version.trim());
  return m ? Number(m[1]) : 0;
}

function readJsonSafe(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

export function runDoctor(options: DoctorOptions): DoctorReport {
  const now = options.now ?? (() => new Date());
  const nodeVersion = options.nodeVersion ?? process.version;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const version = options.version ?? '1.0.0';
  const checks: DoctorCheck[] = [];

  // 1. Node runtime
  const major = parseNodeMajor(nodeVersion);
  checks.push({
    id: 'node',
    name: 'Node 运行时',
    status: major >= 22 ? 'ok' : 'error',
    detail: `Node ${nodeVersion}（${platform}/${arch}）`,
    ...(major < 22 ? { hint: '需要 Node >= 22.16.0' } : {}),
  });

  // 2. Bundled Chromium runtime
  let rt: RuntimeStatus;
  try {
    rt = (options.runtimeStatusImpl ?? runtimeStatus)();
  } catch (err) {
    rt = { state: 'missing', source: 'bundled', binary: null, version: null, code: 'BROWSER_RUNTIME_MISSING', detail: err instanceof Error ? err.message : String(err) };
  }
  checks.push({
    id: 'chromium',
    name: '内置隔离 Chromium',
    status: rt.state === 'ready' ? 'ok' : 'warn',
    detail: rt.state === 'ready'
      ? `已就绪（${rt.version ?? 'unknown'}）`
      : redactText(rt.detail ?? '未安装内置 Chromium'),
    ...(rt.state !== 'ready' && rt.hint ? { hint: redactText(rt.hint) } : {}),
  });

  // 3. Desktop mode & emergency stop marker
  const stopFile = join(options.dataDir, 'desktop-stopped');
  const stopped = existsSync(stopFile);
  let savedMode = 'unknown';
  try { savedMode = String(readSavedDesktopMode(options.dataDir) ?? 'background'); } catch { savedMode = 'background'; }
  checks.push({
    id: 'desktop-mode',
    name: '桌面控制模式',
    status: stopped ? 'warn' : 'ok',
    detail: `已保存模式：${savedMode}${stopped ? ' · 检测到 desktop-stopped 停机标记' : ''}`,
    ...(stopped ? { hint: '如需恢复桌面控制，请运行 evolution-computer-use-win resume' } : {}),
  });

  // 4. Browser Bridge (strictly redacted — never emit pairingToken!)
  const bridgePref = readBrowserBridgePref(options.dataDir);
  const portInfo = readBridgePortFile(options.dataDir);
  const bridgeState = readJsonSafe(join(options.dataDir, BRIDGE_STATE_FILE)) as Partial<BridgeStateFile> | null;
  if (!bridgePref.enabled) {
    checks.push({
      id: 'browser-bridge',
      name: '日常浏览器桥接（MV3 扩展）',
      status: 'ok',
      detail: '默认关闭（零侵入）',
    });
  } else {
    const running = Boolean(portInfo?.port);
    const connected = Boolean(bridgeState?.connected);
    const halted = Boolean(bridgePref.halted || bridgeState?.halted);
    const authCount = Array.isArray(bridgeState?.tabs)
      ? bridgeState.tabs.filter(t => t && (t.access === 'readonly' || t.access === 'readwrite') && !t.locked).length
      : 0;
    checks.push({
      id: 'browser-bridge',
      name: '日常浏览器桥接（MV3 扩展）',
      status: halted ? 'warn' : running ? 'ok' : 'warn',
      detail: halted
        ? '已急停（全部授权已收回）'
        : running
          ? `监听 127.0.0.1:${portInfo!.port} · 扩展${connected ? '已连接' : '未连接'} · 已授权标签 ${authCount} 个`
          : '已启用配置，等待 MCP 进程启动 Broker',
      ...(halted ? { hint: '可在 DSH 设置页「日常浏览器桥接」点击「解除急停」' } : {}),
    });
  }

  // 5. Routines & repair tickets
  const routines = readRoutinesConfig(options.dataDir);
  const tickets = readRepairTickets(options.dataDir);
  const openTickets = tickets.filter(t => t.status === 'open');
  checks.push({
    id: 'routines',
    name: '例行任务与待修复工单',
    status: openTickets.length > 0 ? 'warn' : 'ok',
    detail: `调度${routines.enabled ? '已开启' : '未开启'} · 任务 ${routines.jobs.length} 个（启用 ${routines.jobs.filter(j => j.enabled).length}）· 待修复工单 ${openTickets.length} 个`,
    ...(openTickets.length > 0 ? { hint: '请在 DSH 设置页「例行任务」查看现场包并交由 Agent 修复' } : {}),
  });

  // 6. Active faults
  const faults = (options.faults ?? []).map(redactText).filter(Boolean);
  checks.push({
    id: 'faults',
    name: '近期故障',
    status: faults.length > 0 ? 'warn' : 'ok',
    detail: faults.length > 0 ? faults.slice(0, 5).join('；') : '无活动故障',
  });

  const summary = {
    ok: checks.filter(c => c.status === 'ok').length,
    warn: checks.filter(c => c.status === 'warn').length,
    error: checks.filter(c => c.status === 'error').length,
  };

  return {
    schemaVersion: 1,
    version,
    generatedAt: now().toISOString(),
    ok: summary.error === 0,
    platform,
    arch,
    nodeVersion,
    dataDir: options.dataDir,
    checks,
    summary,
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const icon = (s: DoctorCheckStatus) => s === 'ok' ? '✓' : s === 'warn' ? '!' : '✗';
  const lines = [
    `evolution-computer-use-win doctor（v${report.version}）`,
    `时间：${report.generatedAt}`,
    `状态：${report.ok ? '正常' : '发现错误'}（${report.summary.ok} 正常 / ${report.summary.warn} 警告 / ${report.summary.error} 错误）`,
    '',
    ...report.checks.flatMap(check => [
      `[${icon(check.status)}] ${check.name}：${check.detail}`,
      ...(check.hint ? [`    建议：${check.hint}`] : []),
    ]),
  ];
  return lines.join('\n') + '\n';
}
