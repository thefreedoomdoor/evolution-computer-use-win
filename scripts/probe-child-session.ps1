# scripts/probe-child-session.ps1
# READ-ONLY feasibility probe for a Windows Child Session (the ok-manager "sub-session" idea).
# It does NOT call WTSEnableChildSessions, does NOT change services or the registry, does NOT
# start Remote Desktop, does NOT store credentials and does NOT send any input. Safe to run.
#
# Usage:  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\probe-child-session.ps1 [-AsJson]
param([switch]$AsJson)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WtsProbe {
  [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)] public static extern IntPtr LoadLibrary(string name);
  [DllImport("kernel32", CharSet=CharSet.Ansi, SetLastError=true)] public static extern IntPtr GetProcAddress(IntPtr module, string name);
  [DllImport("kernel32")] public static extern uint GetCurrentProcessId();
  [DllImport("kernel32")] public static extern bool ProcessIdToSessionId(uint pid, out uint sid);
  [DllImport("wtsapi32", SetLastError=true)] public static extern bool WTSGetChildSessionId(out uint id);
  [DllImport("wtsapi32", SetLastError=true)] public static extern bool WTSIsChildSessionsEnabled(out bool enabled);
}
'@

function HasExport([IntPtr]$module, [string]$name) {
  if ($module -eq [IntPtr]::Zero) { return $false }
  return ([WtsProbe]::GetProcAddress($module, $name) -ne [IntPtr]::Zero)
}

$wts = [WtsProbe]::LoadLibrary('wtsapi32.dll')
$hasChildApi = HasExport $wts 'WTSGetChildSessionId'
$hasEnableApi = HasExport $wts 'WTSEnableChildSessions'
$hasQueryTokenApi = HasExport $wts 'WTSQueryUserToken'
$hasIsEnabledApi = HasExport $wts 'WTSIsChildSessionsEnabled'

$os = [Environment]::OSVersion.Version
$is64 = [Environment]::Is64BitOperatingSystem

$cv = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction SilentlyContinue
$productName = if ($cv) { [string]$cv.ProductName } else { '' }
$edition = if ($cv) { [string]$cv.EditionID } else { '' }
$build = if ($cv) { [string]$cv.CurrentBuild } else { '' }
$isHome = ($edition -match 'Core') -or ($productName -match 'Home')

$services = [ordered]@{}
foreach ($name in @('TermService', 'Schedule')) {
  $s = Get-Service -Name $name -ErrorAction SilentlyContinue
  if ($s) { $services[$name] = [ordered]@{ status = [string]$s.Status; startType = [string]$s.StartType } }
  else { $services[$name] = $null }
}

$policyPath = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services'
$policies = [ordered]@{}
if (Test-Path $policyPath) {
  $p = Get-ItemProperty -Path $policyPath -ErrorAction SilentlyContinue
  foreach ($n in @('fDenyTSConnections', 'bEnumerateHWBeforeSW', 'SecurityLayer', 'UserAuthentication')) {
    if ($p -and ($p.PSObject.Properties.Name -contains $n)) { $policies[$n] = $p.$n }
  }
}

$mstscax = Test-Path (Join-Path $env:SystemRoot 'System32\mstscax.dll')

$sessionId = 0
[void][WtsProbe]::ProcessIdToSessionId([WtsProbe]::GetCurrentProcessId(), [ref]$sessionId)

$childSessionId = $null
if ($hasChildApi) {
  try {
    $cid = 0
    if ([WtsProbe]::WTSGetChildSessionId([ref]$cid)) { $childSessionId = $cid }
  } catch { $childSessionId = 'error' }
}

$childEnabled = $null
if ($hasIsEnabledApi) {
  try {
    $enabled = $false
    if ([WtsProbe]::WTSIsChildSessionsEnabled([ref]$enabled)) { $childEnabled = $enabled }
  } catch { $childEnabled = 'error' }
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
$elevated = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

$osSupported = $is64 -and ($os -ge [Version]'6.2') -and $hasChildApi

$report = [ordered]@{
  os = [ordered]@{
    version = $os.ToString()
    is64Bit = $is64
    productName = $productName
    editionId = $edition
    build = $build
    looksHome = $isHome
  }
  apis = [ordered]@{
    wtsapi32 = ($wts -ne [IntPtr]::Zero)
    WTSGetChildSessionId = $hasChildApi
    WTSEnableChildSessions = $hasEnableApi
    WTSQueryUserToken = $hasQueryTokenApi
    WTSIsChildSessionsEnabled = $hasIsEnabledApi
  }
  services = $services
  policies = $policies
  mstscaxPresent = $mstscax
  currentSessionId = $sessionId
  childSessionId = $childSessionId
  childSessionsEnabled = $childEnabled
  elevated = $elevated
  osSupported = $osSupported
  notes = @(
    'Account password required (Windows Hello PIN / fingerprint / face is not accepted).',
    'Passwordless Microsoft accounts and empty-password accounts need changes before this can work.',
    'This probe does not enable child sessions, change services/registry, start RDP, store credentials, or send input.',
    'Recommended: Windows 10/11 Pro/Enterprise/Education. Home may work but is unsupported.',
    'Launching a helper inside the session needs an administrator/SYSTEM token path (duplicate token or scheduled task).'
  )
}

if ($AsJson) {
  $report | ConvertTo-Json -Depth 6
  exit 0
}

Write-Output '=== Windows Child Session feasibility probe (read-only) ==='
Write-Output ("OS                    : {0} (64-bit: {1}) build {2}" -f $report.os.version, $report.os.is64Bit, $report.os.build)
Write-Output ("Edition               : {0} / {1}{2}" -f $report.os.productName, $report.os.editionId, $(if ($report.os.looksHome) { ' (looks like Home)' } else { '' }))
Write-Output ("wtsapi32 loaded       : {0}" -f $report.apis.wtsapi32)
Write-Output ("WTSGetChildSessionId  : {0}" -f $report.apis.WTSGetChildSessionId)
Write-Output ("WTSEnableChildSessions: {0}" -f $report.apis.WTSEnableChildSessions)
Write-Output ("WTSQueryUserToken     : {0}" -f $report.apis.WTSQueryUserToken)
foreach ($k in $services.Keys) {
  $v = $services[$k]
  if ($v) { Write-Output ("Service {0,-12}: {1} / {2}" -f $k, $v.status, $v.startType) }
  else { Write-Output ("Service {0,-12}: not found" -f $k) }
}
if ($policies.Count -gt 0) {
  foreach ($k in $policies.Keys) { Write-Output ("Policy {0,-20}: {1}" -f $k, $policies[$k]) }
} else {
  Write-Output 'Policy (Terminal Services): no policy key / no values read'
}
Write-Output ("mstscax.dll present   : {0}" -f $report.mstscaxPresent)
Write-Output ("Current session id    : {0}" -f $report.currentSessionId)
Write-Output ("Child session id      : {0}" -f $(if ($null -eq $report.childSessionId) { 'none / not available' } else { [string]$report.childSessionId }))
Write-Output ("Child sessions enabled: {0}" -f $(if ($null -eq $report.childSessionsEnabled) { 'unknown / API missing' } else { [string]$report.childSessionsEnabled }))
Write-Output ("Running elevated      : {0}" -f $report.elevated)
Write-Output ("OS-level support      : {0}" -f $(if ($osSupported) { 'yes (still needs password, services, policy and an admin token path)' } else { 'NO - needs 64-bit Windows 8+ with WTSGetChildSessionId' }))
Write-Output ''
Write-Output 'Notes:'
foreach ($n in $report.notes) { Write-Output ("- {0}" -f $n) }
exit 0