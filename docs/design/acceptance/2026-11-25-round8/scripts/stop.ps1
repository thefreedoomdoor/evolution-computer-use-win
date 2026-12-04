param([string]$KitRoot = $PSScriptRoot)
$ErrorActionPreference = 'Stop'
$recordPath = Join-Path $KitRoot 'launch-record.json'
if (-not (Test-Path -LiteralPath $recordPath)) { throw 'no launch record in this kit' }
$rec = Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json

function Write-Record([System.Collections.IDictionary]$data) {
  $tmp = "$recordPath.tmp"
  ($data | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $tmp -Encoding utf8
  Move-Item -LiteralPath $tmp -Destination $recordPath -Force
}

function Save-Stopped([string]$status, [int]$childPid) {
  $stoppedAt = (Get-Date).ToUniversalTime().ToString('o')
  Write-Record ([ordered]@{
    schema = $rec.schema; kit = $rec.kit; startedAtUtc = $rec.startedAtUtc; exe = $rec.exe
    home = $rec.home; userData = $rec.userData; log = $rec.log; errLog = $rec.errLog
    evidencePath = $rec.evidencePath; reportPath = $rec.reportPath
    status = $status; previousStatus = $rec.status; childPid = $childPid; backendPid = $rec.backendPid
    receipt = $rec.receipt; acceptanceReportStatus = $rec.acceptanceReportStatus
    acceptanceChecks = $rec.acceptanceChecks; acceptanceSummary = $rec.acceptanceSummary
    acceptanceFinishedAt = $rec.acceptanceFinishedAt; stoppedAtUtc = $stoppedAt
  })
}

if (-not $rec.childPid) { throw 'record has no childPid' }
$proc = Get-Process -Id ([int]$rec.childPid) -ErrorAction SilentlyContinue
if ($null -eq $proc) {
  Save-Stopped 'already-stopped' ([int]$rec.childPid)
  [ordered]@{ status = 'already-stopped'; childPid = $rec.childPid } | ConvertTo-Json
  exit 0
}

$ok = $true
try {
  if ($rec.exe) {
    $actual = [System.IO.Path]::GetFullPath($proc.Path)
    $expectedExe = [System.IO.Path]::GetFullPath($rec.exe)
    if (-not [string]::Equals($actual, $expectedExe, [System.StringComparison]::OrdinalIgnoreCase)) { $ok = $false }
  }
} catch { $ok = $false }
if ($ok -and $rec.childStartUtc) {
  try {
    $expected = [datetime]::Parse($rec.childStartUtc).ToUniversalTime()
    $delta = [math]::Abs(($proc.StartTime.ToUniversalTime() - $expected).TotalSeconds)
    if ($delta -gt 5) { $ok = $false }
  } catch { $ok = $false }
}
if (-not $ok) { throw 'process identity mismatch; refusing to kill' }

& taskkill.exe /PID $proc.Id /T /F | Out-Null
Start-Sleep -Milliseconds 500
Save-Stopped 'stopped' ([int]$proc.Id)
[ordered]@{ status = 'stopped'; childPid = $proc.Id } | ConvertTo-Json
