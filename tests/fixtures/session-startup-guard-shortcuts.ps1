param(
    [Parameter(Mandatory = $true)][string]$GuardPath,
    [Parameter(Mandatory = $true)][string]$WorkDir
)
$ErrorActionPreference = 'Stop'
. $GuardPath -Action watch

function New-TestShortcut {
    param([string]$Name, [string]$TargetPath)
    $shell = New-Object -ComObject WScript.Shell
    $shortcutPath = Join-Path $WorkDir $Name
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $TargetPath
    $shortcut.Save()
    return $shortcutPath
}

$toolShortcut = New-TestShortcut 'StartTool.lnk' 'C:\Apps\StartTool.exe'
$powershellShortcut = New-TestShortcut 'PowerShell.lnk' 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
$missingShortcut = Join-Path $WorkDir 'Missing.lnk'
$targets = @(
    [pscustomobject]@{ id = 'startup-folder:StartTool.lnk'; executablePath = ''; shortcutPath = $toolShortcut; names = @('starttool', 'starttool.exe') },
    [pscustomobject]@{ id = 'startup-folder:PowerShell.lnk'; executablePath = ''; shortcutPath = $powershellShortcut; names = @('powershell', 'powershell.exe') },
    [pscustomobject]@{ id = 'startup-folder:Missing.lnk'; executablePath = ''; shortcutPath = $missingShortcut; names = @('missing', 'missing.exe') },
    [pscustomobject]@{ id = 'hkcu-run:Bare'; executablePath = 'bare.exe'; shortcutPath = ''; names = @('bare.exe', 'bare') },
    [pscustomobject]@{ id = 'hkcu-run:RootRelative'; executablePath = '\Apps\QQ.exe'; shortcutPath = ''; names = @('qq.exe', 'qq') },
    [pscustomobject]@{ id = 'hkcu-run:EnvApp'; executablePath = '%SystemRoot%\System32\notepad.exe'; shortcutPath = ''; names = @('notepad.exe', 'notepad') }
)
$resolved = Resolve-WatchTargets -Targets $targets
$resolved | ConvertTo-Json -Depth 8 -Compress
