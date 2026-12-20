#requires -Version 5.1
<#
session-startup-guard.ps1 - v24 read-only child-session startup guard.

  -Action enumerate  Read-only report of user autostart sources plus machine
                     sources, scheduled tasks and auto services.
  -Action watch      Poll processes in one Windows session (SessionId) and
                     stop only processes whose name/path matches a target.

Never writes the registry, startup folders, services or scheduled tasks.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('enumerate', 'watch')]
    [string]$Action,
    [string]$PayloadBase64 = '',
    [int]$SessionId = 0,
    [int]$WindowMs = 20000,
    [int]$PollMs = 200
)

$ErrorActionPreference = 'Stop'

$script:HkcuRunKey = 'Software\Microsoft\Windows\CurrentVersion\Run'
$script:HkcuRunOnceKey = 'Software\Microsoft\Windows\CurrentVersion\RunOnce'
$script:HkcuApprovedRunKey = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$script:HkcuApprovedStartupFolderKey = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'
$script:MachineWowRunKey = 'Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'

function Write-JsonResult {
    param($Payload)
    $json = $Payload | ConvertTo-Json -Depth 10 -Compress
    [Console]::Out.WriteLine($json)
}

function Read-ApprovedSubKey {
    param([string]$KeyPath)
    if ([string]::IsNullOrWhiteSpace($KeyPath)) { return $null }
    $normalized = $KeyPath.Trim()
    if ($normalized.StartsWith('HKCU\', [System.StringComparison]::OrdinalIgnoreCase)) {
        $normalized = $normalized.Substring(5)
    }
    foreach ($allowed in $script:ApprovedKeys) {
        if ($normalized -ieq $allowed) { return $allowed }
    }
    return $null
}

function Read-RegistryValues {
    param([string]$SubKey, [string]$Hive = 'CurrentUser')
    $rows = @()
    $root = [Microsoft.Win32.Registry]::CurrentUser
    if ($Hive -eq 'LocalMachine') { $root = [Microsoft.Win32.Registry]::LocalMachine }
    $key = $null
    try { $key = $root.OpenSubKey($SubKey) } catch { return @() }
    if ($null -eq $key) { return @() }
    try {
        foreach ($name in $key.GetValueNames()) {
            $value = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $rows += @{ name = $name; command = [string]$value }
        }
    } finally { $key.Close() }
    return $rows
}

function Read-ApprovedValues {
    param([string]$SubKey)
    $rows = @()
    $key = $null
    try { $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($SubKey) } catch { return @() }
    if ($null -eq $key) { return @() }
    try {
        foreach ($name in $key.GetValueNames()) {
            $value = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $bytes = $null
            if ($value -is [byte[]]) { $bytes = [Convert]::ToBase64String($value) }
            $rows += @{ name = $name; bytes = $bytes }
        }
    } finally { $key.Close() }
    return $rows
}

function Get-FolderEntries {
    param([string]$Folder)
    $rows = @()
    if ([string]::IsNullOrWhiteSpace($Folder)) { return @() }
    if (-not (Test-Path -LiteralPath $Folder)) { return @() }
    try {
        foreach ($file in @(Get-ChildItem -LiteralPath $Folder -File -ErrorAction SilentlyContinue)) {
            $ext = $file.Extension.ToLowerInvariant()
            if ($ext -eq '.lnk' -or $ext -eq '.url') {
                $rows += @{ name = $file.Name; path = $file.FullName }
            }
        }
    } catch { }
    return $rows
}

function Get-AutostartEnumerate {
    $warnings = @()
    $userStartup = [Environment]::GetFolderPath('Startup')
    $commonStartup = ''
    if (-not [string]::IsNullOrWhiteSpace($env:ProgramData)) {
        $commonStartup = Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs\StartUp'
    }
    $taskRows = @()
    try {
        if ($null -ne (Get-Command Get-ScheduledTask -ErrorAction SilentlyContinue)) {
            foreach ($task in @(Get-ScheduledTask -ErrorAction SilentlyContinue)) {
                $hasLogonTrigger = $false
                foreach ($trigger in @($task.Triggers)) {
                    if ($null -ne $trigger) {
                        $className = [string]$trigger.CimClass.CimClassName
                        if ($className -match 'LogonTrigger|BootTrigger') { $hasLogonTrigger = $true }
                    }
                }
                if (-not $hasLogonTrigger) { continue }
                $authorText = [string]$task.Author
                $pathText = [string]$task.TaskPath
                if ($authorText -like '*Microsoft*' -or $pathText -like '\Microsoft\Windows\*') { continue }
                $taskRows += @{ name = [string]$task.TaskName; path = $pathText; enabled = ($task.State -ne 'Disabled'); publisher = $authorText }
            }
        }
    } catch { $warnings += ('Scheduled task enumeration failed: ' + $_.Exception.Message) }
    $svcRows = @()
    try {
        $svcRows = @(Get-CimInstance -ClassName Win32_Service -Filter "StartMode='Auto'" -ErrorAction Stop | ForEach-Object { @{ name = [string]$_.Name; displayName = [string]$_.DisplayName; startMode = [string]$_.StartMode } })
    } catch { $warnings += ('Service enumeration failed: ' + $_.Exception.Message) }
    return [ordered]@{
        ok = $true
        warnings = @($warnings)
        userRun = @(Read-RegistryValues -SubKey $script:HkcuRunKey)
        userRunOnce = @(Read-RegistryValues -SubKey $script:HkcuRunOnceKey)
        userStartupFolder = @(Get-FolderEntries -Folder $userStartup)
        approvedRun = @(Read-ApprovedValues -SubKey $script:HkcuApprovedRunKey)
        approvedStartupFolder = @(Read-ApprovedValues -SubKey $script:HkcuApprovedStartupFolderKey)
        machineRun = @(Read-RegistryValues -SubKey $script:HkcuRunKey -Hive 'LocalMachine') + @(Read-RegistryValues -SubKey $script:MachineWowRunKey -Hive 'LocalMachine')
        machineRunOnce = @(Read-RegistryValues -SubKey $script:HkcuRunOnceKey -Hive 'LocalMachine')
        machineStartupFolder = @(Get-FolderEntries -Folder $commonStartup)
        scheduledTasks = @($taskRows)
        services = @($svcRows)
        uwpStartupTasks = @()
    }
}

function Get-WatchTargets {
    if ([string]::IsNullOrWhiteSpace($PayloadBase64)) { return @() }
    $json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PayloadBase64))
    $payload = $json | ConvertFrom-Json
    if ($null -eq $payload) { return @() }
    return @($payload.targets)
}

function Test-ProcessTarget {
    param($Process, $Targets)
    $pathText = ''
    try { $pathText = [string]$Process.Path } catch { }
    $leaf = ''
    if (-not [string]::IsNullOrWhiteSpace($pathText)) {
        try { $leaf = [System.IO.Path]::GetFileName($pathText).ToLowerInvariant() } catch { }
    }
    $pname = [string]$Process.ProcessName
    foreach ($t in $Targets) {
        foreach ($n in @($t.names)) {
            $nameText = [string]$n
            if ($nameText.Length -eq 0) { continue }
            if ($leaf -ne '' -and $leaf -eq $nameText.ToLowerInvariant()) { return [string]$t.id }
            $stem = $nameText.ToLowerInvariant()
            if ($stem.EndsWith('.exe')) { $stem = $stem.Substring(0, $stem.Length - 4) }
            if ($pname.ToLowerInvariant() -eq $stem) { return [string]$t.id }
        }
    }
    return $null
}

function Invoke-WatchAction {
    $targets = @()
    try { $targets = @(Get-WatchTargets) } catch {
        Write-JsonResult ([ordered]@{ ok = $false; action = 'watch'; error = $_.Exception.Message })
        return
    }
    if ($SessionId -le 0) {
        Write-JsonResult ([ordered]@{ ok = $false; action = 'watch'; error = 'SessionId is required' })
        return
    }
    $killed = @()
    $seen = @{}
    $deadline = (Get-Date).AddMilliseconds([Math]::Max(0, $WindowMs))
    while ($true) {
        try {
            foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
                try { if ([int]$p.SessionId -ne $SessionId) { continue } } catch { continue }
                $pidNow = [int]$p.Id
                if ($seen.ContainsKey($pidNow)) { continue }
                $targetId = Test-ProcessTarget $p $targets
                if ($null -eq $targetId) { continue }
                $entry = [ordered]@{ pid = $pidNow; name = [string]$p.ProcessName; targetId = $targetId }
                try {
                    Stop-Process -Id $pidNow -Force -ErrorAction Stop
                    $seen[$pidNow] = $true
                    $killed += $entry
                } catch { }
            }
        } catch { }
        if ((Get-Date) -ge $deadline) { break }
        Start-Sleep -Milliseconds ([Math]::Max(50, $PollMs))
    }
    Write-JsonResult ([ordered]@{ ok = $true; action = 'watch'; sessionId = $SessionId; killed = @($killed) })
}

try {
    if ($Action -eq 'enumerate') { Write-JsonResult (Get-AutostartEnumerate) }
    elseif ($Action -eq 'watch') { Invoke-WatchAction }
} catch {
    Write-JsonResult ([ordered]@{ ok = $false; error = $_.Exception.Message })
}
