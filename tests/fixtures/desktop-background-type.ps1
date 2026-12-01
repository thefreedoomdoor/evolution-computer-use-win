# Offline assertions for the background typing target in src/desktop/win32.ps1.
# Run by tests/desktopBackgroundType.test.ts. It opens no window, starts no helper and synthesizes no input: it pulls the
# real IsTextControl / TypingTarget / Type methods out of the helper source by name, compiles them inside a stub Desk
# whose window state is scripted, and proves where each character is posted. A passing run prints
# "DESKTOP_BACKGROUND_TYPE_OK <checkCount>"; any failed assertion throws.
param([Parameter(Mandatory = $true)][string]$Source)
$ErrorActionPreference = 'Stop'
$script:checks = 0
$nl = [string][char]10

$text = [System.IO.File]::ReadAllText($Source)

function Get-MatchingBrace([string]$body, [int]$openIndex) {
  $depth = 0
  $i = $openIndex
  $n = $body.Length
  while ($i -lt $n) {
    $c = $body[$i]
    if ($c -ceq '/' -and ($i + 1) -lt $n -and $body[$i + 1] -ceq '/') {
      $stop = $body.IndexOf([char]10, $i)
      if ($stop -lt 0) { break }
      $i = $stop + 1
      continue
    }
    if ($c -ceq '/' -and ($i + 1) -lt $n -and $body[$i + 1] -ceq '*') {
      $stop = $body.IndexOf('*/', $i + 2)
      if ($stop -lt 0) { throw 'unterminated block comment while reading a method' }
      $i = $stop + 2
      continue
    }
    if ($c -ceq '@' -and ($i + 1) -lt $n -and $body[$i + 1] -ceq '"') {
      $j = $i + 2
      while ($j -lt $n) {
        if ($body[$j] -ceq '"') {
          if (($j + 1) -lt $n -and $body[$j + 1] -ceq '"') { $j = $j + 2; continue }
          break
        }
        $j++
      }
      $i = $j + 1
      continue
    }
    if ($c -ceq '"' -or $c -ceq "'") {
      $quote = $c
      $j = $i + 1
      while ($j -lt $n) {
        if ($body[$j] -ceq '\') { $j = $j + 2; continue }
        if ($body[$j] -ceq $quote) { break }
        $j++
      }
      $i = $j + 1
      continue
    }
    if ($c -ceq '{') { $depth = $depth + 1 }
    elseif ($c -ceq '}') {
      $depth = $depth - 1
      if ($depth -eq 0) { return $i }
    }
    $i++
  }
  throw 'a method body in src/desktop/win32.ps1 is not balanced'
}

function Get-Method([string]$body, [string]$signature) {
  $at = $body.IndexOf($signature, [System.StringComparison]::Ordinal)
  if ($at -lt 0) { throw ('src/desktop/win32.ps1 no longer declares ' + $signature) }
  if ($body.IndexOf($signature, $at + 1, [System.StringComparison]::Ordinal) -ge 0) {
    throw ('src/desktop/win32.ps1 declares ' + $signature + ' more than once')
  }
  $open = $body.IndexOf('{', $at + $signature.Length)
  if ($open -lt 0) { throw ('src/desktop/win32.ps1 has no body after ' + $signature) }
  $close = Get-MatchingBrace $body $open
  return $body.Substring($at, $close - $at + 1)
}

$isTextControl = Get-Method $text 'static bool IsTextControl(IntPtr h)'
$typingTarget = Get-Method $text 'static IntPtr TypingTarget(IntPtr top)'
$typeOne = Get-Method $text 'public static void Type(long hwnd, string text)'
$typeThree = Get-Method $text 'public static void Type(long hwnd, string text, int delay)'
$methods = @($isTextControl, $typingTarget, $typeOne, $typeThree)

function Check([bool]$ok, [string]$message) {
  if (-not $ok) { throw ('assertion failed: ' + $message) }
  $script:checks = $script:checks + 1
}

$joined = [string]::Join($nl, $methods)
foreach ($forbidden in @('SetForegroundWindow', 'SetFocus', 'AttachThreadInput', 'SendInput')) {
  Check ($joined.IndexOf($forbidden, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) ('the typing path must never call ' + $forbidden)
}

$stub = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class Desk {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct GUITHREADINFO { public int cbSize, flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret; }
  delegate bool EnumProc(IntPtr h, IntPtr l);

  public static readonly List<string> Posts = new List<string>();
  public static readonly List<int> Rests = new List<int>();
  public static int Enumerations;
  public static bool StoppedFlag;
  static readonly Dictionary<long, string> Classes = new Dictionary<long, string>();
  static readonly Dictionary<long, bool> Shown = new Dictionary<long, bool>();
  static readonly Dictionary<long, long[]> Kids = new Dictionary<long, long[]>();
  static long FocusHwnd;

  public static void Reset() { Posts.Clear(); Rests.Clear(); Enumerations = 0; StoppedFlag = false; Classes.Clear(); Shown.Clear(); Kids.Clear(); FocusHwnd = 0; }
  public static void SetClass(long h, string name) { Classes[h] = name; }
  public static void SetShown(long h, bool shown) { Shown[h] = shown; }
  public static void SetKids(long h, long[] children) { Kids[h] = children; }
  public static void SetFocusHwnd(long h) { FocusHwnd = h; }

  public static string JoinedPosts() {
    string all = "";
    foreach (string post in Posts) { if (all.Length > 0) { all += ";"; } all += post; }
    return all;
  }
  public static string JoinedRests() {
    string all = "";
    foreach (int ms in Rests) { if (all.Length > 0) { all += ","; } all += ms.ToString(); }
    return all;
  }

  static bool Stopped() { return StoppedFlag; }
  static bool Rest(int ms) { Rests.Add(ms); return false; }
  static IntPtr Live(long hwnd) { return new IntPtr(hwnd); }
  static string ClassName(long hwnd) { string name; return Classes.TryGetValue(hwnd, out name) ? name : ""; }
  static bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l) { Posts.Add(h.ToInt64().ToString() + "|" + msg.ToString() + "|" + w.ToInt64().ToString()); return true; }
  static uint GetWindowThreadProcessId(IntPtr h, out uint pid) { pid = 7; return 3; }
  static bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info) { info.hwndFocus = new IntPtr(FocusHwnd); return true; }
  static bool IsWindowVisible(IntPtr h) { bool shown; return Shown.TryGetValue(h.ToInt64(), out shown) ? shown : true; }
  static bool EnumChildWindows(IntPtr parent, EnumProc callback, IntPtr param) {
    Enumerations = Enumerations + 1;
    long[] children;
    if (!Kids.TryGetValue(parent.ToInt64(), out children) || children == null) { return true; }
    foreach (long child in children) { if (!callback(new IntPtr(child), param)) { return false; } }
    return true;
  }
  static bool SetForegroundWindow(IntPtr h) { throw new InvalidOperationException("SetForegroundWindow must never be called"); }
  static IntPtr SetFocus(IntPtr h) { throw new InvalidOperationException("SetFocus must never be called"); }
  static bool AttachThreadInput(uint a, uint b, bool attach) { throw new InvalidOperationException("AttachThreadInput must never be called"); }
  static uint SendInput(uint count, IntPtr inputs, int size) { throw new InvalidOperationException("SendInput must never be called"); }

__METHODS__
}
'@

$definition = $stub.Replace('__METHODS__', $joined)
Add-Type -TypeDefinition $definition

$flags = [System.Reflection.BindingFlags]'NonPublic, Static'
$isTextMethod = ([type][Desk]).GetMethod('IsTextControl', $flags)
$typingMethod = ([type][Desk]).GetMethod('TypingTarget', $flags)
if ($null -eq $isTextMethod) { throw 'the compiled stub has no IsTextControl method' }
if ($null -eq $typingMethod) { throw 'the compiled stub has no TypingTarget method' }

function Invoke-IsText([long]$hwnd) {
  return [bool]$isTextMethod.Invoke($null, [object[]]@([IntPtr]$hwnd))
}
function Invoke-Typing([long]$hwnd) {
  return [IntPtr]$typingMethod.Invoke($null, [object[]]@([IntPtr]$hwnd))
}
function Get-InnerOfType([System.Exception]$failure, [type]$type) {
  $current = $failure
  while ($null -ne $current) {
    if ($type.IsInstanceOfType($current)) { return $current }
    $current = $current.InnerException
  }
  return $null
}
function Expected-Posts([long]$target, [string]$text) {
  $parts = @()
  foreach ($ch in $text.ToCharArray()) { $parts += ([string]$target + '|258|' + ([int]$ch).ToString()) }
  return ($parts -join ';')
}

# 1) A focused control takes every character, and no child is enumerated.
[Desk]::Reset()
[Desk]::SetClass(100, 'Notepad')
[Desk]::SetKids(100, [long[]]@(300))
[Desk]::SetClass(300, 'Edit')
[Desk]::SetShown(300, $true)
[Desk]::SetClass(500, 'Edit')
[Desk]::SetFocusHwnd(500)
[Desk]::Type(100, 'abc', 0)
Check ([Desk]::JoinedPosts() -ceq (Expected-Posts 500 'abc')) 'with a focused control every character goes to it'
Check ([Desk]::Enumerations -eq 0) 'a focused control is used without enumerating children'

# 2) No focus, a visible RichEditD2DPT child: the document control takes the characters, the top window none.
[Desk]::Reset()
[Desk]::SetClass(100, 'Chrome_WidgetWin_1')
[Desk]::SetKids(100, [long[]]@(300))
[Desk]::SetClass(300, 'RichEditD2DPT')
[Desk]::SetShown(300, $true)
[Desk]::Type(100, 'hi', 0)
Check ([Desk]::JoinedPosts() -ceq (Expected-Posts 300 'hi')) 'with no focus the visible RichEdit child receives the characters'
Check ([Desk]::Enumerations -eq 1) 'the children are enumerated once for the whole string'

# 3) A hidden Edit is skipped and the visible Edit is chosen.
[Desk]::Reset()
[Desk]::SetClass(100, 'Notepad')
[Desk]::SetKids(100, [long[]]@(400, 401))
[Desk]::SetClass(400, 'Edit')
[Desk]::SetShown(400, $false)
[Desk]::SetClass(401, 'Edit')
[Desk]::SetShown(401, $true)
[Desk]::Type(100, 'x', 0)
Check ([Desk]::JoinedPosts() -ceq (Expected-Posts 401 'x')) 'a hidden Edit is skipped and the visible Edit receives the character'

# 4) No focus and no text control: an exact refusal, and nothing is posted.
[Desk]::Reset()
[Desk]::SetClass(100, 'Notepad')
[Desk]::SetKids(100, [long[]]@(600))
[Desk]::SetClass(600, 'Button')
[Desk]::SetShown(600, $true)
$caught = $null
try { [Desk]::Type(100, 'ab', 0) } catch { $caught = $_.Exception }
$invalid = Get-InnerOfType $caught ([System.InvalidOperationException])
Check ($null -ne $invalid) 'a window with no text control is refused'
$expectedMessage = -join [char[]]@(0x7A97, 0x53E3, 0x5728, 0x540E, 0x53F0, 0x6CA1, 0x6709, 0x53EF, 0x63A5, 0x6536, 0x5B57, 0x7B26, 0x7684, 0x63A7, 0x4EF6, 0xFF0C, 0x8FD9, 0x4E00, 0x6B65, 0x6CA1, 0x6709, 0x8F93, 0x5165, 0x3002)
Check ($invalid.Message -ceq $expectedMessage) ('the refusal names the reason exactly; got: ' + $invalid.Message)
Check (([Desk]::Posts).Count -eq 0) 'a refused window receives no characters'
Check (([Desk]::Rests).Count -eq 0) 'a refused window never reaches the settle delay'

# 5) A top window that is itself an Edit takes the characters.
[Desk]::Reset()
[Desk]::SetClass(100, 'Edit')
[Desk]::Type(100, 'ok', 0)
Check ([Desk]::JoinedPosts() -ceq (Expected-Posts 100 'ok')) 'a top window that is itself an Edit receives the characters'
Check ([Desk]::Enumerations -eq 0) 'a top window that is a text control needs no child enumeration'

# 6) The class name decides, case-insensitively, and nothing else is a text control.
[Desk]::Reset()
[Desk]::SetClass(1, 'Edit')
[Desk]::SetClass(2, 'edit')
[Desk]::SetClass(3, 'RichEditD2DPT')
[Desk]::SetClass(4, 'RICHEDIT50W')
[Desk]::SetClass(5, 'RichEdit')
[Desk]::SetClass(6, 'Button')
[Desk]::SetClass(7, 'Editor')
[Desk]::SetClass(8, '')
Check (Invoke-IsText 1) 'Edit is a text control'
Check (Invoke-IsText 2) 'the class match ignores case'
Check (Invoke-IsText 3) 'RichEditD2DPT is a text control'
Check (Invoke-IsText 4) 'RICHEDIT50W is a text control'
Check (Invoke-IsText 5) 'a plain RichEdit is a text control'
Check (-not (Invoke-IsText 6)) 'a Button is not a text control'
Check (-not (Invoke-IsText 7)) 'Editor is not the Edit class'
Check (-not (Invoke-IsText 8)) 'an empty class name is not a text control'
Check (-not (Invoke-IsText 999)) 'an unknown window is not a text control'

# 7) TypingTarget returns the focused control directly when there is one.
[Desk]::Reset()
[Desk]::SetClass(700, 'Notepad')
[Desk]::SetClass(701, 'Edit')
[Desk]::SetFocusHwnd(701)
Check ((Invoke-Typing 700).ToInt64() -eq 701) 'TypingTarget returns the focused control when there is one'
Check ([Desk]::Enumerations -eq 0) 'TypingTarget does not enumerate when a control has focus'

# 8) A stopped run posts nothing and never looks for a target.
[Desk]::Reset()
[Desk]::SetClass(100, 'Edit')
[Desk]::StoppedFlag = $true
[Desk]::Type(100, 'ab', 0)
Check (([Desk]::Posts).Count -eq 0) 'a stopped run posts nothing'
Check ([Desk]::Enumerations -eq 0) 'a stopped run never looks for a target'

# 9) The delayed path streams each character and ends with the settle delay.
[Desk]::Reset()
[Desk]::SetClass(500, 'Edit')
[Desk]::SetFocusHwnd(500)
[Desk]::Type(100, 'ab', 45)
Check ([Desk]::JoinedPosts() -ceq (Expected-Posts 500 'ab')) 'the delayed path still posts to the resolved control'
Check ([Desk]::JoinedRests() -ceq '45,45,60') 'each character waits its delay and the run ends with the settle delay'

# 10) The two-argument overload reaches the same fixed body.
[Desk]::Reset()
[Desk]::SetClass(100, 'Edit')
[Desk]::Type(100, 'ab')
Check ([Desk]::JoinedPosts() -ceq (Expected-Posts 100 'ab')) 'the two-argument overload reaches the same fixed body'

Write-Output ('DESKTOP_BACKGROUND_TYPE_OK ' + $script:checks)
