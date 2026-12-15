# spike/child-session/spike-target.ps1
# A tiny WinForms window used as the click/type target inside the child session.
# It does nothing but show a title, a text box and a click counter. No files, no input sent by itself.
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = 'Child Session Spike'
$form.Width = 420
$form.Height = 220
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true

$panel = New-Object System.Windows.Forms.Panel
$panel.Dock = 'Fill'
$form.Controls.Add($panel)

$label = New-Object System.Windows.Forms.Label
$label.Text = 'Child Session Spike target (click/type here)'
$label.Left = 16
$label.Top = 16
$label.Width = 370
$panel.Controls.Add($label)

$box = New-Object System.Windows.Forms.TextBox
$box.Left = 16
$box.Top = 56
$box.Width = 370
$panel.Controls.Add($box)

$status = New-Object System.Windows.Forms.Label
$status.Text = 'clicks: 0'
$status.Left = 16
$status.Top = 96
$status.Width = 370
$panel.Controls.Add($status)

$clicks = 0
$onDown = {
  param($s, $e)
  $script:clicks = $script:clicks + 1
  $status.Text = ('clicks: {0} at ({1},{2})' -f $script:clicks, $e.X, $e.Y)
}
$panel.Add_MouseDown($onDown)
$box.Add_MouseDown($onDown)

[void][System.Windows.Forms.Application]::Run($form)
