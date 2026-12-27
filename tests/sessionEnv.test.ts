import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SESSION_ENV_CONFIRM_REQUIRED_MESSAGE,
  SESSION_ENV_UAC_CANCELLED_MESSAGE,
  diagnoseSessionEnv,
  isNativeTermServiceDll,
  normalizeSessionEnvSnapshot,
  probeSessionEnv,
  repairSessionEnv,
  type SessionEnvDiagnosis,
  type SessionEnvFinding,
  type SessionEnvScriptResult,
} from '../src/desktop/sessionEnv.ts';

/** W1-A scripts/child-session-env.ps1 -Action probe 的完整、就绪形态（字段契约按 W1-A 的回复）。 */
function readyProbe() {
  return {
    schemaVersion: 1,
    ok: true,
    action: 'probe',
    collectedAt: '2026-12-16T08:00:00.000Z',
    isAdministrator: false,
    os: {
      is64Bit: true,
      major: 10,
      minor: 0,
      build: 22631,
      revision: 1,
      version: '10.0.22631.1',
      isSystemVersionSupported: true,
      isSupported: true,
      productName: 'Windows 11 Pro',
      editionId: 'Professional',
      productType: 48,
      displayName: 'Windows 11 Pro',
      isWindows11: true,
      isHomeEdition: false,
      allowRemoteConnections: 1,
      homeEditionNote: null,
    },
    wtsapi32: {
      loaded: true,
      exports: {
        WTSEnableChildSessions: true,
        WTSGetChildSessionId: true,
        WTSIsChildSessionsEnabled: true,
        WTSQueryUserToken: true,
      },
      allPresent: true,
    },
    childSessions: { enabled: true, enabledQueryOk: true, childSessionId: 4, currentSessionId: 1 },
    services: {
      termService: { exists: true, status: 'Running', startType: 'Manual' },
      schedule: { exists: true, status: 'Running', startType: 'Automatic' },
    },
    termServiceDll: {
      raw: 'C:\\Windows\\System32\\termsrv.dll',
      expanded: 'C:\\Windows\\System32\\termsrv.dll',
      expected: 'C:\\Windows\\System32\\termsrv.dll',
      exists: true,
      isNative: true,
      rdpWrapperDetected: false,
    },
    rdp: {
      fDenyTSConnections: 0,
      fDenyTSConnectionsPolicy: 0,
      fDenyTSConnectionsEffective: 0,
      portNumber: 3389,
      fEnableWinStation: 1,
      portListening: true,
      listeningAddresses: ['0.0.0.0:3389'],
      localhostResolvesLoopback: true,
      localhostAddresses: ['127.0.0.1'],
    },
    graphics: {
      enumerateHwBeforeSw: 1,
      avcHardwareEncodePreferred: 1,
      imageQuality: 2,
      dwmFrameInterval: 15,
      sessionFrameRate: 60,
    },
    login: {
      devicePasswordLessBuildVersion: 0,
      devicePasswordLessState: 'disabled',
      limitBlankPasswordUse: 0,
      limitBlankPasswordUseEffective: false,
      blankPasswordBlocked: false,
      accountType: null as string | null,
      accountName: null as string | null,
      lastLoggedOnProvider: null as string | null,
      lastLogonProviderKind: null as string | null,
      helloPinConfigured: null as boolean | null,
      savedCredentialState: null as string | null,
      credentialSubkeyState: null as string | null,
    },
    mstscax: {
      dllPath: 'C:\\Windows\\System32\\mstscax.dll',
      dllExists: true,
      progId: 'MsTscAx.MsTscAx.10',
      clsid: '{00000000-0000-0000-0000-000000000000}',
      available: true,
    },
    reboot: { pending: false, pendingFileRename: false, cbsRebootPending: false, windowsUpdateRebootRequired: false },
    issues: [],
    diagnostics: [],
    summary: {
      isWindows64Bit: true,
      isSystemVersionSupported: true,
      systemVersionDisplay: 'Windows 11 Pro',
      isAdministrator: false,
      isChildSessionsEnabled: true,
      isRdpHardwareGpuEnabled: true,
      sessionFrameRate: 60,
      termServiceStatus: 'Running',
      isTermServiceRunning: true,
      scheduleServiceStatus: 'Running',
      isScheduleServiceRunning: true,
      activeChildSessionId: 4,
      isAgentConnected: false,
      diagnosticMessages: [],
    },
  };
}

function finding(diagnosis: SessionEnvDiagnosis, code: string): SessionEnvFinding {
  const found = diagnosis.findings.find((item) => item.code === code);
  assert.ok(found, '缺少 finding：' + code);
  return found;
}

const UNDEFINED = undefined;

test('正常就绪：完整 W1-A probe 报告判为 ready', () => {
  const diagnosis = diagnoseSessionEnv(readyProbe());
  assert.equal(diagnosis.status, 'ready');
  assert.equal(diagnosis.ready, true);
  assert.equal(diagnosis.summary, '子会话环境就绪。');
  assert.deepEqual(diagnosis.guidance, ['子会话环境就绪，可以继续。']);
  assert.equal(diagnosis.findings.filter((item) => item.level !== 'ok').length, 0);
  assert.equal(finding(diagnosis, 'os.x64').message, '64 位 Windows 操作系统。');
  assert.equal(finding(diagnosis, 'childSessions.enabled').message, 'Windows 子会话功能已启用（WTSEnableChildSessions 为开启）。');
  assert.equal(finding(diagnosis, 'termService.serviceDll').message, 'TermService 的 ServiceDll 指向系统原生的 termsrv.dll。');
});

test('归一化：按 W1-A 嵌套契约抽出核心字段', () => {
  const snapshot = normalizeSessionEnvSnapshot(readyProbe());
  assert.equal(snapshot.is64Bit, true);
  assert.equal(snapshot.currentBuild, 22631);
  assert.equal(snapshot.displayName, 'Windows 11 Pro');
  assert.equal(snapshot.isSystemVersionSupported, true);
  assert.equal(snapshot.isHomeEdition, false);
  assert.equal(snapshot.allowRemoteConnections, 1);
  assert.equal(snapshot.wtsapiAvailable, true);
  assert.deepEqual(snapshot.missingWtsapiExports, []);
  assert.equal(snapshot.childSessionsEnabled, true);
  assert.equal(snapshot.childSessionId, 4);
  assert.equal(snapshot.termServiceStatus, 'Running');
  assert.equal(snapshot.scheduleStatus, 'Running');
  assert.equal(snapshot.serviceDll, 'C:\\Windows\\System32\\termsrv.dll');
  assert.equal(snapshot.serviceDllIsNative, true);
  assert.equal(snapshot.rdpWrapperDetected, false);
  assert.equal(snapshot.fDenyTSConnections, 0);
  assert.equal(snapshot.rdpPort, 3389);
  assert.equal(snapshot.portListening, true);
  assert.equal(snapshot.localhostLoopback, true);
  assert.equal(snapshot.rdpHardwareGpu, true);
  assert.equal(snapshot.avcHardwareEncodePreferred, 1);
  assert.equal(snapshot.imageQuality, 2);
  assert.equal(snapshot.dwmFrameInterval, 15);
  assert.equal(snapshot.sessionFrameRate, 60);
  assert.equal(snapshot.devicePasswordLessBuildVersion, 0);
  assert.equal(snapshot.limitBlankPasswordUse, 0);
  assert.equal(snapshot.activeChildSession, true);
  assert.equal(snapshot.rebootPending, false);
});

test('probeSessionEnv：注入 runProbe 返回就绪报告与时间戳', async () => {
  let calls = 0;
  const report = await probeSessionEnv({
    now: () => Date.UTC(2026, 11, 16, 8, 0, 0),
    runProbe: async () => {
      calls += 1;
      return { exitCode: 0, stdout: JSON.stringify(readyProbe()), stderr: '' };
    },
  });
  assert.equal(calls, 1);
  assert.equal(report.ok, true);
  assert.equal(report.checkedAt, '2026-12-16T08:00:00.000Z');
  assert.equal(report.diagnosis.status, 'ready');
  assert.equal(report.snapshot?.termServiceStatus, 'Running');
  assert.equal(report.snapshot?.childSessionsEnabled, true);
  assert.equal(report.error, UNDEFINED);
});

test('Home 版风险：提示 edition.home 但不硬性阻断', () => {
  const probe = readyProbe();
  probe.os.isHomeEdition = true;
  probe.os.editionId = 'Core';
  probe.os.productName = 'Windows 11 Home';
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'ready');
  const home = finding(diagnosis, 'edition.home');
  assert.equal(home.level, 'warn');
  assert.equal(home.message, 'Windows 家庭版（Home）：子会话可能不可用（仅诊断提示，不阻断本地回环尝试）。');
  assert.equal(home.repairable, UNDEFINED);
});

test('第三方 ServiceDll（RDP Wrapper）：判 needs-repair 且标 repairable', () => {
  const probe = readyProbe();
  probe.termServiceDll.isNative = false;
  probe.termServiceDll.rdpWrapperDetected = true;
  probe.termServiceDll.expanded = 'C:\\Program Files\\RDP Wrapper\\rdpwrap.dll';
  const snapshot = normalizeSessionEnvSnapshot(probe);
  assert.equal(snapshot.serviceDllIsNative, false);
  assert.equal(snapshot.rdpWrapperDetected, true);
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'needs-repair');
  assert.equal(diagnosis.ready, false);
  const dll = finding(diagnosis, 'termService.serviceDll');
  assert.equal(dll.level, 'block');
  assert.equal(dll.repairable, true);
  assert.equal(dll.message, 'TermService 的 ServiceDll 被第三方程序接管（疑似 RDP Wrapper）：C:\\Program Files\\RDP Wrapper\\rdpwrap.dll，应恢复为系统原生的 termsrv.dll。');
});

test('微软无密码账户：DevicePasswordLessBuildVersion=2 给出中文指引，显式确认后可修复', () => {
  const probe = readyProbe();
  probe.login.devicePasswordLessBuildVersion = 2;
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'needs-repair');
  const findingItem = finding(diagnosis, 'passwordless.microsoftAccount');
  assert.equal(findingItem.level, 'block');
  assert.equal(findingItem.message, '检测到微软无密码（Windows Hello）配置：DevicePasswordLessBuildVersion=2。可在显式确认后把该值改为 0（记录原值 2，可回滚）并重启后用密码登录；或先给账户添加密码并用密码登录一次。本工具不会静默修改这个开关。');
  assert.equal(findingItem.repairable, true);
  assert.deepEqual(diagnosis.fallbackModes, ['background', 'l3']);
});

test('本地账户（非 Windows Hello）：DevicePasswordLessBuildVersion=2 不再误报红字阻断修复项', () => {
  const probe = readyProbe();
  probe.login.devicePasswordLessBuildVersion = 2;
  probe.login.accountType = 'local';
  probe.login.helloPinConfigured = false;
  probe.login.lastLoggedOnProvider = '{60b78e88-ead8-445c-9cfd-0b87f74ea6cd}';
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'ready');
  const item = finding(diagnosis, 'passwordless.microsoftAccount');
  assert.equal(item.level, 'info');
  assert.equal(item.repairable, UNDEFINED);
  assert.ok(item.message.includes('本地账户'));
  assert.ok(item.message.includes('Autologon'));
});

test('边界：DevicePasswordLessBuildVersion 为 1 或缺失时只分级不阻塞', () => {
  const one = readyProbe();
  one.login.devicePasswordLessBuildVersion = 1;
  one.login.devicePasswordLessState = 'enabled';
  const oneDiagnosis = diagnoseSessionEnv(one);
  assert.equal(oneDiagnosis.status, 'ready');
  assert.equal(finding(oneDiagnosis, 'passwordless.microsoftAccount').level, 'warn');
  const oneSnapshot = normalizeSessionEnvSnapshot(one);
  assert.equal(oneSnapshot?.devicePasswordLessState, 'enabled');

  const missing = readyProbe();
  missing.login.devicePasswordLessBuildVersion = null as unknown as number;
  missing.login.devicePasswordLessState = 'missing';
  const missingDiagnosis = diagnoseSessionEnv(missing);
  assert.equal(missingDiagnosis.status, 'ready');
  assert.equal(missingDiagnosis.findings.some((item) => item.code === 'passwordless.microsoftAccount'), false);
});

test('分级探测：账户类型、LastLoggedOnProvider 与 Hello/PIN 给出对应诊断', () => {
  const probe = readyProbe();
  probe.login.accountType = 'microsoft';
  probe.login.lastLoggedOnProvider = '{D6886603-9D2F-4EB2-B667-1971041FA96B}';
  probe.login.helloPinConfigured = true;
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'ready');
  assert.equal(finding(diagnosis, 'account.type').message, '账户类型：微软账户（Microsoft Account）。');
  assert.equal(finding(diagnosis, 'login.helloPin').level, 'info');
  assert.equal(finding(diagnosis, 'login.helloPin').message, '最近一次交互登录使用 Windows Hello（PIN/NGC）；子会话仍需要账户密码。');
  const snapshot = normalizeSessionEnvSnapshot(probe);
  assert.equal(snapshot?.lastLogonProviderKind, 'hello-ngc');
  assert.equal(snapshot?.helloPinConfigured, true);

  const domain = readyProbe();
  domain.login.accountType = 'domain';
  domain.login.lastLoggedOnProvider = '{60b78e88-ead8-445c-9cfd-0b87f74ea6cd}';
  const domainDiagnosis = diagnoseSessionEnv(domain);
  assert.equal(finding(domainDiagnosis, 'account.type').message, '账户类型：域账户。');
  assert.equal(finding(domainDiagnosis, 'login.provider').message, '最近一次交互登录使用密码提供者（PasswordProvider）。');
  assert.equal(normalizeSessionEnvSnapshot(domain)?.helloPinConfigured, false);
});

test('凭据：失效的工具自管凭据阻塞并可修复，空子键给出警告', () => {
  const stale = readyProbe();
  stale.login.savedCredentialState = 'stale';
  const staleDiagnosis = diagnoseSessionEnv(stale);
  assert.equal(staleDiagnosis.status, 'needs-repair');
  const managed = finding(staleDiagnosis, 'credential.managed');
  assert.equal(managed.level, 'block');
  assert.equal(managed.repairable, true);
  assert.equal(managed.message, '本工具保存的凭据与当前账户不一致（已失效），需要清理后重新输入。');

  const empty = readyProbe();
  empty.login.credentialSubkeyState = 'empty';
  const emptyDiagnosis = diagnoseSessionEnv(empty);
  assert.equal(emptyDiagnosis.status, 'needs-repair');
  const subkey = finding(emptyDiagnosis, 'credential.subkey');
  assert.equal(subkey.level, 'warn');
  assert.equal(subkey.repairable, true);
  assert.equal(subkey.message, '发现空的 evolution-cu/child-session/localhost 注册表子键，修复时会清理。');
});

test('降级：阻塞时提供 background 与 L3 备选模式', () => {
  const probe = readyProbe();
  probe.wtsapi32.exports.WTSQueryUserToken = false;
  probe.wtsapi32.allPresent = false;
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'blocked');
  assert.deepEqual(diagnosis.fallbackModes, ['background', 'l3']);
  assert.equal(diagnosis.guidance.includes('子会话当前不可用：可降级为 background 模式（后台输入，不抢焦点），或经用户同意后使用 L3 前台模式。'), true);
});

test('空密码策略阻塞：blankPasswordBlocked 给出 block', () => {
  const probe = readyProbe();
  probe.login.limitBlankPasswordUse = 1;
  probe.login.limitBlankPasswordUseEffective = true;
  probe.login.blankPasswordBlocked = true;
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'blocked');
  const blocked = finding(diagnosis, 'blankPassword.policy');
  assert.equal(blocked.level, 'block');
  assert.equal(blocked.message, '空密码策略阻塞：LimitBlankPasswordUse=1，空密码账户不能用于网络登录。请先给账户设置密码（不会静默修改该安全策略）。');
  assert.equal(blocked.repairable, UNDEFINED);
});

test('边界：只有 LimitBlankPasswordUse=1 而没检测到空密码账户时只是警告', () => {
  const probe = readyProbe();
  probe.login.limitBlankPasswordUse = 1;
  probe.login.limitBlankPasswordUseEffective = true;
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'ready');
  const warn = finding(diagnosis, 'blankPassword.policy');
  assert.equal(warn.level, 'warn');
  assert.equal(warn.message, 'LimitBlankPasswordUse=1：空密码账户不能用于网络登录。若当前账户使用空密码，请先设置密码。');
});

test('重启待办：reboot.pending 判 needs-restart', () => {
  const probe = readyProbe();
  probe.reboot.pending = true;
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'needs-restart');
  assert.equal(diagnosis.ready, false);
  assert.equal(diagnosis.summary, '子会话环境需要重启 Windows 后生效。');
  assert.deepEqual(diagnosis.guidance, ['请重启 Windows 后重新检查。']);
  const restart = finding(diagnosis, 'restart.pending');
  assert.equal(restart.level, 'info');
  assert.equal(restart.message, '有改动需要重启 Windows 后才能生效。');
  const withReason = readyProbe();
  withReason.reboot.pending = true;
  withReason.reboot.pendingFileRename = true;
  const reasonDiag = diagnoseSessionEnv(withReason);
  assert.equal(
    reasonDiag.findings.find((item) => item.code === 'restart.pending')?.message,
    '有改动需要重启 Windows 后才能生效。（来源：PendingFileRenameOperations）',
  );
});

test('RDP TLS 证书：证书库为空或无有效私钥证书时给出 warn，不阻断就绪也不漏报', () => {
  const emptyCert = readyProbe();
  Object.assign(emptyCert.rdp, { securityLayer: 2, certCount: 0, certValid: false });
  const dEmpty = diagnoseSessionEnv(emptyCert);
  assert.equal(dEmpty.status, 'ready');
  assert.equal(
    finding(dEmpty, 'rdp.tlsCert').message,
    '本机 Remote Desktop 证书库为空（SecurityLayer=2），子会话 SSL/TLS 握手可能超时（reason=8199）。请在管理员 PowerShell 生成自签名证书放入 Remote Desktop 存储、授权 NETWORK SERVICE 读取私钥后重启 TermService。',
  );
  assert.equal(finding(dEmpty, 'rdp.tlsCert').level, 'warn');

  const invalidCert = readyProbe();
  Object.assign(invalidCert.rdp, { securityLayer: 2, certCount: 1, certValid: false });
  const dInvalid = diagnoseSessionEnv(invalidCert);
  assert.equal(dInvalid.status, 'ready');
  assert.equal(
    finding(dInvalid, 'rdp.tlsCert').message,
    '本机 Remote Desktop 证书库中没有有效且含私钥的证书，子会话 SSL/TLS 握手可能失败。',
  );

  const validCert = readyProbe();
  Object.assign(validCert.rdp, { securityLayer: 2, certCount: 1, certValid: true });
  assert.equal(diagnoseSessionEnv(validCert).findings.some((item) => item.code === 'rdp.tlsCert'), false);
});

test('精简版 Win11 禁用服务：SessionEnv/UmRdpService 阻塞可修复，LanmanServer/VaultSvc 警告可修复', () => {
  const probe = readyProbe();
  Object.assign(probe.services, {
    sessionEnv: { exists: true, status: 'Stopped', startType: 'Disabled' },
    umRdpService: { exists: true, status: 'Stopped', startType: 'Disabled' },
    lanmanServer: { exists: true, status: 'Stopped', startType: 'Disabled' },
    vaultSvc: { exists: true, status: 'Stopped', startType: 'Manual' },
  });
  const d = diagnoseSessionEnv(probe);
  assert.equal(d.status, 'needs-repair');
  assert.equal(finding(d, 'sessionEnv.status').level, 'block');
  assert.equal(finding(d, 'sessionEnv.status').repairable, true);
  assert.equal(finding(d, 'umRdpService.status').level, 'block');
  assert.equal(finding(d, 'umRdpService.status').repairable, true);
  assert.equal(finding(d, 'lanmanServer.status').level, 'warn');
  assert.equal(finding(d, 'lanmanServer.status').repairable, true);
  assert.equal(finding(d, 'vaultSvc.status').level, 'warn');
  assert.equal(finding(d, 'vaultSvc.status').repairable, true);

  const okProbe = readyProbe();
  Object.assign(okProbe.services, {
    sessionEnv: { exists: true, status: 'Running', startType: 'Manual' },
    umRdpService: { exists: true, status: 'Running', startType: 'Manual' },
    lanmanServer: { exists: true, status: 'Running', startType: 'Automatic' },
    vaultSvc: { exists: true, status: 'Running', startType: 'Manual' },
  });
  const dOk = diagnoseSessionEnv(okProbe);
  assert.equal(dOk.status, 'ready');
  assert.equal(finding(dOk, 'sessionEnv.status').level, 'ok');
  assert.equal(finding(dOk, 'umRdpService.status').level, 'ok');
  assert.equal(finding(dOk, 'lanmanServer.status').level, 'ok');
  assert.equal(finding(dOk, 'vaultSvc.status').level, 'ok');
});

test('可修复：childSessions 未启用判 needs-repair', () => {
  const probe = readyProbe();
  probe.childSessions.enabled = false;
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'needs-repair');
  assert.equal(diagnosis.ready, false);
  assert.equal(diagnosis.summary, '子会话环境需要修复。');
  assert.deepEqual(diagnosis.guidance, ['调用 repairSessionEnv({ confirm: true }) 可一键修复（会请求一次管理员权限）。']);
  const disabled = finding(diagnosis, 'childSessions.enabled');
  assert.equal(disabled.level, 'block');
  assert.equal(disabled.repairable, true);
  assert.equal(disabled.message, 'Windows 子会话功能尚未启用（WTSEnableChildSessions 为关闭）。');
});

test('wtsapi32 缺导出：列出缺失项并 blocked', () => {
  const probe = readyProbe();
  probe.wtsapi32.exports.WTSQueryUserToken = false;
  probe.wtsapi32.allPresent = false;
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'blocked');
  assert.equal(finding(diagnosis, 'wtsapi.exports').message, 'wtsapi32.dll 缺少子会话 API 导出：WTSQueryUserToken。');
});

test('边界：非 64 位与旧版本各自 blocked', () => {
  const not64 = readyProbe();
  not64.os.is64Bit = false;
  not64.os.isSystemVersionSupported = false;
  const d1 = diagnoseSessionEnv(not64);
  assert.equal(d1.status, 'blocked');
  assert.equal(finding(d1, 'os.x64').message, '需要 64 位 Windows 操作系统。');

  const old = readyProbe();
  old.os.isSystemVersionSupported = false;
  const d2 = diagnoseSessionEnv(old);
  assert.equal(d2.status, 'blocked');
  assert.equal(finding(d2, 'os.version').message, 'Windows 系统版本不支持子会话（需要 64 位 Windows 8 / Server 2012 以上）。');
});

test('扁平 camelCase 旧快照也能诊断（容错）', () => {
  const flat = {
    is64Bit: true,
    currentBuild: 22631,
    wtsapiAvailable: true,
    childSessionsEnabled: true,
    termServiceStatus: 'Running',
    scheduleStatus: 'Running',
    serviceDll: 'C:\\Windows\\System32\\termsrv.dll',
    serviceDllIsNative: true,
    fDenyTSConnections: 0,
    rdpPort: 3389,
    portListening: true,
    localhostLoopback: true,
    rdpHardwareGpu: true,
    avcHardwareEncodePreferred: 1,
    imageQuality: 2,
    devicePasswordLessBuildVersion: 0,
    limitBlankPasswordUse: 0,
    blankPasswordAccount: false,
    activeChildSession: true,
    rebootPending: false,
  };
  assert.equal(diagnoseSessionEnv(flat).status, 'ready');
});

test('空探测对象：不能判 ready，给 probe.incomplete', () => {
  const diagnosis = diagnoseSessionEnv({});
  assert.equal(diagnosis.status, 'blocked');
  assert.equal(diagnosis.ready, false);
  assert.equal(finding(diagnosis, 'probe.incomplete').message, '环境探测结果不完整，无法判断子会话环境。');
});

test('诊断输入不是对象：抛 TypeError', () => {
  assert.throws(
    () => diagnoseSessionEnv(null),
    (error: unknown) => error instanceof TypeError && error.message === 'sessionEnv 探测结果必须是 JSON 对象。',
  );
});

test('缺 confirm：repairSessionEnv 直接拒绝且绝不调用 runRepair', async () => {
  let calls = 0;
  const result = await repairSessionEnv({
    runRepair: async () => {
      calls += 1;
      return { exitCode: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'refused');
  assert.equal(result.message, SESSION_ENV_CONFIRM_REQUIRED_MESSAGE);
  assert.equal(result.needsRestart, false);
  assert.deepEqual(result.notes, []);
  assert.equal(calls, 0);
});

test('边界：confirm: false 与完全不传参都被拒绝', async () => {
  let calls = 0;
  const runRepair = async (): Promise<SessionEnvScriptResult> => {
    calls += 1;
    return { exitCode: 0, stdout: '{}', stderr: '' };
  };
  const withFalse = await repairSessionEnv({ confirm: false, runRepair });
  const noArgs = await repairSessionEnv();
  assert.equal(withFalse.status, 'refused');
  assert.equal(withFalse.message, SESSION_ENV_CONFIRM_REQUIRED_MESSAGE);
  assert.equal(noArgs.status, 'refused');
  assert.equal(noArgs.message, SESSION_ENV_CONFIRM_REQUIRED_MESSAGE);
  assert.equal(calls, 0);
});

test('UAC 取消：脚本返回 cancelled 时给出明确中文提示', async () => {
  const result = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 1, stdout: '', stderr: 'The operation was canceled by the user.' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.message, SESSION_ENV_UAC_CANCELLED_MESSAGE);
  assert.equal(result.needsRestart, false);
  assert.deepEqual(result.notes, []);
});

test('UAC 取消：runRepair 抛出取消异常也映射为 cancelled', async () => {
  const result = await repairSessionEnv({
    confirm: true,
    runRepair: async () => {
      throw new Error('The operation was canceled by the user.');
    },
  });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.message, SESSION_ENV_UAC_CANCELLED_MESSAGE);
  assert.equal(result.ok, false);
});

test('UAC 取消：cancelled 标志直接生效', async () => {
  const result = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 1, stdout: '', stderr: '', cancelled: true }),
  });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.message, SESSION_ENV_UAC_CANCELLED_MESSAGE);
});

test('修复正向：confirm: true 成功执行并解析 needsRestart / changes', async () => {
  let seen: unknown;
  const stdout = JSON.stringify({
    schemaVersion: 1,
    ok: true,
    action: 'repair',
    collectedAt: '2026-12-16T08:05:00.000Z',
    dryRun: false,
    needsRestart: true,
    message: '已启用 Windows 子会话，需要重启后生效。',
    rebootMessage: '请重启 Windows。',
    changes: [{ id: 'child_sessions', ok: true, message: '已启用 Windows 子会话。' }],
  });
  const result = await repairSessionEnv({
    confirm: true,
    frameRate: 120,
    runRepair: async (options) => {
      seen = options;
      return { exitCode: 0, stdout, stderr: '' };
    },
  });
  assert.deepEqual(seen, { confirm: true, frameRate: 120 });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'repaired');
  assert.equal(result.needsRestart, true);
  assert.equal(result.message, '已启用 Windows 子会话，需要重启后生效。');
  assert.deepEqual(result.notes, ['已启用 Windows 子会话。']);
});

test('修复：rollback 字段从脚本透出，失败时清理凭据并要求重新确认', async () => {
  const rollback = [{
    id: 'login.devicePasswordLessBuildVersion',
    key: 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\PasswordLess\\Device',
    name: 'DevicePasswordLessBuildVersion',
    existed: true,
    previousValue: 2,
    newValue: 0,
    restoreCommand: 'reg add "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\PasswordLess\\Device" /v DevicePasswordLessBuildVersion /t REG_DWORD /d 2 /f',
  }];
  const repaired = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, needsRestart: true, message: '已修复。', changes: [{ id: 'login.devicePasswordLessBuildVersion', ok: true, message: '已写入。' }], rollback }),
      stderr: '',
    }),
  });
  assert.equal(repaired.status, 'repaired');
  assert.equal(repaired.rollback.length, 1);
  assert.equal(repaired.rollback[0].previousValue, 2);
  assert.equal(repaired.rollback[0].newValue, 0);
  assert.equal(repaired.rollback[0].restoreCommand?.includes('/d 2 /f'), true);
  assert.equal(repaired.reaskRequired, false);

  const failed = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({
      exitCode: 1,
      stdout: JSON.stringify({ ok: false, message: 'Restore failed.', changes: [{ id: 'x', ok: false, message: 'Restore failed.' }], rollback, reaskRequired: true }),
      stderr: '',
    }),
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.reaskRequired, true);
  assert.equal(failed.rollback.length, 1);
  assert.equal(failed.message, '环境修复失败：Restore failed. 已清理失效凭据，请重新确认后再试。');
});

test('修复边界：rollback 结构非法时失败且不透出', async () => {
  const result = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, changes: [], rollback: 'nope' }), stderr: '' }),
  });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, '环境修复失败：修复脚本返回了无法识别的回滚项。');
  assert.deepEqual(result.rollback, []);
});

test('修复边界：needsRestart=false 且无 message 时给默认成功文案（必须明确 ok:true）', async () => {
  const result = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, changes: [] }), stderr: '' }),
  });
  assert.equal(result.status, 'repaired');
  assert.equal(result.ok, true);
  assert.equal(result.needsRestart, false);
  assert.equal(result.message, '环境修复已执行。');
  assert.deepEqual(result.notes, []);
});

test('修复边界：stdout 为 {} 或缺少明确 ok:true 时不得报 repaired', async () => {
  const empty = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
  });
  assert.equal(empty.ok, false);
  assert.equal(empty.status, 'failed');
  assert.equal(empty.message, '环境修复失败：修复脚本没有明确报告成功（缺少 ok: true）。');

  const stringTrue = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: 'true', changes: [{ id: 'x', ok: true }] }), stderr: '' }),
  });
  assert.equal(stringTrue.status, 'failed');
  assert.equal(stringTrue.message, '环境修复失败：修复脚本没有明确报告成功（缺少 ok: true）。');

  const successAliasOnly = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 0, stdout: JSON.stringify({ success: true, changes: [{ id: 'x', ok: true }] }), stderr: '' }),
  });
  assert.equal(successAliasOnly.status, 'failed');
  assert.equal(successAliasOnly.message, '环境修复失败：修复脚本没有明确报告成功（缺少 ok: true）。');
});

test('修复边界：非 JSON / 非对象输出返回 failed 而不是 repaired', async () => {
  const notJson = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 0, stdout: 'not json', stderr: '' }),
  });
  assert.equal(notJson.status, 'failed');
  assert.equal(notJson.message, '环境修复失败：修复脚本的输出不是合法 JSON 对象。');

  const arrayJson = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }),
  });
  assert.equal(arrayJson.status, 'failed');
  assert.equal(arrayJson.message, '环境修复失败：修复脚本的输出不是合法 JSON 对象。');
});

test('修复失败：ok:false 带 message 返回 failed 并保留 notes', async () => {
  const result = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: false,
        message: 'Restore ServiceDll failed: access denied.',
        changes: [{ id: 'termService.serviceDll', ok: false, message: 'Restore ServiceDll failed: access denied.' }],
      }),
      stderr: '',
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, '环境修复失败：Restore ServiceDll failed: access denied.');
  assert.deepEqual(result.notes, ['Restore ServiceDll failed: access denied.']);
});

test('修复边界：ok:true 但 changes 任一项没有明确 ok:true 也不报 repaired', async () => {
  const missingItem = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, changes: [{ id: 'termService.serviceDll', message: 'done' }] }),
      stderr: '',
    }),
  });
  assert.equal(missingItem.status, 'failed');
  assert.equal(missingItem.message, '环境修复失败：改动项 termService.serviceDll 没有明确报告成功。');

  const itemFalse = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        changes: [{ id: 'termService.serviceDll', ok: false, message: 'Restore ServiceDll failed: denied' }],
      }),
      stderr: '',
    }),
  });
  assert.equal(itemFalse.status, 'failed');
  assert.equal(itemFalse.message, '环境修复失败：Restore ServiceDll failed: denied');

  const badItem = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, changes: ['termService.serviceDll'] }), stderr: '' }),
  });
  assert.equal(badItem.status, 'failed');
  assert.equal(badItem.message, '环境修复失败：修复脚本返回了无法识别的改动项。');

  const badChanges = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, changes: 'nope' }), stderr: '' }),
  });
  assert.equal(badChanges.status, 'failed');
  assert.equal(badChanges.message, '环境修复失败：修复脚本返回了无法识别的改动项。');
});

test('修复失败：非零退出返回 failed 文案', async () => {
  const result = await repairSessionEnv({
    confirm: true,
    runRepair: async () => ({ exitCode: 1, stdout: '', stderr: 'child-session-env: -Action repair requires an elevated administrator session.' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.message, '环境修复失败（退出码 1）：child-session-env: -Action repair requires an elevated administrator session.');
});

test('修复失败：change 标记 ok=false 或抛异常都判 failed', async () => {
  const bad = JSON.stringify({ schemaVersion: 1, ok: true, action: 'repair', changes: [{ id: 'x', ok: false, message: '改不动。' }], needsRestart: false });
  const result = await repairSessionEnv({ confirm: true, runRepair: async () => ({ exitCode: 0, stdout: bad, stderr: '' }) });
  assert.equal(result.status, 'failed');
  assert.equal(result.message, '环境修复失败：改不动。');

  const thrown = await repairSessionEnv({
    confirm: true,
    runRepair: async () => {
      throw new Error('boom');
    },
  });
  assert.equal(thrown.status, 'failed');
  assert.equal(thrown.message, '环境修复失败：boom');
});

test('probeSessionEnv：脚本非零退出返回 ok:false 与 probe.failed', async () => {
  const report = await probeSessionEnv({ runProbe: async () => ({ exitCode: 1, stdout: '', stderr: 'bad things' }) });
  assert.equal(report.ok, false);
  assert.equal(report.diagnosis.status, 'blocked');
  assert.equal(report.diagnosis.findings[0].code, 'probe.failed');
  assert.equal(report.diagnosis.findings[0].message, '环境探测脚本失败（退出码 1）：bad things');
  assert.equal(report.error, '环境探测脚本失败（退出码 1）：bad things');
  assert.equal(report.snapshot, null);
});

test('probeSessionEnv：非法 JSON 与抛异常都 ok:false', async () => {
  const badJson = await probeSessionEnv({ runProbe: async () => ({ exitCode: 0, stdout: 'not json', stderr: '' }) });
  assert.equal(badJson.ok, false);
  assert.equal(badJson.error, '环境探测脚本的输出不是合法 JSON。');

  const arrayJson = await probeSessionEnv({ runProbe: async () => ({ exitCode: 0, stdout: '[]', stderr: '' }) });
  assert.equal(arrayJson.ok, false);
  assert.equal(arrayJson.error, '环境探测脚本的输出不是合法 JSON 对象。');

  const thrown = await probeSessionEnv({
    runProbe: async () => {
      throw new Error('spawn boom');
    },
  });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error, '环境探测脚本运行失败：spawn boom');
});

test('probeSessionEnv：缺少明确 ok:true 或 ok:false 时不得报成功', async () => {
  const rawWithoutOk = readyProbe() as Record<string, unknown>;
  delete rawWithoutOk.ok;
  const missing = await probeSessionEnv({ runProbe: async () => ({ exitCode: 0, stdout: JSON.stringify(rawWithoutOk), stderr: '' }) });
  assert.equal(missing.ok, false);
  assert.equal(missing.snapshot, null);
  assert.equal(missing.diagnosis.status, 'blocked');
  assert.equal(missing.error, '环境探测脚本没有明确报告成功（缺少 ok: true）。');

  const stringTrue = readyProbe() as Record<string, unknown>;
  stringTrue.ok = 'true';
  const invalid = await probeSessionEnv({ runProbe: async () => ({ exitCode: 0, stdout: JSON.stringify(stringTrue), stderr: '' }) });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error, '环境探测脚本没有明确报告成功（缺少 ok: true）。');

  const reportedFailure = await probeSessionEnv({
    runProbe: async () => ({ exitCode: 0, stdout: JSON.stringify({ okay: false, ok: false, message: 'WTS query failed.' }), stderr: '' }),
  });
  assert.equal(reportedFailure.ok, false);
  assert.equal(reportedFailure.error, '环境探测失败：WTS query failed.');
});

test('isNativeTermServiceDll：只接受 %SystemRoot%\\System32\\termsrv.dll 的全路径', () => {
  assert.equal(isNativeTermServiceDll('C:\\Windows\\System32\\termsrv.dll', 'C:\\Windows'), true);
  assert.equal(isNativeTermServiceDll('c:/windows/system32/TERMSRV.DLL', 'C:\\Windows'), true);
  assert.equal(isNativeTermServiceDll('"C:\\Windows\\System32\\termsrv.dll"', 'C:\\Windows'), true);
  assert.equal(isNativeTermServiceDll('%SystemRoot%\\System32\\termsrv.dll', 'C:\\Windows'), true);
  assert.equal(isNativeTermServiceDll('%windir%/System32/termsrv.dll', 'C:\\Windows'), true);
  assert.equal(isNativeTermServiceDll('C:\\evil\\system32\\termsrv.dll', 'C:\\Windows'), false);
  assert.equal(isNativeTermServiceDll('C:\\Windows\\System32\\sub\\termsrv.dll', 'C:\\Windows'), false);
  assert.equal(isNativeTermServiceDll('C:\\Windows\\System32\\termsrv.dll.bak', 'C:\\Windows'), false);
  assert.equal(isNativeTermServiceDll('D:\\Windows\\System32\\termsrv.dll', 'C:\\Windows'), false);
  assert.equal(isNativeTermServiceDll('C:\\Windows\\System32\\rdpwrap.dll', 'C:\\Windows'), false);
  assert.equal(isNativeTermServiceDll('', 'C:\\Windows'), false);
  assert.equal(isNativeTermServiceDll('C:\\Windows\\System32\\termsrv.dll', 'C:\\Other'), false);
});

test('伪造 isNative=true 的越权路径仍判非原生并标可修复', () => {
  const probe = readyProbe();
  probe.termServiceDll.raw = 'C:\\evil\\system32\\termsrv.dll';
  probe.termServiceDll.expanded = 'C:\\evil\\system32\\termsrv.dll';
  probe.termServiceDll.isNative = true;
  probe.termServiceDll.rdpWrapperDetected = false;
  const snapshot = normalizeSessionEnvSnapshot(probe);
  assert.equal(snapshot.serviceDll, 'C:\\evil\\system32\\termsrv.dll');
  assert.equal(snapshot.serviceDllIsNative, false);
  assert.equal(snapshot.rdpWrapperDetected, false);
  const diagnosis = diagnoseSessionEnv(probe);
  assert.equal(diagnosis.status, 'needs-repair');
  const dll = finding(diagnosis, 'termService.serviceDll');
  assert.equal(dll.level, 'block');
  assert.equal(dll.repairable, true);
  assert.equal(dll.message, 'TermService 的 ServiceDll 被第三方程序接管（疑似 RDP Wrapper）：C:\\evil\\system32\\termsrv.dll，应恢复为系统原生的 termsrv.dll。');
});
