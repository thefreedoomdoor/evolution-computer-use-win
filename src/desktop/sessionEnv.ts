/**
 * 子会话环境：只读探测、诊断与一键修复。
 *
 * 对应 docs/design/session-container-architecture.md §3.1（吸收 ok-manager 的
 * ChildSessionEnvironmentService.cs）与 docs/design/session-container-delegation-plan.md W1-B。
 *
 * - probeSessionEnv(deps?)    只读执行 scripts/child-session-env.ps1 -Action probe 并给出诊断。
 * - diagnoseSessionEnv(raw)   纯函数：把探测原始 JSON 归一化后给出结论，不读系统。
 * - repairSessionEnv(deps?)   必须先显式传 confirm: true，再通过一次 UAC 执行 -Action repair。
 *
 * 所有真实系统访问（跑脚本 / UAC）都从 deps 注入；测试必须全 mock，不碰真实系统。
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { errorText } from '../shared/faults.ts';

/** scripts/child-session-env.ps1 的位置（和 win32.ps1 一样按 import.meta.url 定位，不依赖 cwd）。 */
export const SESSION_ENV_SCRIPT = fileURLToPath(new URL('../../scripts/child-session-env.ps1', import.meta.url));

/** 没带 confirm: true 时的拒绝文案（repairSessionEnv 不做任何事）。 */
export const SESSION_ENV_CONFIRM_REQUIRED_MESSAGE =
  '还没有修复：repairSessionEnv 必须显式传入 confirm: true。请先征得用户同意，再带 confirm: true 调用。';

/** UAC 被用户取消时的中文提示（repairSessionEnv 不做任何修改）。 */
export const SESSION_ENV_UAC_CANCELLED_MESSAGE = '用户取消了管理员权限确认（UAC 已取消），没有做任何修改。';

export type SessionEnvFindingLevel = 'ok' | 'info' | 'warn' | 'block';

export interface SessionEnvFinding {
  /** 稳定的机器可读代码，例如 edition.home / termService.serviceDll。 */
  code: string;
  level: SessionEnvFindingLevel;
  /** 面向用户的中文说明。 */
  message: string;
  /** true 表示这一项可以交给 repairSessionEnv() 自动修复。 */
  repairable?: boolean;
}

export type SessionEnvStatus = 'ready' | 'needs-repair' | 'needs-restart' | 'blocked';

/** 子会话不可用时可降级的桌面模式：后台输入或经用户同意的 L3 前台。 */
export type SessionEnvFallbackMode = 'background' | 'l3';

export type SessionEnvAccountType = 'local' | 'microsoft' | 'domain' | 'entra' | 'unknown';
export type SessionEnvDevicePasswordLessState = 'missing' | 'disabled' | 'enabled' | 'passwordless' | 'other';
export type SessionEnvLogonProviderKind = 'password' | 'hello-ngc' | 'hello-pin' | 'picture' | 'face' | 'biometric' | 'other' | 'missing';
export type SessionEnvCredentialState = 'none' | 'present' | 'stale' | 'unknown';
export type SessionEnvCredentialSubkeyState = 'missing' | 'empty' | 'present' | 'unknown';

export interface SessionEnvDiagnosis {
  status: SessionEnvStatus;
  /** 只有 status === 'ready' 才是 true（warn/info 不阻断就绪）。 */
  ready: boolean;
  findings: SessionEnvFinding[];
  /** 给用户的下一步指引，逐条。 */
  guidance: string[];
  /** 子会话未就绪时可用的降级模式；就绪时为空。 */
  fallbackModes: SessionEnvFallbackMode[];
  /** 一句话结论。 */
  summary: string;
}

/** 归一化后的探测快照：不认识 / 没拿到的字段一律 null，不猜测。 */
export interface SessionEnvSnapshot {
  is64Bit: boolean | null;
  currentBuild: number | null;
  displayName: string | null;
  productName: string | null;
  editionId: string | null;
  productType: number | null;
  isSystemVersionSupported: boolean | null;
  isSupported: boolean | null;
  isHomeEdition: boolean | null;
  allowRemoteConnections: number | null;
  wtsapiAvailable: boolean | null;
  missingWtsapiExports: string[];
  childSessionsEnabled: boolean | null;
  childSessionId: number | null;
  termServiceExists: boolean | null;
  termServiceStatus: string | null;
  termServiceStartType: string | null;
  scheduleStatus: string | null;
  scheduleStartType: string | null;
  sessionEnvStatus: string | null;
  umRdpServiceStatus: string | null;
  lanmanServerStatus: string | null;
  vaultSvcStatus: string | null;
  serviceDll: string | null;
  serviceDllIsNative: boolean | null;
  rdpWrapperDetected: boolean | null;
  fDenyTSConnections: number | null;
  fDenyTSConnectionsPolicy: number | null;
  fDenyTSConnectionsEffective: number | null;
  rdpPort: number | null;
  portListening: boolean | null;
  rdpSecurityLayer: number | null;
  rdpCertCount: number | null;
  rdpCertValid: boolean | null;
  localhostLoopback: boolean | null;
  rdpHardwareGpu: boolean | null;
  avcHardwareEncodePreferred: number | null;
  imageQuality: number | null;
  dwmFrameInterval: number | null;
  sessionFrameRate: number | null;
  devicePasswordLessBuildVersion: number | null;
  devicePasswordLessState: SessionEnvDevicePasswordLessState | null;
  limitBlankPasswordUse: number | null;
  limitBlankPasswordUseEffective: boolean | null;
  blankPasswordAccount: boolean | null;
  blankPasswordBlocked: boolean | null;
  accountType: SessionEnvAccountType | null;
  accountName: string | null;
  lastLoggedOnProvider: string | null;
  lastLogonProviderKind: SessionEnvLogonProviderKind | null;
  helloPinConfigured: boolean | null;
  savedCredentialState: SessionEnvCredentialState | null;
  credentialSubkeyState: SessionEnvCredentialSubkeyState | null;
  activeChildSession: boolean | null;
  rebootPending: boolean | null;
  isAdministrator: boolean | null;
  mstscaxAvailable: boolean | null;
}

export interface SessionEnvScriptResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** 仅 repair 用：UAC 提示被用户取消（脚本没有运行）。 */
  cancelled?: boolean;
}

export interface SessionEnvRepairOptions {
  confirm: true;
  frameRate?: 30 | 60 | 120;
}

export interface SessionEnvDeps {
  /** 修复必须显式传 true（等价于用户已同意）。 */
  confirm?: boolean;
  /** 可选：DWMFRAMEINTERVAL 的帧率（60fps=15，30fps=删除，120fps=8）。 */
  frameRate?: 30 | 60 | 120;
  now?: () => number;
  /** 注入探测执行（默认跑 scripts/child-session-env.ps1 -Action probe）。 */
  runProbe?: () => Promise<SessionEnvScriptResult>;
  /** 注入修复执行（默认通过一次 UAC 跑 -Action repair）。 */
  runRepair?: (options: SessionEnvRepairOptions) => Promise<SessionEnvScriptResult>;
}

export interface SessionEnvReport {
  /** 探测本身是否成功（环境是否就绪看 diagnosis.ready）。 */
  ok: boolean;
  checkedAt: string;
  diagnosis: SessionEnvDiagnosis;
  snapshot: SessionEnvSnapshot | null;
  error?: string;
}

export type SessionEnvRepairStatus = 'repaired' | 'refused' | 'cancelled' | 'failed';

/** 修复脚本写过的值对应的回滚信息（原值 + 恢复命令）。 */
export interface SessionEnvRollback {
  id: string | null;
  key: string | null;
  name: string | null;
  existed: boolean | null;
  previousValue: string | number | boolean | null;
  newValue: string | number | boolean | null;
  restoreCommand: string | null;
}

export interface SessionEnvRepairResult {
  ok: boolean;
  status: SessionEnvRepairStatus;
  message: string;
  /** 修复是否留下需要重启 Windows 才生效的改动。 */
  needsRestart: boolean;
  notes: string[];
  /** 可回滚项；修复脚本没有写可回滚值时为空数组。 */
  rollback: SessionEnvRollback[];
  /** 修复失败后已清理工具自管凭据，需要重新向用户确认。 */
  reaskRequired: boolean;
  checkedAt: string;
}

const REQUIRED_WTSAPI_EXPORTS = [
  'WTSEnableChildSessions',
  'WTSGetChildSessionId',
  'WTSIsChildSessionsEnabled',
  'WTSQueryUserToken',
] as const;

const UAC_DECLINED = /canceled by the user|cancelled by the user|已被用户取消|操作已取消|用户取消/i;

type RawRecord = Record<string, unknown>;

function isRecord(value: unknown): value is RawRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** 把任意嵌套 JSON 的标量铺平成 normalizedKey -> value（浅层优先，先到的赢）。 */
function flattenScalars(root: unknown, out: Map<string, unknown> = new Map(), depth = 0): Map<string, unknown> {
  if (depth > 5 || root === null || root === undefined) return out;
  if (Array.isArray(root)) {
    for (const item of root) flattenScalars(item, out, depth + 1);
    return out;
  }
  if (!isRecord(root)) return out;
  for (const [key, value] of Object.entries(root)) {
    const nk = normalizeKey(key);
    if (!out.has(nk)) out.set(nk, value);
    if (isRecord(value) || Array.isArray(value)) flattenScalars(value, out, depth + 1);
  }
  return out;
}

function pick(map: Map<string, unknown>, names: readonly string[]): unknown {
  for (const name of names) {
    const hit = map.get(normalizeKey(name));
    if (hit !== undefined && hit !== null) return hit;
  }
  return undefined;
}

function findRecord(root: unknown, names: readonly string[], depth = 0): RawRecord | null {
  if (depth > 4 || !isRecord(root)) return null;
  const wanted = names.map(normalizeKey);
  for (const [key, value] of Object.entries(root)) {
    if (wanted.includes(normalizeKey(key)) && isRecord(value)) return value;
  }
  for (const value of Object.values(root)) {
    const found = findRecord(value, names, depth + 1);
    if (found) return found;
  }
  return null;
}

function readBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value !== 0 : null;
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    if (text === 'true' || text === '1' || text === 'yes' || text === 'y' || text === 'enabled' || text === 'on') return true;
    if (text === 'false' || text === '0' || text === 'no' || text === 'n' || text === 'disabled' || text === 'off') return false;
  }
  return null;
}

function readNumber(value: unknown): number | null {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
}

function readString(value: unknown): string | null {
  if (typeof value === 'string') {
    const text = value.trim();
    return text.length > 0 ? text : null;
  }
  return null;
}

function readEnum<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  const text = readString(value);
  if (text === null) return null;
  const lower = text.toLowerCase();
  return (allowed as readonly string[]).includes(lower) ? (lower as T) : null;
}

function readScalar(value: unknown): string | number | boolean | null {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  return null;
}

const LOGON_PROVIDER_KINDS: Record<string, SessionEnvLogonProviderKind> = {
  '{60b78e88-ead8-445c-9cfd-0b87f74ea6cd}': 'password',
  '{d6886603-9d2f-4eb2-b667-1971041fa96b}': 'hello-ngc',
  '{cb82ea12-9f71-446d-89e1-8d0924e1256e}': 'hello-pin',
  '{2135f72a-90b5-4ed3-a7f1-8bb705ac276a}': 'picture',
  '{8af662bf-65a0-4d0a-a540-a338a999d36f}': 'face',
  '{bec09223-b018-416d-a0ac-523971b639f5}': 'biometric',
};

function providerKindFromGuid(provider: string | null): SessionEnvLogonProviderKind | null {
  if (provider === null) return null;
  return LOGON_PROVIDER_KINDS[provider.toLowerCase()] ?? 'other';
}

function devicePasswordLessStateOf(value: number | null): SessionEnvDevicePasswordLessState | null {
  if (value === null) return null;
  if (value === 0) return 'disabled';
  if (value === 1) return 'enabled';
  if (value === 2) return 'passwordless';
  return 'other';
}

function readStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter((item) => item.length > 0);
  }
  if (typeof value === 'string') {
    return value.split(/[,;、\s]+/).map((item) => item.trim()).filter((item) => item.length > 0);
  }
  return [];
}

function stripOuterQuotes(value: string): string {
  const text = value.trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
  ) {
    return text.slice(1, -1).trim();
  }
  return text;
}

function normalizeTermServiceDllPath(value: string): string {
  return stripOuterQuotes(value).replace(/\//g, '\\').replace(/\\+/g, '\\').toLowerCase();
}

/** termsrv.dll 必须正好是 %SystemRoot%\\System32\\termsrv.dll（RDP Wrapper 会把它改指到第三方 dll）。 */
export function isNativeTermServiceDll(path: string, systemRoot?: string): boolean {
  if (typeof path !== 'string') return false;
  const raw = stripOuterQuotes(path);
  if (raw.length === 0) return false;
  const explicitRoot = typeof systemRoot === 'string' ? stripOuterQuotes(systemRoot) : '';
  const rootText =
    explicitRoot.length > 0 ? explicitRoot : (process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows');
  const root = normalizeTermServiceDllPath(rootText).replace(/\\+$/, '');
  if (root.length === 0) return false;
  const expanded = raw.replace(/%systemroot%/gi, root).replace(/%windir%/gi, root);
  return normalizeTermServiceDllPath(expanded) === normalizeTermServiceDllPath(root + '\\System32\\termsrv.dll');
}

/** 把探测原始 JSON 归一化成快照；允许 PascalCase / camelCase / snake_case 与嵌套对象。 */
export function normalizeSessionEnvSnapshot(raw: unknown): SessionEnvSnapshot {
  if (!isRecord(raw)) throw new TypeError('sessionEnv 探测结果必须是 JSON 对象。');
  const map = flattenScalars(raw);

  const childRecord = findRecord(raw, ['childSessions']);
  const childFields = childRecord ? flattenScalars(childRecord) : null;
  const termRecord = findRecord(raw, ['termService', 'TermService']);
  const termFields = termRecord ? flattenScalars(termRecord) : null;
  const scheduleRecord = findRecord(raw, ['schedule', 'Schedule']);
  const scheduleFields = scheduleRecord ? flattenScalars(scheduleRecord) : null;
  const sessionEnvRecord = findRecord(raw, ['sessionEnv', 'SessionEnv']);
  const sessionEnvFields = sessionEnvRecord ? flattenScalars(sessionEnvRecord) : null;
  const umRdpServiceRecord = findRecord(raw, ['umRdpService', 'UmRdpService']);
  const umRdpServiceFields = umRdpServiceRecord ? flattenScalars(umRdpServiceRecord) : null;
  const lanmanServerRecord = findRecord(raw, ['lanmanServer', 'LanmanServer']);
  const lanmanServerFields = lanmanServerRecord ? flattenScalars(lanmanServerRecord) : null;
  const vaultSvcRecord = findRecord(raw, ['vaultSvc', 'VaultSvc']);
  const vaultSvcFields = vaultSvcRecord ? flattenScalars(vaultSvcRecord) : null;
  const termDllRecord = findRecord(raw, ['termServiceDll']);
  const termDllFields = termDllRecord ? flattenScalars(termDllRecord) : null;
  const graphicsRecord = findRecord(raw, ['graphics']);
  const graphicsFields = graphicsRecord ? flattenScalars(graphicsRecord) : null;
  const wtsapiRecord = findRecord(raw, ['wtsapi32', 'wtsapi']);
  const wtsapiFields = wtsapiRecord ? flattenScalars(wtsapiRecord) : null;
  const mstscaxRecord = findRecord(raw, ['mstscax']);
  const mstscaxFields = mstscaxRecord ? flattenScalars(mstscaxRecord) : null;
  const rebootRecord = findRecord(raw, ['reboot']);
  const rebootFields = rebootRecord ? flattenScalars(rebootRecord) : null;

  const missingRaw = pick(map, ['missingWtsapiExports', 'missingExports', 'missingChildSessionExports']);
  let missingWtsapiExports = Array.isArray(missingRaw) ? readStringList(missingRaw) : [];
  let wtsapiAvailable = readBool(pick(map, ['wtsapiAvailable', 'hasChildSessionApi', 'childSessionApiAvailable', 'wtsapiOk']));
  const exportsRaw = pick(map, ['wtsapiExports', 'wtsapi32Exports', 'childSessionExports']);
  if (Array.isArray(exportsRaw)) {
    const present = new Set(readStringList(exportsRaw).map((item) => item.toLowerCase()));
    missingWtsapiExports = REQUIRED_WTSAPI_EXPORTS.filter((name) => !present.has(name.toLowerCase()));
    if (wtsapiAvailable === null) wtsapiAvailable = missingWtsapiExports.length === 0;
  } else if (isRecord(exportsRaw)) {
    const present = flattenScalars(exportsRaw);
    missingWtsapiExports = REQUIRED_WTSAPI_EXPORTS.filter((name) => readBool(present.get(normalizeKey(name))) !== true);
    if (wtsapiAvailable === null) wtsapiAvailable = missingWtsapiExports.length === 0;
  } else if (wtsapiFields) {
    missingWtsapiExports = REQUIRED_WTSAPI_EXPORTS.filter((name) => readBool(wtsapiFields.get(normalizeKey(name))) !== true);
    if (wtsapiAvailable === null) wtsapiAvailable = readBool(pick(wtsapiFields, ['allPresent'])) ?? (missingWtsapiExports.length === 0);
  } else if (Array.isArray(missingRaw) && wtsapiAvailable === null) {
    wtsapiAvailable = missingWtsapiExports.length === 0;
  }

  const serviceDll =
    (termDllFields ? readString(pick(termDllFields, ['expanded', 'raw'])) : null) ??
    readString(pick(map, ['serviceDll', 'termServiceDll', 'termServiceServiceDll']));
  let serviceDllIsNative = termDllFields ? readBool(pick(termDllFields, ['isNative'])) : null;
  if (serviceDllIsNative === null) {
    serviceDllIsNative = readBool(pick(map, ['serviceDllIsNative', 'isNativeTermServiceDll', 'termServiceDllIsNative', 'serviceDllNative']));
  }
  if (serviceDll !== null) {
    if (!isNativeTermServiceDll(serviceDll)) {
      serviceDllIsNative = false;
    } else if (serviceDllIsNative === null) {
      serviceDllIsNative = true;
    }
  }
  const rdpWrapperDetected = (termDllFields ? readBool(pick(termDllFields, ['rdpWrapperDetected'])) : null) ?? readBool(pick(map, ['rdpWrapperDetected']));
  if (rdpWrapperDetected === true) serviceDllIsNative = false;

  const childSessionId =
    (childFields ? readNumber(pick(childFields, ['childSessionId'])) : null) ??
    readNumber(pick(map, ['childSessionId', 'activeChildSessionId']));
  let activeChildSession = readBool(pick(map, ['activeChildSession', 'hasActiveChildSession', 'activeChildSessionExists', 'childSessionActive']));
  if (activeChildSession === null && childSessionId !== null) activeChildSession = childSessionId > 0;

  const blankPasswordBlocked = readBool(pick(map, ['blankPasswordBlocked']));
  const blankPasswordRaw = pick(map, ['blankPasswordAccount', 'blankPasswordAccountDetected', 'hasBlankPasswordAccount', 'blankPasswordAccountExists']);
  let blankPasswordAccount = readBool(blankPasswordRaw);
  if (blankPasswordAccount === null && Array.isArray(blankPasswordRaw)) blankPasswordAccount = blankPasswordRaw.length > 0;
  if (blankPasswordAccount === null && blankPasswordBlocked === true) blankPasswordAccount = true;

  const graphicsRdpGpu = graphicsFields ? readBool(pick(graphicsFields, ['enumerateHwBeforeSw'])) : null;
  const graphicsSessionFrameRate = graphicsFields ? readNumber(pick(graphicsFields, ['sessionFrameRate'])) : null;

  const termStatusFromRecord = termFields ? readString(pick(termFields, ['status', 'state', 'statusName'])) : null;
  const termStartFromRecord = termFields ? readString(pick(termFields, ['startType', 'startMode', 'start'])) : null;
  const scheduleStatusFromRecord = scheduleFields ? readString(pick(scheduleFields, ['status', 'state', 'statusName'])) : null;
  const scheduleStartFromRecord = scheduleFields ? readString(pick(scheduleFields, ['startType', 'startMode', 'start'])) : null;
  const sessionEnvStatusFromRecord = sessionEnvFields ? readString(pick(sessionEnvFields, ['status', 'state', 'statusName'])) : null;
  const umRdpServiceStatusFromRecord = umRdpServiceFields ? readString(pick(umRdpServiceFields, ['status', 'state', 'statusName'])) : null;
  const lanmanServerStatusFromRecord = lanmanServerFields ? readString(pick(lanmanServerFields, ['status', 'state', 'statusName'])) : null;
  const vaultSvcStatusFromRecord = vaultSvcFields ? readString(pick(vaultSvcFields, ['status', 'state', 'statusName'])) : null;
  const termExistsFromRecord = termFields ? readBool(pick(termFields, ['exists'])) : null;

  const devicePasswordLessBuildVersion = readNumber(pick(map, ['devicePasswordLessBuildVersion', 'devicePasswordlessBuildVersion', 'passwordlessBuildVersion', 'DevicePasswordLessBuildVersion']));
  let devicePasswordLessState = readEnum(pick(map, ['devicePasswordLessState']), ['missing', 'disabled', 'enabled', 'passwordless', 'other'] as const);
  if (devicePasswordLessState === null) devicePasswordLessState = devicePasswordLessStateOf(devicePasswordLessBuildVersion);
  const lastLoggedOnProvider = readString(pick(map, ['lastLoggedOnProvider']));
  let lastLogonProviderKind = readEnum(pick(map, ['lastLogonProviderKind']), ['password', 'hello-ngc', 'hello-pin', 'picture', 'face', 'biometric', 'other', 'missing'] as const);
  if (lastLogonProviderKind === null) lastLogonProviderKind = providerKindFromGuid(lastLoggedOnProvider);
  let helloPinConfigured = readBool(pick(map, ['helloPinConfigured', 'helloPin', 'pinConfigured']));
  if (helloPinConfigured === null) {
    if (lastLogonProviderKind === 'hello-ngc' || lastLogonProviderKind === 'hello-pin') helloPinConfigured = true;
    else if (lastLogonProviderKind === 'password' || lastLogonProviderKind === 'picture' || lastLogonProviderKind === 'face' || lastLogonProviderKind === 'biometric') helloPinConfigured = false;
  }

  return {
    is64Bit: readBool(pick(map, ['is64Bit', 'is64bit', 'isX64', 'os64Bit', 'osIs64Bit', 'is64BitOperatingSystem'])),
    currentBuild: readNumber(pick(map, ['currentBuild', 'currentBuildNumber', 'buildNumber', 'osBuild', 'build'])),
    displayName: readString(pick(map, ['displayName', 'systemVersionDisplay', 'systemVersionDisplayName'])),
    productName: readString(pick(map, ['productName', 'osProductName'])),
    editionId: readString(pick(map, ['editionId', 'editionID', 'edition'])),
    productType: readNumber(pick(map, ['productType'])),
    isSystemVersionSupported: readBool(pick(map, ['isSystemVersionSupported'])),
    isSupported: readBool(pick(map, ['isSupported'])),
    isHomeEdition: readBool(pick(map, ['isHomeEdition'])),
    allowRemoteConnections: readNumber(pick(map, ['allowRemoteConnections', 'allowRemoteConnection', 'allowRemoteConnectionsPolicy'])),
    wtsapiAvailable,
    missingWtsapiExports,
    childSessionsEnabled:
      (childFields ? readBool(pick(childFields, ['enabled'])) : null) ??
      readBool(pick(map, ['childSessionsEnabled', 'wtsChildSessionsEnabled', 'isChildSessionsEnabled', 'childSessionEnabled'])),
    childSessionId,
    termServiceExists: termExistsFromRecord ?? readBool(pick(map, ['termServiceExists'])),
    termServiceStatus:
      termStatusFromRecord ?? readString(pick(map, ['termServiceStatus', 'TermServiceStatus', 'termServiceState', 'TermServiceState'])),
    termServiceStartType: termStartFromRecord ?? readString(pick(map, ['termServiceStartType', 'TermServiceStartType'])),
    scheduleStatus: scheduleStatusFromRecord ?? readString(pick(map, ['scheduleStatus', 'ScheduleStatus', 'scheduleState', 'ScheduleState'])),
    scheduleStartType: scheduleStartFromRecord ?? readString(pick(map, ['scheduleStartType', 'ScheduleStartType'])),
    sessionEnvStatus: sessionEnvStatusFromRecord ?? readString(pick(map, ['sessionEnvStatus'])),
    umRdpServiceStatus: umRdpServiceStatusFromRecord ?? readString(pick(map, ['umRdpServiceStatus'])),
    lanmanServerStatus: lanmanServerStatusFromRecord ?? readString(pick(map, ['lanmanServerStatus'])),
    vaultSvcStatus: vaultSvcStatusFromRecord ?? readString(pick(map, ['vaultSvcStatus'])),
    serviceDll,
    serviceDllIsNative,
    rdpWrapperDetected,
    fDenyTSConnections: readNumber(pick(map, ['fDenyTSConnections', 'fdenytsconnections', 'denyTSConnections'])),
    fDenyTSConnectionsPolicy: readNumber(pick(map, ['fDenyTSConnectionsPolicy', 'fDenyTSConnectionsGP', 'fDenyTSConnectionsGroupPolicy'])),
    fDenyTSConnectionsEffective: readNumber(pick(map, ['fDenyTSConnectionsEffective'])),
    rdpPort: readNumber(pick(map, ['rdpPort', 'portNumber', 'rdpPortNumber', 'terminalServicesPort'])),
    portListening: readBool(pick(map, ['portListening', 'portListen', 'rdpPortListening', 'tcpPortListening', 'portOpen', 'rdpPortOpen'])),
    rdpSecurityLayer: readNumber(pick(map, ['rdpSecurityLayer', 'securityLayer'])),
    rdpCertCount: readNumber(pick(map, ['rdpCertCount', 'certCount'])),
    rdpCertValid: readBool(pick(map, ['rdpCertValid', 'certValid'])),
    localhostLoopback: readBool(pick(map, ['localhostLoopback', 'localhostDnsLoopback', 'localhostResolvesLoopback', 'loopbackOk', 'localhostResolvesToLoopback', 'dnsLoopback'])),
    rdpHardwareGpu:
      readBool(pick(map, ['rdpHardwareGpu', 'rdpHardwareGpuEnabled', 'enableHardwareGpu', 'enableRdpHardwareGpu', 'hardwareGpu', 'fEnableHardwareGpu', 'bEnumerateHWBeforeSW'])) ??
      graphicsRdpGpu,
    avcHardwareEncodePreferred: readNumber(pick(map, ['avcHardwareEncodePreferred', 'AVCHardwareEncodePreferred', 'avcHardwareEncode'])),
    imageQuality: readNumber(pick(map, ['imageQuality', 'ImageQuality'])),
    dwmFrameInterval: readNumber(pick(map, ['dwmFrameInterval', 'DWMFRAMEINTERVAL', 'dwmFrameIntervalMs'])),
    sessionFrameRate: readNumber(pick(map, ['sessionFrameRate'])) ?? graphicsSessionFrameRate,
    devicePasswordLessBuildVersion,
    devicePasswordLessState,
    limitBlankPasswordUse: readNumber(pick(map, ['limitBlankPasswordUse', 'limitBlankPassword', 'LimitBlankPasswordUse'])),
    limitBlankPasswordUseEffective: readBool(pick(map, ['limitBlankPasswordUseEffective'])),
    blankPasswordAccount,
    blankPasswordBlocked,
    accountType: readEnum(pick(map, ['accountType', 'accountKind']), ['local', 'microsoft', 'domain', 'entra', 'unknown'] as const),
    accountName: readString(pick(map, ['accountName', 'lastLoggedOnUser'])),
    lastLoggedOnProvider,
    lastLogonProviderKind,
    helloPinConfigured,
    savedCredentialState: readEnum(pick(map, ['savedCredentialState', 'managedCredentialState']), ['none', 'present', 'stale', 'unknown'] as const),
    credentialSubkeyState: readEnum(pick(map, ['credentialSubkeyState', 'managedCredentialSubkeyState']), ['missing', 'empty', 'present', 'unknown'] as const),
    activeChildSession,
    rebootPending: (rebootFields ? readBool(pick(rebootFields, ['pending'])) : null) ?? readBool(pick(map, ['rebootPending', 'restartPending', 'needsRestart', 'rebootRequired', 'restartRequired'])),
    isAdministrator: readBool(pick(map, ['isAdministrator'])),
    mstscaxAvailable: (mstscaxFields ? readBool(pick(mstscaxFields, ['available'])) : null) ?? readBool(pick(map, ['mstscaxAvailable'])),
  };
}


/** 纯函数诊断：把探测结果（原始 JSON 或已归一化快照）变成可读结论。 */
export function diagnoseSessionEnv(raw: unknown): SessionEnvDiagnosis {
  const snapshot = normalizeSessionEnvSnapshot(raw);
  const findings: SessionEnvFinding[] = [];
  const add = (code: string, level: SessionEnvFindingLevel, message: string, repairable = false): void => {
    if (repairable) findings.push({ code, level, message, repairable: true });
    else findings.push({ code, level, message });
  };

  const hasCoreEvidence =
    snapshot.is64Bit !== null || snapshot.currentBuild !== null || snapshot.childSessionsEnabled !== null || snapshot.termServiceStatus !== null;
  if (!hasCoreEvidence) add('probe.incomplete', 'block', '环境探测结果不完整，无法判断子会话环境。');

  if (snapshot.is64Bit === true) add('os.x64', 'ok', '64 位 Windows 操作系统。');
  else if (snapshot.is64Bit === false) add('os.x64', 'block', '需要 64 位 Windows 操作系统。');

  if (snapshot.isSystemVersionSupported === false) {
    add('os.version', 'block', 'Windows 系统版本不支持子会话（需要 64 位 Windows 8 / Server 2012 以上）。');
  } else if (snapshot.isSystemVersionSupported === true) {
    add('os.version', 'ok', 'Windows 系统版本支持子会话（' + (snapshot.displayName ?? ('Build ' + snapshot.currentBuild)) + '）。');
  } else if (snapshot.currentBuild !== null) {
    if (snapshot.currentBuild < 9200) {
      add('os.version', 'block', 'Windows 版本过低：子会话需要 Windows 8 / Server 2012（NT 6.2）以上，当前 Build ' + snapshot.currentBuild + '。');
    } else {
      add('os.version', 'ok', 'Windows 版本满足子会话要求（Build ' + snapshot.currentBuild + '）。');
    }
  }

  if (snapshot.missingWtsapiExports.length > 0) {
    add('wtsapi.exports', 'block', 'wtsapi32.dll 缺少子会话 API 导出：' + snapshot.missingWtsapiExports.join('、') + '。');
  } else if (snapshot.wtsapiAvailable === false) {
    add('wtsapi.exports', 'block', 'wtsapi32.dll 缺少子会话 API 导出。');
  } else if (snapshot.wtsapiAvailable === true) {
    add('wtsapi.exports', 'ok', 'wtsapi32.dll 子会话 API 导出齐全。');
  }

  const editionText = ((snapshot.editionId ?? '') + ' ' + (snapshot.productName ?? '')).toLowerCase();
  if (snapshot.isHomeEdition === true || /(^|[^a-z])core([^a-z]|$)/.test(editionText) || editionText.includes('home')) {
    add('edition.home', 'warn', 'Windows 家庭版（Home）：子会话可能不可用（仅诊断提示，不阻断本地回环尝试）。');
  }
  if (snapshot.allowRemoteConnections === 0) {
    add('policy.allowRemoteConnections', 'warn', '远程连接被策略禁用（TerminalServices-RemoteConnectionManager-AllowRemoteConnections=0）。');
  }

  if (snapshot.childSessionsEnabled === true) add('childSessions.enabled', 'ok', 'Windows 子会话功能已启用（WTSEnableChildSessions 为开启）。');
  else if (snapshot.childSessionsEnabled === false) add('childSessions.enabled', 'block', 'Windows 子会话功能尚未启用（WTSEnableChildSessions 为关闭）。', true);

  if (snapshot.termServiceStatus !== null) {
    if (/^running$/i.test(snapshot.termServiceStatus)) add('termService.status', 'ok', 'TermService 服务运行中。');
    else add('termService.status', 'block', 'TermService 服务未运行（' + snapshot.termServiceStatus + '）。', true);
  }
  if (snapshot.scheduleStatus !== null) {
    if (/^running$/i.test(snapshot.scheduleStatus)) add('schedule.status', 'ok', 'Schedule 服务运行中。');
    else add('schedule.status', 'block', 'Schedule 服务未运行（' + snapshot.scheduleStatus + '）。', true);
  }
  if (snapshot.sessionEnvStatus !== null) {
    if (/^running$/i.test(snapshot.sessionEnvStatus)) add('sessionEnv.status', 'ok', 'SessionEnv 服务运行中。');
    else add('sessionEnv.status', 'block', 'SessionEnv（远程桌面配置）服务未运行（' + snapshot.sessionEnvStatus + '），精简版系统禁用该服务会导致子会话 SSL 握手失败（8199）。', true);
  }
  if (snapshot.umRdpServiceStatus !== null) {
    if (/^running$/i.test(snapshot.umRdpServiceStatus)) add('umRdpService.status', 'ok', 'UmRdpService 服务运行中。');
    else add('umRdpService.status', 'block', 'UmRdpService（远程桌面端口重定向）服务未运行（' + snapshot.umRdpServiceStatus + '）。', true);
  }
  if (snapshot.lanmanServerStatus !== null) {
    if (/^running$/i.test(snapshot.lanmanServerStatus)) add('lanmanServer.status', 'ok', 'LanmanServer 服务运行中。');
    else add('lanmanServer.status', 'warn', 'LanmanServer（Server）服务未运行（' + snapshot.lanmanServerStatus + '），部分本地管道或鉴权可能异常。', true);
  }
  if (snapshot.vaultSvcStatus !== null) {
    if (/^running$/i.test(snapshot.vaultSvcStatus)) add('vaultSvc.status', 'ok', 'VaultSvc 服务运行中。');
    else add('vaultSvc.status', 'warn', 'VaultSvc（凭据管理器）服务未运行（' + snapshot.vaultSvcStatus + '），记住子会话凭据可能失败。', true);
  }

  if (snapshot.serviceDllIsNative === false || (snapshot.serviceDll !== null && !isNativeTermServiceDll(snapshot.serviceDll))) {
    add('termService.serviceDll', 'block', 'TermService 的 ServiceDll 被第三方程序接管（疑似 RDP Wrapper）：' + (snapshot.serviceDll ?? '未知路径') + '，应恢复为系统原生的 termsrv.dll。', true);
  } else if (snapshot.serviceDllIsNative === true) {
    add('termService.serviceDll', 'ok', 'TermService 的 ServiceDll 指向系统原生的 termsrv.dll。');
  }

  if (snapshot.fDenyTSConnections === 1) add('fDenyTSConnections', 'block', 'fDenyTSConnections=1：远程桌面连接被禁用。', true);
  if (snapshot.fDenyTSConnectionsPolicy === 1) add('fDenyTSConnections.policy', 'block', '组策略 fDenyTSConnections=1：远程桌面连接被禁用。');

  if (snapshot.rdpPort !== null && snapshot.rdpPort !== 3389) add('rdp.port', 'info', '远程桌面端口为 ' + snapshot.rdpPort + '（非默认 3389）。');
  if (snapshot.portListening === false) add('rdp.port.listening', 'block', 'TCP 端口 ' + (snapshot.rdpPort ?? 3389) + ' 没有在监听。', true);
  if (snapshot.rdpCertCount === 0) {
    const layerText = snapshot.rdpSecurityLayer !== null ? '（SecurityLayer=' + snapshot.rdpSecurityLayer + '）' : '';
    add('rdp.tlsCert', 'warn', '本机 Remote Desktop 证书库为空' + layerText + '，子会话 SSL/TLS 握手可能超时（reason=8199）。请在管理员 PowerShell 生成自签名证书放入 Remote Desktop 存储、授权 NETWORK SERVICE 读取私钥后重启 TermService。');
  } else if (snapshot.rdpCertCount !== null && snapshot.rdpCertCount > 0 && snapshot.rdpCertValid === false) {
    add('rdp.tlsCert', 'warn', '本机 Remote Desktop 证书库中没有有效且含私钥的证书，子会话 SSL/TLS 握手可能失败。');
  }
  if (snapshot.localhostLoopback === false) add('localhost.loopback', 'block', 'localhost 没有解析到本地回环地址。');

  if (snapshot.rdpHardwareGpu === false) add('rdp.hardwareGpu', 'block', '远程桌面硬件 GPU 策略尚未启用（bEnumerateHWBeforeSW）。', true);
  if (snapshot.avcHardwareEncodePreferred === 0) add('avcHardwareEncodePreferred', 'block', '远程桌面硬件视频编码策略尚未启用（AVCHardwareEncodePreferred=0）。', true);
  if (snapshot.imageQuality !== null && snapshot.imageQuality !== 2) add('imageQuality', 'warn', 'ImageQuality=' + snapshot.imageQuality + '，建议设为 2。', true);

  const devicePasswordLessState = snapshot.devicePasswordLessState ?? devicePasswordLessStateOf(snapshot.devicePasswordLessBuildVersion);
  const localPasswordAccount = snapshot.accountType === 'local' && snapshot.helloPinConfigured !== true && snapshot.lastLogonProviderKind !== 'hello-ngc';
  if (devicePasswordLessState === 'passwordless' || snapshot.devicePasswordLessBuildVersion === 2) {
    if (localPasswordAccount) {
      add('passwordless.microsoftAccount', 'info', '检测到系统默认开关 DevicePasswordLessBuildVersion=2；当前为本地账户（非 Windows Hello），通常无需改注册表。若不想开机输密码又要用子会话，可设密码配合微软 Autologon（子会话凭据只需输一次）。');
    } else {
      add('passwordless.microsoftAccount', 'block', '检测到微软无密码（Windows Hello）配置：DevicePasswordLessBuildVersion=2。可在显式确认后把该值改为 0（记录原值 2，可回滚）并重启后用密码登录；或先给账户添加密码并用密码登录一次。本工具不会静默修改这个开关。', true);
    }
  } else if (devicePasswordLessState === 'enabled') {
    add('passwordless.microsoftAccount', 'warn', 'DevicePasswordLessBuildVersion=1：无密码配置处于中间值；若无法用密码登录，请先给账户设置密码。');
  }

  const accountLabels: Record<string, string> = {
    local: '本地账户',
    microsoft: '微软账户（Microsoft Account）',
    domain: '域账户',
    entra: 'Entra ID（Azure AD）账户',
    unknown: '未知账户类型',
  };
  if (snapshot.accountType !== null) {
    add('account.type', 'info', '账户类型：' + (accountLabels[snapshot.accountType] ?? snapshot.accountType) + '。');
  }
  if (snapshot.helloPinConfigured === true) {
    add('login.helloPin', 'info', '最近一次交互登录使用 Windows Hello（PIN/NGC）；子会话仍需要账户密码。');
  } else if (snapshot.lastLogonProviderKind === 'password') {
    add('login.provider', 'info', '最近一次交互登录使用密码提供者（PasswordProvider）。');
  } else if (snapshot.lastLogonProviderKind === 'missing') {
    add('login.provider', 'info', '未读取到 LastLoggedOnProvider。');
  }

  if (snapshot.savedCredentialState === 'stale') {
    add('credential.managed', 'block', '本工具保存的凭据与当前账户不一致（已失效），需要清理后重新输入。', true);
  }
  if (snapshot.credentialSubkeyState === 'empty') {
    add('credential.subkey', 'warn', '发现空的 evolution-cu/child-session/localhost 注册表子键，修复时会清理。', true);
  }
  const blankPasswordBlocked =
    snapshot.blankPasswordBlocked === true ||
    (snapshot.blankPasswordAccount === true && (snapshot.limitBlankPasswordUse === 1 || snapshot.limitBlankPasswordUseEffective === true));
  if (blankPasswordBlocked) {
    add('blankPassword.policy', 'block', '空密码策略阻塞：LimitBlankPasswordUse=1，空密码账户不能用于网络登录。请先给账户设置密码（不会静默修改该安全策略）。');
  } else if (snapshot.limitBlankPasswordUse === 1 || snapshot.limitBlankPasswordUseEffective === true) {
    add('blankPassword.policy', 'warn', 'LimitBlankPasswordUse=1：空密码账户不能用于网络登录。若当前账户使用空密码，请先设置密码。');
  }

  if (snapshot.activeChildSession === true) add('childSession.active', 'ok', '当前已有活动的子会话。');
  if (snapshot.rebootPending === true) {
    const rebootRaw = findRecord(raw, ['reboot']);
    const rebootMap = rebootRaw ? flattenScalars(rebootRaw) : null;
    const rebootReasons: string[] = [];
    if (rebootMap) {
      if (readBool(pick(rebootMap, ['pendingFileRename'])) === true) rebootReasons.push('PendingFileRenameOperations');
      if (readBool(pick(rebootMap, ['cbsRebootPending'])) === true) rebootReasons.push('CBS RebootPending');
      if (readBool(pick(rebootMap, ['windowsUpdateRebootRequired'])) === true) rebootReasons.push('WindowsUpdate RebootRequired');
    }
    const suffix = rebootReasons.length > 0 ? `（来源：${rebootReasons.join('、')}）` : '';
    add('restart.pending', 'info', `有改动需要重启 Windows 后才能生效。${suffix}`);
  }

  const blocking = findings.filter((finding) => finding.level === 'block' && finding.repairable !== true);
  const repairable = findings.filter((finding) => finding.repairable === true);
  const hasRestart = snapshot.rebootPending === true;

  let status: SessionEnvStatus;
  if (blocking.length > 0) status = 'blocked';
  else if (repairable.length > 0) status = 'needs-repair';
  else if (hasRestart) status = 'needs-restart';
  else status = 'ready';

  const guidance: string[] = [];
  if (status === 'blocked') {
    for (const finding of blocking) guidance.push(finding.message);
    guidance.push('子会话当前不可用：可降级为 background 模式（后台输入，不抢焦点），或经用户同意后使用 L3 前台模式。');
  }
  if (repairable.length > 0) guidance.push('调用 repairSessionEnv({ confirm: true }) 可一键修复（会请求一次管理员权限）。');
  if (hasRestart) guidance.push('请重启 Windows 后重新检查。');
  if (status === 'ready') guidance.push('子会话环境就绪，可以继续。');
  const fallbackModes: SessionEnvFallbackMode[] = status === 'ready' ? [] : ['background', 'l3'];

  let summary: string;
  if (status === 'blocked') summary = '子会话环境被阻塞，需要用户先处理。';
  else if (status === 'needs-repair') summary = '子会话环境需要修复。';
  else if (status === 'needs-restart') summary = '子会话环境需要重启 Windows 后生效。';
  else summary = '子会话环境就绪。';

  return { status, ready: status === 'ready', findings, guidance, fallbackModes, summary };
}

function failedDiagnosis(message: string): SessionEnvDiagnosis {
  return {
    status: 'blocked',
    ready: false,
    findings: [{ code: 'probe.failed', level: 'block', message }],
    guidance: [message],
    fallbackModes: ['background', 'l3'],
    summary: '环境探测失败。',
  };
}

function probeFailure(checkedAt: string, message: string): SessionEnvReport {
  return { ok: false, checkedAt, diagnosis: failedDiagnosis(message), snapshot: null, error: message };
}

/** 只读探测：跑脚本（可注入）→ 解析 JSON → 归一化 → 诊断。 */
export async function probeSessionEnv(deps: SessionEnvDeps = {}): Promise<SessionEnvReport> {
  const checkedAt = new Date((deps.now ?? Date.now)()).toISOString();
  let script: SessionEnvScriptResult;
  try {
    script = await (deps.runProbe ?? defaultRunProbe)();
  } catch (error) {
    return probeFailure(checkedAt, '环境探测脚本运行失败：' + errorText(error));
  }
  if (script.exitCode !== 0) {
    const detail = (script.stderr || script.stdout).trim();
    const suffix = detail.length > 0 ? '：' + detail : '。';
    return probeFailure(checkedAt, '环境探测脚本失败（退出码 ' + String(script.exitCode) + '）' + suffix);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(script.stdout);
  } catch {
    return probeFailure(checkedAt, '环境探测脚本的输出不是合法 JSON。');
  }
  if (!isRecord(raw)) {
    return probeFailure(checkedAt, '环境探测脚本的输出不是合法 JSON 对象。');
  }
  if (raw.ok === false) {
    const detail = readString(raw.message);
    return probeFailure(checkedAt, detail !== null ? '环境探测失败：' + detail : '环境探测脚本报告失败。');
  }
  if (raw.ok !== true) {
    return probeFailure(checkedAt, '环境探测脚本没有明确报告成功（缺少 ok: true）。');
  }
  try {
    const snapshot = normalizeSessionEnvSnapshot(raw);
    const diagnosis = diagnoseSessionEnv(raw);
    return { ok: true, checkedAt, diagnosis, snapshot };
  } catch (error) {
    return probeFailure(checkedAt, '环境探测结果无法解析：' + errorText(error));
  }
}

function readRepairNotes(map: Map<string, unknown>): string[] {
  const raw = pick(map, ['changes', 'notes', 'notesList', 'changeNotes']);
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string') { const text = item.trim(); if (text.length > 0) out.push(text); }
      else if (isRecord(item)) { const text = readString(item.message); if (text !== null) out.push(text); }
    }
    return out;
  }
  return readStringList(raw);
}

function plainRepair(
  checkedAt: string,
  status: SessionEnvRepairStatus,
  message: string,
  needsRestart = false,
  notes: string[] = [],
  rollback: SessionEnvRollback[] = [],
  reaskRequired = false,
): SessionEnvRepairResult {
  return { ok: status === 'repaired', status, message, needsRestart, notes, rollback, reaskRequired, checkedAt };
}

function failedRepair(checkedAt: string, message: string, notes: string[], rollback: SessionEnvRollback[], reaskRequired: boolean): SessionEnvRepairResult {
  const suffix = reaskRequired ? ' 已清理失效凭据，请重新确认后再试。' : '';
  return plainRepair(checkedAt, 'failed', message + suffix, false, notes, rollback, reaskRequired);
}

function readRepairRollback(value: unknown): SessionEnvRollback[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) return null;
  const out: SessionEnvRollback[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    out.push({
      id: readString(item.id),
      key: readString(item.key),
      name: readString(item.name),
      existed: readBool(item.existed),
      previousValue: readScalar(item.previousValue),
      newValue: readScalar(item.newValue),
      restoreCommand: readString(item.restoreCommand),
    });
  }
  return out;
}

/** 一键修复：没有 confirm: true 直接拒绝（不跑脚本）；有则跑一次 UAC 的 -Action repair。 */
export async function repairSessionEnv(deps: SessionEnvDeps = {}): Promise<SessionEnvRepairResult> {
  const checkedAt = new Date((deps.now ?? Date.now)()).toISOString();
  if (deps.confirm !== true) {
    return plainRepair(checkedAt, 'refused', SESSION_ENV_CONFIRM_REQUIRED_MESSAGE);
  }
  const runRepair = deps.runRepair ?? defaultRunRepair;
  let script: SessionEnvScriptResult;
  try {
    script = await runRepair({ confirm: true, frameRate: deps.frameRate });
  } catch (error) {
    const text = errorText(error);
    if (UAC_DECLINED.test(text)) return plainRepair(checkedAt, 'cancelled', SESSION_ENV_UAC_CANCELLED_MESSAGE);
    return plainRepair(checkedAt, 'failed', '环境修复失败：' + text);
  }
  if (script.cancelled === true || UAC_DECLINED.test(script.stderr) || UAC_DECLINED.test(script.stdout)) {
    return plainRepair(checkedAt, 'cancelled', SESSION_ENV_UAC_CANCELLED_MESSAGE);
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(script.stdout);
  } catch {
    parsed = null;
  }
  if (!isRecord(parsed)) {
    if (script.exitCode !== 0) {
      const detail = (script.stderr || script.stdout).trim();
      const suffix = detail.length > 0 ? '：' + detail : '。';
      return plainRepair(checkedAt, 'failed', '环境修复失败（退出码 ' + String(script.exitCode) + '）' + suffix);
    }
    return plainRepair(checkedAt, 'failed', '环境修复失败：修复脚本的输出不是合法 JSON 对象。', false, []);
  }
  const map = flattenScalars(parsed);
  const notes = readRepairNotes(map);
  const rollback = readRepairRollback(parsed.rollback);
  if (rollback === null) {
    return failedRepair(checkedAt, '环境修复失败：修复脚本返回了无法识别的回滚项。', notes, [], false);
  }
  const reaskRequired = readBool(pick(map, ['reaskRequired', 'reask', 'mustReask'])) === true;

  if (parsed.ok === false) {
    const text = readString(pick(map, ['message', 'error', 'summary'])) ?? '环境修复脚本报告失败。';
    return failedRepair(checkedAt, '环境修复失败：' + text, notes, rollback, reaskRequired);
  }
  if (parsed.ok !== true) {
    return failedRepair(checkedAt, '环境修复失败：修复脚本没有明确报告成功（缺少 ok: true）。', notes, rollback, reaskRequired);
  }

  const changesRaw = parsed.changes;
  if (changesRaw !== undefined && changesRaw !== null && !Array.isArray(changesRaw)) {
    return failedRepair(checkedAt, '环境修复失败：修复脚本返回了无法识别的改动项。', notes, rollback, reaskRequired);
  }
  if (Array.isArray(changesRaw)) {
    for (const item of changesRaw) {
      if (!isRecord(item)) {
        return failedRepair(checkedAt, '环境修复失败：修复脚本返回了无法识别的改动项。', notes, rollback, reaskRequired);
      }
      const itemOk = readBool(item.ok);
      if (itemOk === false) {
        const text = readString(item.message) ?? '环境修复脚本报告失败。';
        return failedRepair(checkedAt, '环境修复失败：' + text, notes, rollback, reaskRequired);
      }
      if (itemOk !== true) {
        const id = readString(item.id) ?? readString(item.name) ?? '未知项';
        return failedRepair(checkedAt, '环境修复失败：改动项 ' + id + ' 没有明确报告成功。', notes, rollback, reaskRequired);
      }
    }
  }

  const explicitRestart = readBool(pick(map, ['needsRestart', 'needsRestartRequired', 'restartRequired', 'rebootPending', 'rebootRequired']));
  const needsRestart = explicitRestart === true || notes.some((note) => note.includes('重启'));
  const providedMessage = readString(pick(map, ['message', 'rebootMessage']));
  const fallbackMessage = needsRestart ? '环境修复已执行，部分改动需要重启 Windows 后生效。' : '环境修复已执行。';
  const message = providedMessage ?? fallbackMessage;
  return plainRepair(checkedAt, 'repaired', message, needsRestart, notes, rollback, false);
}

function spawnCapture(powershellArgs: string[], timeoutMs: number): Promise<SessionEnvScriptResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', powershellArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve({ exitCode: null, stdout, stderr: (stderr + '\n环境探测超时（' + timeoutMs + ' ms）。').trim() });
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => { if (stdout.length < 1_000_000) stdout += chunk; });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { if (stderr.length < 1_000_000) stderr += chunk; });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode: code, stdout, stderr });
    });
  });
}

function defaultRunProbe(): Promise<SessionEnvScriptResult> {
  return spawnCapture(
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SESSION_ENV_SCRIPT, '-Action', 'probe'],
    30_000,
  );
}

function quotePowerShellSingle(text: string): string {
  return "'" + text.replace(/'/g, "''") + "'";
}

function quoteWindowsArg(text: string): string {
  if (!/[\s"]/.test(text) && text.length > 0) return text;
  return '"' + text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}

function defaultRunRepair(options: SessionEnvRepairOptions): Promise<SessionEnvScriptResult> {
  const outFile = join(tmpdir(), `evocu-repair-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.json`);
  const errFile = `${outFile}.err`;
  const forwarded = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SESSION_ENV_SCRIPT, '-Action', 'repair', '-ConfirmChanges'];
  if (options.frameRate !== undefined) forwarded.push('-FrameRate', String(options.frameRate));
  const innerArgs = forwarded.map(quoteWindowsArg).join(' ');
  const command =
    `$out = ${quotePowerShellSingle(outFile)}; ` +
    `$err = ${quotePowerShellSingle(errFile)}; ` +
    `$p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -ArgumentList ${quotePowerShellSingle(innerArgs)} -Wait -PassThru; ` +
    `if (Test-Path -LiteralPath $out) { Get-Content -LiteralPath $out -Raw -Encoding UTF8; Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue }; ` +
    `if (Test-Path -LiteralPath $err) { $e = Get-Content -LiteralPath $err -Raw -Encoding UTF8; if ($e) { [Console]::Error.Write($e) }; Remove-Item -LiteralPath $err -Force -ErrorAction SilentlyContinue }; ` +
    `exit $p.ExitCode`;
  // Note: Start-Process with -Verb RunAs does not support -RedirectStandardOutput, so run a tiny elevated shim that captures stdout/stderr to temp files.
  const shim =
    `& powershell.exe ${forwarded.map(quotePowerShellSingle).join(' ')} 1> ${quotePowerShellSingle(outFile)} 2> ${quotePowerShellSingle(errFile)}; exit $LASTEXITCODE`;
  const shimEncoded = Buffer.from(shim, 'utf16le').toString('base64');
  const elevatedCommand =
    `$out = ${quotePowerShellSingle(outFile)}; ` +
    `$err = ${quotePowerShellSingle(errFile)}; ` +
    `$p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -WindowStyle Hidden -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',${quotePowerShellSingle(shimEncoded)}) -Wait -PassThru; ` +
    `if (Test-Path -LiteralPath $out) { [Console]::Out.Write((Get-Content -LiteralPath $out -Raw -Encoding UTF8)); Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue }; ` +
    `if (Test-Path -LiteralPath $err) { $e = Get-Content -LiteralPath $err -Raw -Encoding UTF8; if ($e) { [Console]::Error.Write($e) }; Remove-Item -LiteralPath $err -Force -ErrorAction SilentlyContinue }; ` +
    `exit $p.ExitCode`;
  void command;
  return spawnCapture(['-NoProfile', '-NonInteractive', '-Command', elevatedCommand], 180_000);
}
