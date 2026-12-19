Add-Type -Path 'D:/evolution-computer-use/artifacts/realtime-e2e-2026-12-19\wscan.cs'
[WScan]::Go() | ForEach-Object { $_ }