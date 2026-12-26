param(
    [Parameter(Mandatory = $true)][string]$GuardPath,
    [Parameter(Mandatory = $true)][string]$PayloadBase64,
    [int]$SessionId = 7
)
$ErrorActionPreference = 'Stop'
$fixturePayloadBase64 = $PayloadBase64
$fixtureSessionId = $SessionId
. $GuardPath -Action watch
$PayloadBase64 = $fixturePayloadBase64
$SessionId = $fixtureSessionId
$WindowMs = 0
$PollMs = 0
function Get-ProtectedProcessIds {
    return @{ $PID = $true }
}
$global:Stopped = @()
$global:FakeProcesses = @(
    [pscustomobject]@{ Id = 7001; SessionId = 7; Path = 'C:\Apps\QQ.exe'; ProcessName = 'QQ'; CommandLine = 'QQ.exe' },
    [pscustomobject]@{ Id = 7002; SessionId = 7; Path = 'D:\Other\QQ.exe'; ProcessName = 'QQ'; CommandLine = 'QQ.exe' },
    [pscustomobject]@{ Id = 7003; SessionId = 7; Path = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'; ProcessName = 'powershell'; CommandLine = 'powershell.exe -File C:\Apps\start.ps1' },
    [pscustomobject]@{ Id = 7004; SessionId = 7; Path = 'C:\Apps\QQ.exe'; ProcessName = 'QQ'; CommandLine = 'powershell.exe -File D:\evolution-computer-use\src\desktop\win32.ps1' },
    [pscustomobject]@{ Id = $PID; SessionId = 7; Path = 'C:\Apps\QQ.exe'; ProcessName = 'QQ'; CommandLine = 'QQ.exe' },
    [pscustomobject]@{ Id = 7005; SessionId = 8; Path = 'C:\Apps\QQ.exe'; ProcessName = 'QQ'; CommandLine = 'QQ.exe' }
)
function global:Get-ProcessFake {
    [CmdletBinding()] param()
    return $global:FakeProcesses
}
function global:Stop-ProcessFake {
    [CmdletBinding()] param([Parameter(Position = 0)][int]$Id, [switch]$Force)
    $global:Stopped += $Id
}
Set-Alias -Name Get-Process -Value Get-ProcessFake -Scope Local -Force
Set-Alias -Name Stop-Process -Value Stop-ProcessFake -Scope Local -Force
$getCommand = Get-Command Get-Process
$stopCommand = Get-Command Stop-Process
if ($getCommand.CommandType -ne 'Alias' -or $getCommand.Definition -ne 'Get-ProcessFake') { throw 'Get-Process fake alias was not installed' }
if ($stopCommand.CommandType -ne 'Alias' -or $stopCommand.Definition -ne 'Stop-ProcessFake') { throw 'Stop-Process fake alias was not installed' }
$sw = New-Object System.IO.StringWriter
$oldOut = [Console]::Out
[Console]::SetOut($sw)
try { Invoke-WatchAction } finally { [Console]::SetOut($oldOut) }
$guardText = $sw.ToString().Trim()
$guard = $guardText | ConvertFrom-Json
[pscustomobject]@{ guard = $guard; stopped = @($global:Stopped) } | ConvertTo-Json -Depth 10 -Compress
