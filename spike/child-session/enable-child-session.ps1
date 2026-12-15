# spike/child-session/enable-child-session.ps1
# Spike helper: enable (or disable) Windows Child Sessions and start the services they need.
# REQUIRES an elevated (Administrator) PowerShell. Changes system state; a reboot is usually
# required. Intended for a disposable VM only -- do NOT run on a real work machine without a snapshot.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File spike\child-session\enable-child-session.ps1 -WhatIf
#   powershell -ExecutionPolicy Bypass -File spike\child-session\enable-child-session.ps1
#   powershell -ExecutionPolicy Bypass -File spike\child-session\enable-child-session.ps1 -Disable
param([switch]$Disable, [switch]$WhatIf, [switch]$SkipServices)
$ErrorActionPreference = 'Stop'

$isAdmin = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$enable = -not $Disable

if ($WhatIf) {
  Write-Output ("WHATIF: WTSEnableChildSessions({0}); services touched: {1}; a reboot is usually required." -f $enable, (-not $SkipServices))
  exit 0
}
if (-not $isAdmin) {
  Write-Error 'Run this from an elevated PowerShell (Administrator).'
  exit 1
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ChildSessionEnableNative {
  [DllImport("wtsapi32.dll", SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool WTSEnableChildSessions([MarshalAs(UnmanagedType.Bool)] bool enable);
}
'@

$ok = [ChildSessionEnableNative]::WTSEnableChildSessions($enable)
if (-not $ok) {
  $err = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  Write-Error ("WTSEnableChildSessions({0}) failed, Win32 error {1}" -f $enable, $err)
  exit 1
}
Write-Output ("OK: WTSEnableChildSessions({0}) = true" -f $enable)

if ($enable -and -not $SkipServices) {
  $ts = Get-Service -Name TermService -ErrorAction SilentlyContinue
  if ($ts) {
    try { Set-Service -Name TermService -StartupType Manual -ErrorAction Stop } catch { Write-Output ("WARN: Set-Service TermService: " + $_.Exception.Message) }
    if ((Get-Service -Name TermService).Status -ne 'Running') {
      try { Start-Service -Name TermService -ErrorAction Stop; Write-Output 'OK: TermService started' } catch { Write-Output ("WARN: Start-Service TermService: " + $_.Exception.Message) }
    }
  } else { Write-Output 'WARN: TermService not found' }

  $sc = Get-Service -Name Schedule -ErrorAction SilentlyContinue
  if ($sc) {
    try { Set-Service -Name Schedule -StartupType Automatic -ErrorAction Stop } catch { Write-Output ("WARN: Set-Service Schedule: " + $_.Exception.Message) }
    if ((Get-Service -Name Schedule).Status -ne 'Running') {
      try { Start-Service -Name Schedule -ErrorAction Stop; Write-Output 'OK: Schedule started' } catch { Write-Output ("WARN: Start-Service Schedule: " + $_.Exception.Message) }
    }
  } else { Write-Output 'WARN: Schedule not found' }
}

Write-Output 'NEXT: reboot Windows, then re-run scripts\probe-child-session.ps1. Connect a loopback RDP child session (see spike\child-session\README.md).'
exit 0
