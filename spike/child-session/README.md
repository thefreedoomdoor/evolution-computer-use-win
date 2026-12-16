# Child Session spike kit（Windows 子会话 + 本地回环 RDP）

> **注意：启用/连接步骤会修改 Windows 系统设置（需管理员权限），建议在 VM 快照上测试，或按本手册第 5 节记录好回滚项。**
> 2026-12-15 已在真机端到端跑通（改动可回滚），真机验证有效的「普通权限 medium-IL 管道 + 独立提权 `-JobFile` 启动器 + 前后截图对比」流程现已整合进 `pipe-smoke.mjs` 与 `launch-in-session.ps1`。

## 文件

| 文件 | 作用 |
| --- | --- |
| `pipe-smoke.mjs` | 命名管道握手与跨会话冒烟（复用 `win32.ps1 -Pipe -Key`）。默认本地只读（`windows`/`cursor`）；传 `--session <id>` 启用**普通权限（medium IL）管道 + `-JobFile` 拆分流程**；传 `--input-ok` 才做前后截图对比与输入（默认 `click`/`type`，加 `--real-input` 走 `uia list` + `rclick`/`rtype` SendInput）。 |
| `enable-child-session.ps1` | 管理员：调用 `WTSEnableChildSessions`，可选启动 `TermService`/`Schedule`；`-WhatIf` 只读打印；`-Disable` 关闭。 |
| `connect-child-session.ps1` | 普通权限：建立本地回环 RDP 子会话并离屏保活（支持 `-UseCurrentToken`、CredUI 密码弹窗、`-Credential`、`-RdpUser`/`-RdpPassword`）。 |
| `launch-in-session.ps1` | 管理员：通过一次性 SYSTEM 计划任务 + `-StagedJob`（无空格 JSON，避开 `/TR` 引号、261 字符上限与 `-ScriptArgs` 拆参坑）将目标脚本或包装器投进子会话；支持 `-JobFile <json>` 与 `-SessionId`/`-ScriptPath` 两种调用。 |
| `spike-target.ps1` | 子会话里的 WinForms 测试窗口（标题 `Child Session Spike`，带文本框与点击计数）。 |

## 前置条件

- Windows 10/11 专业版/企业版/教育版，64 位（Home 可能可用但不保证）。
- 本地回环 RDP 需放行：`fDenyTSConnections = 0`（`HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server`）、`TermService` 运行、本机防火墙允许回环 3389（如需要）。
- 当前 Windows **账户可用密码/当前令牌登录**：微软“仅 Hello/无密码”账户在真机测试时需先将 `HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device\DevicePasswordLessBuildVersion` 设为 `0` 并用密码登录一次（使 `LastLoggedOnProvider` 为 PasswordProvider），否则 RDP 会拒连；之后 `connect-child-session.ps1 -UseCurrentToken` 可直接用当前登录令牌连接。
- 参考实现：`ok-oldking/ok-manager`（`WTSEnableChildSessions` + MSTSCLib `ConnectToChildSession`）。

## 步骤

### 0. 只读探测

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\probe-child-session.ps1
```

查看 Win32 版本、`wtsapi32` 导出、`TermService`/`Schedule`、策略、`mstscax.dll`、当前/子会话 id、`Child sessions enabled`。

### 1. 启用子会话并重启

```powershell
# 先看会做什么（不改任何东西）
powershell -ExecutionPolicy Bypass -File spike\child-session\enable-child-session.ps1 -WhatIf
# 管理员执行：启用 + 启动 TermService/Schedule（会改系统状态）
powershell -ExecutionPolicy Bypass -File spike\child-session\enable-child-session.ps1
```

按提示**重启 Windows**，再跑一次 probe 确认 `Child sessions enabled: True`。

### 2. 建立本地回环 RDP 子会话

子会话要**处于已连接状态**才有交互桌面和用户令牌。用**普通权限 PowerShell（STA）**运行：

```powershell
# 优先尝试当前登录令牌（推荐，真机实测通过）
powershell -STA -NoProfile -ExecutionPolicy Bypass -File spike\child-session\connect-child-session.ps1 `
  -UseCurrentToken -ReadyFile artifacts\rdp-ready.txt -StopFile artifacts\rdp-stop.txt
```

（若需显式账号密码，去掉 `-UseCurrentToken`，会弹出 Windows 凭据框；注意不要输 Hello PIN。）
等待 `artifacts\rdp-ready.txt` 出现 `state=connected childSessionId=<child-id>`，或用 `scripts\probe-child-session.ps1` 查看 `Child session id`（记为 `<child-id>`）。

### 3. 在子会话里起测试窗口（管理员 PowerShell）

```powershell
powershell -ExecutionPolicy Bypass -File spike\child-session\launch-in-session.ps1 `
  -SessionId <child-id> `
  -ScriptPath D:\evolution-computer-use\spike\child-session\spike-target.ps1
```

看到 `OK pid=... via=dup` 即可（失败会打印 `FAIL ... win32=<错误码>`；`launch-in-session.ps1` 内部使用 `C:\ecuspy` 暂存一次性的 `-StagedJob` JSON 并触发 SYSTEM 计划任务，结束后自动删除任务与临时文件）。

### 4. 管道 + 输入 spike（**必须按完整性级别拆成两个终端**）

先验证本机只读管道复用（普通权限即可，不依赖子会话）：

```powershell
node spike\child-session\pipe-smoke.mjs
```

再做跨会话子会话端到端验证（**终端 1 用普通权限，终端 2 用管理员**）：

1. **终端 1（普通权限 PowerShell / medium IL）**——建管道 + 写 wrapper 与 job JSON，等 helper 握手：

```powershell
# 默认用 PostMessage click/type；加 --real-input 则走 uia list + SendInput (rclick/rtype)
node spike\child-session\pipe-smoke.mjs --session <child-id> --input-ok --real-input --shot-dir artifacts
```

2. **终端 2（管理员 PowerShell / High IL）**——按终端 1 打印的 `-JobFile` 路径投递 helper：

```powershell
powershell -ExecutionPolicy Bypass -File spike\child-session\launch-in-session.ps1 `
  -JobFile "<终端 1 打印的 job JSON 路径>"
```

**预期输出**：

- `OK: pipe hello verified (child session <child-id>)`（跨会话管道 + 一次性 key 校验通过）
- `target: {...}` 找到 `Child Session Spike`；`control cursor (no action): ...` 记录基线抖动
- `OK: shot-before` / `OK: shot-after` 成功且 `shots changed? DIFFERENT (UI changed -> input landed in child session)`
- `main-session cursor before=... after=... UNCHANGED (good)`（在无人动鼠标时验证主会话指针不动）

### 5. 停止与清理

- `pipe-smoke.mjs` 跑完或 `Ctrl+C` 结束 → 管道关闭 + 删除临时 wrapper/job JSON → 子会话里的 `win32.ps1 -Pipe` 自动退出。
  可用 `tasklist /v`（看 Session#）确认无残留 `powershell.exe`。
- 断开回环 RDP：创建 `StopFile`（如 `New-Item artifacts\rdp-stop.txt -Force`），`connect-child-session.ps1` 会调用 `Disconnect()` 并退出（用完记得删除该 `StopFile` 再重连）。
- **如需彻底回滚系统改动**（管理员 PowerShell）：
  1. `powershell -ExecutionPolicy Bypass -File spike\child-session\enable-child-session.ps1 -Disable`（并重启 Windows）
  2. 将 `HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\fDenyTSConnections` 改回 `1`，停止 `TermService`
  3. 若曾修改 `DevicePasswordLessBuildVersion`，在 `HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device` 改回原值（通常为 `2`）
  4. 删除防火墙规则 `ECU Child Session RDP 3389` 与 `HKCU:\Software\Microsoft\Terminal Server Client\Servers\localhost`，按需清理 `C:\ecuspy\`。

### 6. 预览/停止 spike（尚未产品化）

本 kit 验证的是「主进程通过管道直接拿到子会话的 `shot` 与输入结果」。**预览帧缓冲**与**主进程停止控制**尚未产品化：后续实现可参考 `docs/design/child-session-feasibility.md` §7/§9。

## 已知限制 / 风险

- **完整性级别（关键坑）**：命名管道服务器必须跑在**普通权限（medium IL）**的 Node 进程里。若在管理员终端里直接运行 `pipe-smoke.mjs`，管道默认是 High IL，子会话里 medium IL 的 helper 会被 Windows 拒绝连接（表现为 `TIMEOUT: no hello on the pipe`）。因此 `--session` 模式默认拆分为普通权限 `pipe-smoke.mjs` + 管理员 `launch-in-session.ps1 -JobFile`。
- **任务计划 `/TR` 参数限制**：`schtasks /Create /TR` 在带引号路径或直接拼 `-ScriptArgs -Pipe ...` 时会被 PowerShell 参数解析拆断，且受 261 字符限制；`launch-in-session.ps1` 已改为仅传无空格 `-StagedJob C:\ecuspy\job-xxxxxxxx.json`，把完整路径与参数放在临时 JSON 中并在 `finally` 清理。
- **后台点击 vs 真实输入**：`click`/`type` 走后台 `PostMessage`——在 WinForms 测试窗口中 `type` 可写入已聚焦文本框，但 `click` 不会触发点击计数；加 `--real-input` 后会走 `uia list` 定位输入框屏幕坐标 + `rclick`/`rtype`（子会话内 `SendInput`）。
- 别把 `--session` 传成主会话 id（先用 `probe-child-session.ps1` 核对 `Current session id` 与 `Child session id`）。
- 模拟器类程序 / 需要控制台会话 / 音频 / USB / 反作弊敏感的程序可能不适用于子会话。
- 产品化设计详见 `docs/design/child-session-feasibility.md`。
