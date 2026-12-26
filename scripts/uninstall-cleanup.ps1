<#
.SYNOPSIS
  evolution-computer-use 卸载后的本机清理：浏览器 profile / cache、L3 临时目录、子会话残留和残留 pid。

.DESCRIPTION
  只清理固定白名单里的瞬时/运行时路径，不碰 procedures、audit、消息等用户数据：
    - <DataDir>\browser（独立 Chromium profile，含 runtime.pid）、browser-cache、chromium-cache
    - <DataDir>\session-control.json、session-preview-control.json、owned-child-sessions.json、*.pid
    - <TempDir>\evocu-l3、ecusl-*（子会话 stage）、evolution-cu-record-*、evolution-cu-session-*.png 等
  默认只预演（不删）；确认后加 -Apply 才真的删。也支持 -DryRun 和 -WhatIf。
  会拒绝根路径、过短路径和受保护目录。

.PARAMETER DataDir
  数据目录，默认 ~/.evolution-computer-use。
.PARAMETER TempDir
  临时目录，默认系统 TEMP。
.PARAMETER Apply
  真正执行清理。不传时只打印预演。
.PARAMETER DryRun
  强制预演，即使同时传了 -Apply。
.PARAMETER KillOrphan
  结束 runtime.pid 指向、且命令行确实带 --user-data-dir=<DataDir>\browser 的孤儿 Chromium 进程。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/uninstall-cleanup.ps1 -DryRun
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/uninstall-cleanup.ps1 -Apply
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$DataDir = (Join-Path $env:USERPROFILE '.evolution-computer-use'),
  [string]$TempDir = [System.IO.Path]::GetTempPath(),
  [switch]$Apply,
  [switch]$DryRun,
  [switch]$KillOrphan
)

$ErrorActionPreference = 'Stop'

function Get-SafeBaseDirectory {
  param([string]$Path, [string]$Label)
  if ([string]::IsNullOrWhiteSpace($Path)) { throw "拒绝清理空路径（$Label）" }
  $full = [System.IO.Path]::GetFullPath($Path)
  $root = [System.IO.Path]::GetPathRoot($full)
  if ($full.TrimEnd([char[]]@('\', '/')) -ieq $root.TrimEnd([char[]]@('\', '/'))) {
    throw "拒绝清理根路径：$full"
  }
  $relative = $full.Substring($root.Length).Trim([char[]]@('\', '/'))
  $segments = @($relative -split '[\\/]' | Where-Object { $_ -ne '' })
  if ($segments.Count -lt 2) { throw "拒绝清理过短路径：$full" }
  $protected = @($env:WINDIR, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData, $env:USERPROFILE, $env:LOCALAPPDATA, $env:APPDATA, $env:PUBLIC)
  foreach ($candidate in $protected) {
    if (-not [string]::IsNullOrWhiteSpace($candidate)) {
      $normalized = [System.IO.Path]::GetFullPath($candidate)
      if ($full.TrimEnd([char[]]@('\', '/')) -ieq $normalized.TrimEnd([char[]]@('\', '/'))) {
        throw "拒绝清理受保护目录：$full"
      }
    }
  }
  return $full
}

function Assert-NoReparsePoint {
  param([string]$Path, [switch]$Recurse)
  if (-not (Test-Path -LiteralPath $Path)) { return }
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    throw "拒绝跟随重解析点（junction/symlink）：$Path"
  }
  if ($Recurse -and $item.PSIsContainer) {
    $children = @(Get-ChildItem -LiteralPath $Path -Force -Recurse -ErrorAction Stop)
    foreach ($child in $children) {
      if ($child.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        throw "拒绝递归清理含重解析点的目录：$($child.FullName)"
      }
    }
  }
}

function Get-AllowedChild {
  param([string]$Path, [string]$Root)
  $full = [System.IO.Path]::GetFullPath($Path)
  $prefix = $Root.TrimEnd([char[]]@('\', '/')) + '\'
  if (-not $full.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "拒绝清理允许目录之外的路径：$full"
  }
  $rest = $full.Substring($prefix.Length)
  if ($rest -match '[\\/]') { throw "只允许清理直接子项：$full" }
  if ($rest -eq '' -or $rest -eq '.' -or $rest -eq '..') { throw "拒绝清理过短路径：$full" }
  return $full
}

try {
  $dataRoot = Get-SafeBaseDirectory -Path $DataDir -Label 'DataDir'
  $tempRoot = Get-SafeBaseDirectory -Path $TempDir -Label 'TempDir'
  Assert-NoReparsePoint -Path $dataRoot
  Assert-NoReparsePoint -Path $tempRoot
} catch {
  Write-Error $_.Exception.Message
  exit 1
}

$preview = $DryRun -or (-not $Apply) -or $WhatIfPreference
if ($WhatIfPreference) { $WhatIfPreference = $false }
$targets = New-Object System.Collections.Generic.List[object]

function Add-Target {
  param([string]$Path, [string]$Kind, [string]$Root)
  $safe = Get-AllowedChild -Path $Path -Root $Root
  $targets.Add([pscustomobject]@{ Path = $safe; Kind = $Kind }) | Out-Null
}

foreach ($literal in @(
    @{ Path = (Join-Path $dataRoot 'browser'); Kind = 'browser profile'; Base = $dataRoot },
    @{ Path = (Join-Path $dataRoot 'browser-cache'); Kind = 'browser cache'; Base = $dataRoot },
    @{ Path = (Join-Path $dataRoot 'chromium-cache'); Kind = 'chromium cache'; Base = $dataRoot },
    @{ Path = (Join-Path $dataRoot 'session-control.json'); Kind = 'session control'; Base = $dataRoot },
    @{ Path = (Join-Path $dataRoot 'session-preview-control.json'); Kind = 'session control preview'; Base = $dataRoot },
    @{ Path = (Join-Path $dataRoot 'owned-child-sessions.json'); Kind = 'child session tracker'; Base = $dataRoot },
    @{ Path = (Join-Path $tempRoot 'evocu-l3'); Kind = 'L3 temp'; Base = $tempRoot }
  )) {
  Add-Target -Path $literal.Path -Kind $literal.Kind -Root $literal.Base
}

$patterns = @(
    @{ Filter = 'ecusl-*'; Directory = $true; Kind = 'child-session temp' },
    @{ Filter = 'evolution-cu-record-*'; Directory = $true; Kind = 'recording temp' },
    @{ Filter = 'evolution-cu-session-*.png'; Directory = $false; Kind = 'session screenshot' },
    @{ Filter = 'evolution-cu-screen-*.png'; Directory = $false; Kind = 'screen screenshot' },
    @{ Filter = 'evolution-cu-desktop-*.png'; Directory = $false; Kind = 'desktop screenshot' },
    @{ Filter = 'evolution-cu-selftest-*.txt'; Directory = $false; Kind = 'selftest temp' }
  )
foreach ($pattern in $patterns) {
  $found = @(Get-ChildItem -LiteralPath $tempRoot -Filter $pattern.Filter -Force -ErrorAction SilentlyContinue)
  foreach ($item in $found) {
    if ($pattern.Directory -and -not $item.PSIsContainer) { continue }
    if (-not $pattern.Directory -and $item.PSIsContainer) { continue }
    Add-Target -Path $item.FullName -Kind $pattern.Kind -Root $tempRoot
  }
}

$pidFiles = @(Get-ChildItem -LiteralPath $dataRoot -Filter '*.pid' -File -Force -ErrorAction SilentlyContinue)
foreach ($file in $pidFiles) { Add-Target -Path $file.FullName -Kind 'stale pid file' -Root $dataRoot }

Write-Host "evolution-computer-use 卸载清理"
Write-Host "  DataDir: $dataRoot"
Write-Host "  TempDir: $tempRoot"
if ($preview) { Write-Host '预演模式：不会删除任何文件。确认后加 -Apply 执行清理。' }

# 残留 pid：只认 runtime.pid 且命令行带 --user-data-dir=<DataDir>\browser 的进程。
$browserDir = Join-Path $dataRoot 'browser'
$runtimePidFile = Join-Path $browserDir 'runtime.pid'
if (Test-Path -LiteralPath $runtimePidFile) {
  $orphanPid = 0
  $rawPid = (Get-Content -LiteralPath $runtimePidFile -Raw -ErrorAction SilentlyContinue)
  if ($rawPid -and [int]::TryParse($rawPid.Trim(), [ref]$orphanPid) -and $orphanPid -gt 0) {
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$orphanPid" -ErrorAction SilentlyContinue
    $ownFlag = "--user-data-dir=" + $browserDir
    $ownQFlag = '--user-data-dir="' + $browserDir + '"'
    $cmdLine = if ($proc -and $proc.CommandLine) { [string]$proc.CommandLine } else { '' }
    $flagIdx = $cmdLine.IndexOf($ownFlag, [System.StringComparison]::OrdinalIgnoreCase)
    $flagMatched = ($cmdLine.IndexOf($ownQFlag, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) -or (
      $flagIdx -ge 0 -and (
        ($flagIdx + $ownFlag.Length) -ge $cmdLine.Length -or
        $cmdLine[$flagIdx + $ownFlag.Length] -eq ' ' -or
        $cmdLine[$flagIdx + $ownFlag.Length] -eq '"'
      )
    )
    if ($flagMatched) {
      if ($KillOrphan -and -not $preview) {
        & taskkill.exe /PID $orphanPid /T /F | Out-Null
        Write-Host "已结束残留浏览器进程 pid $orphanPid"
      } else {
        Write-Host "发现残留浏览器进程 pid $orphanPid（加 -KillOrphan 才会结束）"
      }
    }
  }
}

$would = 0
$removed = 0
$failed = 0
foreach ($target in $targets) {
  if (-not (Test-Path -LiteralPath $target.Path)) { continue }
  if ($preview) {
    Write-Host ("[dry-run] would remove {0}: {1}" -f $target.Kind, $target.Path)
    $would += 1
    continue
  }
  if (-not $PSCmdlet.ShouldProcess($target.Path, "Remove $($target.Kind)")) { continue }
  try {
    Assert-NoReparsePoint -Path $target.Path -Recurse
    Remove-Item -LiteralPath $target.Path -Recurse -Force -ErrorAction Stop
    Write-Host ("[removed] {0}: {1}" -f $target.Kind, $target.Path)
    $removed += 1
  } catch {
    Write-Warning ("清理失败 {0}: {1}" -f $target.Path, $_.Exception.Message)
    $failed += 1
  }
}

if ($preview) {
  Write-Host "预演结束：将清理 $would 项。加 -Apply 执行。"
} else {
  Write-Host "清理完成：删除 $removed 项，失败 $failed 项。"
}
if ($failed -gt 0) { exit 1 }
exit 0