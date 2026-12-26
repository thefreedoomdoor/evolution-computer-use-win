# 架构与迁移方案：多通道高速执行引擎 + 子会话"容器"后台保底（`session` 模式）

> 日期：2026-12-16 · 状态：**设计契约（待审阅后分阶段另开分支实现）**
> 前置调研与真机验证：[child-session-feasibility.md](./child-session-feasibility.md)、[child-session-handoff.md](./child-session-handoff.md)
> 参考实现（本地只读）：`artifacts/ok-manager-req/src/`（`ChildSessionEnvironmentService.cs`、`RdpChildSessionHost.cs`、`ChildSessionProcessLauncher.cs`、`ChildSessionFrameBuffer.cs`、`OwnedChildSessionTracker.cs`）

---

## 1. 产品定位升级与核心原则

### 1.1 新定位：超重型、多通道、不抢键鼠的 computer-use 工具

与"每次操作都直接接管用户主桌面鼠标键盘"的传统 computer-use 不同，`evolution-computer-use-win` 的核心竞争力是**内置多层执行引擎**：

1. **尽可能不打扰用户（主桌面零占用优先）**：网页走独立浏览器，一般桌面走窗口后台注入，顽固桌面/游戏/管理员程序退入**子会话独立桌面容器**；不到万不得已不碰用户主桌面的鼠标、键盘和焦点。
2. **最快的速度与最省的步骤**：按目标形态选择成本最低的通道（纯文本 DOM / UIA 优先于截图，长连接预热 + 预编译原生 DLL 优先于冷启动，`batch` 多步批处理减少模型往返）。
3. **后台操作有保底**：传统 `background`（`PostMessage` + `UIA` + `PrintWindow`）打不透的程序（游戏、Chromium/Electron、Qt、Java、WebView2、管理员窗口），不再只有"强迫用户让出整台电脑切 `foreground`"这一条路，而是用**Windows 子会话 + 本地回环 RDP（`session` 模式）**在后台隔离桌面上以真实输入完成任务。

### 1.2 四级执行阶梯（从最轻最快到最重保底）

| 层级 | 通道 / 模式 | 适用目标 | 键鼠/焦点占用 | 典型耗时与步数 | 失败/升级条件 |
| --- | --- | --- | --- | --- | --- |
| **T1** | `page_*`（独立浏览器 CDP / 可选 headless） | 一切网页、Web 应用、需扫码留登录态的站 | **0 占用**（独立 profile） | **最快**：`page_read` 编号直点，0 截图 | 仅在明确要操作用户主浏览器已开页面时退回桌面通道 |
| **T2** | `background`（窗口级：`uia` > `PostMessage` + `offscreen` + `batch`） | 标准 Win32、WPF/UIA 可访问程序、用户已开窗口 | **0 占用**（不移光标、不抢焦点） | **极快**：`uia` 纯文本无图；`batch` 25 步一截 | 命中 `REAL_INPUT_ONLY`、`ELEVATED` 或 `PostMessage` 无效 |
| **T3** | `session`（**子会话容器**：Child Session + 回环 RDP + 会话内 `SendInput`/`uia`/`shot`） | **后台保底**：Electron/Qt/Java/游戏/管理员程序/长时无人值守桌面任务 | **主桌面 0 占用**（独立 `WinSta0\Default`） | **中快**：会话常驻免重连；同时支持 `uia`+`batch`+真输入 | 仅适用于可在子会话另起的程序；不适用需控制台/USB/反作弊或主桌面已登录态窗口 |
| **T4** | `foreground`（主桌面真实接管：UAC + 主会话 `SendInput`） | 必须操作主桌面已打开窗口、或子会话不兼容/环境受限程序 | **占用用户键鼠**（需 `confirm:true` + UAC） | 整屏截图 + 真实输入 | 用户随时可 `Esc×2` 或顶部横幅「停下」 |

---

## 2. 模式体系与智能路由设计

### 2.1 四模式契约（`DesktopMode` 与 `PolicyMode`）

1. **`src/desktop/mode.ts`**：
   - `DesktopMode = 'off' | 'background' | 'session' | 'foreground'`
   - `DESKTOP_MODES = ['off', 'background', 'session', 'foreground'] as const`
2. **`src/policies.ts`**：
   - `PolicyMode = 'background' | 'session' | 'foreground'`（保持对既有 `app-policies.json` 完全兼容）。
   - 支持按 `exe:` / `app:` / `title:` 将特定程序固定路由到 `session`（例如游戏、Electron 客户端、管理员工具），全局仍保持 `background`。
3. **CLI / MCP / DSH 插件同步**：
   - `src/cli.ts`：`--desktop off|background|session|foreground`；启动时优先采用 `desktop-mode.json` 里保存的模式。设置页的切换经回环控制桥 `POST /desktop-mode`（复用 `session-preview-control.json` 所在端口）即时生效，不再用 0.8 秒文件轮询。
   - `src/plugin.ts`：`PluginConfig.desktopMode`、`bridgeConfig`、`managerConfig` 透传 `session`。
   - `src/tools.ts`：`desktop_mode` 接受 `session`。首次切到 `session` 或需要系统修复/凭据/提权投递时，需显式 `confirm: true`（见 §5 安全门控）。

### 2.2 后台失败向 `session` 的保底路由与防重复打开原则

当全局模式为 `background`，并在 `src/desktop/desktop.ts` 遇到以下两类硬阻断时：
- `refuseRealInputOnly(...)`（命中 `Chrome_WidgetWin_*`、`Qt*QWindow`、`SunAwt*`、`WailsWebviewWindow`、`Tk*`、`GlassWndClass`）
- `ELEVATED`（`PrintWindow` / 进程令牌检查发现目标为管理员权限）

处置顺序调整为（**严格不静默切模式、不静默改系统**）：

1. **浏览器外壳（`Chromium/Electron/Edge`）**：若任务实质是网页，仍首推用 `page_*`（T1）直接打开 URL。
2. **可访问控件（非浏览器）**：提示先试 `desktop action=uia op=list`（T2 零图快路径）。
3. **真正需要真实输入/管理员权限的桌面程序**：
   - 若用户已授权开启**会话自动保底**（或该应用已有 `mode: 'session'` 策略 / 本机子会话已连接就绪）：允许 `pick()` 将新任务（或明确声明可重开的应用）路由至 `session` 容器，**不抢用户主桌面键鼠**。
   - 若尚未切到 `session`：错误引导优先级改为**首先建议 `desktop_mode(mode="session", confirm=true)` 或将该应用策略设为 `session`（不占主桌面键鼠）**；仅当任务明确依赖"主桌面已经打开、未保存/已登录的现有窗口"或子会话不可用时，才建议 `foreground`。

> **关键边界**：子会话是独立登录会话，看不到主会话里用户已经打开的窗口。因此 **绝不能** 在主会话窗口已经打开、用户正要求操作该窗口时，悄悄在子会话里再启动第二个实例导致数据冲突或丢失上下文。自动/建议切 `session` 时必须区分「新开/无状态任务」与「接管主桌面现有窗口」。

### 2.3 多通道智能分流（`inspect_window` 增强）

改造 `src/desktop/inspect.ts`：
- 检测逻辑不变（`browser` / `game` / `accessible` / `no-tree`），新增 `elevated` 与当前运行模式上下文：
  - 浏览器 exe → 建议 `page_*`（最快、无干扰）；
  - `accessible`（有 UIA 控件）→ 建议 `uia`（零附图、纯文本）；
  - `game` / `no-tree` / `REAL_INPUT_ONLY` / `elevated` → 在 `background` 下直接建议 `session`（或 `foreground` 作为备选），在 `session` 下直接提示使用 `shot`/`click`/`type`/`press`（子会话内 `SendInput`）+ `batch`。

---

## 3. 吸收 `ok-manager` 的子会话工程栈

对照 `artifacts/ok-manager-req/src/` 与本仓已有架构，按"主机侧控制 + 会话内执行"拆分，不引入庞大外部运行库，核心原语可复用 `scripts/native-loader.ps1` 的预编译 `.NET Framework 4` DLL 快路径（Windows 自带 CLR 4，零额外 runtime 安装）。

### 3.1 环境探测与修复：`src/desktop/sessionEnv.ts`（吸收 `ChildSessionEnvironmentService.cs`）

1. **只读探测 `probeSessionEnv()`**（替代并升级现有 `scripts/probe-child-session.ps1`）：
   - **OS 与导出校验**：`Environment.Is64BitOperatingSystem`、`OSVersion >= 6.2`（`CurrentBuild >= 22000` 修正 Win11 显示名）、`wtsapi32.dll` 导出 `WTSEnableChildSessions` / `WTSGetChildSessionId` / `WTSIsChildSessionsEnabled` / `WTSQueryUserToken`。
   - **版本与策略诊断**：`SLGetWindowsInformationDWORD("TerminalServices-RemoteConnectionManager-AllowRemoteConnections")`、`EditionID` / `ProductType`（Home 版只写诊断提示，不硬性阻断本地回环尝试）。
   - **服务与 `ServiceDll` 篡改检测**：检查 `TermService`、`Schedule` 状态；读取 `HKLM\SYSTEM\CurrentControlSet\Services\TermService\Parameters\ServiceDll` 确认指向原生 `%SystemRoot%\System32\termsrv.dll`（识别过时或损坏的 RDP Wrapper）。
   - **RDP 与图形策略**：`fDenyTSConnections`（本机及组策略）、`RDP-Tcp\PortNumber`（默认 3389）与 `fEnableWinStation`、TCP 端口监听、`localhost` DNS 回环解析检查、`bEnumerateHWBeforeSW`（硬件 GPU）、`AVCHardwareEncodePreferred`、`ImageQuality`、`DWMFRAMEINTERVAL`（30/60/120 fps）。
   - **登录方式预检**：`DevicePasswordLessBuildVersion`（`HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device`）、`LimitBlankPasswordUse`（`HKLM\SYSTEM\CurrentControlSet\Control\Lsa`）、当前是否存在活动子会话。
   - **连接失败诊断**：复用 `DescribeRdpServiceState()` + `GetTermServiceProcessId()`，当意外断连（如错误码 516）时输出完整服务/端口/`ServiceDll`/策略快照，拒绝"连接失败"模糊报错。

2. **显式授权修复 `repairSessionEnv()`**（必须经用户确认后触发一次 UAC，**绝不静默执行**）：
   - 调用 `WTSEnableChildSessions(true)`（若先前未启用，明确提示需要重启生效）。
   - 恢复并启动 `TermService`（`demand`）与 `Schedule`（`auto`）。
   - 设置 `fDenyTSConnections = 0`，并添加**仅限本地回环/子网**的 3389 防火墙放行规则（最小暴露面）。
   - 写入图形与编码优化：`bEnumerateHWBeforeSW = 1`、`AVCHardwareEncodePreferred = 1`、`ImageQuality = 2`（不强开 `AVC444ModePreferred`，避免部分游戏回退 CPU 编码掉帧）；可选设置 `DWMFRAMEINTERVAL`（默认 60 fps = 15，低占用 30 fps = 删除，高帧 120 fps = 8）。
   - **安全红线**：`LimitBlankPasswordUse`（允许空密码网络登录）和微软无密码开关**默认不静默修改**；若检测到空密码或无密码账户阻塞，只向用户清晰说明原因与可选操作，由用户决定设置密码或单独确认放行。

### 3.2 本地回环 RDP 宿主：`src/desktop/sessionHost.ts` + 原生宿主（吸收 `RdpChildSessionHost.cs`）

运行在**主会话、普通权限（medium IL）** STA WinForms 子进程中（通过 stdin/stdout JSON 行与 Node 通信，类似 `overlay.ts` ↔ `windows-takeover.ps1`）：

1. **RDP ActiveX 挂载与防节流窗口**：
   - 按 `MsTscAx.MsTscAx.10` → `.11` → `.12` → `.9` → 回退 CLSID `8B918B82-7985-4C24-89DF-C33AD2BBFBCD` 创建 `AxHost`。
   - 设置 `IMsRdpExtendedSettings.ConnectToChildSession = true`。
   - **关键防节流**：未开启预览时，宿主窗口保持 `Show()`、`Opacity = 0`、`ShowInTaskbar = false`、位置 `(-32000, -32000)`；**绝不最小化或 `Hide()`**，防止 Windows DWM 暂停或降频子会话渲染。
   - 消息泵只做 `Application.DoEvents()` / WinForms 消息循环；不在轮询里阻塞读取 RDP COM 属性。
   - **本机证书信任**：自动写入当前机器 `Remote Desktop` 证书 SHA256 指纹到 `HKCU\Software\Microsoft\Terminal Server Client\Servers\localhost`（跳过非必要的证书弹窗）。

2. **四级凭据路径（密码绝不经 Node 命令行/日志/审计）**：
   - **L1 当前登录令牌**（`UseCurrentToken`，本机真机实测通过）：优先尝试无显式密码连接；若被拒（例如未用密码登录过的微软账户或首次连接需凭据），自动进入 L2/L3。
   - **L2 已保存凭据**：读取 Windows 凭据管理器（`evolution-cu/child-session/localhost` → `TERMSRV/localhost` → 可选 LocalMachine DPAPI 兜底）。
   - **L3 Windows 原生凭据框（CredUI）**：通过 `NetUserGetInfo(24)` 解析微软账户（`MicrosoftAccount\email`）、`GetUserNameExW` 解析 Entra ID（`AzureAD\upn`）或本地 `domain\user`，预填锁定用户名并明确提示"输入账户密码，非 Hello PIN"；仅在用户勾选保存时才写入凭据管理器。
   - **失效清理**：密码修改导致登录失败时自动清除失效凭据并重问；`LimitBlankPasswordUse=1` 时拒绝空密码继续重试。

3. **预热复用、保活与断连判定**：
   - 若子会话已存在且处于连接态（`WTSGetChildSessionId()` 有效），复用并快速进入就绪态；对比 `GetTermServiceProcessId()` 判断是否因 `TermService` 崩溃/重启导致断连。
   - 宿主提供 `preview` 指令：开关主桌面可预览窗口（或接入 §4.2 共享内存帧预览），且预览显隐不影响子会话任务运行。

### 3.3 会话内 Helper 投递：`src/desktop/sessionLauncher.ts`（吸收 `ChildSessionProcessLauncher.cs` + 真机 IL 经验）

Node（medium IL）打开命名管道 `\\.\pipe\evolution-cu-session-<rand>` + 一次性 24 字节 `hello` key（复用 `driver.ts` 协议），投递器按以下三级梯次将 `win32.ps1 -Pipe <name> -Key <key>` 送入子会话 `WinSta0\Default`：

1. **关键完整性级别不变量（来自真实机器血泪坑）**：
   - 管道服务端必须跑在**普通权限（medium IL）的 Node 进程**（或者在创建管道时显式授予对应用户/目标完整性标签），防止 High-IL 管道拒绝 medium-IL helper。
   - 提权仅限于**投递动作本身**（启动 helper 时一次性完成）。
2. **令牌获取与提权优先顺序**：
   - 首先尝试 `WTSQueryUserToken(sessionId)`（SYSTEM 上下文）；否则枚举子会话内交互进程（按 `explorer` → `sihost` → `ctfmon` → `taskhostw` 排序）。
   - **严格校验用户 SID**：`IsUserAccountSid()` 仅放行真实用户（`S-1-5-21-*` / `S-1-12-1-*`），拒绝登录初期尚未就绪的 `SYSTEM` 占坑进程（如早期的 `taskhostw.exe`），防止把 helper 跑进错误的 profile/注册表配置单元。
   - **优先复制提权关联令牌（`TokenLinkedToken`）**：当令牌为 `TokenElevationTypeLimited` 时复制其关联管理员令牌，使子会话内 `win32.ps1` 无需 UAC 即可直接操作子会话里的管理员软件与游戏（规避 UIPI 拦截）。
   - **单连接管道保护（`ShouldKeepDirectLaunch`）**：若当前进程尚未提权而目标需要提权令牌，**不要先用普通令牌试启动一个短命 helper 去消耗掉单连接命名管道**；直接走提权通道，避免管道竞态。
3. **三级投递回退链**：
   - **路径 A**：直接 `CreateProcessAsUserW`（若当前已具备所需特权，零额外进程/零任务）。
   - **路径 B**：UAC 一次性提权 → `-StagedJob <无空格 JSON>` → 一次性 **SYSTEM 计划任务**（`schtasks /Create /RU SYSTEM /RL HIGHEST`，用完即删任务与 JSON；解决 `/TR` 引号、261 字符上限、`-ScriptArgs` 拆参、任务 XML 泄密）。
   - **路径 C**：当部分 Win11 26H2 机器 `Schedule` 服务或任务存储异常报 `E_FAIL` 时，自动在同一提权进程内回退到**临时一次性 LocalSystem Windows 服务（`OpenSCManagerW` / `CreateServiceW` / `StartServiceW` / `DeleteService`）**。
   - **禁止使用 `CreateProcessWithTokenW`**：Secondary Logon 会忽略令牌里的 `SessionId`，把进程启动在错误会话并崩溃（`0xc0000142`）。

### 3.4 孤儿会话回收：`src/desktop/sessionTracker.ts`（吸收 `OwnedChildSessionTracker.cs`）

- 每次成功创建/接管子会话时，在 `<dataDir>/owned-child-sessions.json` 记录 `{ sessionId, bootTimeUtc }`（用当前 UTC 时间减去系统 `os.uptime()` 计算本次开机时间，容差 ±5 分钟）。
- 进程重启或下次启动 `session` 前，读取列表：
  - 丢弃**上一次开机前**的记录（Windows 重启会复用 Session ID，绝不能误杀新会话）。
  - 枚举属于**当前用户、非控制台、非当前进程会话**的其他会话；仅当 `sessionId` 仍存在于列表且非当前正用会话时，调用 `WTSLogoffSession` 清理，**绝不触碰用户自己的其它 RDP 会话**。
- 正常 `desktop_mode('off')` 或 `computer.stop()` 时先断开 RDP、停止 helper 并 `ClearSession`。

---

## 4. 速度与步骤优化设计（"最快的速度、最省的步骤"）

结合 `evolution-computer-use` 现有优化与 `ok-manager` 实战特性，在 `session` 模式下做 5 项针对性加速：

### 4.1 `session.ts` 统一适配器：混合 `uia` + `screen` + `shot` + `batch`

现有 `screen.ts`（`foreground`）只有整屏截图与 `r*` 真实输入，没有 `uia` 与单窗截图；而子会话是**独占桌面**，没有任何外部干扰，因此 `src/desktop/session.ts` 应同时支持：

1. **优先零图通道（`uia` + `inspect_window`）**：打开或操作可访问桌面应用时，先允许 `uia list` / `invoke` / `setValue` / `getText`（纯文字、零截图、一步直达，比看图点坐标省 2~5 倍 token 与延迟）。
2. **双路视觉与输入**：
   - `open` / `launch` / `openfile` / `apps` / `windows` 全部直接由**子会话内的 helper** 执行（主桌面 `eyes` 看不到子会话窗口）。
   - `shot` 既支持**当前焦点/指定窗口截图**（单窗分辨率更聚焦、字更清晰），也支持**子会话全屏截图**（处理多弹窗/游戏全屏/无边界窗口）；输入默认走子会话内 `SendInput`（`rclick`/`rdrag`/`rmove`/`rtype`/`rkey`/`rscroll`），彻底摆脱 `PostMessage` 对现代 UI 失效的反复试错。
3. **子会话内 `batch` 批处理**：
   - 一次工具调用顺序执行最多 25 步（含 `uia`、`click`/`rclick`、`type`/`rtype`、`press`/`rkey`、`scroll`、`wait`），中间步骤 `quiet: true` 跳过 `SETTLE_MS` 和截图回传，仅在最后一步附图校验。

### 4.2 共享内存帧缓冲预览与零落盘抓帧（吸收 `ChildSessionFrameBuffer.cs`）

- 在需要实时预览（或高频录制/连续看屏 `screen`/`recording`）时，在具备 `SeCreateGlobalPrivilege` 的提权主进程（或 RDP 宿主）创建跨会话全局共享内存 `Global\evocu_<id>_frames` + 事件 `Global\evocu_<id>_event`（权限边界见下）：
  - SDDL：`D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{userSID})`（允许 SYSTEM、管理员、当前用户跨会话访问）。
  - 4 KiB 文件头 + **3 槽位无锁环形缓冲**（`sequence = -1` 写入保护 + 前后 sequence 校验防撕裂），BGRA 像素直传。
- **命名空间权限边界（Medium IL 与跨会话）**：
  - 创建 `Global\evocu_<id>_frames` / `Global\evocu_<id>_event` 需要 `SeCreateGlobalPrivilege`；Medium IL 的普通主进程没有该特权，`CreateFileMappingW`/`CreateEventW` 创建 `Global\` 会报 **Win32 5（ERROR_ACCESS_DENIED）**，不能假设主进程一定能建 `Global\`。
  - `scripts/child-session-frame-bridge.ps1` 的 `-Namespace Auto`（`createFrameBufferBridgeBackend` 默认值）会先尝试 `Global\`，遇 Win32 5 自动回退到 `Local\evocu_<id>_frames` + `Local\evocu_<id>_event`，并在 ready 消息中回报 `namespace: "Local"`；`Local\` 对象只在当前登录会话内可见，仅适合同会话预览/录制。
  - 跨会话（主桌面读取 Session 2 子会话画面）必须由提权侧（管理员/SYSTEM 宿主或提权 helper）先创建 `Global\` 对象；未提权主进程只能打开提权侧已建好的 `Global\`，不能自行创建。若显式传 `namespace: 'Global'`，无特权时会直接失败而不是静默降级。
- **双重收益**：
  1. 主桌面预览窗直接读取共享内存显示子会话画面，不和 RDP 编码通道或 helper 截屏抢锁，可按需开关与限帧（省 GPU）。
  2. 后续扩展可直接支持从共享内存或内存编码直出 PNG/JPEG，省去每次写入临时文件的磁盘 I/O。

### 4.3 预编译原生 DLL 快路径（消除 PowerShell 冷启动）

- 现状：`src/desktop/win32.ps1` 每次新启动进程都要由 `Add-Type` 现场调用 `csc.exe` 编译近千行 C#（耗费 ~1.5–2.5 秒）。
- 优化：复用本仓已有的 `scripts/native-loader.ps1` 模式（目前仅 `windows-takeover.ps1` 用了 `wcu-takeover-netfx.dll`）：
  - 将 `win32.ps1` 核心 C# 类（`Desk`）与新增子会话原生类（`ChildSessionNative`、`SessionLaunchNative`、`ChildSessionRdpHost`）分别预编译为 `scripts/native/wcu-win32-netfx.dll` 与 `scripts/native/wcu-session-netfx.dll`，纳入 `scripts/native/manifest.json` 的**源码哈希 + DLL SHA-256 双校验**；
  - 源码未改时毫秒级 `[Reflection.Assembly]::Load` 直接加载，源码改了自动回退 `Add-Type` 源码编译，**冷启动直降到 ~200ms 级别**。

### 4.4 会话常驻与热连接池

- 用户开启 `session` 模式（或命中带 `session` 策略的应用）后，子会话连接 + 子会话内 `win32.ps1 -Pipe` 常驻保活。
- 后续每次 `desktop` / `batch` / `procedure_run` 直接复用内存里的命名管道连接，不再重复经历 RDP 握手、SYSTEM 任务投递和 PS 启动开销；空闲或显式切回 `off` 时再有序清理。

### 4.5 专用浏览器协同边界（防 Profile 锁冲突）

- `page_*` 继续留在独立 CDP 专用浏览器（主会话或 `--headless=new`），**不**在子会话里同时打开同一个 `--user-data-dir` profile（避免 Chromium 单实例锁死）。
- 在 `session` 模式下执行 `desktop action=open url=...`：
  - 默认优先交给 `page_*`（若只需读网页/操作网页，CDP 更快且无跨会话 profile 冲突）；
  - 若任务明确要求在子会话桌面可见浏览器里与其它桌面程序联动，则使用子会话独立的临时/子 profile 启动浏览器。

---

## 5. 全程内存与资源生命周期管理

作为多后端重型工具（Node 主进程 + PowerShell/C# helper + 本地回环 RDP 宿主 + 共享内存帧缓冲 + 专用浏览器 + 子会话桌面），必须从设计上杜绝长跑内存膨胀、GDI/COM 句柄泄漏与僵尸进程残留：

### 5.1 Node.js 主进程侧有界堆内存

1. **图像 `Buffer` 零常驻**：`desktop.ts` / `screen.ts` / `session.ts` 只在单次动作期间持有截图 `Buffer`，写完轨迹去重/审计并返回 MCP 结果后立即放掉引用；`lastHash` 仅保留 40/64 字符哈希 hex，绝不在闭包中缓存历史帧字节。
2. **审计清理流式/分段化（消除整文件大读）**：现有 `src/audit.ts` 的 `pruneEntries()` 会将整日 JSONL 一次性 `readFileSync` 并 `split` 成大数组；改用 §6 的分段热写与冷压缩归档后，单段封顶（如 `512 KB` / `2048` 步），堆峰值恒定在数 MB 内，不再随当日动作数线性增长。
3. **消息去重索引有界化（`src/procedures/messages.ts`）**：现有 `createJsonlSink` 将 `messages.jsonl` 与 `.1` 的全量 ID 常驻内存 `Set`；改用定长 LRU 缓存 + 按需文件扫描，防止长跑服务堆占用持续上升。
4. **录像与专用浏览器限额**：`recording.ts` 仅保留磁盘路径与 16×16 灰度指纹 `print`（上限 `MAX_FRAMES = 600`），`clear()`/`stop()` 即时删目录；专用浏览器维持单主标签 + 临时标签用完即关，必要时按空闲策略回收。

### 5.2 PowerShell / .NET Helper 侧 GDI+ 与 UIA COM 防泄漏

1. **修补 `win32.ps1` 只增不删的静态缓存**：现有 `Desk.uiaIdentities`、`Desk.uiaTimeouts`、`Desk.uiaCooldownUntil` 与 `Desk.parkedRects` 均以 `hwnd` 为键只插不删。在长期跨百个窗口运行前，必须增加定期 `PruneStaleWindows()`（枚举窗口或每次 `uia list` 时清理 `!IsWindow(hwnd)` 失效句柄 + LRU 上限 128 个窗口）。
2. **UIA 僵尸 STA 线程硬封顶**：`Desk.Uia` 每次 10 秒超时会遗留阻塞在底层 COM 调用的后台 STA 线程；除既有单窗熔断外，新增**全局滞留 UIA 线程数上限**（如最多 4 个），超限后拒绝继续派发新 UIA 线程并明确引导改走 `shot` 像素通道，避免卡死应用耗尽线程栈与内存。
3. **非托管资源确定性释放**：所有 `Bitmap`/`Graphics`/`Pen`/`Font` 严格 `using`，Win32 句柄与令牌块严格 `try-finally`（`CloseHandle`、`DestroyEnvironmentBlock`、`WTSFreeMemory`）；UIA 遍历只提取轻量属性字典，绝不将 COM `AutomationElement` RCW 留存在静态集合。

### 5.3 子会话宿主、共享内存与系统进程回收

1. **共享内存按需映射 + 分辨率封顶**：`ChildSessionFrameBuffer` 仅在预览开启或连续抓帧需求激活时创建/映射（固定 3 槽位环形缓冲，最大尺寸受限于目标分辨率如 1920×1080 BGRA ≈ 24.9 MB，禁止每帧在托管堆 `new byte[]` 拷贝）；预览关闭或退出 `session` 时立即 `UnmapViewOfFile` + `Dispose` 归还内存。
2. **无预览零空转**：宿主窗口在非预览态保持离屏透明（不降为最小化以防 DWM 节流），此时子会话内帧缓冲写入器保持 **0 Hz 休眠**，仅响应按需 `shot`/`screen`/`recording` 请求，避免后台白烧 GPU/CPU。
3. **RDP 宿主与子会话进程树彻底清理**：
   - `desktop_mode('off')` / `computer.stop()` 按序回收：`halt` → 关闭命名管道令 `win32.ps1 -Pipe` 自然退出 → `Disconnect()` 并销毁 `RdpHostForm` STA 线程 → `OwnedChildSessionTracker` 清理记录并按策略调用 `WTSLogoffSession` 注销受管子会话，防止浏览器/游戏/桌面进程长期残留在后台会话占用数 GB 内存。
   - 支持可选空闲休眠阈值：长时间无桌面动作时释放可重建的预览/帧缓冲或休眠 RDP 宿主，下次调用自动拉起。

---

## 6. 轨迹日志极简可复原压缩（Minimal Reconstructible Trace Codec）

针对现有 `audit-YYYY-MM-DD.jsonl` 单步 ~350–600 字节冗余、PNG 截图占空间且超限后直接暴力删图不可回溯的问题，引入**极简可复原轨迹引擎（`src/trace/`）**。同时**100% 兼容现有 [appearance.md](./appearance.md) 的 `audit-live.tsv`（审计浮窗实时视图）与敏感信息脱敏红线**。

### 6.1 文本轨迹：上下文差分 + 毫秒增量 + 稀疏元组 + 冷压缩

| 层级 | 文件形态 | 写入与压缩机制 | 可复原性与安全保证 |
| --- | --- | --- | --- |
| **实时窗视图** | `audit-live.tsv` | 原格式原子写入最近 40 行（含 `hwnd`），`windows-takeover.cs` 零改动兼容 | 仅内存级展示摘要 |
| **热写日志** | `trace-YYYY-MM-DD.<seq>.trc`（NDJSON） | 按行追加写，崩损最多丢最后半行；超出 `512 KB` 或 `2048` 步自动切分段 | **每步可独立逐行顺序解码**，崩溃安全 |
| **冷归档段** | `trace-YYYY-MM-DD.<seq>.trc.gz` | 跨天或切分后的冷段用 Node 内置 `node:zlib`（gzip）流式压缩并校验可读后删原段 | 整体文本相对原 JSONL 可达 **30–80×** 压缩比 |

**热写编码四项无损精简规则**：
1. **上下文状态字典（Context Interning）**：重复字段 `(session, turn, mode, app, exe, title, hwnd)` 仅在变化时写一条上下文帧（`["c", cid, {...}]`），后续动作帧仅引用 `cid`（~2 字节）。
2. **时间戳差分（Delta-Time）**：段头写一次本地基线时间 `t0`（含时区偏移如 `+08:00`），每步仅写相对上一步的整数毫秒差 `dt`；解码累加即可**毫秒级无损复原**完整本地 ISO 时间。
3. **稀疏省缺省值 + 短元组（Sparse Tuple）**：`false`、`0`、`""`、`null`、`[]` 全部省略；动作编为紧凑数组 `["a", dt, cid, op, args, ok, durMs, shotRef, reason, res]`，单条 `click(412,238)` 由 **~420 字节降至 ~30–45 字节**。
4. **隐私红线前置**：`type`/`setValue` 键入文本与 `page_read`/`page_eval`/`inbox_read`/`clipboard` 内容**在进编码器前**依然经 `concealText`/`concealResult` 替换为字数标记，压缩轨迹里绝不存明文秘密。

### 6.2 视觉轨迹：内容寻址去重（CAS）+ 关键帧与脏矩形补丁

1. **内容寻址去重（`audit/shots/blobs/<sha256-16>.<ext>`）**：落盘前先算图像内容哈希；静止界面或无效操作产生相同截图时 **0 字节追加**，轨迹帧仅引用同一 `shotRef`。
2. **紧凑图像格式 + 关键帧/脏矩形可选增量**：
   - 支持配置热截图编码为轻量 WebP/JPEG（比无损 PNG 小 **5–12×**）并保留清晰度阈值。
   - 连续同窗口操作可按间隔保存完整**关键帧（Keyframe）**，中间帧仅裁剪保存像素变化区域的外接**脏矩形补丁（Dirty-Rect Crop + `[x,y,w,h]`）**；复原任意一步画面时由最近关键帧叠加补丁即可完整重建。
3. **引用计数回收**：受 `retentionDays`、`maxLogMB`、`maxScreenshotsMB` 封顶保护；清理过期轨迹段时仅删除不再被任何存活轨迹引用的视觉 blob。

### 6.3 双向无损复原与“轨迹蒸馏成 Procedure”

1. **无损还原解码器（`decodeTrace` + CLI）**：提供 `evolution-computer-use-win trace export [--date ...] [--format jsonl|md]`，流式读取 `.trc` / `.trc.gz` 并**100% 还原**回符合 `appearance.md` 契约的完整 `audit-YYYY-MM-DD.jsonl`（补齐所有默认值、完整时间戳与上下文）或可读回放报告。
2. **轨迹蒸馏省步闭环（`trace distill`）**：利用紧凑轨迹完整保留的 `ctx → op → args/uia_ref → outcome` 序列，可将一次探索成功的长链路直接蒸馏为可编辑的 `procedure` 草稿，下一次用 `procedure_run` 零思考一步回放。

---

## 7. 安全不变量与可控性设计（对齐 `AGENTS.md`）

| 维度 | 必须守住的不变量 | 具体机制 |
| --- | --- | --- |
| **主桌面零抢焦** | 主桌面不被子会话操作抢焦点/移鼠标 | 所有 `rclick`/`rtype`/`rkey`/`refocus` 只运行在子会话 `WinSta0\Default`；主桌面只保有非强制性的可开关预览窗。 |
| **显式授权** | 不静默改注册表/服务/开子会话/降安全策略 | `probe` 只读；`repair` 与首次开启 `session` 必须经用户 `confirm:true` + UAC；不自动关闭 `LimitBlankPasswordUse`。 |
| **凭据安全** | 密码绝不进命令行、管道明文、审计、日志 | 优先当前登录令牌；其次在 C# 宿主进程内部直调 CredUI/CredRead，Node 层全程不接触明文密码；脱敏前置后再进轨迹压缩。 |
| **主桌面一键停下** | 不依赖子会话内 Esc 钩子 | 主桌面预览窗「停下」按钮、DSH / CLI 信号触发 `halt()`：立即设 `halted=true`、断开子会话 helper 管道（使 `win32.ps1 -Pipe` 自动退出）、可选断开/注销子会话；`resume` 后解除。 |
| **审计可追溯** | 区分主桌面与子会话动作 | 紧凑轨迹上下文帧记录执行通道/会话标识（如 `mode: 'session'` / `sessionId`），解压还原及审计窗清晰区分。 |
| **内存与磁盘有界** | 长跑不泄漏、不撑爆内存/磁盘 | Helper LRU 清理、UIA 僵尸线程上限、共享内存按需映射、分段压缩 + 硬配额 GC。 |
| **不伪造成功** | 拿不到会话/桌面/窗口/坐标即明确报错 | 连接超时、RDP 断连、helper 失连、坐标越界均返回明确诊断与上下文，绝不回退成无提示的假成功或静默切前台。 |
| **测试隔离** | 单测不改用户真机系统设置、不动真实桌面 | 环境变量注入（`EVOCU_DATA_DIR`、`EVOCU_AUDIT_DIR`、`EVOCU_POLICIES_FILE`）+ 模拟 driver/host 接口测试协议与编解码；真机行为单独留 `docs/design/acceptance/` 证据。 |

---

## 8. 影响模块清单与四阶段迁移计划

### 8.1 核心文件改动面

| 模块 | 改动内容 |
| --- | --- |
| `src/desktop/mode.ts` | 扩展 `DesktopMode` 为 `'off' \| 'background' \| 'session' \| 'foreground'` |
| `src/desktop/sessionEnv.ts`（新） | 只读环境探测 + UAC 修复（吸收 `ChildSessionEnvironmentService.cs`） |
| `src/desktop/sessionHost.ts`（新） | 管理本地回环 RDP 宿主进程、预览开关、凭据状态、断连诊断与空闲回收 |
| `src/desktop/sessionLauncher.ts`（新） | 中等 IL 管道 + 3 级投递回退（直接 / SYSTEM 计划任务 / 临时系统服务） |
| `src/desktop/sessionTracker.ts`（新） | 孤儿会话持久化记录与启动清理（吸收 `OwnedChildSessionTracker.cs`） |
| `src/desktop/session.ts`（新） | 子会话适配器：混合 `uia` + `shot`/`screen` + `r*` + `batch` + `halt` |
| `src/trace/`（新）& `src/audit.ts` | 极简可复原轨迹编解码（`.trc` + `.trc.gz`）、CAS 视觉去重与 `decodeTrace` 还原；保持 `audit-live.tsv` 兼容 |
| `src/procedures/messages.ts` | 去重索引有界化（LRU + 分段检查），避免大文件长期占用堆内存 |
| `src/desktop/win32.ps1` & `scripts/native/` | 增加 `PruneStaleWindows` + UIA 滞留线程上限、子会话宿主脚本/DLL 与 `win32.ps1` 预编译 DLL 加速；可选共享内存帧写入 |
| `src/desktop/desktop.ts` & `inspect.ts` | `refuseRealInputOnly` / `ELEVATED` 优先引导或路由 `session`；`inspect` 增加分流建议 |
| `src/computer.ts` & `src/tools.ts` | 管理 `session` 生命周期、按应用策略借用 `session`、更新 `desktop_mode` / `desktop` / `procedure_run`（支持 `where:'session'`） |
| `src/policies.ts` & `src/cli.ts` & `src/plugin.ts` | 支持 `session` 策略、`trace export` 子命令与启动参数/配置同步 |
| `plugin/lib/{index,routes,client}.js` & `locale/` | 增加第 4 模式选项、应用策略选项、环境自检/修复/预览/停止接口与设置页 UI |

### 8.2 分阶段实施路线（另开实现分支，每阶段独立门禁）

- **Phase 0：模式骨架、孤儿追踪与极简轨迹基础设施（纯 TS + 单测，不改系统）**
  - `DesktopMode` / `PolicyMode` / CLI / `plugin` 配置与设置页支持 `session` 枚举；
  - 实现 `sessionTracker.ts`（含跨重启过滤与单测）；
  - 实现 `src/trace/` 极简可复原编解码（`encode`/`decode` 双向无损往返测试 + `.trc.gz` 分段归档 + `trace export` CLI）及视觉 CAS 去重接口；
  - 改造 `desktop.ts` / `inspect.ts` 的路由建议文案与 `messages.ts` 有界去重。
  - 门禁：`typecheck` + `build` + `node:test` 全量通过（含 `trace` 无损还原与压测单测）。

- **Phase 1：环境探测、UAC 修复与 Helper 内存防泄漏（`sessionEnv.ts` + `win32.ps1`）**
  - 实现完整环境探测与 UAC 修复；接入 `init.ts` / `computer_use` 健康检查与 DSH `/session/status`、`/session/repair`；
  - 落地 `win32.ps1` 过期 `hwnd` 字典清理（`PruneStaleWindows`）与 UIA 滞留线程数上限护栏。
  - 门禁：离线解析与句柄清理单测 + 本机只读实测（不静默改环境）。

- **Phase 2：`session` 后端核心闭环（`sessionHost.ts` + `sessionLauncher.ts` + `session.ts`）**
  - 落地本地回环 RDP 宿主（`UseCurrentToken` → CredUI/凭据管理器，防节流隐藏窗，516 断连诊断与空闲回收）；
  - 落地 3 级投递回退（TokenLinkedToken 直接启动 / `-StagedJob` SYSTEM 计划任务 / 临时系统服务）；
  - 落地 `session.ts`（子会话内 `uia` + `shot`/`screen` + `r*` + `batch` + 主桌面 `halt`/审计通道标签 + 按应用借用 `session`）。
  - 门禁：全套 mock 单元/状态机测试 + 真机端到端实测（`notepad`/WinForms/Electron 程序后台无干扰操作）并留存 `docs/design/acceptance/` 证据。

- **Phase 3：极速与体验打磨（预编译 DLL + 共享内存预览 + 关键帧差分 + 过程回放）**
  - 接入 `native-loader.ps1` 预编译 `wcu-win32-netfx.dll` / `wcu-session-netfx.dll`，压低冷启动时间；
  - 落地 `ChildSessionFrameBuffer` 按需共享内存预览通道与帧率开关（30/60/120 fps），确保无预览零分配；
  - 落地视觉关键帧/脏矩形增量补丁与 `trace distill`、`procedures`（`where: 'session'`）；完善 DSH 设置页交互与中英文 `README`。
  - 门禁：冷启动/长跑内存曲线/压缩比实测 + 全量测试 + 真机验收文档归档。
