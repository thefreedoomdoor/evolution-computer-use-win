param(
  [Parameter(Mandatory=$true)][string]$RequestId,
  [string]$Target = 'current window',
  [string]$Action = 'foreground input',
  [string]$Scope = 'once',
  [int]$TimeoutMs = 15000,
  [Parameter(Mandatory=$true)][string]$ResultFile,
  [switch]$VisualFallback
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @"
using System.Windows.Forms;
public class NoActivateForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams cp = base.CreateParams;
      cp.ExStyle |= 0x08000000 | 0x00000080;
      return cp;
    }
  }
}
"@
[System.Windows.Forms.Application]::EnableVisualStyles()
$script:decided = $false
$script:deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
function Write-Result([string]$decision, [string]$code, [string]$decidedBy, [string]$scope) {
  if ($script:decided) { return }
  $script:decided = $true
  $payload = @{ requestId = $RequestId; decision = $decision; code = $code; decidedBy = $decidedBy; scope = $scope; at = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($ResultFile, $payload, $enc)
}
$form = New-Object NoActivateForm
$form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedToolWindow
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.ShowInTaskbar = $false
$form.TopMost = $true
$form.Width = 460
$form.Height = 190
$form.BackColor = [System.Drawing.Color]::FromArgb(25, 29, 38)
$form.ForeColor = [System.Drawing.Color]::FromArgb(246, 247, 250)
$form.Text = 'Evolution CU - Foreground authorization'
$area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point(($area.Right - $form.Width - 16), ($area.Bottom - $form.Height - 16))
$script:formType = $form.GetType()
$title = New-Object System.Windows.Forms.Label
$title.Text = 'Foreground input authorization required'
$title.Font = New-Object System.Drawing.Font('Segoe UI', 11, [System.Drawing.FontStyle]::Bold)
$title.AutoSize = $false
$title.Left = 16; $title.Top = 12; $title.Width = 420; $title.Height = 24
$form.Controls.Add($title)
$detail = New-Object System.Windows.Forms.Label
$detail.Text = "Target: $Target`r`nAction: $Action   Scope: $Scope"
$detail.Font = New-Object System.Drawing.Font('Segoe UI', 9)
$detail.Left = 16; $detail.Top = 42; $detail.Width = 420; $detail.Height = 44
$form.Controls.Add($detail)
$note = New-Object System.Windows.Forms.Label
$note.Text = if ($VisualFallback) { 'Sound unavailable - visual notification fallback. No focus was stolen.' } else { 'A prompt tone was played. No focus was stolen.' }
$note.Font = New-Object System.Drawing.Font('Segoe UI', 8)
$note.ForeColor = [System.Drawing.Color]::FromArgb(185, 198, 216)
$note.Left = 16; $note.Top = 88; $note.Width = 420; $note.Height = 20
$form.Controls.Add($note)
$count = New-Object System.Windows.Forms.Label
$count.Font = New-Object System.Drawing.Font('Segoe UI', 8)
$count.Left = 16; $count.Top = 110; $count.Width = 420; $count.Height = 20
$form.Controls.Add($count)
$deny = New-Object System.Windows.Forms.Button
$deny.Text = 'Deny'; $deny.Left = 16; $deny.Top = 140; $deny.Width = 96
$deny.Add_Click({ Write-Result 'deny' 'L3_AUTH_DENIED' 'user' $Scope; $form.Close() })
$form.Controls.Add($deny)
$once = New-Object System.Windows.Forms.Button
$once.Text = 'Allow once'; $once.Left = 122; $once.Top = 140; $once.Width = 120
$once.Add_Click({ Write-Result 'allow' 'L3_AUTH_ALLOWED' 'user' 'once'; $form.Close() })
$form.Controls.Add($once)
$session = New-Object System.Windows.Forms.Button
$session.Text = 'Allow session'; $session.Left = 252; $session.Top = 140; $session.Width = 120
$session.Add_Click({ Write-Result 'allow' 'L3_AUTH_ALLOWED' 'user' 'session'; $form.Close() })
$form.Controls.Add($session)
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 250
$timer.Add_Tick({
  $left = [Math]::Max(0, [int](($script:deadline - [DateTime]::UtcNow).TotalMilliseconds))
  $count.Text = ('Auto-deny in {0:N1}s (timeout defaults to deny)' -f ($left / 1000.0))
  if ($left -le 0) { Write-Result 'timeout' 'L3_AUTH_TIMEOUT' 'timeout' $Scope; $timer.Stop(); $form.Close() }
})
$form.Add_Shown({ $timer.Start(); $count.Text = ('Auto-deny in {0:N1}s (timeout defaults to deny)' -f ($TimeoutMs / 1000.0)) })
$form.Add_FormClosed({ $timer.Stop(); if (-not $script:decided) { Write-Result 'deny' 'L3_AUTH_CANCELLED' 'user' $Scope } })
[void]$form.ShowDialog()
