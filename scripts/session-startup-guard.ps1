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
    [int]$WindowMs = 180000,
    [int]$PollMs = 200
)

$ErrorActionPreference = 'Stop'

$script:HkcuRunKey = 'Software\Microsoft\Windows\CurrentVersion\Run'
$script:HkcuRunOnceKey = 'Software\Microsoft\Windows\CurrentVersion\RunOnce'
$script:HkcuApprovedRunKey = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$script:HkcuApprovedStartupFolderKey = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\StartupFolder'
$script:MachineWowRunKey = 'Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Run'

# Interpreter executables are shared by this guard, the child-session host,
# the desktop helper and real startup entries such as
# powershell.exe -File C:\Apps\start.ps1. They are never skipped as a class:
# an interpreter startup entry is identified by the exact script path its
# command runs.
$script:GuardInterpreterExecutables = @(
    'powershell.exe', 'pwsh.exe', 'cmd.exe', 'wscript.exe', 'cscript.exe',
    'rundll32.exe', 'regsvr32.exe', 'mshta.exe', 'conhost.exe', 'explorer.exe',
    'msiexec.exe'
)

# Our own scripts are protected by the exact script argument of the
# interpreter process, never by a substring found anywhere in its command line.
$script:GuardProtectedScriptNames = @(
    'win32.ps1', 'child-session-host.ps1', 'child-session-launch.ps1',
    'child-session-env.ps1', 'child-session-frame-bridge.ps1',
    'session-startup-guard.ps1', 'native-loader.ps1'
)

# Install directories of the DSH host, its node runtime and its desktop data.
# Matched per path segment (exact segment equality), never as a substring.
$script:GuardProtectedInstallSegments = @(
    'app.asar', 'evolution-computer-use', 'dsh-deep-ptc-mode',
    'harness-desktop', 'dsh-desktop'
)

$script:GuardProtectedExecutableNames = @('deepseek harness.exe')

function Write-JsonResult {
    param($Payload)
    $json = $Payload | ConvertTo-Json -Depth 10 -Compress
    [Console]::Out.WriteLine($json)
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

function Get-FullExecutablePath {
    param([string]$PathText)
    if ([string]::IsNullOrWhiteSpace($PathText)) { return '' }
    $text = $PathText.Trim().Trim([char]34)
    if ($text.Length -eq 0) { return '' }
    try { $text = [Environment]::ExpandEnvironmentVariables($text) } catch { return '' }
    if ($text -notmatch '^[A-Za-z]:[\\/]' -and $text -notmatch '^\\\\[^\\]+\\[^\\]+') { return '' }
    try { return [System.IO.Path]::GetFullPath($text) } catch { return '' }
}

function Get-LeafName {
    param([string]$PathText)
    if ([string]::IsNullOrWhiteSpace($PathText)) { return '' }
    $text = $PathText.Trim().Trim([char]34).Trim()
    if ($text -eq '') { return '' }
    $leaf = ''
    try { $leaf = [System.IO.Path]::GetFileName($text) } catch { }
    if ([string]::IsNullOrWhiteSpace($leaf)) {
        $parts = @($text -split '[\\/]')
        if ($parts.Count -gt 0) { $leaf = [string]$parts[$parts.Count - 1] }
    }
    return $leaf.Trim().ToLowerInvariant()
}

function Test-InterpreterExecutable {
    param([string]$PathText)
    $leaf = Get-LeafName -PathText $PathText
    if ($leaf -eq '') { return $false }
    if (-not $leaf.EndsWith('.exe')) { $leaf = $leaf + '.exe' }
    return @($script:GuardInterpreterExecutables) -contains $leaf
}

function Split-CommandLineTokens {
    # Quote-aware split of a Windows command line. Double quotes group a token
    # and are removed from the token text.
    param([string]$CommandLine)
    $tokens = @()
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return @() }
    $current = New-Object System.Text.StringBuilder
    $inQuotes = $false
    $hasToken = $false
    foreach ($ch in $CommandLine.ToCharArray()) {
        if ($ch -eq [char]34) {
            if ($inQuotes) { $inQuotes = $false } else { $inQuotes = $true }
            $hasToken = $true
            continue
        }
        if (-not $inQuotes -and [char]::IsWhiteSpace($ch)) {
            if ($hasToken) {
                $tokens += $current.ToString()
                [void]$current.Clear()
                $hasToken = $false
            }
            continue
        }
        [void]$current.Append($ch)
        $hasToken = $true
    }
    if ($hasToken) { $tokens += $current.ToString() }
    return @($tokens)
}

function Get-InterpreterScriptArgument {
    # The script or program argument the interpreter actually runs. Returns ''
    # for inline code (-Command, -EncodedCommand) that has no file identity.
    param([string]$CommandLine, [string]$InterpreterLeaf)
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return '' }
    $leaf = ([string]$InterpreterLeaf).Trim().ToLowerInvariant()
    if ($leaf -eq '') { return '' }
    if (-not $leaf.EndsWith('.exe')) { $leaf = $leaf + '.exe' }
    $tokens = @(Split-CommandLineTokens -CommandLine $CommandLine)
    if ($tokens.Count -lt 2) { return '' }
    $rest = @($tokens[1..($tokens.Count - 1)])
    if ($leaf -eq 'powershell.exe' -or $leaf -eq 'pwsh.exe') {
        for ($i = 0; $i -lt $rest.Count; $i++) {
            $token = ([string]$rest[$i]).Trim().ToLowerInvariant()
            if ($token -eq '-file' -or $token -eq '-f') {
                if ($i + 1 -lt $rest.Count) { return [string]$rest[$i + 1] }
                return ''
            }
            if ($token -eq '-command' -or $token -eq '-c' -or $token -eq '-encodedcommand' -or $token -eq '-ec' -or $token -eq '-e') { return '' }
        }
        return ''
    }
    if ($leaf -eq 'cmd.exe') {
        for ($i = 0; $i -lt $rest.Count; $i++) {
            $token = ([string]$rest[$i]).Trim().ToLowerInvariant()
            if ($token -eq '/c' -or $token -eq '/k') {
                if ($i + 1 -ge $rest.Count) { return '' }
                $payload = [string]$rest[$i + 1]
                $inner = @(Split-CommandLineTokens -CommandLine $payload)
                if ($inner.Count -gt 1) {
                    $payloadLeaf = Get-LeafName -PathText $payload
                    if ($payloadLeaf -match '\.(exe|com|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|msi)$') { return $payload.Trim() }
                }
                if ($inner.Count -gt 0) { return [string]$inner[0] }
                return $payload.Trim()
            }
        }
        return ''
    }
    if ($leaf -eq 'wscript.exe' -or $leaf -eq 'cscript.exe' -or $leaf -eq 'rundll32.exe' -or $leaf -eq 'regsvr32.exe' -or $leaf -eq 'mshta.exe') {
        foreach ($token in $rest) {
            $text = ([string]$token).Trim()
            if ($text -eq '') { continue }
            if ($text.StartsWith('/') -or $text.StartsWith('-')) { continue }
            $comma = $text.IndexOf(',')
            if ($comma -gt 0) { return $text.Substring(0, $comma).Trim() }
            return $text
        }
        return ''
    }
    return ''
}

function Test-ProtectedInstallPath {
    param([string]$PathText)
    if ([string]::IsNullOrWhiteSpace($PathText)) { return $false }
    $text = $PathText.Trim().Trim([char]34).Trim()
    if ($text -eq '') { return $false }
    try { $text = [Environment]::ExpandEnvironmentVariables($text) } catch { }
    foreach ($segment in @($text -split '[\\/]')) {
        $value = ([string]$segment).Trim().ToLowerInvariant()
        if ($value -eq '') { continue }
        if (@($script:GuardProtectedInstallSegments) -contains $value) { return $true }
    }
    return $false
}

function Get-NodeEntryArgument {
    param([string]$CommandLine)
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return '' }
    $tokens = @(Split-CommandLineTokens -CommandLine $CommandLine)
    if ($tokens.Count -lt 2) { return '' }
    for ($i = 1; $i -lt $tokens.Count; $i++) {
        $text = ([string]$tokens[$i]).Trim()
        if ($text -eq '') { continue }
        if ($text.StartsWith('-')) { continue }
        return $text
    }
    return ''
}

function Test-ProtectedProcess {
    # Identity of the process itself, not an arbitrary substring of its
    # command line: its own executable path, the script argument the
    # interpreter runs, or the entry script node runs.
    param($Process, [string]$ProcessPath, [string]$CommandLine)
    if (Test-ProtectedInstallPath -PathText $ProcessPath) { return $true }
    $leaf = Get-LeafName -PathText $ProcessPath
    if ($leaf -ne '' -and @($script:GuardProtectedExecutableNames) -contains $leaf) { return $true }
    $scriptArg = Get-InterpreterScriptArgument -CommandLine $CommandLine -InterpreterLeaf $leaf
    if ($scriptArg -ne '') {
        $scriptLeaf = Get-LeafName -PathText $scriptArg
        if ($scriptLeaf -ne '' -and @($script:GuardProtectedScriptNames) -contains $scriptLeaf) { return $true }
        $scriptFull = Get-FullExecutablePath -PathText $scriptArg
        if ($scriptFull -ne '' -and (Test-ProtectedInstallPath -PathText $scriptFull)) { return $true }
    }
    if ($leaf -eq 'node.exe') {
        $entry = Get-NodeEntryArgument -CommandLine $CommandLine
        if ($entry -ne '' -and (Test-ProtectedInstallPath -PathText $entry)) { return $true }
    }
    return $false
}

function Get-ProtectedProcessIds {
    # This guard, its parent (the DSH host) and every ancestor up to the root.
    $ids = @{}
    $current = $PID
    for ($depth = 0; $depth -lt 64; $depth++) {
        if ($current -le 0) { break }
        if ($ids.ContainsKey([int]$current)) { break }
        $ids[[int]$current] = $true
        try {
            $row = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + [int]$current) -ErrorAction Stop
            if ($null -eq $row) { break }
            $next = [int]$row.ParentProcessId
            if ($next -le 0) { break }
            $current = $next
        } catch { break }
    }
    return $ids
}

function Get-ProcessCommandLine {
    param($Process)
    if ($null -eq $Process) { return '' }
    try {
        $prop = $Process.PSObject.Properties['CommandLine']
        if ($null -ne $prop -and $null -ne $prop.Value) { return [string]$prop.Value }
    } catch { }
    $procId = 0
    try { $procId = [int]$Process.Id } catch { return '' }
    if ($procId -le 0) { return '' }
    try {
        $row = Get-CimInstance -ClassName Win32_Process -Filter ('ProcessId=' + $procId) -ErrorAction Stop
        if ($null -ne $row) { return [string]$row.CommandLine }
    } catch { }
    return ''
}

function Test-ProtectedProcessIdentity {
    param($Process, [hashtable]$ProtectedPids = @{})
    $procId = 0
    try { $procId = [int]$Process.Id } catch { return $true }
    if ($procId -le 0) { return $true }
    if ($procId -eq $PID) { return $true }
    if ($null -ne $ProtectedPids -and $ProtectedPids.ContainsKey($procId)) { return $true }
    return $false
}

function Resolve-WatchTargets {
    # Resolve each target to one canonical identity. A direct target is its
    # full executable path. An interpreter target is its interpreter leaf plus
    # the exact script path its startup command runs. A target with only a
    # bare name or an unresolvable shortcut is skipped, never matched by leaf
    # name; an interpreter target without a script path is skipped too. A .lnk
    # is read-only resolved through WScript.Shell.
    param($Targets)
    $resolved = @()
    $skipped = @()
    $shell = $null
    foreach ($t in @($Targets)) {
        if ($null -eq $t) { continue }
        $id = [string]$t.id
        $direct = ''
        try { $direct = [string]$t.executablePath } catch { }
        $scriptText = ''
        try { $scriptText = [string]$t.scriptPath } catch { }
        $targetScript = Get-FullExecutablePath -PathText $scriptText
        if ($targetScript -eq '' -and -not [string]::IsNullOrWhiteSpace($scriptText)) {
            $skipped += [ordered]@{ id = $id; reason = 'no-full-script-path' }
            continue
        }
        if ($targetScript -ne '') {
            $interpreterLeaf = Get-LeafName -PathText $direct
            if ($interpreterLeaf -eq '') {
                $skipped += [ordered]@{ id = $id; reason = 'no-full-path' }
                continue
            }
            if (-not (Test-InterpreterExecutable -PathText $interpreterLeaf)) {
                $skipped += [ordered]@{ id = $id; reason = 'not-interpreter' }
                continue
            }
            $resolved += [pscustomobject]@{ id = $id; executablePath = $interpreterLeaf; scriptPath = $targetScript }
            continue
        }
        $targetPath = Get-FullExecutablePath -PathText $direct
        if ($targetPath -eq '') {
            $shortcutPath = ''
            try { $shortcutPath = [string]$t.shortcutPath } catch { }
            if (-not [string]::IsNullOrWhiteSpace($shortcutPath)) {
                try {
                    if ($null -eq $shell) { $shell = New-Object -ComObject WScript.Shell }
                    $link = $shell.CreateShortcut($shortcutPath)
                    $targetPath = Get-FullExecutablePath -PathText ([string]$link.TargetPath)
                } catch { $targetPath = '' }
            }
        }
        if ($targetPath -eq '') {
            $skipped += [ordered]@{ id = $id; reason = 'no-full-path' }
            continue
        }
        if (Test-InterpreterExecutable -PathText $targetPath) {
            $skipped += [ordered]@{ id = $id; reason = 'interpreter-host' }
            continue
        }
        $resolved += [pscustomobject]@{ id = $id; executablePath = $targetPath; scriptPath = '' }
    }
    return [pscustomobject]@{ targets = @($resolved); skipped = @($skipped) }
}

function Test-ProcessTarget {
    param($Process, $Targets, [hashtable]$ProtectedPids = @{})
    if ($null -eq $Process -or $null -eq $Targets) { return $null }
    if (Test-ProtectedProcessIdentity -Process $Process -ProtectedPids $ProtectedPids) { return $null }
    $pathText = ''
    try { $pathText = [string]$Process.Path } catch { }
    $procPath = Get-FullExecutablePath -PathText $pathText
    if ($procPath -eq '') { return $null }
    $procLeaf = Get-LeafName -PathText $procPath
    # Match candidate targets by full path (direct) or interpreter leaf BEFORE
    # querying CommandLine: Get-CimInstance per process took ~30s/poll during logon.
    $matched = @()
    foreach ($t in @($Targets)) {
        if ($null -eq $t) { continue }
        $scriptText = ''
        try { $scriptText = [string]$t.scriptPath } catch { }
        $targetScript = Get-FullExecutablePath -PathText $scriptText
        if ($targetScript -ne '') {
            $targetLeaf = Get-LeafName -PathText ([string]$t.executablePath)
            if ($targetLeaf -eq '') { continue }
            if (-not (Test-InterpreterExecutable -PathText $targetLeaf)) { continue }
            if (-not $procLeaf.Equals($targetLeaf, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
            $matched += $t
            continue
        }
        $targetPath = Get-FullExecutablePath -PathText ([string]$t.executablePath)
        if ($targetPath -eq '') { continue }
        if (Test-InterpreterExecutable -PathText $targetPath) { continue }
        if (-not $procPath.Equals($targetPath, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
        $matched += $t
    }
    if ($matched.Count -eq 0) { return $null }
    $commandLine = Get-ProcessCommandLine -Process $Process
    if (Test-ProtectedProcess -Process $Process -ProcessPath $procPath -CommandLine $commandLine) { return $null }
    foreach ($t in $matched) {
        $targetId = [string]$t.id
        $scriptText = ''
        try { $scriptText = [string]$t.scriptPath } catch { }
        $targetScript = Get-FullExecutablePath -PathText $scriptText
        if ($targetScript -ne '') {
            $procScript = Get-InterpreterScriptArgument -CommandLine $commandLine -InterpreterLeaf $procLeaf
            $procScriptFull = Get-FullExecutablePath -PathText $procScript
            if ($procScriptFull -eq '') { continue }
            if (-not $procScriptFull.Equals($targetScript, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
            return $targetId
        }
        if ($procLeaf -eq 'node.exe' -and [string]::IsNullOrWhiteSpace($commandLine)) { continue }
        return $targetId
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
    $currentSessionId = -1
    try { $currentSessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId } catch { }
    if ($currentSessionId -ge 0 -and $SessionId -eq $currentSessionId) {
        Write-JsonResult ([ordered]@{ ok = $false; action = 'watch'; error = 'Refusing to watch the current session' })
        return
    }
    try {
        $sig = '[DllImport("kernel32.dll")] public static extern uint WTSGetActiveConsoleSessionId();'
        if (-not ('EvocuGuardConsole' -as [type])) { Add-Type -MemberDefinition $sig -Name 'EvocuGuardConsole' -Namespace '' -ErrorAction SilentlyContinue }
        $consoleSid = [int][EvocuGuardConsole]::WTSGetActiveConsoleSessionId()
        if ($consoleSid -ge 0 -and $consoleSid -ne -1 -and $SessionId -eq $consoleSid) {
            Write-JsonResult ([ordered]@{ ok = $false; action = 'watch'; error = 'Refusing to watch the active console session' })
            return
        }
    } catch { }
    $resolvedResult = Resolve-WatchTargets -Targets $targets
    $resolvedTargets = @($resolvedResult.targets)
    $skipped = @($resolvedResult.skipped)
    $killed = @()
    $seen = @{}
    $failedSeen = @{}
    if ($resolvedTargets.Count -eq 0) {
        Write-JsonResult ([ordered]@{ ok = $true; action = 'watch'; sessionId = $SessionId; killed = @(); skipped = @($skipped) })
        return
    }
    $protectedPids = Get-ProtectedProcessIds
    $failed = @()
    $targetStems = @{}
    foreach ($t in $resolvedTargets) {
        $stem = Get-LeafName -PathText ([string]$t.executablePath)
        if ($stem.EndsWith('.exe')) { $stem = $stem.Substring(0, $stem.Length - 4) }
        if ($stem -ne '') { $targetStems[$stem] = $true }
    }
    $deadline = (Get-Date).AddMilliseconds([Math]::Max(0, $WindowMs))
    while ($true) {
        try {
            $sessionProcs = @()
            $needsCimFallback = $false
            foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
                try { if ([int]$p.SessionId -ne $SessionId) { continue } } catch { continue }
                $sessionProcs += $p
                if (-not $needsCimFallback) {
                    $pPath = ''
                    try { $pPath = [string]$p.Path } catch { }
                    if ($pPath -eq '') {
                        $pName = ''
                        try { $pName = ([string]$p.ProcessName).Trim().ToLowerInvariant() } catch { }
                        if ($pName -ne '' -and $targetStems.ContainsKey($pName)) { $needsCimFallback = $true }
                    }
                }
            }
            $cimByPid = $null
            if ($needsCimFallback) {
                $cimByPid = @{}
                try {
                    foreach ($row in @(Get-CimInstance -ClassName Win32_Process -Filter ('SessionId=' + [int]$SessionId) -ErrorAction Stop)) {
                        $cimByPid[[int]$row.ProcessId] = $row
                    }
                } catch { $cimByPid = $null }
            }
            foreach ($p in $sessionProcs) {
                $pidNow = [int]$p.Id
                if ($seen.ContainsKey($pidNow)) { continue }
                $candidate = $p
                if ($null -ne $cimByPid -and $cimByPid.ContainsKey($pidNow)) {
                    $pPath = ''
                    try { $pPath = [string]$p.Path } catch { }
                    if ($pPath -eq '') {
                        $row = $cimByPid[$pidNow]
                        $execPath = [string]$row.ExecutablePath
                        if ($execPath -ne '') {
                            $candidate = [pscustomobject]@{ Id = $pidNow; SessionId = $SessionId; Path = $execPath; ProcessName = [string]$p.ProcessName; CommandLine = [string]$row.CommandLine }
                        }
                    }
                }
                $targetId = Test-ProcessTarget $candidate $resolvedTargets $protectedPids
                if ($null -eq $targetId) { continue }
                $entry = [ordered]@{ pid = $pidNow; name = [string]$p.ProcessName; targetId = $targetId }
                try {
                    Stop-Process -Id $pidNow -Force -ErrorAction Stop
                    $seen[$pidNow] = $true
                    $killed += $entry
                } catch {
                    if (-not $failedSeen.ContainsKey($pidNow)) {
                        $failedSeen[$pidNow] = $true
                        $failed += [ordered]@{ pid = $pidNow; name = [string]$p.ProcessName; targetId = $targetId; error = [string]$_.Exception.Message }
                    }
                }
            }
        } catch { }
        if ((Get-Date) -ge $deadline) { break }
        Start-Sleep -Milliseconds ([Math]::Max(50, $PollMs))
    }
    Write-JsonResult ([ordered]@{ ok = $true; action = 'watch'; sessionId = $SessionId; killed = @($killed); failed = @($failed); skipped = @($skipped) })
}

if ($MyInvocation.InvocationName -ne '.') {
    try {
        if ($Action -eq 'enumerate') { Write-JsonResult (Get-AutostartEnumerate) }
        elseif ($Action -eq 'watch') { Invoke-WatchAction }
    } catch {
        Write-JsonResult ([ordered]@{ ok = $false; error = $_.Exception.Message })
    }
}
