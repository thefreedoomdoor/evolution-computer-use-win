# spike/child-session/launch-in-session.ps1
# Spike helper: start a PowerShell script (for example win32.ps1 -Pipe <name> -Key <key>) inside a
# Windows child session, using a one-shot Task Scheduler task running as SYSTEM.
#
# Why SYSTEM: CreateProcessAsUser / WTSQueryUserToken need SeTcbPrivilege / SeAssignPrimaryToken,
# which a normal elevated Administrator token does not hold. The one-shot SYSTEM task hands it
# to this same script with -AsSystem, which then launches the target script into the session.
#
# REQUIRES an elevated (Administrator) PowerShell to start. Intended for a disposable VM only.
# Usage:
#   powershell -ExecutionPolicy Bypass -File spike\child-session\launch-in-session.ps1 `
#       -SessionId 2 -ScriptPath D:\evolution-computer-use\spike\child-session\spike-target.ps1
#   powershell -ExecutionPolicy Bypass -File spike\child-session\launch-in-session.ps1 `
#       -SessionId 2 -ScriptPath D:\evolution-computer-use\src\desktop\win32.ps1 `
#       -ScriptArgs "-Pipe evolution-cu-spike-... -Key ..."
param(
  [Parameter(Mandatory=$true)][int]$SessionId,
  [Parameter(Mandatory=$true)][string]$ScriptPath,
  [string]$ScriptArgs = '',
  [switch]$AsSystem,
  [string]$ResultFile = '',
  [int]$WaitSeconds = 30
)
$ErrorActionPreference = 'Stop'

if ($AsSystem) {
  if (-not $ResultFile) { $ResultFile = Join-Path $env:TEMP 'ecu-session-launch-result.txt' }
  try {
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
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TOKEN_PRIVILEGES newState, int len, IntPtr prev, IntPtr retLen);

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
    $workDir = Split-Path -Parent $ScriptPath
    $result = [SessionLaunchNative]::Launch([uint32]$SessionId, $cmd, $workDir)
  } catch {
    $result = 'FAIL: ' + $_.Exception.Message
  }
  [System.IO.File]::WriteAllText($ResultFile, $result, [System.Text.Encoding]::UTF8)
  if ($result.StartsWith('OK')) { exit 0 } else { exit 1 }
}

# --- elevated (Administrator) caller path: make a one-shot SYSTEM task that runs this script with -AsSystem ---
$isAdmin = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Error 'Run this from an elevated PowerShell (Administrator).'; exit 1 }
$ScriptPath = (Resolve-Path -LiteralPath $ScriptPath).Path
if (-not $ResultFile) {
  $ResultFile = Join-Path $env:TEMP ('ecu-session-launch-' + [guid]::NewGuid().ToString('N') + '.txt')
}
$taskName = 'ECU-ChildSession-Spike-' + [guid]::NewGuid().ToString('N').Substring(0, 8)

# Everything on the /TR line must be a no-space path: quoting inside /TR is what breaks. So stage this
# script and the target under C:\ecuspy (no spaces), and pass only unquoted values.
$stage = 'C:\ecuspy'
New-Item -ItemType Directory -Force -Path $stage | Out-Null
$stagedSelf = Join-Path $stage 'launch.ps1'
Copy-Item -LiteralPath $PSCommandPath -Destination $stagedSelf -Force
$stagedTarget = Join-Path $stage (Split-Path -Leaf $ScriptPath)
if ($ScriptPath -ne $stagedTarget) { Copy-Item -LiteralPath $ScriptPath -Destination $stagedTarget -Force }
$stagedResult = Join-Path $stage ('res-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.txt')
Remove-Item -LiteralPath $stagedResult -Force -ErrorAction SilentlyContinue
$scriptArgsForCmd = if ($ScriptArgs) { ' -ScriptArgs ' + $ScriptArgs } else { '' }
$tr = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + $stagedSelf + ' -AsSystem -SessionId ' + $SessionId + ' -ScriptPath ' + $stagedTarget + ' -ResultFile ' + $stagedResult + $scriptArgsForCmd

try {
  # /RU SYSTEM (/SC ONCE) creates the SYSTEM principal reliably; the XML LogonType=ServiceAccount form is
  # rejected on some builds ("task XML contains a value which is incorrectly formatted or out of range").
  & schtasks.exe /Create /TN $taskName /TR $tr /SC ONCE /ST 23:59 /RU SYSTEM /RL HIGHEST /F 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Error ("schtasks /Create failed (" + $LASTEXITCODE + ")"); exit 1 }
  & schtasks.exe /Run /TN $taskName 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { Write-Error ("schtasks /Run failed (" + $LASTEXITCODE + ")"); exit 1 }
  $deadline = (Get-Date).AddSeconds($WaitSeconds)
  while (-not (Test-Path -LiteralPath $stagedResult) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
  if (-not (Test-Path -LiteralPath $stagedResult)) {
    Write-Error ("timed out after " + $WaitSeconds + "s waiting for the SYSTEM launcher result")
    exit 1
  }
  $result = Get-Content -LiteralPath $stagedResult -Raw -Encoding UTF8
  Write-Output $result
  if ($result -and $result.StartsWith('OK')) { exit 0 } else { exit 1 }
} finally {
  & schtasks.exe /Delete /TN $taskName /F 2>&1 | Out-Null
  Remove-Item -LiteralPath $stagedResult -Force -ErrorAction SilentlyContinue
}
