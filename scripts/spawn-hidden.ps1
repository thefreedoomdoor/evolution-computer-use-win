# scripts/spawn-hidden.ps1
# Launches a console-subsystem browser (chrome-headless-shell) without a visible console window and detached
# from its parent, so it survives a DSH plugin reload and is adopted again. Used by src/browser/runtime.ts.
$ErrorActionPreference = 'Stop'
try {
  $bin = [string]$env:EVOCU_SPAWN_BIN
  $argline = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$env:EVOCU_SPAWN_ARG_LINE_B64))
  $hidden = ([string]$env:EVOCU_SPAWN_HIDDEN -eq '1')
  $startParams = @{ FilePath = $bin; ArgumentList = $argline; PassThru = $true }
  if ($hidden) { $startParams['WindowStyle'] = 'Hidden' }
  $p = Start-Process @startParams
  [IO.File]::WriteAllText([string]$env:EVOCU_SPAWN_PIDFILE, [string]$p.Id)
} catch {
  $errFile = [string]$env:EVOCU_SPAWN_ERRFILE
  if ($errFile) { [IO.File]::WriteAllText($errFile, $_.Exception.Message) }
  exit 1
}