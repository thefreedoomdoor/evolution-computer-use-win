# tests/fixtures/desktop-envstate.ps1
# Extracts Run from src/desktop/win32.ps1 and exercises its envstate/restorestate branches against a recording
# [Desk] stub: clipboard formats (text/empty/other), clearing when the action changed the clipboard, non-text
# snapshots reported as unrestorable, and only really restored items reported. Writes UTF-8 JSON to $OutFile.
param([Parameter(Mandatory = $true)][string]$HelperPath, [Parameter(Mandatory = $true)][string]$OutFile)
$ErrorActionPreference = 'Stop'
$text = [IO.File]::ReadAllText($HelperPath)
$runStart = $text.IndexOf('function Run($op, $a) {')
if ($runStart -lt 0) { throw 'Run not found in helper source' }
$loopStart = $text.IndexOf('while ($null -ne ($line = $reader.ReadLine())) {', $runStart)
if ($loopStart -lt 0) { throw 'main loop not found in helper source' }
$runEnd = $text.LastIndexOf([string][char]10 + '}', $loopStart)
if ($runEnd -lt $runStart) { throw 'Run closing brace not found' }
$runText = $text.Substring($runStart, $runEnd - $runStart + 2)
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
public class Desk {
  public static List<string> Calls = new List<string>();
  public static string Clip = null;
  public static bool HasText = false;
  public static bool HasData = false;
  public static long ForegroundValue = 42;
  public static long Foreground() { return ForegroundValue; }
  public static long Focus() { return 43; }
  public static int[] Cursor() { return new int[] { 3, 4 }; }
  public static int[] DisplaySize() { return new int[] { 1920, 1080 }; }
  public static int[] ImeState(long hwnd) { return new int[] { 1, 1 }; }
  public static bool Refocus(long hwnd) { Calls.Add("refocus:" + hwnd); return true; }
  public static bool CursorTo(int x, int y) { Calls.Add("cursor:" + x + "," + y); return true; }
  public static string ClipGet() { Calls.Add("clipget"); return HasText ? Clip : null; }
  public static bool ClipHasData() { Calls.Add("cliphashdata"); return HasData; }
  public static bool ClipSet(string value) { Calls.Add("clipset:" + value); Clip = value; HasText = true; HasData = true; return true; }
  public static bool ClipClear() { Calls.Add("clipclear"); Clip = null; HasText = false; HasData = false; return true; }
  public static bool SetImeState(long hwnd, int conversion, int open) { Calls.Add("ime:" + hwnd + ":" + conversion + ":" + open); return true; }
}
'@
function Assert-ForegroundInput([string]$op) { }
Invoke-Expression $runText
$results = [ordered]@{}
function Reset-Stub($clip, [bool]$hasData) {
  [Desk]::Calls.Clear()
  [Desk]::Clip = $clip
  [Desk]::HasText = ($null -ne $clip)
  [Desk]::HasData = $hasData
}
Reset-Stub $null $false
$state = Run 'envstate' @{}
$results['env-empty-format'] = $state.clipboard.format
$results['env-empty-present'] = $state.clipboard.present
Reset-Stub $null $true
$state = Run 'envstate' @{}
$results['env-other-format'] = $state.clipboard.format
$results['env-other-present'] = $state.clipboard.present
Reset-Stub 'abc' $true
$state = Run 'envstate' @{}
$results['env-text-format'] = $state.clipboard.format
$results['env-text-present'] = $state.clipboard.present
$results['env-text-value'] = $state.clipboard.text
function Restore-Case([string]$name, [hashtable]$state) {
  [Desk]::Calls.Clear()
  $out = Run 'restorestate' @{ state = $state }
  $results[$name] = @{ outcome = $out; calls = @([Desk]::Calls) }
}
Reset-Stub 'changed' $true
Restore-Case 'restore-other' @{ foreground = 42; cursor = @(3, 4); clipboard = @{ present = $false; text = $null; format = 'other' }; ime = @(1, 1) }
Reset-Stub 'changed' $true
Restore-Case 'restore-empty-changed' @{ clipboard = @{ present = $false; text = $null; format = 'empty' } }
Reset-Stub $null $false
Restore-Case 'restore-empty-unchanged' @{ clipboard = @{ present = $false; text = $null; format = 'empty' } }
Reset-Stub 'new' $true
Restore-Case 'restore-text' @{ clipboard = @{ present = $true; text = 'orig'; format = 'text' } }
Reset-Stub 'orig' $true
Restore-Case 'restore-text-same' @{ clipboard = @{ present = $true; text = 'orig'; format = 'text' } }
Reset-Stub $null $false
Restore-Case 'restore-foreground-only' @{ foreground = 42 }
Reset-Stub $null $false
Restore-Case 'restore-no-foreground' @{ clipboard = @{ present = $false; text = $null; format = 'empty' } }
$json = $results | ConvertTo-Json -Depth 8 -Compress
[IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))