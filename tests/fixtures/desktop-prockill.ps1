# tests/fixtures/desktop-prockill.ps1
# Extracts the real KillProcess function from src/desktop/win32.ps1, replaces Get-Process/Stop-Process with
# recording stubs, and writes the case results as UTF-8 JSON to $OutFile. No process is ever touched.
param([Parameter(Mandatory = $true)][string]$HelperPath, [Parameter(Mandatory = $true)][string]$OutFile)
$ErrorActionPreference = 'Stop'
$text = [IO.File]::ReadAllText($HelperPath)
$match = [regex]::Match($text, '(?ms)^function KillProcess\(\$a\) \{.*?^\}')
if (-not $match.Success) { throw 'KillProcess not found in helper source' }
$global:fakeProcesses = @()
$global:stopped = New-Object System.Collections.ArrayList
$global:getNameCalls = New-Object System.Collections.ArrayList
function Get-Process {
  [CmdletBinding()]
  param([int]$Id, [string]$Name)
  if ($PSBoundParameters.ContainsKey('Id')) {
    $hit = $global:fakeProcesses | Where-Object { $_.Id -eq $Id } | Select-Object -First 1
    if ($null -eq $hit) { throw ('Cannot find a process with the process identifier ' + $Id + '.') }
    return $hit
  }
  if ($PSBoundParameters.ContainsKey('Name')) {
    [void]$global:getNameCalls.Add($Name)
    if ($Name -match '[*?\[\]]') { throw ('wildcard reached Get-Process -Name: ' + $Name) }
    return @($global:fakeProcesses | Where-Object { $_.ProcessName -eq $Name })
  }
  return @($global:fakeProcesses)
}
function Stop-Process {
  [CmdletBinding()]
  param([int]$Id, [Parameter(ValueFromPipeline = $true)]$InputObject, [switch]$Force)
  process {
    if ($PSBoundParameters.ContainsKey('Id')) { [void]$global:stopped.Add($Id) }
    elseif ($null -ne $InputObject) { [void]$global:stopped.Add($InputObject.Id) }
  }
}
Invoke-Expression $match.Value
function New-Proc([int]$id, [string]$name) { return [pscustomobject]@{ Id = $id; ProcessName = $name } }
$results = [ordered]@{}
function Run-Case([string]$name, [hashtable]$arg) {
  $global:stopped.Clear()
  $global:getNameCalls.Clear()
  try { $value = KillProcess $arg; return @{ threw = $false; result = $value; stopped = @($global:stopped); nameCalls = @($global:getNameCalls) } }
  catch { return @{ threw = $true; message = [string]$_.Exception.Message; stopped = @($global:stopped); nameCalls = @($global:getNameCalls) } }
}
$global:fakeProcesses = @()
$results['wildcard-star'] = Run-Case 'wildcard-star' @{ name = 'note*' }
$results['wildcard-question'] = Run-Case 'wildcard-question' @{ name = 'note?' }
$results['wildcard-bracket'] = Run-Case 'wildcard-bracket' @{ name = 'note[0]' }
$results['wildcard-close'] = Run-Case 'wildcard-close' @{ name = 'note]' }
$global:fakeProcesses = @()
$results['critical-literal'] = Run-Case 'critical-literal' @{ name = 'lsass' }
$results['critical-literal-exe'] = Run-Case 'critical-literal-exe' @{ name = 'LSASS.EXE' }
$global:fakeProcesses = @((New-Proc 1 'notepad'), (New-Proc 2 'notepad'))
$results['exact-kill'] = Run-Case 'exact-kill' @{ name = 'notepad' }
$results['exact-kill-exe'] = Run-Case 'exact-kill-exe' @{ name = 'notepad.exe' }
$results['no-match'] = Run-Case 'no-match' @{ name = 'missing' }
# A resolved process whose real ProcessName is critical must be refused even if the caller spelled another name.
$global:fakeProcesses = @((New-Proc 3 'lsass'))
function Get-Process {
  [CmdletBinding()]
  param([int]$Id, [string]$Name)
  if ($PSBoundParameters.ContainsKey('Id')) { return @($global:fakeProcesses | Where-Object { $_.Id -eq $Id } | Select-Object -First 1) }
  if ($PSBoundParameters.ContainsKey('Name')) { [void]$global:getNameCalls.Add($Name); return @($global:fakeProcesses) }
  return @($global:fakeProcesses)
}
$results['resolved-critical'] = Run-Case 'resolved-critical' @{ name = 'shortname' }
$global:fakeProcesses = @((New-Proc 4 'csrss'), (New-Proc 5 'notepad'))
$results['pid-critical'] = Run-Case 'pid-critical' @{ pid = 4 }
$results['pid-normal'] = Run-Case 'pid-normal' @{ pid = 5 }
$results['pid-missing'] = Run-Case 'pid-missing' @{ pid = 99 }
$json = $results | ConvertTo-Json -Depth 8 -Compress
[IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))