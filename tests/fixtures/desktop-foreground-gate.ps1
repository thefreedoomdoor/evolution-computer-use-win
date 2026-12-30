# tests/fixtures/desktop-foreground-gate.ps1
# Extracts Assert-ForegroundInput and Run from src/desktop/win32.ps1, swaps [Desk] for a recording stub, and proves
# the real-input ops (rdrag/rclick/rtype/rkey/rscroll/rmove/rclose) are refused unless the helper has -Pipe and -Key.
# The stub never sends any input; results are written as UTF-8 JSON to $OutFile.
param([Parameter(Mandatory = $true)][string]$HelperPath, [Parameter(Mandatory = $true)][string]$OutFile)
$ErrorActionPreference = 'Stop'
$text = [IO.File]::ReadAllText($HelperPath)
$gateMatch = [regex]::Match($text, '(?ms)^function Assert-ForegroundInput\(\[string\]\$op\) \{.*?^\}')
if (-not $gateMatch.Success) { throw 'Assert-ForegroundInput not found in helper source' }
$runStart = $text.IndexOf('function Run($op, $a) {')
if ($runStart -lt 0) { throw 'Run not found in helper source' }
$loopStart = $text.IndexOf('while ($null -ne ($line = $reader.ReadLine())) {', $runStart)
if ($loopStart -lt 0) { throw 'main loop not found in helper source' }
$runEnd = $text.LastIndexOf([string][char]10 + '}', $loopStart)
if ($runEnd -lt $runStart) { throw 'Run closing brace not found' }
$runText = $text.Substring($runStart, $runEnd - $runStart + 2)
Add-Type -TypeDefinition @'
using System.Collections.Generic;
public class Desk {
  public static List<string> Calls = new List<string>();
  public static void RealDrag(int x, int y, int x2, int y2, bool right, int hold) { Calls.Add("rdrag"); }
  public static void RealClick(int x, int y, bool right, int count, int hold) { Calls.Add("rclick"); }
  public static void RealType(string text, int delay) { Calls.Add("rtype"); }
  public static void RealKey(int vk, int[] modifiers, int hold) { Calls.Add("rkey"); }
  public static void RealScroll(int x, int y, int up, int right) { Calls.Add("rscroll"); }
  public static void RealMove(int x, int y) { Calls.Add("rmove"); }
  public static void RealClose() { Calls.Add("rclose"); }
}
'@
Invoke-Expression $gateMatch.Value
Invoke-Expression $runText
$Pipe = ''
$Key = ''
$realOps = @('rdrag','rclick','rtype','rkey','rscroll','rmove','rclose')
$payloads = @{
  rdrag = @{ x = 1; y = 2; x2 = 3; y2 = 4; right = $false; hold = 0 }
  rclick = @{ x = 1; y = 2; right = $false; count = 1; hold = 0 }
  rtype = @{ text = 'x'; delay = 0 }
  rkey = @{ vk = 13; modifiers = @(); hold = 0 }
  rscroll = @{ x = 1; y = 2; up = 1; right = 0 }
  rmove = @{ x = 1; y = 2 }
  rclose = @{}
}
$results = [ordered]@{}
$background = [ordered]@{}
foreach ($op in $realOps) {
  $Pipe = ''; $Key = ''
  try { $reply = Run $op $payloads[$op]; $background[$op] = @{ threw = $false; result = $reply } }
  catch { $background[$op] = @{ threw = $true; message = [string]$_.Exception.Message } }
}
$results['background'] = $background
$results['backgroundCalls'] = @([Desk]::Calls)
$partial = [ordered]@{}
$Pipe = 'p'; $Key = ''
try { $null = Run 'rclick' $payloads['rclick']; $partial['pipeNoKey'] = 'allowed' } catch { $partial['pipeNoKey'] = [string]$_.Exception.Message }
$Pipe = ''; $Key = 'k'
try { $null = Run 'rclick' $payloads['rclick']; $partial['keyNoPipe'] = 'allowed' } catch { $partial['keyNoPipe'] = [string]$_.Exception.Message }
$results['partial'] = $partial
$results['partialCalls'] = @([Desk]::Calls)
[Desk]::Calls.Clear()
$Pipe = 'pipe-test'; $Key = 'secret'
$foreground = [ordered]@{}
foreach ($op in $realOps) {
  try { $reply = Run $op $payloads[$op]; $foreground[$op] = @{ threw = $false; result = $reply } }
  catch { $foreground[$op] = @{ threw = $true; message = [string]$_.Exception.Message } }
}
$results['foreground'] = $foreground
$results['foregroundCalls'] = @([Desk]::Calls)
$Pipe = ''; $Key = ''
$nonReal = [ordered]@{}
foreach ($op in @('click','type','uia','windows','status')) {
  try { Assert-ForegroundInput $op; $nonReal[$op] = 'allowed' } catch { $nonReal[$op] = [string]$_.Exception.Message }
}
$results['nonReal'] = $nonReal
$json = $results | ConvertTo-Json -Depth 8 -Compress
[IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))