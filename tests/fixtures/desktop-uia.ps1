# tests/fixtures/desktop-uia.ps1
# A real window, driven through the real helper.
#
# The window is a WinForms form built in its own STA runspace, with its own message pump, so the UIA calls the helper
# makes can run while this script sits blocked on the helper's stdout. Everything this script does to the window goes
# through src/desktop/win32.ps1 over its stdin/stdout pipe, exactly the way the plugin does it: no real mouse, no real
# keyboard, no window of the user's is touched, and the window and the helper are both gone when the script ends.
#
# Prints "DESKTOP_UIA_OK <n>" when every check held, or "FAIL:<n> <detail>" (plus the helper's stderr) and exits 1.
param([string]$RepoRoot = '')

$ErrorActionPreference = 'Stop'
$script:checks = 0
$script:helper = $null
$script:stderr = New-Object System.Text.StringBuilder
$script:sentId = 0
# UTF-8 without a BOM: the helper decodes its stdin as UTF-8, and .NET Framework's StandardInput is not UTF-8.
$script:utf8 = New-Object System.Text.UTF8Encoding $false
$script:sync = $null
$script:ps = $null
$script:handle = $null
$script:runspace = $null

function Close-Window([long]$hwnd) {
  if (-not $hwnd) { return }
  try {
    if (-not ('UiaFixture.Window' -as [type])) {
      Add-Type -Namespace 'UiaFixture' -Name 'Window' -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll")]
public static extern bool PostMessage(System.IntPtr hWnd, uint msg, System.IntPtr wParam, System.IntPtr lParam);
'@
    }
    [void][UiaFixture.Window]::PostMessage([System.IntPtr]$hwnd, [uint32]0x0010, [System.IntPtr]::Zero, [System.IntPtr]::Zero)
  } catch { }
}

# Cleanup has to be bounded. A runspace parked inside a message pump does not return from PowerShell.Stop(),
# so ask the window to close, give the runspace a deadline, and on the failure path end the process instead
# of hanging the caller for good. The success path never calls the hard exit.
function Stop-All([switch]$Force) {
  $hwnd = 0
  if ($script:sync) {
    try { $hwnd = [long]$script:sync.hwnd } catch { }
    # The window's own timer closes it too, in case the message pump does run.
    try { $script:sync.stop = $true } catch { }
  }
  if ($hwnd) { Close-Window $hwnd }

  $done = $false
  if ($script:handle) { try { $done = [bool]$script:handle.AsyncWaitHandle.WaitOne(5000) } catch { $done = $false } }
  if (-not $done -and $script:ps) {
    try { $script:ps.Stop() } catch { }
    if ($script:handle) { try { $done = [bool]$script:handle.AsyncWaitHandle.WaitOne(2000) } catch { } }
  }

  if ($script:helper) {
    try { $script:helper.StandardInput.Close() } catch { }
    try { if (-not $script:helper.WaitForExit(3000)) { $script:helper.Kill() } } catch { }
    try { $script:helper.Dispose() } catch { }
    $script:helper = $null
  }
  if ($done) {
    if ($script:ps) { try { $script:ps.Dispose() } catch { } }
    if ($script:runspace) { try { $script:runspace.Close(); $script:runspace.Dispose() } catch { } }
  }

  if (-not $done -and $Force) {
    [Console]::Out.Flush()
    [Environment]::Exit(1)
  }
}

function Fail([string]$where, [string]$detail) {
  Write-Output ("FAIL:" + $where + " " + $detail)
  if ($script:stderr.Length -gt 0) {
    $tail = $script:stderr.ToString().Trim()
    if ($tail.Length -gt 2000) { $tail = $tail.Substring($tail.Length - 2000) }
    Write-Output ("helper stderr: " + $tail)
  }
  Stop-All -Force
  # exit only reaches whatever the host rewrote the exit keyword to; Environment.Exit always sets the code.
  [Console]::Out.Flush()
  [Environment]::Exit(1)
}

function Note([string]$text) {
  [Console]::Out.WriteLine('NOTE: ' + $text)
  [Console]::Out.Flush()
}

# Each check returns $null when it held, or a sentence saying what the window and the helper actually showed.
function Check([string]$name, [scriptblock]$body) {
  $script:checks = $script:checks + 1
  $why = & $body
  if ($why) { Fail ("<" + $script:checks + "> " + $name) ([string]$why) }
}

function Start-Helper([string]$path) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = 'powershell.exe'
  $psi.Arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $path + '"'
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $false
  $psi.CreateNoWindow = $true
  $utf8 = New-Object System.Text.UTF8Encoding $false
  # Windows PowerShell 5.1 runs on .NET Framework, where ProcessStartInfo has no StandardInputEncoding
  # (only .NET Core does), so Send-Uia writes UTF-8 bytes to the stream itself instead of relying on it.
  if ($psi.PSObject.Properties['StandardInputEncoding']) { $psi.StandardInputEncoding = $utf8 }
  $psi.StandardOutputEncoding = $utf8
  $process = New-Object System.Diagnostics.Process
  $process.StartInfo = $psi
  [void]$process.Start()
  # Windows PowerShell 5.1: a DataReceivedEventHandler scriptblock can run on a thread-pool
  # thread without a default runspace and crash the fixture. The helper stderr is only debug tail.
  return $process
}

# One helper request, one reply. The first call pays the helper's Add-Type compile, so it gets the long timeout.
function Send-Op([string]$op, [hashtable]$payload, [int]$timeoutMs = 15000) {
  $script:sentId = $script:sentId + 1
  $id = $script:sentId
  $line = @{ id = $id; op = $op; args = $payload } | ConvertTo-Json -Compress -Depth 6
  # Windows PowerShell 5.1's StandardInput is not UTF-8 by default and ProcessStartInfo has no
  # StandardInputEncoding there, so hand the helper the UTF-8 bytes it decodes straight from this stream.
  $bytes = $script:utf8.GetBytes($line + [string][char]10)
  $script:helper.StandardInput.BaseStream.Write($bytes, 0, $bytes.Length)
  $script:helper.StandardInput.BaseStream.Flush()
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  while ($true) {
    $left = [int]($deadline - [DateTime]::UtcNow).TotalMilliseconds
    if ($left -le 0) { throw ("the helper did not answer within " + $timeoutMs + " ms") }
    $task = $script:helper.StandardOutput.ReadLineAsync()
    if (-not $task.Wait($left)) { throw ("the helper did not answer within " + $timeoutMs + " ms") }
    $replyText = $task.Result
    if ($null -eq $replyText) { throw 'the helper closed its output' }
    $reply = $replyText | ConvertFrom-Json
    if ($reply.id -eq $id) {
      # The helper answers {id,data:{...}} on success and {id,error:"..."} on failure, so unwrap the data and
      # let the checks read $reply.uia; an error reply keeps its own shape so Error-Of still finds .error.
      if ($reply.PSObject.Properties['data'] -and $null -ne $reply.data) { return $reply.data }
      return $reply
    }
  }
}
function Send-Uia([hashtable]$payload, [int]$timeoutMs = 15000) { return (Send-Op 'uia' $payload $timeoutMs) }

function Wait-For([scriptblock]$condition, [int]$timeoutMs = 5000) {
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  while ([DateTime]::UtcNow -lt $deadline) {
    if (& $condition) { return $true }
    Start-Sleep -Milliseconds 50
  }
  return [bool](& $condition)
}

function Element([string]$name) {
  foreach ($element in $script:elements) { if ($element.name -eq $name) { return $element } }
  return $null
}
function PatternsOf($element) { if ($element -and $element.patterns) { return @($element.patterns) } return @() }
function Has-Pattern($element, [string]$pattern) { return (@(PatternsOf $element) -contains $pattern) }
function Title-Of($reply) { if ($reply -and $reply.uia) { return [string]$reply.uia.name } return '' }
function Error-Of($reply) { if ($reply.PSObject.Properties.Name -contains 'error') { return [string]$reply.error } return '' }

if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot) }
$helperPath = Join-Path (Join-Path $RepoRoot 'src') 'desktop\win32.ps1'
if (-not (Test-Path -LiteralPath $helperPath)) { Write-Output ("FAIL:setup the helper is not there: " + $helperPath); exit 1 }

try {
  # ---- the window: its own STA thread and message pump, so UIA can call into it while this thread is blocked
  $script:sync = [hashtable]::Synchronized(@{})
  $script:runspace = [runspacefactory]::CreateRunspace()
  $script:runspace.ApartmentState = 'STA'
  $script:runspace.ThreadOptions = 'ReuseThread'
  $script:runspace.Open()
  $script:ps = [powershell]::Create()
  $script:ps.Runspace = $script:runspace
  [void]$script:ps.AddScript({
    param($sync)
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $global:uiaSync = $sync

    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'UIA 测试'
    $form.Width = 460
    $form.Height = 520
    $form.StartPosition = 'Manual'
    $form.Left = 60
    $form.Top = 60
    $form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)
    $sync.form = $form
    # Force the handle here: the window exists from this point on, so cleanup can close it even if Shown never fires.
    $sync.hwnd = [long]$form.Handle

    $flow = New-Object System.Windows.Forms.FlowLayoutPanel
    $flow.Dock = 'Fill'
    $flow.FlowDirection = 'TopDown'
    $flow.WrapContents = $false
    $flow.Padding = New-Object System.Windows.Forms.Padding(10)
    $form.Controls.Add($flow)
    $sync.flow = $flow

    $pressed = New-Object System.Windows.Forms.Button
    $pressed.Text = 'UIA 测试按钮'
    $pressed.Width = 200
    $flow.Controls.Add($pressed)
    $sync.pressed = 0
    $sync.pressedButton = $pressed
    $sync.dropFirst = $false

    $check = New-Object System.Windows.Forms.CheckBox
    $check.Text = 'UIA 勾选'
    $check.Width = 200
    $flow.Controls.Add($check)
    $sync.check = $check
    $sync.checked = $false

    $edit = New-Object System.Windows.Forms.TextBox
    $edit.AccessibleName = 'UIA 输入框'
    $edit.Width = 300
    $flow.Controls.Add($edit)
    $sync.text = $edit
    $sync.typed = ''

    $list = New-Object System.Windows.Forms.ListBox
    $list.AccessibleName = 'UIA 列表'
    $list.Width = 200
    $list.Height = 70
    [void]$list.Items.Add('项目一')
    [void]$list.Items.Add('项目二')
    $flow.Controls.Add($list)
    $sync.list = $list
    $sync.selected = ''

    $tree = New-Object System.Windows.Forms.TreeView
    $tree.AccessibleName = 'UIA 树'
    $tree.Width = 200
    $tree.Height = 90
    $root = $tree.Nodes.Add('根节点')
    [void]$root.Nodes.Add('子节点一')
    [void]$root.Nodes.Add('子节点二')
    $flow.Controls.Add($tree)
    $sync.tree = $tree
    $sync.expanded = ''

    $syncButton = New-Object System.Windows.Forms.Button
    $syncButton.Text = '同步'
    $syncButton.Width = 200
    $flow.Controls.Add($syncButton)

    $gone = New-Object System.Windows.Forms.Button
    $gone.Text = '消失按钮'
    $gone.Width = 200
    $flow.Controls.Add($gone)
    $sync.goneButton = $gone

    $sync.title = $form.Text

    # What the window really holds, written into its own title so the checks can read it back from the outside.
    $global:uiaUpdate = {
      $s = $global:uiaSync
      $state = 'UIA 测试 勾选=' + $s.check.Checked + ' 文本=' + $s.text.Text + ' 选择=' + [string]$s.list.SelectedItem
      $s.title = $state
      $s.form.Text = $state
    }

    # Every handler mirrors the control's own state into the synchronized hashtable, so the checking thread only ever
    # reads plain values and never touches a WinForms object from the wrong thread.
    $pressed.Add_Click({ $s = $global:uiaSync; $s.pressed = [int]$s.pressed + 1 })
    $syncButton.Add_Click({ & $global:uiaUpdate })
    $check.Add_CheckedChanged({ $s = $global:uiaSync; $s.checked = [bool]$s.check.Checked; & $global:uiaUpdate })
    $edit.Add_TextChanged({ $s = $global:uiaSync; $s.typed = [string]$s.text.Text })
    $list.Add_SelectedIndexChanged({ $s = $global:uiaSync; $s.selected = [string]$s.list.SelectedItem; & $global:uiaUpdate })
    $tree.Add_AfterExpand({
      $s = $global:uiaSync
      $names = New-Object System.Collections.ArrayList
      foreach ($node in $s.tree.Nodes) {
        if ($node.IsExpanded) { [void]$names.Add($node.Text) }
        foreach ($child in $node.Nodes) { if ($child.IsExpanded) { [void]$names.Add($child.Text) } }
      }
      $s.expanded = ($names -join ',')
    })
    $gone.Add_Click({
      $s = $global:uiaSync
      if ($s.flow.Controls.Contains($s.goneButton)) { $s.flow.Controls.Remove($s.goneButton) }
      $s.goneClicked = $true
    })
    # Removing the first button shifts every sibling's raw child index: a listed ref then points at a different control,
    # which is exactly what the identity-based relocation is meant to survive. (The press count is already kept above.)
    $pressed.Add_Click({ $s = $global:uiaSync; if ($s.dropFirst -and $s.flow.Controls.Contains($s.pressedButton)) { $s.flow.Controls.Remove($s.pressedButton) } })

    $form.Add_Shown({
      $s = $global:uiaSync
      $s.hwnd = [long]$s.form.Handle
      $s.ready = $true
    })

    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 150
    $sync.timer = $timer
    $timer.Add_Tick({
      $s = $global:uiaSync
      if ($s.stop) { $s.timer.Stop(); $s.form.Close() }
    })
    $timer.Start()
    [System.Windows.Forms.Application]::Run($form)
  }).AddArgument($script:sync)
  $script:handle = $script:ps.BeginInvoke()

  if (-not (Wait-For { [bool]$script:sync.ready } 20000)) {
    $why = 'the window never appeared'
    if ($script:handle.IsCompleted) { $why = 'the window runspace ended: ' + $script:ps.Streams.Error.ToString() }
    Fail 'setup' $why
  }
  $hwnd = [long]$script:sync.hwnd

  $script:helper = Start-Helper $helperPath
  $frontBefore = [long](Send-Op 'windows' @{} 30000).foreground

  # ---- 1. list says how many it found and whether it cut the tree short
  $first = Send-Uia -payload @{ hwnd = $hwnd; op = 'list' } -timeoutMs 30000
  $listed = $first.uia
  Check 'list answers with a count, a truncation flag and the elements themselves' {
    if (-not $listed) { return ('no uia section in the reply: ' + ($first | ConvertTo-Json -Compress -Depth 4)) }
    if (-not ($listed.count -is [int]) -and -not ($listed.count -is [long])) { return ('count is not a number: ' + [string]$listed.count) }
    if ($listed.count -lt 7) { return ('expected at least seven controls (two buttons plus 同步, a checkbox, an edit, two list items, a tree item), got ' + $listed.count) }
    if (-not ($listed.truncated -is [bool])) { return ('truncated is not a boolean: ' + [string]$listed.truncated) }
    if ($listed.truncated) { return 'the default limit cut this window short' }
    if (-not $listed.elements) { return 'no elements at all' }
    if ([string]$listed.name -ne 'UIA 测试') { return ('the window name should be the real title, got「' + [string]$listed.name + '」') }
    return $null
  }
  $script:elements = @($listed.elements)

  # ---- 2. every control this window has, under the role UIA should give it
  Check 'the window controls are listed with the role each one really has' {
    $wanted = @(
      @{ name = 'UIA 测试按钮'; role = 'Button' },
      @{ name = '同步'; role = 'Button' },
      @{ name = 'UIA 勾选'; role = 'CheckBox' },
      @{ name = 'UIA 输入框'; role = 'Edit' },
      @{ name = '项目一'; role = 'ListItem' },
      @{ name = '项目二'; role = 'ListItem' },
      @{ name = '根节点'; role = 'TreeItem' }
    )
    $missing = New-Object System.Collections.ArrayList
    foreach ($want in $wanted) {
      $found = Element $want.name
      if (-not $found) { [void]$missing.Add($want.name + ' (not listed)'); continue }
      if ($found.role -ne $want.role) { [void]$missing.Add($want.name + ' listed as ' + $found.role + ', should be ' + $want.role) }
    }
    if ($missing.Count -gt 0) { return ($missing -join '; ') }
    return $null
  }

  # ---- 3. the shape of what list returns: refs, patterns, geometry
  Check 'every element has a 3/0/2 style ref, allowed patterns only, and real geometry' {
    $allowed = @('Invoke', 'Value', 'Toggle', 'SelectionItem', 'ExpandCollapse', 'ScrollItem')
    foreach ($element in $script:elements) {
      $ref = [string]$element.ref
      if ($ref -notmatch '^[0-9]+(/[0-9]+)*$') { return ('a ref is not a walk path:「' + $ref + '」') }
      foreach ($pattern in @(PatternsOf $element)) {
        if ($allowed -notcontains [string]$pattern) { return ('element「' + [string]$element.name + '」claims a pattern UIA never offers here: ' + [string]$pattern) }
      }
      foreach ($field in @('x', 'y', 'width', 'height')) {
        $value = $element.$field
        if ($null -eq $value) { return ('element「' + [string]$element.name + '」has no ' + $field) }
      }
      if (-not ($element.enabled -is [bool])) { return ('enabled is not a boolean on「' + [string]$element.name + '」') }
    }
    if (-not (Has-Pattern (Element 'UIA 测试按钮') 'Invoke')) { return 'the button does not say it supports Invoke' }
    if (-not (Has-Pattern (Element 'UIA 输入框') 'Value')) { return 'the edit box does not say it supports Value' }
    return $null
  }

  # ---- 4. invoke really pressed the button
  $button = Element 'UIA 测试按钮'
  $invoked = Send-Uia -payload @{ hwnd = $hwnd; op = 'invoke'; ref = [string]$button.ref }
  Check 'invoke presses the button in the window, not just in the reply' {
    if ((Error-Of $invoked)) { return ('the helper refused: ' + (Error-Of $invoked)) }
    if ($invoked.uia.gone -ne $false) { return 'a button that stays in place came back as gone' }
    if (-not (Wait-For { [int]$script:sync.pressed -eq 1 } 4000)) { return ('the window says it was clicked ' + [int]$script:sync.pressed + ' times') }
    return $null
  }

  # ---- 5. invoke on 同步 writes the window's real state into its own title
  $syncButton = Element '同步'
  $synced = Send-Uia -payload @{ hwnd = $hwnd; op = 'invoke'; ref = [string]$syncButton.ref }
  Check 'invoke on 同步 makes the window report its own state' {
    if ((Error-Of $synced)) { return ('the helper refused: ' + (Error-Of $synced)) }
    if (-not (Wait-For { ([string]$script:sync.title).Contains('勾选=False') } 4000)) { return ('the title says「' + [string]$script:sync.title + '」') }
    return $null
  }

  # ---- 6. setValue writes into the edit box for real
  $edit = Element 'UIA 输入框'
  $wrote = Send-Uia -payload @{ hwnd = $hwnd; op = 'setValue'; ref = [string]$edit.ref; value = '新文本' }
  Check 'setValue puts the text into the edit box' {
    if ((Error-Of $wrote)) { return ('the helper refused: ' + (Error-Of $wrote)) }
    if (-not (Wait-For { ([string]$script:sync.typed) -eq '新文本' } 4000)) { return ('the box holds「' + [string]$script:sync.typed + '」') }
    return $null
  }
  [void](Send-Uia -payload @{ hwnd = $hwnd; op = 'invoke'; ref = [string]$syncButton.ref })
  Check 'the text that setValue wrote is the text the window reports' {
    if (-not (Wait-For { ([string]$script:sync.title).Contains('文本=新文本') } 4000)) { return ('the title says「' + [string]$script:sync.title + '」') }
    return $null
  }

  # ---- 7. a second list reads the window as it is now, not as it was
  $again = Send-Uia -payload @{ hwnd = $hwnd; op = 'list' }
  Check 'a fresh list reads the window as it is now' {
    $title = Title-Of $again
    if (-not $title.Contains('文本=新文本')) { return ('the helper reports the window as「' + $title + '」') }
    $script:elements = @($again.uia.elements)
    return $null
  }

  # ---- 7b. getText reads the edit box's current value back
  $edit = Element 'UIA 输入框'
  $read = Send-Uia -payload @{ hwnd = $hwnd; op = 'getText'; ref = [string]$edit.ref }
  Check 'getText reads back the text setValue wrote' {
    if ((Error-Of $read)) { return ('the helper refused: ' + (Error-Of $read)) }
    if ($read.uia.has -ne $true) { return 'getText said the control has no text' }
    if ([string]$read.uia.text -ne '新文本') { return ('getText read「' + [string]$read.uia.text + '」') }
    if ([string]$read.uia.how -ne 'value') { return ('getText read it via ' + [string]$read.uia.how + ', expected value') }
    return $null
  }

  # ---- 7c. wait: a present control is found at once; a ref that is gone never appears
  $here = Send-Uia -payload @{ hwnd = $hwnd; op = 'wait'; ref = [string]$edit.ref; max = 2000 }
  Check 'wait reports a control that is present as reached' {
    if ((Error-Of $here)) { return ('the helper refused: ' + (Error-Of $here)) }
    if ($here.uia.reached -ne $true) { return 'wait did not reach a control that is there' }
    return $null
  }
  $never = Send-Uia -payload @{ hwnd = $hwnd; op = 'wait'; ref = '99/99'; max = 400 }
  Check 'wait times out on a control that never appears' {
    if ((Error-Of $never)) { return ('the helper refused: ' + (Error-Of $never)) }
    if ($never.uia.reached -ne $false) { return 'wait claimed a control that does not exist was reached' }
    return $null
  }

  # ---- 8. toggle flips the checkbox
  $box = Element 'UIA 勾选'
  $toggled = Send-Uia -payload @{ hwnd = $hwnd; op = 'toggle'; ref = [string]$box.ref }
  Check 'toggle flips the checkbox the window is holding' {
    if ((Error-Of $toggled)) { return ('the helper refused: ' + (Error-Of $toggled)) }
    if (-not (Wait-For { [bool]$script:sync.checked } 4000)) { return 'the checkbox is still clear' }
    return $null
  }
  [void](Send-Uia -payload @{ hwnd = $hwnd; op = 'invoke'; ref = [string]$syncButton.ref })
  Check 'a synced title shows the checkbox turned on' {
    if (-not (Wait-For { ([string]$script:sync.title).Contains('勾选=True') } 4000)) { return ('the title says「' + [string]$script:sync.title + '」') }
    return $null
  }

  # ---- 9. select picks the list item
  $item = Element '项目二'
  $selected = Send-Uia -payload @{ hwnd = $hwnd; op = 'select'; ref = [string]$item.ref }
  Check 'select picks the list item the window is holding' {
    if ((Error-Of $selected)) { return ('the helper refused: ' + (Error-Of $selected)) }
    # WinForms does not raise the managed SelectedIndexChanged for a UIA select, so the window itself has to
    # read the control: the 同步 button puts $s.list.SelectedItem into the title, and that is what gets checked.
    [void](Send-Uia -payload @{ hwnd = $hwnd; op = 'invoke'; ref = [string]$syncButton.ref })
    if (-not (Wait-For { ([string]$script:sync.title).Contains('选择=项目二') } 4000)) { return ('the title says「' + [string]$script:sync.title + '」') }
    return $null
  }
  Check 'the select reply names the operation and the item it acted on' {
    if ([string]$selected.uia.op -ne 'select') { return ('the reply names the wrong op: ' + [string]$selected.uia.op) }
    if ([string]$selected.uia.ref -ne [string]$item.ref) { return ('the reply points at「' + [string]$selected.uia.ref + '」, not at「' + [string]$item.ref + '」') }
    if ($selected.uia.gone -eq $true) { return 'the item vanished right after it was selected' }
    return $null
  }

  # ---- 10. expand: refused before touching the tree (no background-safe path exists)
  $node = Element '根节点'
  $expanded = Send-Uia -payload @{ hwnd = $hwnd; op = 'expand'; ref = [string]$node.ref }
  Check 'expand is refused before execution because no background-safe path exists' {
    if (Has-Pattern $node 'ExpandCollapse') {
      $expected = '控件「根节点」的 expand 没有后台安全的替代方式（ExpandCollapsePattern.Expand 可能把窗口顶到前台），后台模式拒绝执行；改用前台模式（先征得用户同意并过 L3 授权），或改用 desktop 的 click / press 等后台动作。'
      if ((Error-Of $expanded) -ne $expected) { return ('the reply was「' + ($expanded | ConvertTo-Json -Compress -Depth 4) + '」, expected「' + $expected + '」') }
      if ($expanded.PSObject.Properties.Name -contains 'data') { return 'a refusal also carried data' }
      if (([string]$script:sync.expanded).Contains('根节点')) { return ('the tree node was expanded anyway: ' + [string]$script:sync.expanded) }
      return $null
    }
    $expected = '控件「根节点」不支持 expand，它支持：' + ((PatternsOf $node) -join '、')
    if ((PatternsOf $node).Count -eq 0) { $expected = '控件「根节点」不支持 expand，它支持：没有可操作的 Pattern' }
    if ((Error-Of $expanded) -ne $expected) { return ('the refusal is「' + (Error-Of $expanded) + '」, expected「' + $expected + '」') }
    Note 'this window exposes no ExpandCollapse on its tree node, so expand was refused as unsupported'
    return $null
  }

  # ---- 11. scrollIntoView: no background-safe path, so it is refused before touching the control
  $scroller = $null
  foreach ($element in $script:elements) { if (Has-Pattern $element 'ScrollItem') { $scroller = $element; break } }
  if ($scroller) {
    $scrolled = Send-Uia -payload @{ hwnd = $hwnd; op = 'scrollIntoView'; ref = [string]$scroller.ref }
    $scrollerLabel = if ([string]$scroller.name) { '控件「' + [string]$scroller.name + '」' } else { '编号 ' + [string]$scroller.ref + ' 的控件' }
    Check 'scrollIntoView is refused before execution because no background-safe path exists' {
      $expected = $scrollerLabel + '的 scrollIntoView 没有后台安全的替代方式（ScrollItemPattern.ScrollIntoView 可能把窗口顶到前台），后台模式拒绝执行；改用前台模式（先征得用户同意并过 L3 授权），或改用 desktop 的 scroll 等后台动作。'
      if ((Error-Of $scrolled) -ne $expected) { return ('the reply was「' + ($scrolled | ConvertTo-Json -Compress -Depth 4) + '」, expected「' + $expected + '」') }
      if ($scrolled.PSObject.Properties.Name -contains 'data') { return 'a refusal also carried data' }
      return $null
    }
  } else {
    $plain = Element '项目一'
    $refused = Send-Uia -payload @{ hwnd = $hwnd; op = 'scrollIntoView'; ref = [string]$plain.ref }
    Check 'scrollIntoView refuses plainly when no listed element can scroll' {
      $expected = '控件「项目一」不支持 scrollIntoView，它支持：' + ((PatternsOf $plain) -join '、')
      if ((PatternsOf $plain).Count -eq 0) { $expected = '控件「项目一」不支持 scrollIntoView，它支持：没有可操作的 Pattern' }
      if ((Error-Of $refused) -ne $expected) { return ('the reply was「' + ($refused | ConvertTo-Json -Compress -Depth 4) + '」, expected「' + $expected + '」') }
      Note 'no element of this window supports ScrollItem, so scrollIntoView could only be proved as a precise refusal'
      return $null
    }
  }

  # ---- 12. a ref that no longer resolves is named exactly, not guessed at
  $stale = Send-Uia -payload @{ hwnd = $hwnd; op = 'invoke'; ref = '999/0/0' }
  Check 'a stale ref is reported as a stale ref' {
    $expected = '找不到编号为 999/0/0 的控件，界面可能变了，请重新 uia list'
    if ((Error-Of $stale) -ne $expected) { return ('the reply was「' + ($stale | ConvertTo-Json -Compress -Depth 4) + '」') }
    if ($stale.PSObject.Properties.Name -contains 'data') { return 'an error reply also carried data' }
    return $null
  }

  # ---- 13. an element that removes itself: the action still counts, and the next list is honest about it
  $vanish = Element '消失按钮'
  $removed = Send-Uia -payload @{ hwnd = $hwnd; op = 'invoke'; ref = [string]$vanish.ref }
  Check 'invoking a control that removes itself succeeds and is then listed as gone' {
    if ((Error-Of $removed)) { return ('the helper refused: ' + (Error-Of $removed)) }
    if (-not ($removed.uia.gone -is [bool])) { return ('gone is not a boolean: ' + [string]$removed.uia.gone) }
    if (-not (Wait-For { [bool]$script:sync.goneClicked } 4000)) { return 'the window never ran the click' }
    $after = Send-Uia -payload @{ hwnd = $hwnd; op = 'list' }
    foreach ($element in @($after.uia.elements)) { if ($element.name -eq '消失按钮') { return 'the removed control is still listed' } }
    if ($after.uia.gone -ne $null) { return 'the list answer carried a stray gone field' }
    $script:elements = @($after.uia.elements)
    return $null
  }

  # ---- 14. max is a real limit, and the answer admits it was applied
  $limited = Send-Uia -payload @{ hwnd = $hwnd; op = 'list'; max = 3 }
  Check 'max caps the list and the answer says it was cut short' {
    $rows = @($limited.uia.elements)
    if ($rows.Count -gt 3) { return ('max was 3 and the helper returned ' + $rows.Count) }
    if ($rows.Count -lt 1) { return 'max was 3 and the helper returned nothing' }
    if ($limited.uia.truncated -ne $true) { return 'the list was cut short but truncated is not true' }
    return $null
  }

  # ---- 15. relocation: after a control ahead of 同步 is removed, its old ref still finds 同步 by identity
  $before = Send-Uia -payload @{ hwnd = $hwnd; op = 'list' }
  $syncRef = $null; $firstRef = $null
  foreach ($element in @($before.uia.elements)) {
    if ($element.name -eq '同步' -and -not $syncRef) { $syncRef = [string]$element.ref }
    if ($element.name -eq 'UIA 测试按钮' -and -not $firstRef) { $firstRef = [string]$element.ref }
  }
  Check 'a listed ref survives the tree shifting under it (relocation by identity)' {
    if (-not $syncRef) { return 'the 同步 button was not listed' }
    if (-not $firstRef) { return 'the first button was not listed' }
    $script:sync.dropFirst = $true
    $pressed = Send-Uia -payload @{ hwnd = $hwnd; op = 'invoke'; ref = $firstRef }
    if ((Error-Of $pressed)) { return ('invoking the first button failed: ' + (Error-Of $pressed)) }
    if (-not (Wait-For { -not $script:sync.flow.Controls.Contains($script:sync.pressedButton) } 4000)) { return 'the first button did not remove itself' }
    # The old 同步 ref now walks to a different sibling; acting on it must reach 同步, not whatever moved into that slot.
    $sync = Send-Uia -payload @{ hwnd = $hwnd; op = 'invoke'; ref = $syncRef }
    if ((Error-Of $sync)) { return ('acting on the shifted ref failed: ' + (Error-Of $sync)) }
    if ([string]$sync.uia.name -ne '同步') { return ('the shifted ref resolved to「' + [string]$sync.uia.name + '」, not 同步') }
    return $null
  }

  # ---- 16. none of the uia actions changed the foreground window
  $frontAfter = [long](Send-Op 'windows' @{} 15000).foreground
  Check 'no uia action changed the foreground window (before == after)' {
    if ($frontAfter -ne $frontBefore) { return ('the foreground window changed from ' + $frontBefore + ' to ' + $frontAfter) }
    return $null
  }

  Stop-All
  Write-Output ("DESKTOP_UIA_OK " + $script:checks)
  [Console]::Out.Flush()
  [Environment]::Exit(0)
}
catch {
  Write-Output ("FAIL:unexpected " + $_.Exception.Message)
  if ($script:stderr.Length -gt 0) {
    $tail = $script:stderr.ToString().Trim()
    if ($tail.Length -gt 2000) { $tail = $tail.Substring($tail.Length - 2000) }
    Write-Output ("helper stderr: " + $tail)
  }
  Stop-All -Force
  [Console]::Out.Flush()
  [Environment]::Exit(1)
}
