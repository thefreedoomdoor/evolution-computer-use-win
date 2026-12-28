param(
  [Parameter(Mandatory = $true)][string]$OutFile,
  [string]$Title = 'EvoCU-Bench T5 Ledger'
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing @'
using System;
using System.Windows.Forms;
public class LedgerNoActivateForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
}
'@

$form = New-Object LedgerNoActivateForm
$form.Text = $Title
$form.Width = 600
$form.Height = 420
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point(100, 100)

$lbl = New-Object System.Windows.Forms.Label
$lbl.Text = 'Batch JSON Payload'
$lbl.Location = New-Object System.Drawing.Point(20, 18)
$lbl.AutoSize = $true

$txtPayload = New-Object System.Windows.Forms.TextBox
$txtPayload.Name = 'txtPayload'
$txtPayload.AccessibleName = 'Batch Payload'
# Single-line TextBox exposes UIA Edit + ValuePattern on WinForms (Multiline exposes Document without ValuePattern).
$txtPayload.Multiline = $false
$txtPayload.MaxLength = 100000
$txtPayload.Location = New-Object System.Drawing.Point(20, 44)
$txtPayload.Width = 540
$txtPayload.Height = 28

$btnSum = New-Object System.Windows.Forms.Button
$btnSum.Name = 'btnSum'
$btnSum.Text = 'Summarize'
$btnSum.AccessibleName = 'Summarize'
$btnSum.Location = New-Object System.Drawing.Point(20, 260)
$btnSum.Width = 140
$btnSum.Height = 36

$lblSummary = New-Object System.Windows.Forms.Label
$lblSummary.Name = 'lblSummary'
$lblSummary.AccessibleName = 'Summary'
$lblSummary.Text = 'COUNT=0 TOTAL=0.00'
$lblSummary.Location = New-Object System.Drawing.Point(20, 312)
$lblSummary.Width = 540
$lblSummary.Height = 50

$btnSum.Add_Click({
  try {
    $raw = $txtPayload.Text
    $items = $raw | ConvertFrom-Json
    $arr = @($items)
    $total = 0.0
    foreach ($item in $arr) {
      $total += [double]$item.amount
    }
    $totalStr = $total.ToString('F2', [System.Globalization.CultureInfo]::InvariantCulture)
    $out = @{
      count = $arr.Count
      totalAmount = [double]$totalStr
      payloadLength = $raw.Length
      rows = $arr
    }
    $json = $out | ConvertTo-Json -Depth 5 -Compress
    [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
    $lblSummary.Text = 'COUNT=' + $arr.Count + ' TOTAL=' + $totalStr
  } catch {
    $lblSummary.Text = 'ERROR:' + $_.Exception.Message
  }
})

$form.Controls.AddRange(@($lbl, $txtPayload, $btnSum, $lblSummary))
[System.Windows.Forms.Application]::Run($form)
