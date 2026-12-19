param([uint32]$Pid2)
Add-Type -Path 'D:/evolution-computer-use/artifacts/realtime-e2e-2026-12-19\wscanall.cs'
[WScanAll]::Go($Pid2) | ForEach-Object { $_ }