#requires -Version 5.1
<#
.SYNOPSIS
Build the precompiled .NET Framework helpers and refresh scripts/native/manifest.json.

.DESCRIPTION
wcu-win32-netfx.dll is compiled from the Add-Type C# block of src/desktop/win32.ps1
(public class Desk and its helper classes).
wcu-session-netfx.dll is compiled from the C# blocks of scripts/child-session-host.ps1
and scripts/child-session-launch.ps1 (ChildSessionNative, ChildSessionCredentialNative,
SessionLaunchNative).
wcu-takeover-netfx.dll is compiled from scripts/windows-takeover.cs (the whole file, as
the overlay host loads it in Windows PowerShell 5.1 without the WCU_CORE define).

Roslyn (dotnet csc.dll) runs with /deterministic+ against the .NET Framework reference
assemblies, so repeated runs over unchanged sources are byte-identical.

The manifest sourceHash values come from Get-NativeSourceHash in scripts/native-loader.ps1.
The session sourceHash is computed over the exact text passed as one Source argument:
the host block, a newline, then the launch block.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-native.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-native.ps1 -Check
#>
[CmdletBinding()]
param(
    [string]$Root = '',
    [switch]$Check
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrEmpty($Root)) { $Root = Split-Path -Parent $PSScriptRoot }
$Root = [IO.Path]::GetFullPath($Root)
$nativeDir = Join-Path $Root 'scripts\native'
$manifestPath = Join-Path $nativeDir 'manifest.json'
$loaderPath = Join-Path $Root 'scripts\native-loader.ps1'

if (-not [IO.File]::Exists($loaderPath)) { throw ('native loader not found: ' + $loaderPath) }
. $loaderPath

function Get-CSharpBlock {
    param([string]$Text, [string]$Marker, [string]$Path)
    $pattern = [regex]::new("@'\r?\n(?<body>[\s\S]*?)\r?\n'@")
    $hits = @()
    foreach ($match in $pattern.Matches($Text)) {
        $body = $match.Groups['body'].Value
        if ($body.Contains($Marker)) { $hits += $body }
    }
    if ($hits.Count -ne 1) { throw ('Expected exactly one C# block containing [' + $Marker + '] in ' + $Path + '; found ' + $hits.Count + '.') }
    return $hits[0]
}

function Get-Sha256Hex {
    param([byte[]]$Bytes)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}

function Find-DotnetCsc {
    $dotnet = $null
    $command = Get-Command dotnet.exe -ErrorAction SilentlyContinue
    if ($null -ne $command) { $dotnet = $command.Source }
    if ([string]::IsNullOrEmpty($dotnet)) {
        $programFiles = [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles)
        $candidate = Join-Path $programFiles 'dotnet\dotnet.exe'
        if ([IO.File]::Exists($candidate)) { $dotnet = $candidate }
    }
    if ([string]::IsNullOrEmpty($dotnet)) { throw 'dotnet.exe was not found.' }
    $lines = @(& $dotnet --list-sdks 2>$null)
    $bestCsc = $null
    $bestVersion = $null
    foreach ($line in $lines) {
        $match = [regex]::Match([string]$line, '^(\S+)\s+\[(.+)\]$')
        if (-not $match.Success) { continue }
        try { $candidateVersion = [version]$match.Groups[1].Value } catch { continue }
        $candidateCsc = Join-Path $match.Groups[2].Value ($match.Groups[1].Value + '\Roslyn\bincore\csc.dll')
        if (-not [IO.File]::Exists($candidateCsc)) { continue }
        if ($null -eq $bestVersion -or $candidateVersion -gt $bestVersion) {
            $bestVersion = $candidateVersion
            $bestCsc = $candidateCsc
        }
    }
    if ($null -eq $bestCsc) { throw 'Roslyn csc.dll was not found in any dotnet SDK.' }
    return [pscustomobject]@{ Dotnet = $dotnet; Csc = $bestCsc }
}

function Get-FrameworkDirectory {
    $windows = [Environment]::GetFolderPath([Environment+SpecialFolder]::Windows)
    $leaves = @('Microsoft.NET\Framework64\v4.0.30319', 'Microsoft.NET\Framework\v4.0.30319')
    foreach ($leaf in $leaves) {
        $candidate = Join-Path $windows $leaf
        if ([IO.File]::Exists((Join-Path $candidate 'mscorlib.dll'))) { return $candidate }
    }
    throw 'The .NET Framework 4.x reference assemblies were not found.'
}

function Get-CompilerReferences {
    param([string]$FrameworkDirectory)
    $names = @('mscorlib.dll', 'System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll', 'Accessibility.dll', 'WPF\UIAutomationClient.dll', 'WPF\UIAutomationTypes.dll', 'WPF\WindowsBase.dll')
    $references = @()
    foreach ($name in $names) {
        $path = Join-Path $FrameworkDirectory $name
        if (-not [IO.File]::Exists($path)) { throw ('Missing reference assembly: ' + $path) }
        $references += $path
    }
    return $references
}

function Get-TakeoverReferences {
    param([string]$FrameworkDirectory, [string[]]$BaseReferences)
    $web = Join-Path $FrameworkDirectory 'System.Web.Extensions.dll'
    if (-not [IO.File]::Exists($web)) { throw ('Missing reference assembly: ' + $web) }
    return @($BaseReferences + $web)
}

function Invoke-Csc {
    param([string]$Dotnet, [string]$Csc, [string[]]$References, [string[]]$Sources, [string]$OutFile)
    $compilerArgs = @($Csc, '/nologo', '/noconfig', '/nostdlib+', '/target:library', '/deterministic+', '/optimize+', ('/out:' + $OutFile))
    foreach ($reference in $References) { $compilerArgs += ('/reference:' + $reference) }
    $compilerArgs += $Sources
    $output = & $Dotnet @compilerArgs 2>&1
    $exitCode = $LASTEXITCODE
    if ($exitCode -ne 0) { throw ('Roslyn csc failed with exit code ' + $exitCode + ': ' + (($output | Out-String).Trim())) }
    if (-not [IO.File]::Exists($OutFile)) { throw ('Roslyn csc produced no output: ' + $OutFile) }
}

$win32Path = Join-Path $Root 'src\desktop\win32.ps1'
$hostPath = Join-Path $Root 'scripts\child-session-host.ps1'
$launchPath = Join-Path $Root 'scripts\child-session-launch.ps1'
$takeoverPath = Join-Path $Root 'scripts\windows-takeover.cs'
foreach ($sourcePath in @($win32Path, $hostPath, $launchPath, $takeoverPath)) {
    if (-not [IO.File]::Exists($sourcePath)) { throw ('Source file not found: ' + $sourcePath) }
}

$win32Text = [IO.File]::ReadAllText($win32Path, [Text.Encoding]::UTF8)
$hostText = [IO.File]::ReadAllText($hostPath, [Text.Encoding]::UTF8)
$launchText = [IO.File]::ReadAllText($launchPath, [Text.Encoding]::UTF8)
$takeoverSource = [IO.File]::ReadAllText($takeoverPath, [Text.Encoding]::UTF8)
$win32Block = Get-CSharpBlock $win32Text 'public static class Desk' $win32Path
$hostBlock = Get-CSharpBlock $hostText 'public static class ChildSessionNative' $hostPath
$launchBlock = Get-CSharpBlock $launchText 'public static class SessionLaunchNative' $launchPath
$sessionSource = [string]::Join([string][char]10, @($hostBlock, $launchBlock))
if (-not $takeoverSource.Contains('namespace DshTakeover')) { throw ('Unexpected takeover source: ' + $takeoverPath) }

$compiler = Find-DotnetCsc
$framework = Get-FrameworkDirectory
$references = Get-CompilerReferences $framework
$takeoverReferences = Get-TakeoverReferences $framework $references
$stage = Join-Path ([IO.Path]::GetTempPath()) ('wcu-native-build-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($stage) | Out-Null
try {
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $win32Cs = Join-Path $stage 'win32.cs'
    $hostCs = Join-Path $stage 'child-session-host.cs'
    $launchCs = Join-Path $stage 'child-session-launch.cs'
    $takeoverCs = Join-Path $stage 'windows-takeover.cs'
    [IO.File]::WriteAllText($win32Cs, $win32Block, $utf8)
    [IO.File]::WriteAllText($hostCs, $hostBlock, $utf8)
    [IO.File]::WriteAllText($launchCs, $launchBlock, $utf8)
    [IO.File]::WriteAllText($takeoverCs, $takeoverSource, $utf8)

    $win32Out = Join-Path $stage 'wcu-win32-netfx.dll'
    $sessionOut = Join-Path $stage 'wcu-session-netfx.dll'
    $takeoverOut = Join-Path $stage 'wcu-takeover-netfx.dll'
    Invoke-Csc -Dotnet $compiler.Dotnet -Csc $compiler.Csc -References $references -Sources @($win32Cs) -OutFile $win32Out
    Invoke-Csc -Dotnet $compiler.Dotnet -Csc $compiler.Csc -References $references -Sources @($hostCs, $launchCs) -OutFile $sessionOut
    Invoke-Csc -Dotnet $compiler.Dotnet -Csc $compiler.Csc -References $takeoverReferences -Sources @($takeoverCs) -OutFile $takeoverOut

    $win32Bytes = [IO.File]::ReadAllBytes($win32Out)
    $sessionBytes = [IO.File]::ReadAllBytes($sessionOut)
    $takeoverBytes = [IO.File]::ReadAllBytes($takeoverOut)
    $win32Entry = [pscustomobject][ordered]@{ file = 'wcu-win32-netfx.dll'; sourceHash = (Get-NativeSourceHash $win32Block); sha256 = (Get-Sha256Hex $win32Bytes) }
    $sessionEntry = [pscustomobject][ordered]@{ file = 'wcu-session-netfx.dll'; sourceHash = (Get-NativeSourceHash $sessionSource); sha256 = (Get-Sha256Hex $sessionBytes) }
    $takeoverEntry = [pscustomobject][ordered]@{ file = 'wcu-takeover-netfx.dll'; sourceHash = (Get-NativeSourceHash $takeoverSource); sha256 = (Get-Sha256Hex $takeoverBytes) }

    $manifest = [IO.File]::ReadAllText($manifestPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($manifest.schemaVersion -ne 1 -or $manifest.runtime -ne 'netfx-clr4') { throw 'Unsupported native manifest or runtime.' }
    if ($Check) {
        $ok = $true
        foreach ($pair in @(@('win32', $win32Entry), @('session', $sessionEntry), @('takeover', $takeoverEntry))) {
            $name = $pair[0]; $expected = $pair[1]
            $existing = $manifest.helpers.$name
            if ($null -eq $existing -or $existing.sourceHash -cne $expected.sourceHash -or $existing.sha256 -cne $expected.sha256 -or $existing.file -cne $expected.file) {
                Write-Output ('OUTDATED ' + $name)
                $ok = $false
            } else { Write-Output ('OK ' + $name) }
        }
        if (-not $ok) { exit 1 }
        exit 0
    }

    [IO.Directory]::CreateDirectory($nativeDir) | Out-Null
    [IO.File]::WriteAllBytes((Join-Path $nativeDir 'wcu-win32-netfx.dll'), $win32Bytes)
    [IO.File]::WriteAllBytes((Join-Path $nativeDir 'wcu-session-netfx.dll'), $sessionBytes)
    [IO.File]::WriteAllBytes((Join-Path $nativeDir 'wcu-takeover-netfx.dll'), $takeoverBytes)
    foreach ($pair in @(@('win32', $win32Entry), @('session', $sessionEntry), @('takeover', $takeoverEntry))) {
        $name = $pair[0]; $entry = $pair[1]
        $property = $manifest.helpers.PSObject.Properties[$name]
        if ($null -eq $property) { $manifest.helpers | Add-Member -NotePropertyName $name -NotePropertyValue $entry }
        else { $property.Value = $entry }
    }
    $json = (($manifest | ConvertTo-Json -Depth 10).Replace([string][char]13 + [string][char]10, [string][char]10)) + [string][char]10
    [IO.File]::WriteAllText($manifestPath, $json, $utf8)
    Write-Output ('win32   sourceHash=' + $win32Entry.sourceHash + ' sha256=' + $win32Entry.sha256)
    Write-Output ('session sourceHash=' + $sessionEntry.sourceHash + ' sha256=' + $sessionEntry.sha256)
    Write-Output ('takeover sourceHash=' + $takeoverEntry.sourceHash + ' sha256=' + $takeoverEntry.sha256)
}
finally {
    if ([IO.Directory]::Exists($stage)) { [IO.Directory]::Delete($stage, $true) }
}
