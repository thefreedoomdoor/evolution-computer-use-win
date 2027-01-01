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
$form.BackColor = [System.Drawing.Color]::FromArgb(25, 29, 38)
$form.ForeColor = [System.Drawing.Color]::FromArgb(246, 247, 250)
$form.Text = 'Evolution CU - Foreground authorization'
$script:formType = $form.GetType()
# 自适应布局：按实际字体和文本量测（换行、DPI、Target/Action 文案长短都跟着变），不写死窗口尺寸和控件坐标。
$pad = 16
$gap = 6
$maxTextWidth = 460
$buttonGap = 10
$bodyFont = New-Object System.Drawing.Font('Segoe UI', 9)
$smallFont = New-Object System.Drawing.Font('Segoe UI', 8)
$titleFont = New-Object System.Drawing.Font('Segoe UI', 11, [System.Drawing.FontStyle]::Bold)
$wrapFlags = [System.Windows.Forms.TextFormatFlags]::WordBreak -bor [System.Windows.Forms.TextFormatFlags]::NoPadding
function Measure-DialogText([string]$text, [System.Drawing.Font]$font, [int]$maxWidth) {
  $measured = [System.Windows.Forms.TextRenderer]::MeasureText($text, $font, (New-Object System.Drawing.Size($maxWidth, 0)), $wrapFlags)
  $width = [Math]::Min($maxWidth, $measured.Width + 2)
  $height = $measured.Height + 3
  return (New-Object System.Drawing.Size($width, $height))
}
function New-DialogLabel([string]$text, [System.Drawing.Font]$font, [System.Drawing.Color]$color) {
  $label = New-Object System.Windows.Forms.Label
  $label.Text = $text
  $label.Font = $font
  $label.ForeColor = $color
  $label.BackColor = [System.Drawing.Color]::Transparent
  $label.AutoSize = $false
  $label.Size = Measure-DialogText $text $font $maxTextWidth
  return $label
}
function New-DialogButton([string]$text, [System.Drawing.Font]$font) {
  $button = New-Object System.Windows.Forms.Button
  $button.Text = $text
  $button.Font = $font
  $measured = [System.Windows.Forms.TextRenderer]::MeasureText($text, $font)
  $width = [Math]::Max(96, $measured.Width + 24)
  $height = [Math]::Max(30, $measured.Height + 10)
  $button.AutoSize = $false
  $button.Size = New-Object System.Drawing.Size($width, $height)
  return $button
}
$title = New-DialogLabel 'Foreground input authorization required' $titleFont ([System.Drawing.Color]::FromArgb(246, 247, 250))
$detail = New-DialogLabel "Target: $Target`r`nAction: $Action   Scope: $Scope" $bodyFont ([System.Drawing.Color]::FromArgb(246, 247, 250))
$noteText = if ($VisualFallback) { 'Sound unavailable - visual notification fallback. No focus was stolen.' } else { 'A prompt tone was played. No focus was stolen.' }
$note = New-DialogLabel $noteText $smallFont ([System.Drawing.Color]::FromArgb(185, 198, 216))
$countText = ('Auto-deny in {0:N1}s (timeout defaults to deny)' -f ($TimeoutMs / 1000.0))
$count = New-DialogLabel $countText $smallFont ([System.Drawing.Color]::FromArgb(185, 198, 216))
$deny = New-DialogButton 'Deny' $bodyFont
$once = New-DialogButton 'Allow once' $bodyFont
$session = New-DialogButton 'Allow session' $bodyFont
$deny.Add_Click({ Write-Result 'deny' 'L3_AUTH_DENIED' 'user' $Scope; $form.Close() })
$once.Add_Click({ Write-Result 'allow' 'L3_AUTH_ALLOWED' 'user' 'once'; $form.Close() })
$session.Add_Click({ Write-Result 'allow' 'L3_AUTH_ALLOWED' 'user' 'session'; $form.Close() })
$y = $pad
$title.Location = New-Object System.Drawing.Point($pad, $y); $y += $title.Height + $gap
$detail.Location = New-Object System.Drawing.Point($pad, $y); $y += $detail.Height + $gap
$note.Location = New-Object System.Drawing.Point($pad, $y); $y += $note.Height + 4
$count.Location = New-Object System.Drawing.Point($pad, $y); $y += $count.Height + 12
$textWidth = [Math]::Max([Math]::Max($title.Width, $detail.Width), [Math]::Max($note.Width, $count.Width))
$buttonsTotal = $deny.Width + $once.Width + $session.Width + 2 * $buttonGap
$contentWidth = [Math]::Max([Math]::Max([Math]::Min($textWidth, $maxTextWidth), $buttonsTotal), 340)
$buttonTop = $y
$buttonLeft = $pad + $contentWidth - $buttonsTotal
$deny.Location = New-Object System.Drawing.Point($buttonLeft, $buttonTop)
$once.Location = New-Object System.Drawing.Point(($buttonLeft + $deny.Width + $buttonGap), $buttonTop)
$session.Location = New-Object System.Drawing.Point(($buttonLeft + $deny.Width + $buttonGap + $once.Width + $buttonGap), $buttonTop)
$form.Controls.Add($title)
$form.Controls.Add($detail)
$form.Controls.Add($note)
$form.Controls.Add($count)
$form.Controls.Add($deny)
$form.Controls.Add($once)
$form.Controls.Add($session)
# 客户区 = 量测内容 + 留白；窗口外框（含标题栏）由 WinForms 按当前尺寸补齐。
$form.ClientSize = New-Object System.Drawing.Size(($contentWidth + 2 * $pad), ($buttonTop + $deny.Height + $pad))
$area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$form.Location = New-Object System.Drawing.Point([Math]::Max($area.Left, $area.Right - $form.Width - 16), [Math]::Max($area.Top, $area.Bottom - $form.Height - 16))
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
