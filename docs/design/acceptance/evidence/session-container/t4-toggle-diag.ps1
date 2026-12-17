# t4-toggle-diag.ps1
# T4 minimal experiment: build a WinForms CheckBox on the current desktop (run on Default or on an isolated
# desktop via t4-desktop-runner.ps1), then inspect UIA TogglePattern.Toggle() failure details and compare with
# MSAA accDoDefaultAction and BM_CLICK. Prints ASCII-keyed diagnostics.
param([string]$Label = 'run')
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName Accessibility
$native = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class T4DiagNative {
  [StructLayout(LayoutKind.Sequential)] public struct USEROBJECTFLAGS { public bool fInherit; public bool fReserved; public uint dwFlags; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint tid);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetActiveWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetFocus();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int index);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetUserObjectInformation(IntPtr h, int index, StringBuilder sb, int len, out int needed);
  [DllImport("user32.dll", EntryPoint = "GetUserObjectInformationW")] public static extern bool GetUserObjectFlags(IntPtr h, int index, ref USEROBJECTFLAGS uof, int len, out int needed);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("oleacc.dll")] public static extern int AccessibleObjectFromWindow(IntPtr hwnd, int idObject, ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out object ppvObject);
  public static string Name(IntPtr h) { var sb = new StringBuilder(256); int n; if (h == IntPtr.Zero) return "(null)"; if (!GetUserObjectInformation(h, 2, sb, 512, out n)) return "ERR:" + Marshal.GetLastWin32Error(); return sb.ToString(); }
  public static string Flags(IntPtr h) { USEROBJECTFLAGS f = new USEROBJECTFLAGS(); int n = 0; if (!GetUserObjectFlags(h, 1, ref f, Marshal.SizeOf(typeof(USEROBJECTFLAGS)), out n)) return "ERR:" + Marshal.GetLastWin32Error(); return "0x" + f.dwFlags.ToString("X"); }
  public static string Cls(IntPtr h) { var sb = new StringBuilder(256); GetClassName(h, sb, 256); return sb.ToString(); }
  public static string Rect(IntPtr h) { RECT r; if (!GetWindowRect(h, out r)) return "ERR"; return r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom; }
}
'@
if (-not ('T4DiagNative' -as [type])) { Add-Type -TypeDefinition $native }
function Show-Exception([string]$tag, $err) {
  $e = $err.Exception
  $i = 0
  while ($null -ne $e -and $i -lt 6) {
    $hr = ''
    try { $hr = ('0x{0:X8}' -f $e.HResult) } catch { }
    Write-Output ($tag + ' EX[' + $i + '] type=' + $e.GetType().FullName + ' hresult=' + $hr + ' msg=' + ($e.Message -replace '[\r\n]+', ' '))
    if ($e.StackTrace) { foreach ($ln in ($e.StackTrace -split "`n" | Select-Object -First 5)) { Write-Output ($tag + '   at ' + $ln.Trim()) } }
    $e = $e.InnerException
    $i = $i + 1
  }
}
function Dump-State([string]$tag) {
  $s = $script:sync
  Write-Output ($tag + ' sync.checked=' + [bool]$s.checked + ' events=' + [int]$s.events + ' title=' + [string]$s.form.Text)
}
$script:sync = $null
$script:handle = $null
function Exit-Diag([int]$code) {
  try { if ($script:sync) { $script:sync.stop = $true } } catch { }
  if ($script:handle) {
    $dl = [DateTime]::UtcNow.AddSeconds(4)
    while (-not $script:handle.IsCompleted -and [DateTime]::UtcNow -lt $dl) { Start-Sleep -Milliseconds 50 }
  }
  [Environment]::Exit($code)
}
$tid = [T4DiagNative]::GetCurrentThreadId()
$winsta = [T4DiagNative]::GetProcessWindowStation()
$desk = [T4DiagNative]::GetThreadDesktop($tid)
$inputDesk = [T4DiagNative]::OpenInputDesktop(0, $false, 0x0001)
Write-Output ('DIAG label=' + $Label + ' pid=' + $PID + ' tid=' + $tid)
Write-Output ('STATION name=' + [T4DiagNative]::Name($winsta) + ' flags=' + [T4DiagNative]::Flags($winsta))
Write-Output ('DESKTOP name=' + [T4DiagNative]::Name($desk) + ' flags=' + [T4DiagNative]::Flags($desk) + ' handle=' + $desk)
Write-Output ('INPUT_DESKTOP name=' + [T4DiagNative]::Name($inputDesk) + ' handle=' + $inputDesk)
if ($inputDesk -ne [IntPtr]::Zero) { [void][T4DiagNative]::CloseDesktop($inputDesk) }
$fg = [T4DiagNative]::GetForegroundWindow()
Write-Output ('BEFORE fg=' + $fg + ' fgClass=' + [T4DiagNative]::Cls($fg) + ' active=' + [T4DiagNative]::GetActiveWindow() + ' focus=' + [T4DiagNative]::GetFocus())
$script:sync = [hashtable]::Synchronized(@{})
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
  $global:t4diagSync = $sync
  $form = New-Object System.Windows.Forms.Form
  $form.Text = 'T4 Toggle Diag'
  $form.Width = 320
  $form.Height = 180
  $form.StartPosition = 'Manual'
  $form.Left = 40
  $form.Top = 40
  $form.Font = New-Object System.Drawing.Font('Segoe UI', 10)
  $sync.form = $form
  $sync.hwnd = [long]$form.Handle
  $flow = New-Object System.Windows.Forms.FlowLayoutPanel
  $flow.Dock = 'Fill'
  $flow.FlowDirection = 'TopDown'
  $flow.WrapContents = $false
  $flow.Padding = New-Object System.Windows.Forms.Padding(10)
  $form.Controls.Add($flow)
  $sync.flow = $flow
  $check = New-Object System.Windows.Forms.CheckBox
  $check.Text = 'UIA Check'
  $check.Width = 200
  $flow.Controls.Add($check)
  $sync.check = $check
  $sync.checked = $false
  $sync.events = 0
  $sync.ready = $false
  $sync.stop = $false
  $check.Add_CheckedChanged({ $s = $global:t4diagSync; $s.checked = [bool]$s.check.Checked; $s.events = [int]$s.events + 1 })
  $form.Add_Shown({ $s = $global:t4diagSync; $s.hwnd = [long]$s.form.Handle; $s.checkHwnd = [long]$s.check.Handle; $s.ready = $true })
  $timer = New-Object System.Windows.Forms.Timer
  $timer.Interval = 150
  $timer.Add_Tick({ $s = $global:t4diagSync; if ($s.stop) { $timer.Stop(); $s.form.Close() } })
  $timer.Start()
  [System.Windows.Forms.Application]::Run($form)
}).AddArgument($script:sync)
$script:handle = $ps.BeginInvoke()
$deadline = [DateTime]::UtcNow.AddSeconds(20)
while (-not [bool]$script:sync.ready -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 50 }
if (-not [bool]$script:sync.ready) { Write-Output 'DIAG setup failed: window never appeared'; Exit-Diag 1 }
$hwnd = [long]$script:sync.hwnd
$checkHwnd = [long]$script:sync.checkHwnd
Start-Sleep -Milliseconds 500
Write-Output ('FORM hwnd=' + $hwnd + ' visible=' + [T4DiagNative]::IsWindowVisible([IntPtr]$hwnd) + ' enabled=' + [T4DiagNative]::IsWindowEnabled([IntPtr]$hwnd) + ' iconic=' + [T4DiagNative]::IsIconic([IntPtr]$hwnd) + ' style=' + ('0x{0:X}' -f [int64][T4DiagNative]::GetWindowLongPtr([IntPtr]$hwnd, -16)) + ' rect=' + [T4DiagNative]::Rect([IntPtr]$hwnd))
Write-Output ('CHECK hwnd=' + $checkHwnd + ' class=' + [T4DiagNative]::Cls([IntPtr]$checkHwnd) + ' visible=' + [T4DiagNative]::IsWindowVisible([IntPtr]$checkHwnd) + ' enabled=' + [T4DiagNative]::IsWindowEnabled([IntPtr]$checkHwnd) + ' parent=' + [T4DiagNative]::GetParent([IntPtr]$checkHwnd) + ' style=' + ('0x{0:X}' -f [int64][T4DiagNative]::GetWindowLongPtr([IntPtr]$checkHwnd, -16)) + ' rect=' + [T4DiagNative]::Rect([IntPtr]$checkHwnd))
$fg = [T4DiagNative]::GetForegroundWindow()
Write-Output ('AFTER_SHOW fg=' + $fg + ' fgIsForm=' + ($fg -eq [IntPtr]$hwnd) + ' fgClass=' + [T4DiagNative]::Cls($fg) + ' active=' + [T4DiagNative]::GetActiveWindow() + ' focus=' + [T4DiagNative]::GetFocus())
$probePath = Join-Path $PSScriptRoot 't4-uia-probe.ps1'
Write-Output '--- OUT-OF-PROCESS UIA PROBE (before) ---'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $probePath -Hwnd $hwnd -Name 'UIA Check' -Action toggle 2>&1 | ForEach-Object { Write-Output ('PROBE: ' + [string]$_) }
Start-Sleep -Milliseconds 300
Dump-State 'AFTER_PROBE1'
$iid = [Guid]'618736E0-3C3D-11CF-810C-00AA00389B71'
$acc = $null
$hr = [T4DiagNative]::AccessibleObjectFromWindow([IntPtr]$checkHwnd, -4, [ref]$iid, [ref]$acc)
Write-Output ('MSAA hr=0x' + ('{0:X8}' -f $hr) + ' got=' + ($null -ne $acc))
if ($null -ne $acc) {
  $ia = $null
  try { $ia = [Accessibility.IAccessible]$acc } catch { Show-Exception 'MSAA_CAST' $_ }
  try { Write-Output ('MSAA accName=' + $ia.get_accName(0)) } catch { Write-Output 'MSAA accName failed'; Show-Exception 'MSAA_NAME' $_ }
  try { Write-Output ('MSAA accRole=' + $ia.get_accRole(0)) } catch { Write-Output 'MSAA accRole failed'; Show-Exception 'MSAA_ROLE' $_ }
  try { Write-Output ('MSAA accState=' + $ia.get_accState(0)) } catch { Write-Output 'MSAA accState failed'; Show-Exception 'MSAA_STATE' $_ }
  try { Write-Output ('MSAA accDefaultAction=' + $ia.get_accDefaultAction(0)) } catch { Write-Output 'MSAA accDefaultAction failed'; Show-Exception 'MSAA_DA' $_ }
  try { $ia.accDoDefaultAction(0); Write-Output 'MSAA_DODEFAULT=OK' } catch { Write-Output 'MSAA_DODEFAULT=FAIL'; Show-Exception 'MSAA_DO' $_ }
  Start-Sleep -Milliseconds 300
  Dump-State 'AFTER_MSAA'
}
$sm = [T4DiagNative]::SendMessage([IntPtr]$checkHwnd, [uint32]0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
Write-Output ('BM_CLICK_SEND ret=' + $sm)
Start-Sleep -Milliseconds 300
Dump-State 'AFTER_BM_CLICK'
Write-Output '--- OUT-OF-PROCESS UIA PROBE (after) ---'
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $probePath -Hwnd $hwnd -Name 'UIA Check' -Action toggle 2>&1 | ForEach-Object { Write-Output ('PROBE: ' + [string]$_) }
Start-Sleep -Milliseconds 300
Dump-State 'AFTER_PROBE2'
Write-Output ('DIAG_DONE label=' + $Label)
Exit-Diag 0
