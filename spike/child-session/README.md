# Child Session spike kit（Windows 子会话 + 本地回环 RDP）

> **只用于可回滚的 Windows VM（先打快照）。** 这套脚本会：启用 Windows 子会话、启动 TermService、创建
> 一次性 SYSTEM 计划任务，并在子会话里对一个测试窗口发真实输入。**不要在工作机上直接跑。**
>
> 本机（非管理员、无 Windows VM）已经验证的只有 `pipe-smoke.mjs` 的**本地只读管道握手**；
> 启用子会话 / SYSTEM 投递 / 回环 RDP 需要在 VM 里执行。

## 文件

| 文件 | 作用 |
| --- | --- |
| `pipe-smoke.mjs` | 命名管道握手冒烟（复用 `win32.ps1 -Pipe -Key`）。默认只读（`windows`/`cursor`）；`--input-ok` 才做 `shot/click/type`（仅配合 `--launcher --session`）。 |
| `enable-child-session.ps1` | 管理员：调用 `WTSEnableChildSessions`，可选启动 TermService/Schedule；`-WhatIf` 只是打印；`-Disable` 关闭。 |
| `launch-in-session.ps1` | 管理员：通过一次性 SYSTEM 计划任务（`S-1-5-18`）在该子会话里启动一个指定脚本（`WTSQueryUserToken` / 令牌复制 + `CreateProcessAsUser`）。 |
| `spike-target.ps1` | 子会话里的 WinForms 测试窗口（标题 `Child Session Spike`，带文本框与点击计数）。 |

## 前置条件

- Windows 10/11 专业版/企业版/教育版，64 位（Home 可能可用但不保证），在 VM 快照里。
- 管理员 PowerShell。
- 当前 Windows **账户有密码**（不是 Hello PIN/指纹；微软无密码账户需先加密码）。
- 参考实现：`ok-oldking/ok-manager`（其子会话页会做 `WTSEnableChildSessions` + MSTSCLib `ConnectToChildSession`）。

## 步骤

### 0. 只读探测

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\probe-child-session.ps1
```

看 Win32 版本、`wtsapi32` 导出、TermService/Schedule、策略、`mstscax.dll`、当前/子会话 id。

### 1. 启用子会话并重启

```powershell
# 先看会做什么（不改任何东西）
powershell -ExecutionPolicy Bypass -File spike\child-session\enable-child-session.ps1 -WhatIf
# 管理员执行：启用 + 启动 TermService/Schedule（会改系统状态）
powershell -ExecutionPolicy Bypass -File spike\child-session\enable-child-session.ps1
```

按提示**重启 Windows**，再跑一次 probe；如果子会话仍没出现，见下一步。

### 2. 建立本地回环 RDP 子会话

子会话要**处于已连接状态**才有交互桌面和用户令牌。最省事的验证方式：在 VM 里装并运行 **ok-manager**，
用它的「子会话」页连接（它会处理 `ConnectToChildSession` 与凭据提示）。也可以参考其
`RdpChildSessionHost.cs` 用 MSTSCLib（`mstscax.dll`，`IMsRdpExtendedSettings.ConnectToChildSession = true`）
自己连。

连上后：

- `scripts\probe-child-session.ps1` 的 `Child session id` 应出现（或 `query session` / `qwinsta` 里能看到另一个会话）。
- 记下这个子会话 id（下面用 `<child-id>`）。

### 3. 在子会话里起测试窗口

```powershell
powershell -ExecutionPolicy Bypass -File spike\child-session\launch-in-session.ps1 `
  -SessionId <child-id> `
  -ScriptPath D:\evolution-computer-use\spike\child-session\spike-target.ps1
```

看到 `OK pid=...` 即可；子会话预览里应出现标题为 `Child Session Spike` 的窗口。
（失败会打印 `FAIL ... win32=<错误码>`；`launch-in-session.ps1` 内部用一次性 SYSTEM 任务，结束后自动删除。）

### 4. 管道 + 真实输入 spike（主会话，管理员 PowerShell）

先验证本机管道复用（只读，不依赖子会话，已在本机通过）：

```powershell
node spike\child-session\pipe-smoke.mjs
```

再在子会话里跑：

```powershell
node spike\child-session\pipe-smoke.mjs `
  --session <child-id> `
  --launcher spike\child-session\launch-in-session.ps1 `
  --input-ok --title "Child Session Spike"
```

**预期输出**：

- `OK: pipe hello verified (key matched)`（随机 pipe + 一次性 key 校验通过）
- `OK: helper listed N window(s)`（来自**子会话**的窗口）
- `target: {...}` 找到测试窗口；`OK: shot {...}` 拿到子会话截图尺寸
- `OK: click (...) posted inside the child session`、`OK: type posted inside the child session`
- `main-session cursor before=.. after=.. UNCHANGED (good)`

同时**人工确认**：主会话鼠标没动、主桌面没出现窗口/焦点变化；子会话预览里测试窗口出现点击计数/文字。

### 5. 停止与清理

- Ctrl+C 结束 `pipe-smoke.mjs` → 管道关闭 → 子会话里的 `win32.ps1 -Pipe` 应自动退出。
  用 `tasklist /v`（看 Session#）或 `Get-Process` 确认没有残留 `powershell.exe`。
- 关掉测试窗口，或 `logoff <child-id>` 结束子会话（仅 VM）。
- 断开 RDP（ok-manager 断开/关闭）。
- **回滚系统**：管理员运行

```powershell
powershell -ExecutionPolicy Bypass -File spike\child-session\enable-child-session.ps1 -Disable
```

然后重启；如需要，把 TermService 停回 Manual/Stopped。

### 6. 预览/停止 spike（尚未实现帧回传）

本 kit 验证的是「主进程通过管道直接拿到子会话的 `shot` 和输入结果」。**预览帧缓冲**未在本轮实现：
后续可参考 ok-manager 的 `ChildSessionFrameBuffer.cs`（共享内存帧）或在 helper 侧抓帧经管道回传。
「主进程停止」在 spike 层表现为：关闭管道 → helper 退出 → 结束/断开子会话（见步骤 5）。

## 已知限制 / 风险

- 本机非管理员、无 Windows VM、无账户密码：**步骤 1-2 与 `launch-in-session.ps1` 的 SYSTEM/令牌路径未在本机
  实际运行**（已做 PowerShell 语法解析校验，逻辑参照 ok-manager `ChildSessionProcessLauncher.cs`）。请务必在 VM 快照里跑。
- `launch-in-session.ps1` 会临时注册一次性 SYSTEM 计划任务并在结束时删除；若被安全软件拦截，可改用 ok-manager
  自带的启动方式，或用 PsExec `-i <child-id>` 直接启动 helper。
- 别把 `--session` 传成主会话 id：那样 `click/type` 会作用在主会话（`--input-ok` 前先核对 `probe` 的当前会话 id）。
- 模拟器类程序 / 需要控制台会话 / 音频 / USB / 反作弊敏感的程序可能不适用于子会话（ok-manager 自己也排除多项）。
- 通过后（步骤 4）再定义 `session` 放置/策略/UX 并另开实现分支，见 `docs/design/child-session-feasibility.md`。
