# t4-min-form.ps1 - minimal WinForms form + checkbox (fixture-shaped), then out-of-process UIA probe
param([string]$Label = 'min', [string]$ProbeAction = 'toggle')
$ErrorActionPreference = 'Stop'
$script:utf8 = New-Object System.Text.UTF8Encoding $false
$script:sentId = 0
$script:helper = $null
function Start-Helper([string]$path) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'powershell.exe'
  $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $path + '"'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.StandardOutputEncoding = $script:utf8
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()
  return $proc
}
function Send-Uia($payload, [int]$timeoutMs = 30000) {
  $script:sentId = $script:sentId + 1
  $line = @{ id = $script:sentId; op = 'uia'; args = $payload } | ConvertTo-Json -Compress -Depth 6
  $bytes = $script:utf8.GetBytes($line + [string][char]10)
  $script:helper.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
  $script:helper.StandardInput.BaseStream.Flush()
  $task = $script:helper.StandardOutput.ReadLineAsync()
  if (-not $task.Wait($timeoutMs)) { return @{ error = 'timeout' } }
  if ($null -eq $task.Result) { return @{ error = 'closed' } }
  return ($task.Result | ConvertFrom-Json)
}

try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
$sync = [hashtable]::Synchronized(@{})
$rs = [runspacefactory]::CreateRunspace()
$rs.ApartmentState = 'STA'
$rs.ThreadOptions = 'ReuseThread'
$rs.Open()
$ps = [powershell]::Create()
$ps.Runspace = $rs
[void]$ps.AddScript({
  param($sync)
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $global:minSync = $sync
  $form = New-Object System.Windows.Forms.Form
  $form.Text = 'UIA Min'
  $form.Width = 460
  $form.Height = 520
  $form.StartPosition = 'Manual'
  $form.Left = 60
  $form.Top = 60
  $form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
  $sync.form = $form
  $sync.hwnd = [long]$form.Handle
  $flow = New-Object System.Windows.Forms.FlowLayoutPanel
  $flow.Dock = 'Fill'
  $flow.FlowDirection = 'TopDown'
  $flow.WrapContents = $false
  $flow.Padding = New-Object System.Windows.Forms.Padding(10)
  $form.Controls.Add($flow)
  $check = New-Object System.Windows.Forms.CheckBox
  $check.Text = 'UIA Check'
  $check.Width = 200
  $flow.Controls.Add($check)
  $sync.check = $check
  $sync.checked = $false
  $check.Add_CheckedChanged({ $s = $global:minSync; $s.checked = [bool]$s.check.Checked })
  $form.Add_Shown({ $s = $global:minSync; $s.hwnd = [long]$s.form.Handle; $s.ready = $true })
  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = 150
  $timer.Add_Tick({ $s = $global:minSync; if ($s.stop) { $timer.Stop(); $s.form.Close() } })
  $timer.Start()
  [System.Windows.Forms.Application]::Run($form)
}).AddArgument($sync)
$handle = $ps.BeginInvoke()
$deadline = [DateTime]::UtcNow.AddSeconds(20)
while (-not [bool]$sync.ready -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 50 }
if (-not [bool]$sync.ready) { Write-Output 'MIN setup failed'; [Environment]::Exit(1) }
Start-Sleep -Milliseconds 800
Write-Output ('MIN hwnd=' + [long]$sync.hwnd + ' label=' + $Label)
$probePath = Join-Path (Get-Location) 'docs/design/acceptance/evidence/session-container/t4-uia-probe.ps1'
Write-Output '--- PROBE (plain child) ---'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $probePath -Hwnd ([long]$sync.hwnd) -Name 'UIA Check' -Action none 2>&1 | ForEach-Object { Write-Output ('P1: ' + $_) }
$probe2Path = Join-Path (Get-Location) 'docs/design/acceptance/evidence/session-container/t4-uia-probe2.ps1'
Write-Output '--- PROBE2 (C# fresh STA thread) ---'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $probe2Path -Hwnd ([long]$sync.hwnd) -Name 'UIA Check' -Action $ProbeAction 2>&1 | ForEach-Object { Write-Output ('P3: ' + $_) }
Write-Output '--- PROBE (helper-style launch) ---'
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = 'powershell.exe'
$psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $probePath + '" -Hwnd ' + [long]$sync.hwnd + ' -Name "UIA Check" -Action none'
$psi.UseShellExecute = $false
$psi.RedirectStandardInput = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError = $true
$psi.CreateNoWindow = $true
$psi.StandardOutputEncoding = $script:utf8
$p2 = New-Object System.Diagnostics.Process
$p2.StartInfo = $psi
[void]$p2.Start()
$p2.StandardInput.Close()
$out2 = $p2.StandardOutput.ReadToEnd()
$err2 = $p2.StandardError.ReadToEnd()
$p2.WaitForExit()
foreach ($ln in ($out2 -split "`r?`n")) { if ($ln) { Write-Output ('P2: ' + $ln) } }
if ($err2) { Write-Output ('P2_ERR: ' + $err2) }
$helperPath = Join-Path (Get-Location) 'src/desktop/win32.ps1'
$script:helper = Start-Helper $helperPath
$list = Send-Uia -payload @{ hwnd = [long]$sync.hwnd; op = 'list' }
Write-Output ('HELPER_LIST=' + ($list | ConvertTo-Json -Compress -Depth 6))
$ref = $null
foreach ($el in @($list.data.uia.elements)) { if ([string]$el.name -eq 'UIA Check') { $ref = [string]$el.ref; break } }
Write-Output ('HELPER_REF=' + $ref)
if ($ref) {
  $tog = Send-Uia -payload @{ hwnd = [long]$sync.hwnd; op = 'toggle'; ref = $ref }
  Write-Output ('HELPER_TOGGLE=' + ($tog | ConvertTo-Json -Compress -Depth 6))
  Start-Sleep -Milliseconds 400
  Write-Output ('HELPER_AFTER checked=' + [bool]$sync.checked)
}
try { $script:helper.Kill() } catch { }
$sync.stop = $true
[void]$handle.AsyncWaitHandle.WaitOne(4000)
[Environment]::Exit(0)
