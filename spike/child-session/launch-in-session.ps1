# spike/child-session/launch-in-session.ps1
# Spike helper: start a PowerShell script (for example win32.ps1 -Pipe <name> -Key <key>, or a wrapper script
# from pipe-smoke.mjs) inside a Windows child session, using a one-shot SYSTEM scheduled task.
#
# Why SYSTEM: CreateProcessAsUser / WTSQueryUserToken need SeTcbPrivilege / SeAssignPrimaryToken,
# which a normal elevated Administrator token does not hold. The one-shot SYSTEM task runs this
# script with -AsSystem -StagedJob <json>, which then launches the target script into the session.
#
# Why -JobFile / -StagedJob:
# 1) Keep the pipe server in a NON-elevated (medium IL) Node process so a medium-IL helper inside the
#    child session can connect to the named pipe; run this launcher separately in an elevated shell.
# 2) Passing -StagedJob (a no-space JSON path under StageDir) avoids schtasks /TR quoting bugs,
#    the 261-char /TR length limit, PowerShell -ScriptArgs splitting, and putting keys in task XML.
#
# Usage (elevated PowerShell):
#   powershell -ExecutionPolicy Bypass -File spike\child-session\launch-in-session.ps1 `
#       -JobFile C:\Users\...\Temp\ecu-child-session-job.json
#   powershell -ExecutionPolicy Bypass -File spike\child-session\launch-in-session.ps1 `
#       -SessionId 4 -ScriptPath D:\evolution-computer-use\spike\child-session\spike-target.ps1
param(
  [int]$SessionId = 0,
  [string]$ScriptPath = '',
  [string]$ScriptArgs = '',
  [string]$JobFile = '',
  [string]$WorkDir = '',
  [string]$StageDir = 'C:\ecuspy',
  [switch]$AsSystem,
  [string]$StagedJob = '',
  [string]$ResultFile = '',
  [int]$WaitSeconds = 30
)
$ErrorActionPreference = 'Stop'

function Write-Utf8NoBom([string]$Path, [string]$Text) {
  [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding $false))
}

function Invoke-Schtasks([string[]]$SchArgs) {
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $out = (& schtasks.exe @SchArgs 2>&1 | Out-String)
    return @{ code = $LASTEXITCODE; text = $out.Trim() }
  } finally {
    $ErrorActionPreference = $prev
  }
}

if ($AsSystem) {
  if ($StagedJob) {
    $spec = Get-Content -LiteralPath $StagedJob -Raw -Encoding UTF8 | ConvertFrom-Json
    $SessionId = [int]$spec.sessionId
    $ScriptPath = [string]$spec.scriptPath
    $ScriptArgs = if ($null -ne $spec.scriptArgs) { [string]$spec.scriptArgs } else { '' }
    $WorkDir = if ($null -ne $spec.workDir) { [string]$spec.workDir } else { '' }
    $ResultFile = if ($null -ne $spec.resultFile) { [string]$spec.resultFile } else { $ResultFile }
  }
  if (-not $ResultFile) { $ResultFile = Join-Path $env:TEMP 'ecu-session-launch-result.txt' }
  try {
    if ($SessionId -le 0) { throw 'SessionId must be a positive integer.' }
    if (-not $ScriptPath) { throw 'ScriptPath is required.' }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class SessionLaunchNative {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  public struct WTS_PROCESS_INFOW { public uint SessionId; public uint ProcessId; public IntPtr pProcessName; public IntPtr pUserSid; }
  [StructLayout(LayoutKind.Sequential)] public struct LUID { public uint LowPart; public int HighPart; }
  [StructLayout(LayoutKind.Sequential)] public struct LUID_AND_ATTRIBUTES { public LUID Luid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)] public struct TOKEN_PRIVILEGES { public uint PrivilegeCount; public LUID_AND_ATTRIBUTES Privilege; }

  [DllImport("wtsapi32.dll", SetLastError=true)] static extern bool WTSQueryUserToken(uint SessionId, out IntPtr Token);
  [DllImport("wtsapi32.dll", SetLastError=true)] static extern bool WTSEnumerateProcessesW(IntPtr hServer, uint Reserved, uint Version, out IntPtr ppProcessInfo, out uint pCount);
  [DllImport("wtsapi32.dll", SetLastError=true)] static extern void WTSFreeMemory(IntPtr pMemory);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr hProcess, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool DuplicateTokenEx(IntPtr hExistingToken, uint dwDesiredAccess, IntPtr lpTokenAttributes, int ImpersonationLevel, int TokenType, out IntPtr phNewToken);
  [DllImport("userenv.dll", SetLastError=true)] static extern bool CreateEnvironmentBlock(out IntPtr lpEnvironment, IntPtr hToken, bool bInherit);
  [DllImport("userenv.dll", SetLastError=true)] static extern bool DestroyEnvironmentBlock(IntPtr lpEnvironment);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern bool CreateProcessAsUserW(IntPtr hToken, string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool LookupPrivilegeValue(string host, string name, out LUID luid);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TOKEN_PRIVILEGES newState, int len, IntPtr prev, IntPtr retLen);

  static void EnablePrivilege(string name) {
    IntPtr tok;
    if (!OpenProcessToken(GetCurrentProcess(), 0x0020u | 0x0008u, out tok)) return;
    try {
      LUID luid;
      if (!LookupPrivilegeValue(null, name, out luid)) return;
      TOKEN_PRIVILEGES tp = new TOKEN_PRIVILEGES();
      tp.PrivilegeCount = 1;
      tp.Privilege.Luid = luid;
      tp.Privilege.Attributes = 0x0002u; // SE_PRIVILEGE_ENABLED
      AdjustTokenPrivileges(tok, false, ref tp, Marshal.SizeOf(typeof(TOKEN_PRIVILEGES)), IntPtr.Zero, IntPtr.Zero);
    } finally { CloseHandle(tok); }
  }

  static string TryCreate(IntPtr token, string commandLine, string workDir, string via) {
    IntPtr env = IntPtr.Zero;
    bool haveEnv = CreateEnvironmentBlock(out env, token, false);
    STARTUPINFO si = new STARTUPINFO();
    si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
    si.lpDesktop = "winsta0\\default";
    PROCESS_INFORMATION pi;
    bool ok = CreateProcessAsUserW(token, null, commandLine, IntPtr.Zero, IntPtr.Zero, false, 0x00000400u | 0x08000000u, haveEnv ? env : IntPtr.Zero, workDir, ref si, out pi);
    int err = ok ? 0 : Marshal.GetLastWin32Error();
    if (haveEnv) DestroyEnvironmentBlock(env);
    if (ok) {
      int pid = pi.dwProcessId;
      CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
      return "OK pid=" + pid + " via=" + via;
    }
    return "FAIL via=" + via + " win32=" + err + " " + new Win32Exception(err).Message;
  }

  static string LaunchFromToken(IntPtr token, string commandLine, string workDir) {
    IntPtr primary;
    if (DuplicateTokenEx(token, 0x02000000u, IntPtr.Zero, 2, 1, out primary)) {
      try { return TryCreate(primary, commandLine, workDir, "dup"); } finally { CloseHandle(primary); }
    }
    return TryCreate(token, commandLine, workDir, "raw");
  }

  public static string Launch(uint sessionId, string commandLine, string workDir) {
    EnablePrivilege("SeDebugPrivilege");
    EnablePrivilege("SeAssignPrimaryTokenPrivilege");
    EnablePrivilege("SeIncreaseQuotaPrivilege");
    EnablePrivilege("SeTcbPrivilege");
    IntPtr wts;
    if (WTSQueryUserToken(sessionId, out wts) && wts != IntPtr.Zero) {
      try {
        string r = LaunchFromToken(wts, commandLine, workDir);
        if (r.StartsWith("OK")) return r;
      } finally { CloseHandle(wts); }
    }
    IntPtr pInfo; uint count;
    if (WTSEnumerateProcessesW(IntPtr.Zero, 0, 1, out pInfo, out count)) {
      try {
        int size = Marshal.SizeOf(typeof(WTS_PROCESS_INFOW));
        for (uint i = 0; i < count; i++) {
          WTS_PROCESS_INFOW p = (WTS_PROCESS_INFOW)Marshal.PtrToStructure(new IntPtr(pInfo.ToInt64() + (long)i * size), typeof(WTS_PROCESS_INFOW));
          if (p.SessionId != sessionId || p.ProcessId == 0) continue;
          IntPtr hp = OpenProcess(0x1000u, false, p.ProcessId);
          if (hp == IntPtr.Zero) continue;
          try {
            IntPtr tok;
            if (!OpenProcessToken(hp, 0x0002u | 0x0008u, out tok)) continue;
            try {
              string r = LaunchFromToken(tok, commandLine, workDir);
              if (r.StartsWith("OK")) return r;
            } finally { CloseHandle(tok); }
          } finally { CloseHandle(hp); }
        }
      } finally { WTSFreeMemory(pInfo); }
    }
    return "FAIL: WTSQueryUserToken and token duplication both failed for session " + sessionId;
  }
}
'@
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path $psExe)) { $psExe = 'powershell.exe' }
    $cmd = '"' + $psExe + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $ScriptPath + '"'
    if ($ScriptArgs) { $cmd = $cmd + ' ' + $ScriptArgs }
    if (-not $WorkDir) { $WorkDir = Split-Path -Parent $ScriptPath }
    $result = [SessionLaunchNative]::Launch([uint32]$SessionId, $cmd, $WorkDir)
  } catch {
    $result = 'FAIL: ' + $_.Exception.Message
  }
  Write-Utf8NoBom $ResultFile $result
  if ($result.StartsWith('OK')) { exit 0 } else { exit 1 }
}

# --- Elevated (Administrator) caller path: stage a no-space job JSON and trigger a one-shot SYSTEM task ---
$isAdmin = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Error 'Run this from an elevated PowerShell (Administrator).'; exit 1 }

if ($JobFile) {
  $JobFile = (Resolve-Path -LiteralPath $JobFile).Path
  $job = Get-Content -LiteralPath $JobFile -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($SessionId -le 0 -and $null -ne $job.sessionId) { $SessionId = [int]$job.sessionId }
  if (-not $ScriptPath) {
    if ($job.wrapper) { $ScriptPath = [string]$job.wrapper }
    elseif ($job.scriptPath) { $ScriptPath = [string]$job.scriptPath }
  }
  if (-not $ScriptArgs -and $null -ne $job.scriptArgs) { $ScriptArgs = [string]$job.scriptArgs }
  if (-not $WorkDir -and $job.workDir) { $WorkDir = [string]$job.workDir }
}

if ($SessionId -le 0) { Write-Error 'Provide a positive -SessionId (or -JobFile with sessionId > 0).'; exit 1 }
if (-not $ScriptPath) { Write-Error 'Provide -ScriptPath (or -JobFile with wrapper/scriptPath).'; exit 1 }
if ($StageDir -match '\s') { Write-Error ('StageDir must not contain whitespace: ' + $StageDir); exit 1 }

$ScriptPath = (Resolve-Path -LiteralPath $ScriptPath).Path
if (-not $WorkDir) { $WorkDir = Split-Path -Parent $ScriptPath }

New-Item -ItemType Directory -Force -Path $StageDir | Out-Null
$stagedSelf = Join-Path $StageDir 'launch.ps1'
if ($PSCommandPath -ne $stagedSelf) { Copy-Item -LiteralPath $PSCommandPath -Destination $stagedSelf -Force }

$runId = [guid]::NewGuid().ToString('N').Substring(0, 8)
$taskName = 'ECU-ChildSession-Spike-' + $runId
$stagedResult = Join-Path $StageDir ('res-' + $runId + '.txt')
$stagedJobPath = Join-Path $StageDir ('job-' + $runId + '.json')
Remove-Item -LiteralPath $stagedResult, $stagedJobPath -Force -ErrorAction SilentlyContinue

$jobPayload = @{
  sessionId = $SessionId
  scriptPath = $ScriptPath
  scriptArgs = $ScriptArgs
  workDir = $WorkDir
  resultFile = $stagedResult
} | ConvertTo-Json -Compress
Write-Utf8NoBom $stagedJobPath $jobPayload

# No quotes and no spaces on /TR: schtasks /TR is kept short (~135 chars) and free of secret arguments.
$tr = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + $stagedSelf + ' -AsSystem -StagedJob ' + $stagedJobPath

try {
  # /RU SYSTEM (/SC ONCE) creates the SYSTEM principal reliably; the XML LogonType=ServiceAccount form is
  # rejected on some builds ("task XML contains a value which is incorrectly formatted or out of range").
  $c = Invoke-Schtasks @('/Create', '/TN', $taskName, '/TR', $tr, '/SC', 'ONCE', '/ST', '23:59', '/RU', 'SYSTEM', '/RL', 'HIGHEST', '/F')
  if ($c.code -ne 0) { Write-Error ('schtasks /Create failed (' + $c.code + '): ' + $c.text); exit 1 }
  $r = Invoke-Schtasks @('/Run', '/TN', $taskName)
  if ($r.code -ne 0) { Write-Error ('schtasks /Run failed (' + $r.code + '): ' + $r.text); exit 1 }

  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  while (-not (Test-Path -LiteralPath $stagedResult) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
  if (-not (Test-Path -LiteralPath $stagedResult)) {
    Write-Error ('timed out after ' + $WaitSeconds + 's waiting for the SYSTEM launcher result')
    exit 1
  }
  $result = (Get-Content -LiteralPath $stagedResult -Raw -Encoding UTF8).Trim()
  if ($ResultFile) { Write-Utf8NoBom $ResultFile $result }
  Write-Output $result
  if ($result -and $result.StartsWith('OK')) { exit 0 } else { exit 1 }
} finally {
  [void](Invoke-Schtasks @('/Delete', '/TN', $taskName, '/F'))
  Remove-Item -LiteralPath $stagedResult, $stagedJobPath -Force -ErrorAction SilentlyContinue
}
