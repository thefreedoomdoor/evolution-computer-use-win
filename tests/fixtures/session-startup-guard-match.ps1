param(
    [Parameter(Mandatory = $true)][string]$GuardPath
)
$ErrorActionPreference = 'Stop'
. $GuardPath -Action watch

function New-FakeProcess {
    param([int]$ProcessId, [string]$Path, [string]$CommandLine = '')
    $name = ''
    try { $name = [System.IO.Path]::GetFileNameWithoutExtension($Path) } catch { }
    return [pscustomobject]@{ Id = $ProcessId; SessionId = 7; Path = $Path; ProcessName = $name; CommandLine = $CommandLine }
}

$targets = @(
    [pscustomobject]@{ id = 'hkcu-run:QQ'; executablePath = 'C:\Apps\QQ.exe'; shortcutPath = ''; names = @('qq.exe', 'qq'); scriptPath = '' },
    [pscustomobject]@{ id = 'hkcu-run:PowerShell'; executablePath = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'; shortcutPath = ''; names = @('powershell.exe', 'powershell'); scriptPath = '' },
    [pscustomobject]@{ id = 'hkcu-run:PowerShellScript'; executablePath = 'powershell.exe'; shortcutPath = ''; names = @('powershell.exe', 'powershell'); scriptPath = 'C:\Apps\start.ps1' },
    [pscustomobject]@{ id = 'hkcu-run:HelperScript'; executablePath = 'powershell.exe'; shortcutPath = ''; names = @('powershell.exe', 'powershell'); scriptPath = 'D:\evolution-computer-use\src\desktop\win32.ps1' },
    [pscustomobject]@{ id = 'hkcu-run:CmdScript'; executablePath = 'C:\Windows\System32\cmd.exe'; shortcutPath = ''; names = @('cmd.exe', 'cmd'); scriptPath = 'C:\Apps\start.bat' },
    [pscustomobject]@{ id = 'hkcu-run:Bare'; executablePath = ''; shortcutPath = ''; names = @('bare.exe', 'bare'); scriptPath = '' },
    [pscustomobject]@{ id = 'hkcu-run:Node'; executablePath = 'C:\Apps\node.exe'; shortcutPath = ''; names = @('node.exe', 'node'); scriptPath = '' },
    [pscustomobject]@{ id = 'hkcu-run:Host'; executablePath = 'D:\harness-desktop\DeepSeek Harness.exe'; shortcutPath = ''; names = @('deepseek harness.exe', 'deepseek harness'); scriptPath = '' }
)
$cases = [ordered]@{}
$cases.match = Test-ProcessTarget (New-FakeProcess 91001 'C:\Apps\QQ.exe' 'QQ.exe') $targets
$cases.caseAndSlash = Test-ProcessTarget (New-FakeProcess 91002 'c:/apps/qq.exe' 'QQ.exe') $targets
$cases.otherDirectory = Test-ProcessTarget (New-FakeProcess 91003 'D:\Other\QQ.exe' 'QQ.exe') $targets
$cases.emptyProcessPath = Test-ProcessTarget (New-FakeProcess 91004 '' 'QQ.exe') $targets
$cases.bareNamedTarget = Test-ProcessTarget (New-FakeProcess 91005 'C:\Apps\bare.exe' 'bare.exe') $targets
$cases.interpreterScriptMatch = Test-ProcessTarget (New-FakeProcess 91006 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' 'powershell.exe -File C:\Apps\start.ps1') $targets
$cases.interpreterOtherScript = Test-ProcessTarget (New-FakeProcess 91014 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' 'powershell.exe -File C:\Apps\other.ps1') $targets
$cases.interpreterDirectTarget = Test-ProcessTarget (New-FakeProcess 91015 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' 'powershell.exe -File C:\Apps\start.ps1') @($targets[1])
$cases.interpreterScriptEvasion = Test-ProcessTarget (New-FakeProcess 91016 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' 'powershell.exe -File C:\Apps\start.ps1 -Title win32.ps1 -Note "D:\harness-desktop\resources\app.asar"') $targets
$cases.interpreterHelperProtected = Test-ProcessTarget (New-FakeProcess 91017 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' 'powershell.exe -NoProfile -NonInteractive -File D:\evolution-computer-use\src\desktop\win32.ps1 -Pipe x') $targets
$cases.cmdScriptMatch = Test-ProcessTarget (New-FakeProcess 91018 'C:\Windows\System32\cmd.exe' 'cmd.exe /c C:\Apps\start.bat') $targets
$cases.cmdProtectedScript = Test-ProcessTarget (New-FakeProcess 91019 'C:\Windows\System32\cmd.exe' 'cmd.exe /c D:\evolution-computer-use\scripts\child-session-frame-bridge.ps1') $targets
$cases.helperCommandLine = Test-ProcessTarget (New-FakeProcess 91007 'C:\Apps\QQ.exe' 'powershell.exe -File D:\evolution-computer-use\src\desktop\win32.ps1') $targets
$cases.hostCommandLine = Test-ProcessTarget (New-FakeProcess 91008 'C:\Apps\QQ.exe' '"D:\harness-desktop\DeepSeek Harness.exe" "D:\harness-desktop\resources\app.asar\dsh\index.js"') $targets
$cases.hostMainCommandLine = Test-ProcessTarget (New-FakeProcess 91012 'C:\Apps\QQ.exe' '"D:\harness-desktop\DeepSeek Harness.exe" ') $targets
$cases.hostDataDirCommandLine = Test-ProcessTarget (New-FakeProcess 91013 'C:\Apps\QQ.exe' 'QQ.exe --user-data-dir="C:\Users\me\AppData\Roaming\@deepseek-ai/dsh-desktop"') $targets
$cases.hostExeProtected = Test-ProcessTarget (New-FakeProcess 91020 'D:\harness-desktop\DeepSeek Harness.exe' '"D:\harness-desktop\DeepSeek Harness.exe" "D:\harness-desktop\resources\app.asar\dsh\index.js"') $targets
$cases.selfProcess = Test-ProcessTarget (New-FakeProcess $PID 'C:\Apps\QQ.exe' 'QQ.exe') $targets
$cases.protectedAncestor = Test-ProcessTarget (New-FakeProcess 91009 'C:\Apps\QQ.exe' 'QQ.exe') $targets @{ 91009 = $true }
$cases.nodeWithoutCommandLine = Test-ProcessTarget (New-FakeProcess 91010 'C:\Apps\node.exe' '') $targets
$cases.nodeWithCommandLine = Test-ProcessTarget (New-FakeProcess 91011 'C:\Apps\node.exe' 'node.exe C:\Apps\server.js') $targets
$cases.nodeProtectedEntry = Test-ProcessTarget (New-FakeProcess 91021 'C:\Apps\node.exe' 'node.exe D:\harness-desktop\resources\app.asar\dsh\index.js') $targets
$cases.selfInProtectedIds = (Get-ProtectedProcessIds).ContainsKey($PID)
$cases | ConvertTo-Json -Compress
