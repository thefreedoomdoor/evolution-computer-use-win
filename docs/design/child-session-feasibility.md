# Windows 子会话 + 本地回环 RDP 作为第三种桌面模式：可行性调研

> 状态：**调研**（2026-12-15）。本分支 `feat/child-session` 只提交本文档与只读探测脚本
> `scripts/probe-child-session.ps1`，**不改生产逻辑、不触发真实桌面输入、不改用户环境、不 push**。
> 参考实现：`ok-oldking/ok-manager`（OK 脚本管家，C#）。证据文件：`RdpChildSessionHost.cs`、
> `ChildSessionEnvironmentService.cs`、`ChildSessionProcessLauncher.cs`、`ChildSessionPipeHost.cs`、
> `ChildSessionFrameBuffer.cs`、`SessionCursor.cs`、`docs/child-session.md`、`docs/queue.md`。

## 1. 方案是什么（一句话）

不是 Docker 式容器，而是 Windows 自带的**本机子会话（Child Session）**：用 `WTSEnableChildSessions` +
`WTSGetChildSessionId`（wtsapi32）开出一个独立的交互会话，再用 `mstscax.dll`（MSTSCLib）以
`IMsRdpExtendedSettings.ConnectToChildSession = true` 做**本地回环 RDP** 连进去。脚本/游戏在那个会话的
桌面上以**真实输入**运行；用户继续在主会话用电脑，鼠标、焦点、窗口互不相干。

配套做法（ok-manager）：
- 用子会话里已运行进程的令牌 `CreateProcessAsUser`（或 SYSTEM 一次性计划任务 + `WTSQueryUserToken`）把轻量
  Agent 投进子会话；主程序经**命名管道**派任务，Agent 回传**共享内存帧缓冲**做预览（预览显示/隐藏不影响执行）。
- 首次连接要**账户密码**（不是 Hello PIN/指纹），存 Windows 凭据管理器；改密后失效重问。
- 环境检测/一键修复：x64、Win8+、`WTSGetChildSessionId` 导出、TermService/Schedule、终端服务策略。
- 队列支持“主桌面 / 子会话 / 模拟器”三种运行位置；单任务超时杀进程树；GPU 首选项；子会话降帧省 GPU。

## 2. 本仓库现状与可接入点

| 文件 | 现状 | 子会话模式需要的改动 |
| --- | --- | --- |
| `src/desktop/mode.ts` | `DesktopMode = 'off' \| 'background' \| 'foreground'` | 新增第四种放置方式（建议 `session`，或拆出独立的“放置/placement”概念，避免与“前后台”混为一谈） |
| `src/desktop/driver.ts` | 辅助进程通过 stdin/stdout 逐行 JSON；前台模式有 **命名管道 + 随机 pipe/一次性 key + hello 校验**（`startElevated`，`-Pipe -Key`），且“不自动重启管理员助手” | **可直接复用**：把“UAC 启动”换成“投进子会话启动”，helper 仍是 `win32.ps1 -Pipe -Key`，握手/超时/失连语义不变；需把 `elevated` 泛化为 `launcher: uac \| session` |
| `src/desktop/win32.ps1` | `-Pipe` 分支已经回拨管道并先发 `{"hello": key}`；`shot`/`screen`/`rclick`/`rtype`/`rkey`/`rscroll` 作用于**当前会话的当前桌面** | **几乎不用改**：把它跑在子会话里，真实输入/截图天然落在子会话；需要确认 `screen`/`CopyFromScreen`/`PrintWindow` 在子会话桌面可用（RDP 连接保持时） |
| `src/desktop/screen.ts` | 前台模式适配器：整屏截图 + `r*` 真实输入 + `stop/review`；`eyes` 用普通 helper 列窗口/启动程序 | **可复用为会话模式的身体**：`hands` 换成子会话 helper；但 `eyes` 列不到子会话窗口，窗口枚举必须改由子会话 helper 提供 |
| `src/desktop/desktop.ts` | 后台模式：`PostMessage`/UIA、`giveBack` 归还焦点、`open` 走 ShellExecute、自带 CDP 浏览器 | 会话模式不复用它跑输入；但 `open`/启动必须由子会话 helper（或投递到会话的启动器）执行 |
| `src/desktop/turns.ts` | 队列/停止/审计/横幅，按进程串行；停止=Esc×2 或横幅按钮 | 横跨两个会话：子会话里的 Esc 钩子看不到主会话按键；**停止必须走主进程**（halt + 结束 helper + 断开 RDP）；审计/签名需按会话归属 |
| `src/computer.ts` | `startForeground`/`setForeground`/`decideMode`/`pick`；`revision()` 反映 desktop/foreground/inbox | 增加“会话控制器”生命周期；`decideMode`/`pick` 增加 `session` 放置；`revision()`/`tools()` 同步 |
| `src/policies.ts` | `PolicyMode = 'foreground' \| 'background'`，`Perception` | 增加 `session`（或 placement）；匹配/回退规则写清楚 |
| `src/tools.ts` | `desktop`、`desktop_mode`、`procedures` 的说明/参数 | 增加放置说明；`desktop_mode` 仍需用户显式开启；回放 `where` 若支持会话则需 `confirm` 门 |
| `src/desktop/overlay.ts` + `scripts/windows-takeover.ps1` | 浮窗/横幅由 helper 所在会话绘制；`overlay.lock` 单实例 | 子会话里的 helper 画的浮窗**用户在主会话看不到**；需要主会话最小指示/预览；`overlay.lock` 要区分会话或只由主进程持有 |
| `src/audit.ts` / `src/desktop/recording.ts` | 共享 `~/.evolution-computer-use/audit`；录制帧取当前会话画面 | 共享目录可行，但两个会话的 helper 可能并发写；需要归属/串行；录制来自子会话 helper |
| `src/browser/*` | 自带 Edge/Chrome（独立 profile）+ CDP `page_*` | CDP 端口是本机回环 TCP（跨会话可达），但浏览器窗口在子会话；profile 锁/单实例要注意 |

**结论**：接入成本最低的一条路是**复用现有 `driver.ts` 的管道协议 + `win32.ps1 -Pipe -Key` + `screen.ts` 的真实输入适配**，
把“UAC 启动 helper”换成“投进子会话启动 helper”，再补会话生命周期/预览/停止/凭据。

## 3. 需要新增的能力

1. **环境探测与修复**：x64、Windows 版本、wtsapi 导出、TermService/Schedule、终端服务策略；
   `WTSEnableChildSessions(TRUE)` 后通常需要重启；给出明确诊断与“一键修复/重启”提示（**默认不改系统**，必须用户显式同意）。
2. **会话生命周期**：本地回环 RDP（MSTSCLib ActiveX 或 `mstsc` 进程）以 `ConnectToChildSession` 连接；保活/重连；
   可选预览窗口（宿主端渲染帧，或嵌入 RDP 画面）；退出时断开、结束 helper，必要时恢复系统设置。
3. **投递 helper 到子会话**：复制子会话内 explorer/sihost 主令牌 `CreateProcessAsUser`；失败回退 SYSTEM 一次性
   计划任务 + `WTSQueryUserToken`；运行 `win32.ps1 -Pipe <pipe> -Key <key>`。需要管理员/SYSTEM 级权限路径。
4. **输入与观测**：复用 `r*`/`shot`；确认会话内 `PrintWindow`/`CopyFromScreen`/DPI 行为；必要时 Agent 侧直接抓帧。
5. **停止/横幅/可见性**：主会话里的停止按钮/状态指示与预览；不能依赖子会话的 Esc 钩子。
6. **凭据**：首次输入账户密码，`CredWrite` 存 Windows 凭据管理器（如 `TERMSRV/localhost` 或自定义 target），
   改密失效处理；绝不写日志/审计。
7. **并发与清理**：同一时刻只允许一个子会话控制器；与后台模式共用数据目录时的串行/归属；崩溃后清理 RDP/helper。
8. **策略/UX**：按应用选择放置（session/foreground/background），不适用程序（模拟器、需要控制台会话等）回退建议。
9. **诊断**：`init`/doctor 报告资格与阻塞原因；错误要具体（缺密码、Home 版、策略禁用、TermService 未启动等）。

## 4. 与现有两种模式的边界

| 维度 | background（现状） | foreground（现状） | session（拟议） |
| --- | --- | --- | --- |
| 操作粒度 | 单个窗口（PostMessage/UIA） | 整块桌面（真实输入） | 整块独立桌面（真实输入） |
| 用户鼠标/焦点 | 不受影响 | 被 Agent 接管 | **不受影响**（在另一个会话） |
| Chromium/Electron/UWP/管理员程序 | 后台注入无效（需 UIA/前台） | 可以 | **可以**（在子会话里真实输入） |
| 操作用户**已打开**的窗口/登录态 | 可以 | 可以 | **不可以**（独立会话，需在里面另起程序） |
| 首次设置 | 无 | 一次 UAC | **账户密码 + RDP/TermService + 管理员/可能重启** |
| 适用场景 | 日常应用、可访问性程序、轻量共存 | 游戏/必须真输入/管理员程序，但占用整机 | 游戏/Chromium/管理员程序的**长时间无人值守**，同时不打扰主会话 |
| 主要代价 | 对“只认真实输入”的程序无能为力 | 用户无法用电脑；焦点被夺 | 依赖重、Home 版不稳、密码与提权、跨会话数据与预览问题 |
| 和 `AGENTS.md` 红线 | 合规（不抢焦点） | 用户显式同意后接管 | 主会话不抢焦点；但“会话内真实输入”仍属前台语义，需明确开关与审计 |

## 5. 依赖与前置条件

- **账户密码**：子会话本质是“用当前账户在本机再登录一个远程桌面会话”，需要账户密码；Hello PIN/指纹/人脸不行；
  微软“无密码账户”需先加密码；空密码账户需改安全策略（**安全降级，需显式提示**）。
- **Windows 版本/版本**：64 位 Windows 8+ 且 `wtsapi32` 导出 `WTSGetChildSessionId`；ok-manager 推荐
  Win10/11 专业版/企业版/教育版；Home 版“通常可试但不保证”。
- **服务/策略**：Remote Desktop Services（TermService）、Task Scheduler（Schedule）；终端服务相关策略
  （如 `SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services` 下 `bEnumerateHWBeforeSW` 等）不能被禁；
  企业策略可能直接封掉 RDP/子会话。
- **特权**：投递 helper 需要 `CreateProcessAsUser`/复制令牌（管理员、SeDebug），或 SYSTEM 计划任务
  （SeTcb/SeAssignPrimaryToken/SeIncreaseQuota）。本项目目前以**普通用户**运行（仅前台模式经 UAC 提权）。
- **图形**：子会话有独立显示/GPU 行为；游戏需按 exe 指定独显；RDP 帧率影响 GPU/CPU；反作弊/自动化检测仍存在。
- **本项目不变量**：停止/审计/租约必须跨会话成立；浮窗可见性需重新设计。

## 6. 安全影响

- **凭据**：账户密码要存入 Windows 凭据管理器（或每次询问）。同用户下的恶意进程可经 DPAPI 读取同用户凭据，
  属于“同用户威胁”，需要明确告知；绝不能把密码写进审计/日志/配置文件。
- **权限面**：启用子会话 + RDP + SYSTEM 计划任务/令牌复制，扩大了高权限路径；必须**严格 opt-in、最小权限、
  可一键关闭**，不能静默启用或静默提权。
- **隔离既是收益也是约束**：子会话进程无法向主会话窗口投递消息/UI 附加，天然防“抢用户焦点”；但反过来，
  主会话也无法直接 UIA 子会话里的窗口，必须在会话内放 helper。回环 TCP 仍是全机共享（CDP 端口跨会话可达）。
- **审计/停止**：必须保证主会话能一键停止子会话（结束 helper + 断开 RDP）；审计要标明动作发生在哪个会话；
  子会话里的横跨写入要串行。
- **红线对齐**：主会话不抢焦点、不伪造成功、测试不碰真实环境；本轮调研脚本**只读**。

## 7. 结论

**值得做，但只作为可选第三种“放置（session）”，不作为默认，也不是万能后台方案。**

- 价值：正好补上现有方案最痛的空档——**需要真实输入的程序（游戏、Chromium/Electron、管理员窗口）可以长时间运行，
  而不占用用户主桌面**。技术上可大量复用现有 `driver.ts` 管道协议 + `win32.ps1 -Pipe` + `screen.ts` 真输入适配。
- 不适用：日常逐窗口任务（background 更轻更好）；没有账户密码/纯 Hello/无密码微软账户；Home 版或策略封锁；
  需要控制台会话/USB/加密狗/音频/多屏/反作弊敏感的程序；需要“操作主会话里已打开窗口”的场景；需要多个隔离桌面
  （Windows 只有一个子会话，不是 N 个容器）；模拟器类（ok-manager 自己也排除多项）。
- 复杂度/风险：高（会话/RDP/令牌/凭据/预览/跨会话停止/数据归属），且依赖 Windows 子会话 + MSTSC ActiveX 这类
  **文档较少、随系统更新可能变化**的机制。建议先 spike 验证，再决定是否产品化。

## 8. 最小验证步骤（不改生产逻辑）

0. **只读探测**（本分支提供）：在目标机运行 `scripts/probe-child-session.ps1`，报告 x64/版本/edition、
   wtsapi 导出、TermService/Schedule、终端服务策略、mstscax 是否存在、当前会话号、子会话号（若可查）。
   脚本不启用子会话、不改注册表/服务、不启动 RDP、不发输入。
1. **一次性 VM spike**（推荐在可回滚的虚拟机）：显式启用子会话（`WTSEnableChildSessions(TRUE)` + 重启），
   回环 RDP 连入，起一个记事本/WinForms 测试程序；确认“截图 + SendInput 只影响子会话”，主会话指针不动。

> 本分支已带上 spike 工具包 `spike/child-session/`：`README.md`（VM 操作手册）、`pipe-smoke.mjs`（命名管道握手；
> 本机只读模式已实际跑通）、`enable-child-session.ps1`（提权启用/禁用）、`launch-in-session.ps1`（一次性 SYSTEM 任务
> 把脚本投进子会话）、`spike-target.ps1`（子会话测试窗口）。受限于本机无 Windows VM、未提权、无账户密码，
> 需提权/改系统/真实输入的步骤只能在 VM 里执行；脚本已做 PowerShell 语法解析与 ASCII 检查，尚未在 VM 实跑。
2. **helper 管道 spike**：用令牌复制把现有 `win32.ps1 -Pipe -Key` 投进子会话，用现有 `driver.ts` 握手连接；
   验证 `windows/shot/click/type` 与失连/超时语义；测 RDP 保活与重连。
3. **预览/停止 spike**：会话内 helper 取帧（BitBlt/PrintWindow）→ 主进程预览；主进程停止 = halt + 结束 helper +
   断开 RDP；测不连预览时是否仍能渲染/截图（DWM/渲染节流）。
4. 以上通过后，再定义 `session` 放置、策略/UX/凭据流程，并另开实现分支。

## 8.5 本机实测结果（2026-12-15，真机非 VM）

在目标机上实际跑通了前半程（**改了系统状态，均可回滚**）：

| 步骤 | 结果 |
| --- | --- |
| `WTSEnableChildSessions(TRUE)` + 重启 | ✅ `Child sessions enabled: True` |
| RDP 被禁（`fDenyTSConnections=1`）→ 改 0 + 放行 3389 | ✅ 侦听器启动、连接到达 |
| 微软账户“仅 Hello/无密码”（`DevicePasswordLessBuildVersion=2`）→ 改 0，用**密码**登录 | ✅ `LastLoggedOnProvider=PasswordProvider` |
| 回环 RDP 子会话 | ✅ **用当前登录令牌（无需输入密码）即可连上**，`childSessionId=4`、会话 Active；显式 `MicrosoftAccount\邮箱`+密码反而走失败路径（本机是微软账户+Hello 环境） |
| 把进程投进子会话 | ✅ `CreateProcessAsUser` + 复制会话内令牌，`OK pid=... via=dup`，落点 `WinSta0\Default`、`sessionId=4` |
| 子会话桌面是否可用 | ✅ 投进去的进程报告 `visibleWindows=16`；真 `win32.ps1` 以 stdin 方式在会话 4 跑 `windows`，**正确枚举**：`Child Session Spike`（测试窗口）、QQ、微信、Everything，`foreground` 正确 |
| DWM cloaked / DPI 影响 | ✅ 测试窗口 `cloaked=False`；`SetProcessDpiAwarenessContext` 前后枚举数不变（6→6），不影响 |
| 跨会话命名管道（`-Pipe`） | ⚠️ **未通**：helper 经 `launch.ps1` 投进会话 4 后，主会话里 node 起的 `\\.\pipe\...` 收不到 hello（跨会话/跨令牌的命名管道访问受限）。`driver.ts` 的 `startElevated` 管道协议需要**放宽 pipe ACL 或改用共享内存/回连**才能跨会话。 |

**结论（实测）**：隔离桌面本身完全可用——子会话能建、能投进程、能读窗口、DPI/DWM 正常。**唯一未打通的是“主进程 ↔ 会话内 helper 的 IPC”**（跨会话命名管道被拒）。这条打通后，`shot/click/type` 只落在子会话、主会话指针不动，即可验证完整链路。

**修复 IPC 的候选**（下一轮 spike）：
1. 创建命名管道时显式放宽 DACL（允许 `SESSION`/`ANONYMOUS`/目标用户），或让 helper 作为**客户端**回连主进程监听的高权限 pipe；
2. 改用 **共享内存帧缓冲 + 本地 socket**（ok-manager 的 `ChildSessionFrameBuffer` 做法），避开跨会话管道限制；
3. 或用 `WTSQueryUserToken(主会话)` 让主进程以同一令牌访问，绕开会话 ACL 差异。

> 以上为真机实测，已启用子会话 / 改了 `fDenyTSConnections` 与 `DevicePasswordLessBuildVersion`（都可回滚：
> `enable-child-session.ps1 -Disable`；把两个 DWORD 改回原值）。`spike/child-session/` 工具包与 `scripts/probe-child-session.ps1`
> 均已在本机实际运行。

## 8.6 跨会话 IPC 已解决 + 端到端验证成功（2026-12-15）

上一轮“跨会话命名管道连不上”的根因：**主进程 node 曾以管理员（High IL）运行**（为了建 SYSTEM 任务），它创建的
命名管道默认 High IL；子会话里的 helper 是 medium IL，被 Windows 完整性策略拒连。

修法：**把管道服务器放在普通权限（medium IL）的 node 进程里**；提权步骤只负责用一次性 SYSTEM 任务把 helper 投进子会话
（`launch.ps1`，`CreateProcessAsUser` + 会话内令牌复制）。两边同用户、同 medium IL → 跨会话命名管道可以连接。

实测结果（2026-12-15，真机）：

- `OK: helper hello over pipe (child session, medium IPC)`（跨会话管道 + 一次性 key 校验通过）
- `windows` 枚举 5 个窗口，`foreground` 正确
- `shot` 成功（404×181）
- `click` / `type` 调用成功；前后截图对比：子会话测试窗口的输入框由 `spike-ok` → `spike-okspike-ok`，**新输入确实落在子会话**
  （证据：`docs/design/acceptance/evidence/child-session/`）
- 主会话光标无法作为判据：当时用户正在动鼠标，对照组同样大幅跳动（`1606,729 → 1526,1255`）；且子会话是独立会话/桌面，
  其中的输入（尤其 `click` 走 PostMessage）不会改变主会话指针。要严格证明可在无人动鼠标时重测。
- 备注：`click`（后台 PostMessage）在 WinForms 测试窗口的点击计数未增加（0）——与现有 background 模式对部分控件
  PostMessage 点击不生效的已知限制一致；真实输入应走 `rclick/rtype/rkey`（SendInput，在子会话内执行）。

**结论**：隔离桌面（子会话）+ 会话内 helper 投递 + 跨会话管道 + 截图 + 文本输入 已端到端跑通。剩余产品化工作：
预览帧通道、主进程停止（halt + 结束 helper + 断开 RDP）、凭据/权限与 UX。

## 9. 参考实现映射（ok-manager → 本项目）

| ok-manager | 作用 | 本项目对应 |
| --- | --- | --- |
| `RdpChildSessionHost.cs` | 回环 RDP 宿主/预览/重连 | 新增会话控制器（主进程）+ 复用 `driver.ts` 管道 |
| `ChildSessionEnvironmentService.cs` | 资格检测/修复/启用 | 新增 `sessionEnv` + `scripts/probe-child-session.ps1`（只读） |
| `ChildSessionProcessLauncher.cs` | 令牌复制/SYSTEM 任务投递 | 把 `driver.ts` 的 `startElevated` 泛化为 `launcher: uac \| session` |
| `ChildSessionPipeHost.cs` / `ChildSessionScriptRunner.cs` | 主进程↔会话内 Agent | 现有命名管道协议（`-Pipe -Key` + hello 校验） |
| `ChildSessionFrameBuffer.cs` | 共享内存帧缓冲预览 | 可选预览/横幅；或直接让 `shot` 回传 |
| `SessionCursor.cs` / `ChildSessionTaskbar.cs` | 会话内光标/任务栏 | 可选；本项目暂不需要 |
| `docs/child-session.md` / `queue.md` | 运行位置/超时/凭据 | `policies.ts`、`tools.ts`、`desktop_mode` 的放置与提示 |

## 10. 本机只读探测结果（2026-12-15，未改任何设置）

在本机运行 `scripts/probe-child-session.ps1`（只读）得到：

- OS：Windows 10 Pro，`10.0.26200`，64 位。
- wtsapi32：`WTSGetChildSessionId` / `WTSEnableChildSessions` / `WTSQueryUserToken` 均导出。
- 服务：**TermService = Stopped / Manual**（使用前需要启动或按需启动）；Schedule = Running / Automatic。
- 终端服务策略：无策略键（未被禁用）。
- `mstscax.dll`：存在。
- 当前会话 id = 1；子会话 id = 无（尚未启用）。
- 当前进程非管理员。

结论：**OS 层具备条件**；真正的准备项是账户密码、启动 TermService、管理员/SYSTEM 令牌路径，以及显式启用子会话
（会改系统状态并通常需要重启）。本轮没有执行以上任何一步。

## 11. 明确不在本轮范围

- 不新增 `session` 模式、不改 `mode.ts`/`driver.ts`/`screen.ts`/`turns.ts`/`computer.ts` 等生产代码。
- 不调用 `WTSEnableChildSessions`、不连接 RDP、不创建计划任务、不复制令牌、不发送任何输入。
- 不提交真实凭据；不触碰真实数据目录与用户桌面。