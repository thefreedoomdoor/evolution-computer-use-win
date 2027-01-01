// bench/evocu-bench/ab/config.ts
// Three A/B groups (follow-host / adaptive / fast), the per-group thinking-effort.json and child env.

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readlinkSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseThinkingConfig } from '../../../src/core/thinking-effort.ts';
import { GROUP_IDS, type AbGroupConfigView, type GroupId } from './types.ts';

/** Model declared by the VM's DeepSeek official adapter (plan §2.1): off / low / high / max, default high. */
export const AB_MODEL = {
  name: 'DeepSeek-V4.1-Flash',
  declaredEfforts: ['off', 'low', 'high', 'max'],
  defaultEffort: 'high',
  undeclaredEfforts: ['minimal', 'medium', 'xhigh'],
} as const;

export const ALL_TRIGGERS_ON = {
  l3_foreground: true,
  procedure_repair: true,
  last_step_failed: true,
  stagnant_screen: true,
  outward_action: true,
  tainted_session: true,
  handoff_resume: true,
  pixel_guess: true,
} as const;

/** thinking-effort.json body written to <dataRoot>/<group>/thinking-effort.json before each group's first run. */
export const THINKING_EFFORT_FILE_CONFIG = {
  allowedEfforts: [] as string[],
  allowUnsupportedEfforts: false,
  autoSwitch: true,
  fastEffort: null as string | null,
  elevatedEffort: null as string | null,
  downshiftAfterSteadySteps: 2,
  upshiftCooldownSteps: 3,
  maxOtherLaneDeltaTokens: 60000,
  triggers: { ...ALL_TRIGGERS_ON },
  allowSubagentOverride: true,
};

export interface GroupSpec {
  id: GroupId;
  label: string;
  description: string;
  /** Env vars that distinguish the three groups (allowedEfforts override; all other config is in the file). */
  env: Record<string, string>;
}

export const GROUPS: Record<GroupId, GroupSpec> = {
  'follow-host': {
    id: 'follow-host',
    label: '跟随宿主（基线，不换档）',
    description: 'EVOCU_THINKING_MODE=follow-host ⇒ allowedEfforts=[]，插件不订阅、不换档、不写状态文件（审计 9–12 列的后 3 列为空）。',
    env: { EVOCU_THINKING_MODE: 'follow-host' },
  },
  adaptive: {
    id: 'adaptive',
    label: '推荐双车道（low + high）',
    description: 'EVOCU_THINKING_ALLOWED=low,high ⇒ 快档=low、高档=high（对应面板预设「推荐双车道」）。',
    env: { EVOCU_THINKING_ALLOWED: 'low,high' },
  },
  fast: {
    id: 'fast',
    label: '极速双档映射（minimal + high → off + high）',
    description: '原预设「极速双档」为 minimal+high；DeepSeek-V4.1-Flash 未声明 minimal，allowUnsupportedEfforts=false 时会被过滤成单档，故 fast 组用 EVOCU_THINKING_ALLOWED=off,high（快档=off、高档=high）。',
    env: { EVOCU_THINKING_ALLOWED: 'off,high' },
  },
};

export function groupOf(value: string): GroupId | null {
  const key = value.trim().toLowerCase();
  return (GROUP_IDS as string[]).includes(key) ? (key as GroupId) : null;
}

/** Contents of thinking-effort.json (always { thinkingEffort: config }, the shape plugin settings read/write). */
export function thinkingEffortFileContent(): { thinkingEffort: typeof THINKING_EFFORT_FILE_CONFIG } {
  return { thinkingEffort: JSON.parse(JSON.stringify(THINKING_EFFORT_FILE_CONFIG)) as typeof THINKING_EFFORT_FILE_CONFIG };
}

/** Writes <dataDir>/thinking-effort.json for a group. Returns the file path. */
export function writeGroupConfig(dataDir: string, group: GroupId): string {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, 'thinking-effort.json');
  writeFileSync(file, JSON.stringify(thinkingEffortFileContent(), null, 2) + '\n', 'utf8');
  return file;
}

/** Per-group home dir: the DSH/MCP child resolves ~/.evolution-computer-use from USERPROFILE (the MCP CLI ignores EVOCU_DATA_DIR). */
export function groupHomeDir(dataRoot: string, group: GroupId): string {
  return join(dataRoot, group);
}

/** Where the MCP child and the thinking-effort host keep state inside a group home: <home>/.evolution-computer-use. */
export function groupDataDirOf(groupHome: string): string {
  return join(groupHome, '.evolution-computer-use');
}

/**
 * Prepares <groupHome>/.dsh as a junction (Windows) / symlink to the real DSH home so profiles, credentials and
 * sessions keep resolving while USERPROFILE points at the isolated group home.
 */
export function prepareGroupHome(groupHome: string, realDshHome: string): { link: string; target: string; created: boolean } {
  mkdirSync(groupHome, { recursive: true });
  const link = join(groupHome, '.dsh');
  let linkExists = false;
  try { linkExists = existsSync(link) || lstatSync(link).isSymbolicLink(); } catch { linkExists = false; }
  if (linkExists) {
    let target = '';
    try { target = readlinkSync(link); } catch { target = ''; }
    if (target && (target === realDshHome || target.replace(/^\\\\\?\\/, '') === realDshHome)) return { link, target, created: false };
    if (!(() => { try { return lstatSync(link).isSymbolicLink(); } catch { return false; } })()) {
      throw new Error(`${link} 已存在且不是链接，无法为 A/B 建立 .dsh 链接`);
    }
    try { rmdirSync(link); } catch { /* 交给下面的创建失败报错 */ }
  }
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const res = spawnSync(comspec, ['/d', '/c', 'mklink', '/J', link, realDshHome], { windowsHide: true, encoding: 'utf8' });
    if (res.status !== 0 || !existsSync(link)) {
      throw new Error(`建立 .dsh junction 失败：${String((res.stderr || res.stdout || '')).trim() || `exit ${String(res.status)}`}`);
    }
  } else {
    symlinkSync(realDshHome, link, 'dir');
  }
  return { link, target: realDshHome, created: true };
}

/** Group env additions merged onto the runner's process.env for the dsh child. */
export function groupChildEnv(group: GroupId, groupHome: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.EVOCU_THINKING_MODE;
  delete env.EVOCU_THINKING_ALLOWED;
  delete env.EVOCU_THINKING_DEBUG;
  // MCP 子进程用 homedir()/.evolution-computer-use（不认 EVOCU_DATA_DIR），所以把 HOME/USERPROFILE 指到隔离组目录。
  env.USERPROFILE = groupHome;
  env.HOME = groupHome;
  env.EVOCU_DATA_DIR = groupDataDirOf(groupHome);
  env.EVOCU_THINKING_DEBUG = '1';
  for (const [key, value] of Object.entries(GROUPS[group].env)) env[key] = value;
  return env;
}

/** Resolved config for a group, computed with the real v0.9 engine (file config + group env override). */
export function groupConfigView(group: GroupId): AbGroupConfigView {
  const spec = GROUPS[group];
  const parsed = parseThinkingConfig(thinkingEffortFileContent(), spec.env);
  return {
    id: group,
    label: spec.label,
    description: spec.description,
    env: { ...spec.env },
    allowedEfforts: [...parsed.allowedEfforts],
    fastEffort: parsed.fastEffort,
    elevatedEffort: parsed.elevatedEffort,
  };
}

export function groupViews(): Record<GroupId, AbGroupConfigView> {
  const out = {} as Record<GroupId, AbGroupConfigView>;
  for (const group of GROUP_IDS) out[group] = groupConfigView(group);
  return out;
}
