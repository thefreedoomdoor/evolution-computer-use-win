Add-Type -Path 'D:/evolution-computer-use/artifacts/realtime-e2e-2026-12-19\wscanall.cs'
Add-Type -Path 'D:/evolution-computer-use/artifacts/realtime-e2e-2026-12-19\winpos.cs'
function Ex($h){ [WScanAll]::GetWindowLong([IntPtr]$h,-20) }
$h=21891296; $b=Ex $h; $r=[WinPos]::SetWindowPos([IntPtr]$h,[IntPtr](-2),0,0,0,0,0x13); $a=Ex $h; Write-Output ("h=21891296 before=0x{0:X} setret=$r after=0x{1:X}" -f $b,$a)
$h=5506424; $b=Ex $h; $r=[WinPos]::SetWindowPos([IntPtr]$h,[IntPtr](-2),0,0,0,0,0x13); $a=Ex $h; Write-Output ("h=5506424 before=0x{0:X} setret=$r after=0x{1:X}" -f $b,$a)
Start-Sleep -Milliseconds 800
Write-Output ("h=21891296 after800=0x{0:X}" -f (Ex 21891296))
Write-Output ("h=5506424 after800=0x{0:X}" -f (Ex 5506424))