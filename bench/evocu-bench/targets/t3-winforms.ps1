param(
  [Parameter(Mandatory = $true)][string]$OutFile,
  [string]$Title = 'EvoCU-Bench T3 Target',
  [switch]$StartMinimized
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing @'
using System;
using System.Drawing;
using System.Windows.Forms;
public class NoActivateForm : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
}
'@

$form = New-Object NoActivateForm
$form.Text = $Title
$form.Width = 520
$form.Height = 360
$form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
$form.Location = New-Object System.Drawing.Point(80, 80)
$form.ShowInTaskbar = $true
if ($StartMinimized) {
  $form.WindowState = [System.Windows.Forms.FormWindowState]::Minimized
}

$lblName = New-Object System.Windows.Forms.Label
$lblName.Text = 'Record Name'
$lblName.Location = New-Object System.Drawing.Point(20, 20)
$lblName.AutoSize = $true

$txtName = New-Object System.Windows.Forms.TextBox
$txtName.Name = 'txtName'
$txtName.AccessibleName = 'Record Name'
$txtName.Location = New-Object System.Drawing.Point(150, 18)
$txtName.Width = 320

$lblDept = New-Object System.Windows.Forms.Label
$lblDept.Text = 'Department'
$lblDept.Location = New-Object System.Drawing.Point(20, 62)
$lblDept.AutoSize = $true

$cmbDept = New-Object System.Windows.Forms.ComboBox
$cmbDept.Name = 'cmbDept'
$cmbDept.AccessibleName = 'Department'
$cmbDept.DropDownStyle = [System.Windows.Forms.ComboBoxStyle]::DropDownList
[void]$cmbDept.Items.Add('Engineering')
[void]$cmbDept.Items.Add('Finance')
[void]$cmbDept.Items.Add('Operations')
$cmbDept.SelectedIndex = 0
$cmbDept.Location = New-Object System.Drawing.Point(150, 60)
$cmbDept.Width = 320

$chkVerify = New-Object System.Windows.Forms.CheckBox
$chkVerify.Name = 'chkVerify'
$chkVerify.Text = 'Verified Entry'
$chkVerify.AccessibleName = 'Verified Entry'
$chkVerify.Location = New-Object System.Drawing.Point(150, 102)
$chkVerify.Width = 220

$lblNote = New-Object System.Windows.Forms.Label
$lblNote.Text = 'Note'
$lblNote.Location = New-Object System.Drawing.Point(20, 142)
$lblNote.AutoSize = $true

$txtNote = New-Object System.Windows.Forms.TextBox
$txtNote.Name = 'txtNote'
$txtNote.AccessibleName = 'Note'
$txtNote.Location = New-Object System.Drawing.Point(150, 140)
$txtNote.Width = 320

$btnSubmit = New-Object System.Windows.Forms.Button
$btnSubmit.Name = 'btnSubmit'
$btnSubmit.Text = 'Submit Entry'
$btnSubmit.AccessibleName = 'Submit Entry'
$btnSubmit.Location = New-Object System.Drawing.Point(150, 188)
$btnSubmit.Width = 140
$btnSubmit.Height = 34

$lblStatus = New-Object System.Windows.Forms.Label
$lblStatus.Name = 'lblStatus'
$lblStatus.AccessibleName = 'Status'
$lblStatus.Text = 'READY'
$lblStatus.Location = New-Object System.Drawing.Point(20, 244)
$lblStatus.Width = 460
$lblStatus.Height = 50

$btnSubmit.Add_Click({
  $payload = @{
    name = $txtName.Text
    department = [string]$cmbDept.SelectedItem
    verified = [bool]$chkVerify.Checked
    note = $txtNote.Text
    submittedAt = [DateTime]::UtcNow.ToString('o')
  }
  $json = $payload | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($OutFile, $json, (New-Object System.Text.UTF8Encoding($false)))
  $lblStatus.Text = 'SAVED:' + $txtName.Text + '|' + [string]$cmbDept.SelectedItem + '|' + ([bool]$chkVerify.Checked)
})

$form.Controls.AddRange(@($lblName, $txtName, $lblDept, $cmbDept, $chkVerify, $lblNote, $txtNote, $btnSubmit, $lblStatus))
[System.Windows.Forms.Application]::Run($form)
