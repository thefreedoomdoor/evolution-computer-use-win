param([Parameter(Mandatory = $true)][string]$ScriptPath)

# Loads the staging/handoff guard functions straight from the production launcher and
# exercises them against temporary directories. Prints KEY=value lines only.

$ErrorActionPreference = 'Stop'

$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { Write-Output ('PARSE_ERRORS=' + $parseErrors.Count); exit 3 }
$names = @(
    'Test-ReparsePointInPath',
    'Protect-PrivilegedDirectory',
    'Get-PrivilegedStageRoot',
    'Get-ScriptSha256',
    'New-PrivilegedStage',
    'Test-PrivilegedDirectory',
    'Test-StageFilePath',
    'Test-UserResultPath',
    'Read-JobFile',
    'Get-StagedScriptPath',
    'New-HandoffPipe',
    'Test-HandoffPipeClient',
    'Get-TrustedJob'
)
$defs = @()
foreach ($name in $names) {
    $target = $name
    $fn = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $target }, $true) | Select-Object -First 1
    if ($null -eq $fn) { Write-Output ('MISSING=' + $name); exit 3 }
    $defs += $fn.Extent.Text
}
$script:StagedScriptName = 'child-session-launch.ps1'
$script:JobFileName = 'child-session-job.json'
$script:ResultFileName = 'child-session-result.json'
$script:HandoffPipePrefix = 'EvolutionCuSessionHandoff-'
$script:ScriptPath = $ScriptPath
Invoke-Expression ($defs -join "`n")

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$me = $identity.User
$meSid = $me.Value
$admin = (New-Object System.Security.Principal.WindowsPrincipal($identity)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
Write-Output ('ADMIN=' + $admin)
Write-Output ('USER=' + $meSid)

$work = Join-Path ([System.IO.Path]::GetTempPath()) ('ecusl-guard-' + [Guid]::NewGuid().ToString('N').Substring(0, 10))
[void][System.IO.Directory]::CreateDirectory($work)
$programData = Join-Path $work 'ProgramData'
[void][System.IO.Directory]::CreateDirectory($programData)
$savedProgramData = [string]$env:ProgramData
$env:ProgramData = $programData

$inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
$propagation = [System.Security.AccessControl.PropagationFlags]::None
$allow = [System.Security.AccessControl.AccessControlType]::Allow

function New-ProtectedDir {
    param([string]$Path, [string]$ExtraSid = '', [string]$ExtraRights = 'Modify', [switch]$DenyExtra)
    [void][System.IO.Directory]::CreateDirectory($Path)
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sidValue in @('S-1-5-18', 'S-1-5-32-544')) {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($sidValue)), 'FullControl', $inheritance, $propagation, $allow)
        $acl.AddAccessRule($rule)
    }
    if ($ExtraSid.Length -gt 0) {
        $type = $allow
        if ($DenyExtra) { $type = [System.Security.AccessControl.AccessControlType]::Deny }
        $extra = New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($ExtraSid)), $ExtraRights, $inheritance, $propagation, $type)
        $acl.AddAccessRule($extra)
    }
    [System.IO.Directory]::SetAccessControl($Path, $acl)
}

function Reset-DirAcl {
    param([string]$Path)
    try {
        $acl = New-Object System.Security.AccessControl.DirectorySecurity
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($me, 'FullControl', $inheritance, $propagation, $allow)
        $acl.AddAccessRule($rule)
        $acl.SetAccessRuleProtection($false, $true)
        [System.IO.Directory]::SetAccessControl($Path, $acl)
    } catch { }
}

$junction = ''
$programDataLink = ''
$defaultDir = ''
$ownerDir = ''
$foreignDir = ''
$denyDir = ''
$pipe = $null

try {
    $defaultDir = Join-Path $work 'default'
    [void][System.IO.Directory]::CreateDirectory($defaultDir)
    Write-Output ('TEST_DEFAULT=' + (Test-PrivilegedDirectory -Path $defaultDir))

    $ownerDir = Join-Path $work 'owner'
    New-ProtectedDir -Path $ownerDir
    $ownerSid = (New-Object System.IO.DirectoryInfo($ownerDir)).GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner).GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    Write-Output ('CLEAN_OWNER=' + $ownerSid)
    Write-Output ('TEST_CLEAN=' + (Test-PrivilegedDirectory -Path $ownerDir))

    $foreignDir = Join-Path $work 'foreign'
    New-ProtectedDir -Path $foreignDir -ExtraSid $meSid -ExtraRights 'Modify'
    Write-Output ('TEST_FOREIGN=' + (Test-PrivilegedDirectory -Path $foreignDir))

    $denyDir = Join-Path $work 'deny'
    New-ProtectedDir -Path $denyDir -ExtraSid 'S-1-5-32-545' -ExtraRights 'Read' -DenyExtra
    Write-Output ('TEST_DENY=' + (Test-PrivilegedDirectory -Path $denyDir))

    $targetDir = Join-Path $work 'target'
    [void][System.IO.Directory]::CreateDirectory($targetDir)
    $junction = Join-Path $work 'junction'
    $null = New-Item -ItemType Junction -Path $junction -Target $targetDir -ErrorAction Stop
    Write-Output ('TEST_REPARSE=' + (Test-PrivilegedDirectory -Path $junction))
    Write-Output ('REPARSE_CHILD=' + (Test-ReparsePointInPath -Path (Join-Path $junction 'inner')))
    Write-Output ('REPARSE_CLEAN=' + (Test-ReparsePointInPath -Path $targetDir))
    Write-Output ('STAGE_PATH_REPARSE=' + (Test-StageFilePath -Path (Join-Path $junction 'x.json') -StageDir $junction))
    $plainDir = Join-Path $work 'plain'
    [void][System.IO.Directory]::CreateDirectory($plainDir)
    Write-Output ('STAGE_PATH_PLAIN=' + (Test-StageFilePath -Path (Join-Path $plainDir 'x.json') -StageDir $plainDir))

    $emptyThrows = $false
    try { Protect-PrivilegedDirectory -Path '' } catch { $emptyThrows = $true }
    Write-Output ('PROTECT_EMPTY_THROWS=' + $emptyThrows)
    $missingThrows = $false
    try { Protect-PrivilegedDirectory -Path (Join-Path $work 'missing-dir') } catch { $missingThrows = $true }
    Write-Output ('PROTECT_MISSING_THROWS=' + $missingThrows)

    $fakeProgramData = Join-Path $work 'fake-programdata'
    [void][System.IO.Directory]::CreateDirectory($fakeProgramData)
    $programDataLink = Join-Path $work 'programdata-link'
    $null = New-Item -ItemType Junction -Path $programDataLink -Target $fakeProgramData -ErrorAction Stop
    $env:ProgramData = $programDataLink
    $programDataReparseThrows = $false
    try { $null = Get-PrivilegedStageRoot } catch { $programDataReparseThrows = $true }
    Write-Output ('REPARSE_PROGRAMDATA_THROWS=' + $programDataReparseThrows)
    $env:ProgramData = $programData

    $preBase = Join-Path $programData 'EvolutionCu'
    $preRoot = Join-Path $preBase 'session-stage'
    [void][System.IO.Directory]::CreateDirectory($preRoot)
    $preExistingThrows = $false
    try { $null = Get-PrivilegedStageRoot } catch { $preExistingThrows = $true }
    Write-Output ('PREEXISTING_THROWS=' + $preExistingThrows)
    Remove-Item -LiteralPath $preBase -Recurse -Force -ErrorAction SilentlyContinue

    $root = $null
    try { $root = Get-PrivilegedStageRoot } catch { $root = $null }
    Write-Output ('STAGE_ROOT_OK=' + ($null -ne $root))
    $rootTest = $false
    if ($null -ne $root) { $rootTest = Test-PrivilegedDirectory -Path $root }
    Write-Output ('STAGE_ROOT_TEST=' + $rootTest)

    $sourceCopy = Join-Path $work 'launcher-copy.ps1'
    [System.IO.File]::WriteAllText($sourceCopy, 'Write-Output "stage copy"')
    $hash = Get-ScriptSha256 -Path $sourceCopy
    Write-Output ('HASH_LENGTH=' + $hash.Length)
    $stage = $null
    try { $stage = New-PrivilegedStage -ScriptPath $sourceCopy -ExpectedSha256 $hash } catch { $stage = $null }
    Write-Output ('STAGE_OK=' + ($null -ne $stage))
    if ($null -ne $stage) {
        Write-Output ('STAGE_HASH=' + $stage.scriptHash)
        Write-Output ('STAGE_STAGED_HASH=' + (Get-ScriptSha256 -Path $stage.scriptPath))
        Write-Output ('STAGE_DIR_TEST=' + (Test-PrivilegedDirectory -Path $stage.stageDir))
    }
    $wrongHash = New-PrivilegedStage -ScriptPath $sourceCopy -ExpectedSha256 ('0' * 64)
    Write-Output ('STAGE_WRONG_HASH_NULL=' + ($null -eq $wrongHash))
    $badFormat = New-PrivilegedStage -ScriptPath $sourceCopy -ExpectedSha256 'ABC'
    Write-Output ('STAGE_BAD_FORMAT_NULL=' + ($null -eq $badFormat))
    $emptyHash = New-PrivilegedStage -ScriptPath $sourceCopy -ExpectedSha256 ''
    Write-Output ('STAGE_EMPTY_HASH_NULL=' + ($null -eq $emptyHash))
    [System.IO.File]::WriteAllText($sourceCopy, 'Write-Output "tampered"')
    $tampered = New-PrivilegedStage -ScriptPath $sourceCopy -ExpectedSha256 $hash
    Write-Output ('STAGE_TAMPER_NULL=' + ($null -eq $tampered))

    $outsideDir = Join-Path $work 'outside-job'
    [void][System.IO.Directory]::CreateDirectory($outsideDir)
    $outsideJob = Join-Path $outsideDir 'child-session-job.json'
    $outsideBody = [ordered]@{ stageDir = $outsideDir; scriptHash = $hash; commandLine = 'x'; resultFile = (Join-Path $outsideDir 'child-session-result.json'); helloKey = 'x' } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($outsideJob, $outsideBody)
    $outsideTrusted = Get-TrustedJob -JobPath $outsideJob
    Write-Output ('TRUSTED_OUTSIDE_NULL=' + ($null -eq $outsideTrusted))

    $pipeName = 'EvolutionCuGuard-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
    $pipe = $null
    try { $pipe = New-HandoffPipe -PipeName $pipeName } catch { $pipe = $null }
    Write-Output ('PIPE_CREATE=' + ($null -ne $pipe))
    if ($null -ne $pipe) {
        try {
            $pipeSec = $pipe.GetAccessControl()
            Write-Output ('PIPE_PROTECTED=' + $pipeSec.AreAccessRulesProtected)
            $pipeSids = @()
            foreach ($r in $pipeSec.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) { $pipeSids += $r.IdentityReference.Value }
            Write-Output ('PIPE_RULES=' + (($pipeSids | Sort-Object) -join ','))
        } catch {
            Write-Output ('PIPE_SEC_ERROR=' + [string]$_.Exception.Message)
        }
        Write-Output ('PIPE_GUARD_NULL=' + (Test-HandoffPipeClient -Pipe $null -ExpectedProcessId 1))
        Write-Output ('PIPE_GUARD_ZERO=' + (Test-HandoffPipeClient -Pipe $pipe -ExpectedProcessId 0))
        $client = $null
        $connected = $false
        try {
            $client = New-Object System.IO.Pipes.NamedPipeClientStream('.', $pipeName, [System.IO.Pipes.PipeDirection]::In)
            $client.Connect(1500)
            $connected = $true
        } catch {
            $connected = $false
        }
        Write-Output ('PIPE_CLIENT_CONNECTED=' + $connected)
        if ($connected) {
            Write-Output ('PIPE_GUARD_SELF=' + (Test-HandoffPipeClient -Pipe $pipe -ExpectedProcessId $PID))
            Write-Output ('PIPE_GUARD_OTHER=' + (Test-HandoffPipeClient -Pipe $pipe -ExpectedProcessId ($PID + 1)))
        }
        if ($null -ne $client) { $client.Dispose() }
        $pipe.Dispose()
        $pipe = $null
    }
} finally {
    $env:ProgramData = $savedProgramData
    if ($null -ne $pipe) { try { $pipe.Dispose() } catch { } }
    foreach ($link in @($junction, $programDataLink)) {
        if ($link.Length -gt 0 -and [System.IO.Directory]::Exists($link)) {
            try { [System.IO.Directory]::Delete($link, $false) } catch { }
        }
    }
    foreach ($p in @($defaultDir, $ownerDir, $foreignDir, $denyDir)) {
        if ($p.Length -gt 0 -and [System.IO.Directory]::Exists($p)) { Reset-DirAcl -Path $p }
    }
    $evoBase = Join-Path $programData 'EvolutionCu'
    $evoRoot = Join-Path $evoBase 'session-stage'
    foreach ($p in @($evoRoot, $evoBase)) {
        if ([System.IO.Directory]::Exists($p)) { Reset-DirAcl -Path $p }
    }
    if ([System.IO.Directory]::Exists($evoRoot)) {
        foreach ($run in [System.IO.Directory]::GetDirectories($evoRoot)) { Reset-DirAcl -Path $run }
    }
    if ([System.IO.Directory]::Exists($work)) {
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    }
}
