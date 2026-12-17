# t4-uia-probe.ps1 - out-of-process UIA client probe for T4
# Queries the window handle, lists UIA properties/patterns of the checkbox, tries TogglePattern.Toggle()
# and prints raw exception type/HRESULT/stack. Runs as its own powershell.exe process.
param([long]$Hwnd = 0, [string]$Name = 'UIA Check', [string]$Action = 'toggle')
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class T4ProbeDpi { [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx); [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr ctx); }'
$procDpi = [T4ProbeDpi]::SetProcessDpiAwarenessContext([IntPtr](-4))
$oldDpi = [T4ProbeDpi]::SetThreadDpiAwarenessContext([IntPtr](-4))
Write-Output ('PROBE_DPI procOk=' + $procDpi + ' oldThread=' + $oldDpi)
function Show-Ex([string]$tag, $err) {
  $e = $err.Exception
  Write-Output ($tag + '_EX_TYPE=' + $e.GetType().FullName)
  Write-Output ($tag + '_EX_HRESULT=0x' + ('{0:X8}' -f $e.HResult))
  Write-Output ($tag + '_EX_MSG=' + $e.Message)
  if ($e.InnerException) {
    Write-Output ($tag + '_INNER_TYPE=' + $e.InnerException.GetType().FullName)
    Write-Output ($tag + '_INNER_HRESULT=0x' + ('{0:X8}' -f $e.InnerException.HResult))
    Write-Output ($tag + '_INNER_MSG=' + $e.InnerException.Message)
  }
  Write-Output ($tag + '_STACK=' + (($e.StackTrace -replace "`r?`n", ' | ')))
}
Write-Output ('PROBE pid=' + $PID + ' hwnd=' + $Hwnd + ' name=' + $Name + ' action=' + $Action)
try {
  $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd)
} catch { Show-Ex 'PROBE_ROOT' $_; Write-Output 'PROBE_DONE'; exit 0 }
$rc = $root.Current
Write-Output ('PROBE_ROOT name=[' + $rc.Name + '] type=' + $rc.ControlType.ProgrammaticName + ' class=' + $rc.ClassName + ' framework=' + $rc.FrameworkId + ' enabled=' + $rc.IsEnabled + ' offscreen=' + $rc.IsOffscreen + ' hwnd=' + $rc.NativeWindowHandle)
$all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
Write-Output ('PROBE_DESCENDANTS count=' + $all.Count)
foreach ($el in $all) {
  $c = $el.Current
  Write-Output ('PROBE_EL name=[' + $c.Name + '] type=' + $c.ControlType.ProgrammaticName + ' class=' + $c.ClassName + ' framework=' + $c.FrameworkId + ' hwnd=' + $c.NativeWindowHandle + ' enabled=' + $c.IsEnabled + ' focusable=' + $c.IsKeyboardFocusable + ' offscreen=' + $c.IsOffscreen)
}
function Walk-Raw($parent, [string]$path, [int]$depth) {
  if ($depth -gt 4) { return }
  $idx = 0
  $child = [System.Windows.Automation.TreeWalker]::RawViewWalker.GetFirstChild($parent)
  while ($null -ne $child) {
    $cp = $path + '/' + $idx
    try {
      $cc = $child.Current
      Write-Output ('PROBE_RAW path=' + $cp + ' name=[' + $cc.Name + '] type=' + $cc.ControlType.ProgrammaticName + ' class=' + $cc.ClassName + ' hwnd=' + $cc.NativeWindowHandle + ' enabled=' + $cc.IsEnabled)
    } catch { Write-Output ('PROBE_RAW path=' + $cp + ' ERR=' + $_.Exception.Message) }
    Walk-Raw $child $cp ($depth + 1)
    $idx = $idx + 1
    $child = [System.Windows.Automation.TreeWalker]::RawViewWalker.GetNextSibling($child)
  }
}
Write-Output '--- RAW WALK ---'
Walk-Raw $root '' 0
$target = $null
$target = $null
foreach ($el in $all) { if ($el.Current.Name -eq $Name) { $target = $el; break } }
if (-not $target) { Write-Output 'PROBE_TARGET=notfound'; Write-Output 'PROBE_DONE'; exit 0 }
$c = $target.Current
Write-Output ('PROBE_TARGET name=[' + $c.Name + '] type=' + $c.ControlType.ProgrammaticName + ' class=' + $c.ClassName + ' framework=' + $c.FrameworkId + ' hwnd=' + $c.NativeWindowHandle + ' enabled=' + $c.IsEnabled + ' focusable=' + $c.IsKeyboardFocusable + ' offscreen=' + $c.IsOffscreen + ' rect=' + $c.BoundingRectangle)
try { Write-Output ('PROBE_PATTERNS=' + ((@($target.GetSupportedPatterns()) | ForEach-Object { $_.ProgrammaticName }) -join ',')) } catch { Show-Ex 'PROBE_PATTERNS' $_ }
$toggle = $null
try {
  $pattern = $null
  $has = $target.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)
  Write-Output ('PROBE_HAS_TOGGLE=' + $has)
  if ($has) {
    $toggle = [System.Windows.Automation.TogglePattern]$pattern
    Write-Output ('PROBE_TOGGLE_STATE_BEFORE=' + $toggle.Current.ToggleState)
  }
} catch { Show-Ex 'PROBE_GETPATTERN' $_ }
if ($toggle -and $Action -eq 'toggle') {
  try {
    $toggle.Toggle()
    Write-Output 'PROBE_TOGGLE_CALL=ok'
  } catch {
    Show-Ex 'PROBE_TOGGLE' $_
  }
  Start-Sleep -Milliseconds 400
  try { Write-Output ('PROBE_TOGGLE_STATE_AFTER=' + $toggle.Current.ToggleState) } catch { Show-Ex 'PROBE_STATE_AFTER' $_ }
}
Write-Output 'PROBE_DONE'
exit 0