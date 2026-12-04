<#
  Isolated DSH Desktop acceptance launcher (strict multi-agent identity gate).
  Runs ONLY after the user authorizes a one-time isolated Desktop session.
  It never types, clicks, or sends any input to any window. It boots the Desktop
  app against this kit private DSH_HOME + user-data-dir, waits for the native
  probe registration receipt and the acceptance driver report, and records
  PIDs for a later stop/verify step.
#>
param(
  [string]$KitRoot = $PSScriptRoot,
  [int]$TimeoutSec = 360,
  [switch]$DryRun
)
$ErrorActionPreference = 'Stop'
$exe             = 'D:/harness-desktop/DeepSeek Harness.exe'
$pluginEntry     = Join-Path $KitRoot 'isolated/lib/index.js'
$acceptanceEntry = Join-Path $KitRoot 'isolated/probes/desktop-multi-agent-acceptance/index.mjs'
$homeDir         = Join-Path $KitRoot 'home'
$patchFile       = Join-Path $homeDir 'profiles/desktop/cordis.patch.yml'
$userData        = Join-Path $KitRoot 'userdata'
$logs            = Join-Path $KitRoot 'logs'
$evidenceDir     = Join-Path $KitRoot 'evidence'
$evidencePath    = Join-Path $evidenceDir 'identity.jsonl'
$reportPath      = Join-Path $evidenceDir 'accept-report.json'
$recordPath      = Join-Path $KitRoot 'launch-record.json'

foreach ($p in @($exe, $pluginEntry, $acceptanceEntry, $patchFile)) {
  if (-not (Test-Path -LiteralPath $p)) { throw "missing required path: $p" }
}
$patchText = Get-Content -LiteralPath $patchFile -Raw
if ($patchText -notmatch 'toolTransport:\s*native-probe') { throw 'patch does not select native-probe transport' }
if ($patchText -notmatch [regex]::Escape($pluginEntry.Replace('\','/'))) { throw 'patch does not point at this kit isolated entry' }
if ($patchText -notmatch [regex]::Escape($acceptanceEntry.Replace('\','/'))) { throw 'patch does not point at this kit acceptance entry' }
if (-not (Test-Path -LiteralPath $reportPath) -and (Test-Path -LiteralPath $recordPath)) {
  throw 'kit has a launch record but no acceptance report; use a fresh kit'
}

$stamp   = Get-Date -Format 'yyyyMMdd-HHmmss'
$logPath = Join-Path $logs "launched-$stamp.log"
$errPath = Join-Path $logs "launched-$stamp.err.log"

if ($DryRun) {
  [ordered]@{
    dryRun          = $true
    exe             = $exe
    home            = $homeDir
    userData        = $userData
    log             = $logPath
    record          = $recordPath
    evidencePath    = $evidencePath
    reportPath      = $reportPath
    args            = @("--user-data-dir=$userData")
    env             = [ordered]@{
      DSH_HOME                = $homeDir
      ECU_ACCEPTANCE          = '1'
      ECU_IDENTITY_EVIDENCE   = $evidencePath
      ECU_ACCEPTANCE_REPORT   = $reportPath
    }
    pluginEntry     = $pluginEntry
    acceptanceEntry = $acceptanceEntry
  } | ConvertTo-Json -Depth 5
  exit 0
}

New-Item -ItemType Directory -Force -Path $logs, $userData, $evidenceDir | Out-Null
Remove-Item -LiteralPath $reportPath -ErrorAction SilentlyContinue
Set-Content -LiteralPath $evidencePath -Value '' -Encoding utf8

function Write-Record([System.Collections.IDictionary]$data) {
  $tmp = "$recordPath.tmp"
  ($data | ConvertTo-Json -Depth 8) | Set-Content -LiteralPath $tmp -Encoding utf8
  Move-Item -LiteralPath $tmp -Destination $recordPath -Force
}

$record = [ordered]@{
  schema          = 2
  kit             = $KitRoot
  startedAtUtc    = (Get-Date).ToUniversalTime().ToString('o')
  exe             = $exe
  home            = $homeDir
  userData        = $userData
  log             = $logPath
  errLog          = $errPath
  evidencePath    = $evidencePath
  reportPath      = $reportPath
  status          = 'spawning'
}
Write-Record $record

$oldHome   = $env:DSH_HOME
$oldAsNode = $env:ELECTRON_RUN_AS_NODE
$oldAcc    = $env:ECU_ACCEPTANCE
$oldEv     = $env:ECU_IDENTITY_EVIDENCE
$oldRep    = $env:ECU_ACCEPTANCE_REPORT
$proc = $null
try {
  $env:DSH_HOME = $homeDir
  $env:ECU_ACCEPTANCE = '1'
  $env:ECU_IDENTITY_EVIDENCE = $evidencePath
  $env:ECU_ACCEPTANCE_REPORT = $reportPath
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  $proc = Start-Process -FilePath $exe -ArgumentList @("--user-data-dir=$userData") -PassThru -RedirectStandardOutput $logPath -RedirectStandardError $errPath
  $record.childPid = $proc.Id
  try { $record.childStartUtc = $proc.StartTime.ToUniversalTime().ToString('o') } catch {}
  $record.status = 'started'
  Write-Record $record

  $rx = '\[ecu-native-probe\] registered tool=ecu_pointer_identity_probe schemaVersion=2 pid=(\d+)'
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $receipt = $null; $backendPid = 0; $finalReport = $null
  while ((Get-Date) -lt $deadline) {
    if (-not $receipt -and (Test-Path -LiteralPath $logPath)) {
      $text = Get-Content -LiteralPath $logPath -Raw -ErrorAction SilentlyContinue
      if ($text -and ($text -match $rx)) {
        $receipt = $Matches[0]
        $backendPid = [int]$Matches[1]
        $record.status = 'registered'
        $record.receipt = $receipt
        $record.backendPid = $backendPid
        $record.registeredAtUtc = (Get-Date).ToUniversalTime().ToString('o')
        Write-Record $record
      }
    }
    if (Test-Path -LiteralPath $reportPath) {
      try {
        $candidate = Get-Content -LiteralPath $reportPath -Raw | ConvertFrom-Json
        if ($candidate.status -in @('pass','fail','error')) { $finalReport = $candidate; break }
      } catch {}
    }
    if ($proc.HasExited) { break }
    Start-Sleep -Milliseconds 1000
  }

  $record.acceptanceReportStatus = if ($finalReport) { $finalReport.status } else { $null }
  if ($finalReport) {
    $record.acceptanceChecks = $finalReport.checks
    $record.acceptanceSummary = $finalReport.summary
    $record.acceptanceFinishedAt = $finalReport.finishedAt
  }

  if ($receipt -and $finalReport -and $finalReport.status -eq 'pass') {
    $record.status = 'accepted'
    $record.acceptedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
    Write-Record $record
    [ordered]@{ status = 'accepted'; childPid = $proc.Id; backendPid = $backendPid; receipt = $receipt; report = $reportPath; log = $logPath } | ConvertTo-Json -Depth 6
    exit 0
  }
  if ($receipt -and $finalReport) {
    $record.status = 'acceptance-failed'
    $record.finishedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
    Write-Record $record
    [ordered]@{ status = 'acceptance-failed'; acceptanceStatus = $finalReport.status; childPid = $proc.Id; backendPid = $backendPid; report = $reportPath; log = $logPath } | ConvertTo-Json -Depth 6
    exit 3
  }
  if ($receipt) {
    $record.status = 'registered-no-report'
    $record.finishedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
    Write-Record $record
    [ordered]@{ status = 'registered-no-report'; childPid = $proc.Id; backendPid = $backendPid; report = $reportPath; log = $logPath } | ConvertTo-Json -Depth 6
    exit 4
  }

  $record.status = 'no-receipt'
  $record.childExited = $proc.HasExited
  Write-Record $record
  if (-not $proc.HasExited) {
    & taskkill.exe /PID $proc.Id /T /F | Out-Null
    $record.status = 'stopped-after-no-receipt'
    $record.stoppedAtUtc = (Get-Date).ToUniversalTime().ToString('o')
    Write-Record $record
  }
  [ordered]@{ status = $record.status; childPid = $proc.Id; childExited = $proc.HasExited; log = $logPath; errLog = $errPath } | ConvertTo-Json -Depth 4
  exit 2
}
finally {
  if ($null -eq $oldHome) { Remove-Item Env:DSH_HOME -ErrorAction SilentlyContinue } else { $env:DSH_HOME = $oldHome }
  if ($null -ne $oldAsNode) { $env:ELECTRON_RUN_AS_NODE = $oldAsNode }
  if ($null -eq $oldAcc) { Remove-Item Env:ECU_ACCEPTANCE -ErrorAction SilentlyContinue } else { $env:ECU_ACCEPTANCE = $oldAcc }
  if ($null -eq $oldEv) { Remove-Item Env:ECU_IDENTITY_EVIDENCE -ErrorAction SilentlyContinue } else { $env:ECU_IDENTITY_EVIDENCE = $oldEv }
  if ($null -eq $oldRep) { Remove-Item Env:ECU_ACCEPTANCE_REPORT -ErrorAction SilentlyContinue } else { $env:ECU_ACCEPTANCE_REPORT = $oldRep }
}