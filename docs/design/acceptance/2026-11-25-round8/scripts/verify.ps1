param([string]$KitRoot = $PSScriptRoot)
$ErrorActionPreference = 'Stop'
$recordPath = Join-Path $KitRoot 'launch-record.json'
if (-not (Test-Path -LiteralPath $recordPath)) { throw 'no launch record in this kit' }
$rec = Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json
$checks = [ordered]@{}
$checks.recordStatus = $rec.status
$checks.hasBackendPid = [bool]$rec.backendPid
$checks.hasReceipt = [bool]$rec.receipt
$checks.kitIsolated = ([string]$rec.home).StartsWith(([string]$KitRoot), [System.StringComparison]::OrdinalIgnoreCase) -and ([string]$rec.userData).StartsWith(([string]$KitRoot), [System.StringComparison]::OrdinalIgnoreCase)

$treeOk = $false
if ($rec.backendPid -and $rec.childPid) {
  $cur = [int]$rec.backendPid
  for ($i = 0; $i -lt 10 -and $cur -gt 0; $i++) {
    if ($cur -eq [int]$rec.childPid) { $treeOk = $true; break }
    $ci = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" -ErrorAction SilentlyContinue
    if ($null -eq $ci) { break }
    $cur = [int]$ci.ParentProcessId
  }
}
$checks.backendInLaunchedTree = $treeOk

$listeners = @()
if ($rec.backendPid) {
  $listeners = @(Get-NetTCPConnection -State Listen -OwningProcess ([int]$rec.backendPid) -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '::1' })
}
$checks.loopbackListenerCount = $listeners.Count
$checks.loopbackPorts = @($listeners | ForEach-Object { $_.LocalPort })
$checks.singleLoopbackListener = ($listeners.Count -eq 1)

$receiptCount = 0
if (Test-Path -LiteralPath $rec.log) {
  $text = Get-Content -LiteralPath $rec.log -Raw -ErrorAction SilentlyContinue
  $rx = '\[ecu-native-probe\] registered tool=ecu_pointer_identity_probe schemaVersion=2 pid=(\d+)'
  $receiptCount = ([regex]::Matches($text, $rx)).Count
}
$checks.receiptCountInLog = $receiptCount
$checks.singleReceipt = ($receiptCount -eq 1)

$checks.reportExists = [bool](Test-Path -LiteralPath $rec.reportPath)
$checks.reportStatus = $null
$checks.reportAllChecksOk = $false
$checks.reportCheckIds = @()
$report = $null
if ($checks.reportExists) {
  try { $report = Get-Content -LiteralPath $rec.reportPath -Raw | ConvertFrom-Json } catch { $report = $null }
}
if ($report) {
  $checks.reportStatus = $report.status
  $checks.reportCheckIds = @($report.checks | ForEach-Object { $_.id })
  $checks.reportAllChecksOk = [bool](@($report.checks).Count -ge 5 -and @($report.checks | Where-Object { $_.ok -ne $true }).Count -eq 0)
}
$checks.reportRootIsTopLevel = $false
if ($report -and $report.root -and $report.root.header) {
  $depth = 0
  if ($null -ne $report.root.header.delegationDepth) { $depth = [int]$report.root.header.delegationDepth }
  $checks.reportRootIsTopLevel = ($report.root.header.origin -ne 'subagent') -and ($depth -eq 0)
}

$eventCount = 0
if (Test-Path -LiteralPath $rec.evidencePath) {
  $eventCount = @(Get-Content -LiteralPath $rec.evidencePath | Where-Object { $_.Trim() }).Count
}
$checks.evidenceEventCount = $eventCount
$checks.evidenceHasMultiAgent = ($eventCount -ge 3)

$pass = ($checks.recordStatus -eq 'accepted') -and $checks.hasBackendPid -and $checks.hasReceipt -and
  $checks.kitIsolated -and $checks.backendInLaunchedTree -and $checks.singleLoopbackListener -and
  $checks.singleReceipt -and ($checks.reportStatus -eq 'pass') -and $checks.reportAllChecksOk -and
  $checks.reportRootIsTopLevel -and $checks.evidenceHasMultiAgent

[ordered]@{ pass = $pass; checks = $checks; record = $recordPath; report = $rec.reportPath; evidence = $rec.evidencePath } | ConvertTo-Json -Depth 8
if (-not $pass) { exit 1 }