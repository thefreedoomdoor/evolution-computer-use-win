# tests/fixtures/child-session-frame-bridge-line-reader.ps1
# Compiles the frame bridge C# source (no named objects are created) and exercises
# EvocuFrameBridge.MaxLineBytes and EvocuBoundedLineReader against in-memory streams.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$scriptPath = Join-Path $PSScriptRoot '..\..\scripts\child-session-frame-bridge.ps1'
$text = [System.IO.File]::ReadAllText($scriptPath)
$lf = [string][char]10
$startMarker = '$csharpSource = @' + "'"
$start = $text.IndexOf($startMarker)
if ($start -lt 0) { throw 'csharp source start not found' }
$bodyStart = $text.IndexOf($lf, $start) + 1
$endMarker = $lf + "'@"
$end = $text.IndexOf($endMarker, $bodyStart)
if ($end -lt 0) { throw 'csharp source end not found' }
$src = $text.Substring($bodyStart, $end - $bodyStart)
Add-Type -TypeDefinition $src -Language CSharp -ReferencedAssemblies 'System.Drawing'

function New-ReaderFromText {
    param([string]$Text)
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
    $stream = New-Object System.IO.MemoryStream -ArgumentList (,$bytes)
    return [EvocuBoundedLineReader]::new($stream)
}

$out = [ordered]@{}
$out.maxLine1080 = [EvocuFrameBridge]::MaxLineBytes(1920, 1080)
$out.maxLine8k = [EvocuFrameBridge]::MaxLineBytes(7680, 4320)
$out.overhead = [EvocuFrameBridge]::MaxLineOverheadBytes

$tooLarge = $false
$r = New-ReaderFromText ('first' + [char]13 + [char]10 + 'second' + [char]10 + 'third')
$out.line1 = $r.ReadLine(64, [ref]$tooLarge)
$out.line1TooLarge = $tooLarge
$out.line2 = $r.ReadLine(64, [ref]$tooLarge)
$out.line3 = $r.ReadLine(64, [ref]$tooLarge)
$out.line4IsNull = ($null -eq $r.ReadLine(64, [ref]$tooLarge))
$out.line4TooLarge = $tooLarge

$rEmpty = New-ReaderFromText ''
$out.emptyIsNull = ($null -eq $rEmpty.ReadLine(64, [ref]$tooLarge))
$rBlank = New-ReaderFromText ([string][char]10)
$out.blankIsEmpty = ($rBlank.ReadLine(64, [ref]$tooLarge) -eq '')
$out.blankTooLarge = $tooLarge

$exact = 'a' * 32
$rExact = New-ReaderFromText ($exact + [char]10)
$gotExact = $rExact.ReadLine(32, [ref]$tooLarge)
$out.exactLength = $gotExact.Length
$out.exactTooLarge = $tooLarge

$overBytes = [System.Text.Encoding]::UTF8.GetBytes(('b' * 200000) + [char]10)
$overStream = New-Object System.IO.MemoryStream -ArgumentList (,$overBytes)
$rOver = [EvocuBoundedLineReader]::new($overStream)
$out.overIsNull = ($null -eq $rOver.ReadLine(32, [ref]$tooLarge))
$out.overTooLarge = $tooLarge
$out.overBytesConsumed = $overStream.Position
$out.overTotalBytes = $overBytes.Length

$long = 'c' * 100000
$rLong = New-ReaderFromText ($long + [char]10)
$gotLong = $rLong.ReadLine(100000, [ref]$tooLarge)
$out.longLength = $gotLong.Length
$out.longTooLarge = $tooLarge

$utf8 = 'caf' + [char]0xE9 + [char]0x4E2D
$rUtf8 = New-ReaderFromText ($utf8 + [char]10)
$out.utf8Match = ($rUtf8.ReadLine(64, [ref]$tooLarge) -eq $utf8)

$badBytes = [byte[]]@(0x61, 0xFF, 0x0A)
$badStream = New-Object System.IO.MemoryStream -ArgumentList (,$badBytes)
$rBad = [EvocuBoundedLineReader]::new($badStream)
$badThrew = $false
try { $null = $rBad.ReadLine(64, [ref]$tooLarge) } catch { $badThrew = $true }
$out.invalidUtf8Throws = $badThrew

$out | ConvertTo-Json -Compress -Depth 4
