param(
  [Parameter(Mandatory=$true)][string]$File,
  [string]$Title = ''
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$name = [System.IO.Path]::GetFileName($File)
$text = ''
try {
  $info = Get-Item -LiteralPath $File -ErrorAction Stop
  if ($info.Length -gt 2MB) {
    $stream = $null
    $reader = $null
    try {
      $stream = [System.IO.File]::OpenRead($info.FullName)
      $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8, $true)
      $buffer = New-Object char[] 200000
      $read = $reader.Read($buffer, 0, $buffer.Length)
      $text = if ($read -gt 0) { -join $buffer[0..($read - 1)] } else { '' }
    } finally {
      if ($null -ne $reader) { $reader.Close() }
      if ($null -ne $stream) { $stream.Close() }
    }
    $text += "`r`n`r`n[Evolution CU built-in viewer: file is larger than 2 MB; showing the first 200000 characters.]"
  } else {
    $text = [System.IO.File]::ReadAllText($info.FullName, [System.Text.Encoding]::UTF8)
  }
} catch {
  $text = 'Evolution CU built-in viewer could not read this file: ' + $_.Exception.Message
}
$form = New-Object System.Windows.Forms.Form
$form.Text = if ($Title) { $Title } else { 'Evolution CU Viewer - ' + $name }
$form.Width = 780
$form.Height = 580
$form.StartPosition = 'CenterScreen'
$form.ShowInTaskbar = $true
$box = New-Object System.Windows.Forms.TextBox
$box.Multiline = $true
$box.ReadOnly = $true
$box.ScrollBars = 'Both'
$box.WordWrap = $false
$box.Dock = 'Fill'
$box.Font = New-Object System.Drawing.Font('Consolas', 10)
$box.Text = $text
$form.Controls.Add($box)
[void]$form.ShowDialog()
