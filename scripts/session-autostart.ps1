#requires -Version 5.1
<#
session-autostart.ps1 - G3 child-session autostart isolation helper.

  -Action enumerate  Read-only report of user autostart sources plus machine
                     sources, scheduled tasks and auto services.
  -Action disable    Write the StartupApproved disabled flag for the supplied
                     item list (HKCU StartupApproved only).
  -Action restore    Write back the original StartupApproved bytes, or delete
                     only the StartupApproved value this module created.

Safety: never deletes a Run/RunOnce value or a Startup folder file; never
writes to services or scheduled tasks.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('enumerate', 'disable', 'restore')]
    [string]$Action,
    [string]$PayloadBase64 = ''
)

$ErrorActionPreference = 'Stop'

$script:HkcuRunKey = 'Software\Microsoft\Windows\CurrentVersion\Run'
$script:HkcuRunOnceKey = 'Software\Microsoft\Windows\CurrentVersion\RunOnce'
$script:HkcuApprovedRunKey = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$script:HkcuApprovedStartupFolderKey = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'
$script:MachineWowRunKey = 'Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'
$script:ApprovedKeys = @($script:HkcuApprovedRunKey, $script:HkcuApprovedStartupFolderKey)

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

function Read-PayloadItems {
    if ([string]::IsNullOrWhiteSpace($PayloadBase64)) { throw 'PayloadBase64 is required' }
    $json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PayloadBase64))
    $payload = $json | ConvertFrom-Json
    if ($null -eq $payload) { return @() }
    $items = $payload.items
    if ($null -eq $items) { return @() }
    return @($items)
}

function Invoke-DisableAction {
    $results = @()
    try { $items = @(Read-PayloadItems) } catch {
        Write-JsonResult ([ordered]@{ ok = $false; action = 'disable'; error = $_.Exception.Message })
        return
    }
    foreach ($item in $items) {
        $entry = @{ id = [string]$item.id; ok = $false; error = $null }
        try {
            $sub = Read-ApprovedSubKey ([string]$item.approvedKey)
            if ($null -eq $sub) { throw 'approvedKey is not an allowed StartupApproved subkey' }
            $valueName = [string]$item.approvedName
            if ([string]::IsNullOrWhiteSpace($valueName)) { throw 'approvedName is required' }
            $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($sub, $true)
            if ($null -eq $key) { $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($sub) }
            if ($null -eq $key) { throw 'cannot open StartupApproved key' }
            try {
                $bytes = [byte[]]::new(12)
                $bytes[0] = 3
                $key.SetValue($valueName, $bytes, [Microsoft.Win32.RegistryValueKind]::Binary)
            } finally { $key.Close() }
            $entry.ok = $true
        } catch { $entry.error = $_.Exception.Message }
        $results += $entry
    }
    Write-JsonResult ([ordered]@{ ok = $true; action = 'disable'; results = @($results); warnings = @() })
}

function Invoke-RestoreAction {
    $results = @()
    try { $items = @(Read-PayloadItems) } catch {
        Write-JsonResult ([ordered]@{ ok = $false; action = 'restore'; error = $_.Exception.Message })
        return
    }
    foreach ($item in $items) {
        $entry = @{ id = [string]$item.id; ok = $false; error = $null }
        try {
            $sub = Read-ApprovedSubKey ([string]$item.approvedKey)
            if ($null -eq $sub) { throw 'approvedKey is not an allowed StartupApproved subkey' }
            $valueName = [string]$item.approvedName
            if ([string]::IsNullOrWhiteSpace($valueName)) { throw 'approvedName is required' }
            $before = $item.approvedBefore
            if ($null -eq $before -or [string]::IsNullOrEmpty([string]$before)) {
                $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($sub, $true)
                if ($null -ne $key) {
                    try { $key.DeleteValue($valueName, $false) } finally { $key.Close() }
                }
            } else {
                $bytes = [Convert]::FromBase64String([string]$before)
                $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($sub, $true)
                if ($null -eq $key) { $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($sub) }
                if ($null -eq $key) { throw 'cannot open StartupApproved key' }
                try { $key.SetValue($valueName, $bytes, [Microsoft.Win32.RegistryValueKind]::Binary) } finally { $key.Close() }
            }
            $entry.ok = $true
        } catch { $entry.error = $_.Exception.Message }
        $results += $entry
    }
    Write-JsonResult ([ordered]@{ ok = $true; action = 'restore'; results = @($results); warnings = @() })
}

try {
    if ($Action -eq 'enumerate') { Write-JsonResult (Get-AutostartEnumerate) }
    elseif ($Action -eq 'disable') { Invoke-DisableAction }
    elseif ($Action -eq 'restore') { Invoke-RestoreAction }
} catch {
    Write-JsonResult ([ordered]@{ ok = $false; error = $_.Exception.Message })
}
