# 桌面模式即时切换、子会话禁自启、主桌面悬浮提示 — 实施方案

- 日期：2026-12-19
- 状态：**方案稿，待评审；本轮不改代码**
- 对应任务卡：v13 的 G2 / G3 / G4 / G5 / G6 / A3
- 依据：本仓库当前工作树（HEAD 90fed9d 之后的未提交修改）+ `docs/design/session-container-architecture.md` + 现有源码实读。

## 0. 摘要与可行性结论

| 编号 | 用户诉求 | 可行性 | 一句话方案 |
| --- | --- | --- | --- |
| G2 | 模式切换从 800ms 轮询改成立即生效的本地控制接口 | 可行 | 复用 CLI 里已经常驻的本地控制桥（`session-preview-control.json`，只在 127.0.0.1、32 字节 token），在它上面加 `POST /desktop-mode`；设置页的 `/set` 路由改为 await 这次调用，CLI 的 800ms `setInterval` 轮询删掉。 |
| G3 | 子会话登录时禁用所有开机自启，避免把原机主账号顶掉 | 可行但要限定边界 | 在子会话登录**之前**对当前用户的自启条目做「快照 → 临时禁用 → 登录后恢复」，记录持久化到 `<dataDir>/session-autostart/`；PID 死掉/重启后先恢复再继续。系统级服务不作为「自启项」乱动。 |
| G4 | 切到子会话后，原机主桌面顶部仍显示「DSH 正在子会话中操作 {app}」/「DSH 正在子会话中完成 {task}」 | 可行 | `session.ts` 的 `SessionDesktopDeps.sign` 槽位已经存在但 `computer.ts:422-427` 没传；补一个主桌面 full-screen sign（`hwnd:0`，和 screen 模式同一条路），并加两个带「子会话」的模板。 |
| G5 | 检查所有模式的「DSH 正在操作」悬浮窗，修复不显示/被遮挡 | 可行，已定位一处硬伤 | `windows-takeover.ps1` 画思考/步骤浮窗的窗口全程没有 TopMost / SetWindowPos（全文 0 处）→ 必然会被普通窗口盖住；另补 background 无窗口时的空档、session 缺口、失败后收尾等。 |
| G6 | 本轮只写方案 | — | 本文件即交付物，未改任何源码。 |

改动顺序建议：G5 的顶层窗口修复（最小、独立）→ G4 → G2 → G3。每项都先补测试、再改代码。

---

## 1. G2 — 用本地控制接口替换 desktop-mode 的 800ms 文件轮询

### 1.1 现状（已实读）

- `src/cli.ts:315-331`：`setInterval(..., 800)` 每次 `readFileSync(desktopModeFilePath(options.data))`，和 `lastModeText` 对比，有变化才 `void computer.setDesktopMode(wanted)`。`modeTimer.unref()` 后一直跑。注释自己写着「这里轮询让它即时生效，不用重启」。
- 这是纯文件轮询：每次醒来都读盘 + 解析（即使内容没变），且切换至少等 0–800ms；DSH 一启动的 `--desktop background` 旧问题此前已用 `startupDesktopMode()`（`src/desktop/modeFile.ts`）修过 —— 那套「启动时保存的选择优先」必须保留。
- 设置页路径：`plugin/lib/routes.js:400-440` 的 `setRoute` 先校验模式，再 `writeMode(mode)`（:270-272，`atomicWriteJson(modeFile,{desktopMode:mode})`），:439 返回 `{ok:true,value:{desktopMode:mode,overlay}}`。设置页只调这个 plugin 路由，不直接碰 CLI。
- CLI 里已经有一条**常驻**的本地控制桥：`src/cli.ts:295-312` 在 serve 启动时 `startSessionControlServer({dataDir, fileName: SESSION_PREVIEW_CONTROL_FILE, control:{preview,stop}})`。descriptor 在 `<dataDir>/session-preview-control.json`；只监听 `127.0.0.1` 随机端口，Bearer 校验 32 字节随机 token（sha256 + timingSafeEqual），只接受 POST，JSON 上限 64 KiB，每条路径单独分派（`src/desktop/sessionControl.ts` 的 `startSessionControlServer`）。
- 现有 `desktop_mode` MCP 工具走 `computer.setDesktopMode()` 直接生效，不受此影响。

### 1.2 设计：同一条常驻控制桥，加一个 `POST /desktop-mode`

**不在新端口上重复造服务器。** `session-preview-control.json` 的 descriptor 本来就常驻（CLI 活着就有），复用它的 port/token/同源回环校验最省也最安全。`SessionControlOperations` 增加可选：

    setDesktopMode(mode: DesktopMode): Promise<{ ok: boolean; desktopMode: DesktopMode; message?: string }>
    getDesktopMode(): DesktopMode

控制桥新增两条路由（POST-only，与现有两条同一套 auth）：

| 路由 | body | 成功响应 | 说明 |
| --- | --- | --- | --- |
| `POST /desktop-mode` | `{"mode":"off"|"background"|"session"|"foreground"}` | `{"ok":true,"desktopMode":"session","applied":true}` | 在桥内 await `computer.setDesktopMode(mode)`；返回**实际** `desktopMode()`。切换中沿用现有超时预算（到 session 连接用 300s 级），带 `AbortSignal.timeout(310000)`。 |
| `GET /desktop-mode` | — | `{"ok":true,"desktopMode":"background"}` | 给设置页读「运行时真实模式」，区分「已保存」和「已生效」。 |

错误约定：模式不合法 → 400 `{ok:false,code:"bad-mode",message:"桌面模式只能是 off、background、session、foreground。"}`；没有 token/错 token → 401（不复用错误文案）；正在切另一个模式 → 409 `{ok:false,code:"busy",message:"正在切换桌面模式，请等当前切换结束。"}`；`setDesktopMode` 抛错 → 502 原文风（把现有中文 why 传回）。**不能把失败当成功返回 `applied:true`。**

### 1.3 设置页 → 接口的调用链

1. 设置页 `client.js` 的 `DesktopModeControl` 仍然只 `fetch(API + "/set")`（无需改前端）；`setRoute` 校验后不写文件再直接 200。
2. `setRoute` 解析 `resolvePreviewSessionControl({dataDir})`（复用 `sessionControlOf` 同一读法）；把 `POST http://127.0.0.1:<port>/desktop-mode` + `Authorization: Bearer <token>` 发出（从 `routes.js` 的 Node 侧调用，浏览器看不到 token）。
3. 控制桥在 CLI 进程里 `await computer.setDesktopMode(mode)` —— 这就是原来 watcher 调的那个函数（`src/computer.ts:671` 附近）。成功后 `rememberDesktopMode()` 本来会写 `desktop-mode.json`；`setRoute` 之后也 `writeMode(mode)` 把用户意图落盘（同一内容）。
4. `setRoute` 返回：`{ ok:true, value:{ desktopMode:mode, overlay:currentOverlay(), transport:"control"|"saved-only" } }`。成功 `transport:"control"`。HTTP 往返是毫秒级；真正的 `setDesktopMode`（比如连子会话 ~18s）在这个 POST 里等完再回，于是**不存在任何定时唤醒**。

`/read` 保持当前行为（有文件读文件，否则 config 默认再 background），可以另加 `runtimeMode`（`GET /desktop-mode` 转发得到）不破坏旧调用。设置页可把「已保存」与「运行中」两字提示清楚。

### 1.4 失败回退（逐条）

| 失败 | 怎么办 | 用户看到 |
| --- | --- | --- |
| 没有 CLI 在跑 / 没有 `session-preview-control.json` / 端口 refused | 只 `writeMode(mode)`，**不要** pretend。返回 200 `{ok:true,value:{...,transport:"saved-only"}}`；下次 CLI 启动时 `startupDesktopMode` 会读这个文件生效（已有能力）。 | 「已保存，将在下次启动 DSH 时生效。」 |
| descriptor 过期（pid 不在、token 错、超时） | 同无控制桥 → saved-only；并把过期 descriptor 当无效，不反复重试。 | 同上 + 「当前 DSH 进程内未生效」。 |
| 控制桥在但 `setDesktopMode` 返回 why（如没有管理员、session 起不来） | 不写「成功」；回 502 原文（现有中文 why：`等待子会话连接超时...` 等）；`desktop-mode.json` 保留用户意图；不自动重试。 | 红字原文 + 可重试按钮 |
| 切换进行中又来请求 | 409 busy，不排队、不打断正在的切换。 | 「正在切换…」 |
| `readSavedDesktopMode` 坏 JSON | 已有 `startupDesktopMode` 回退 requested；`/read` 旧行为读出来再 default。 | 没有崩溃 |

**保留** `startupDesktopMode`：启动时 `desktop-mode.json`（用户上次保存的选择）优先于插件配置的 `--desktop background`；这条今年 12-19 刚修，不能回退。

### 1.5 兼容迁移（分两步，随时可回退）

- **Step A（本次改的前置半）**：先在 `sessionControl.ts` 加路由和 `SessionControlOperations` 的可选字段；`setRoute` 先试控制桥，没有就保存；**CLI 的 800ms watcher 还留着**。此时旧进程/新进程、有无桥都能用。加测试：旧路（只有文件）还工作。
- **Step B**：确认 A 在真实 DSH 里切换成功（设置页点击 → 日志里立刻有 `桌面模式已切换为 session`，没有 800ms 延迟）后，**删掉 `src/cli.ts:315-331` 的 modeTimer 和 `lastModeText`**（以及 `readFileSync`/`desktopModeFilePath` 不再需要的 import 清理）。用一个源码静态断言测试防回潮：`src/cli.ts` 不再含 `800` 的 mode 轮询。
- 协议带 `version:1`：现有 descriptor `version` 不是 1 或少了 `port/token` 就当无效（沿用 `resolveSessionControl` 的读法），不向未知版本发请求。以后要改协议只加字段不删字段。
- 另一个顺手项：旧 watcher 的「`wanted === computer.desktopMode()` 就 return」让「写文件但没切」不会重试；删掉后只有控制桥一条路，语义更简单。日志保留 `桌面模式已切换为 X（来自设置）` 这条字串，`tests/desktopMode.test.ts` 相关断言不用改。

### 1.6 涉及文件（预计）

- `src/desktop/sessionControl.ts`：`SessionControlOperations` 加可选 `setDesktopMode/getDesktopMode`，路由分发加 `/desktop-mode`，401/405/400 保持同套。
- `src/cli.ts`：:295-312 的 control 对象加 `setDesktopMode` / `getDesktopMode` 实现；删 :315-331 watcher（Step B）。
- `src/computer.ts`：复用既有 `setDesktopMode`/`desktopMode`（建议加一个 in-flight 锁避免 409 判断靠桥，或在控制桥里串行）。不新增公共 API。
- `plugin/lib/routes.js`：`setRoute` await 控制桥，成功/failure 字段；引 `resolvePreviewSessionControl`。
- `plugin/lib/client.js`：只加「已保存，下次启动生效」的提示与切换中 state（不改样式外的行为）。
- 新 `tests/desktopModeControl.test.ts`（路由/auth/busy/fallback 纯单测）；`tests/pluginRoutes.test.ts`、`tests/desktopMode.test.ts` 同步。
- `docs/design/session-container-architecture.md` 的「设置共享 desktop-mode.json」段改为「常驻本地控制桥 + 文件兼容」；`README.md`/`README.en.md` 的 800ms 说明同步（有就改）。

### 1.7 测试与验收清单（G2）

- [ ] 单测：合法 4 模式经 `POST /desktop-mode` 调用注入的 setDesktopMode 恰一次，响应 `desktopMode` 是**实际**值。
- [ ] 单测：错 token 401、GET 405、坏 mode 400、body 过大 400、切着 409，都不调用 setDesktopMode。
- [ ] 单测：descriptor 缺失/peer refused/pid 死 → `transport:"saved-only"` 且写 `desktop-mode.json`；下次 `startupDesktopMode` 取到它。
- [ ] 单测：`setDesktopMode` 抛错 → 502 + 原文，不写成功。
- [ ] 源码断言：`src/cli.ts` 不再有 `setInterval` 的 mode 轮询（Step B）；`tests/desktopMode.test.ts` 的保存优先测试仍过。
- [ ] 真机：设置页从 background 点 session → 1 秒内日志/`desktopMode()`=session（没有 0–800ms 的盲窗，无 800ms 的读盘）；再点 off/background 同。
- [ ] 真机或录制：设置页的 `/set` 返回 200 且响应值 `transport:"control"`；关掉 CLI 后再点 → saved-only 文案。
- [ ] `npm run typecheck`、`npm run build`、全量 `npm test`、`git diff --check` 后贴实际数字。

---

## 2. G3 — 子会话登录时禁用开机自启（防止原机主账号被顶掉）

### 2.1 目标与边界

同一 Windows 用户登录的主桌面和子会话共享同一份 HKCU；QQ、微信、Steam、OneDrive 等自启**如果在子会话登录时被启动，会用同一账号再登一次，把主桌面那一份顶下线**。所以目标不是永久卸载/永久禁用（那会伤主机），而是**只在这段子会话登录窗口里**让它们起不来，子会话稳定后马上恢复原状。

**枚举范围（逐类、默认是否处理）：**

| # | 来源 | 枚举方式 | 默认处理 | 备注 |
| --- | --- | --- | --- | --- |
| 1 | 当前用户 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` & `RunOnce` | 读值（默认 + 64 位视图） | **是**（核心） | QQ/微信/Steam 绝大多数在这 |
| 2 | 当前用户 Startup 文件夹 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup` | 列 .lnk/.url | **是** | |
| 3 | `HKCU\...\Explorer\StartupApproved\Run`、`...\StartupApproved\StartupFolder` | 读 binary 首字节（02=启用，03=禁用） | 只读**状态**，不删它 | 用户本来就点过「禁用」的算已禁，不重复 |
| 4 | 全局 `HKLM\...\Run`（32/64）、`%ProgramData%\...\Startup` | 读 | **是（需管理员）**：只记录并发「需要提升」的提示，不静默改 | 经典自启；提升后临时改也可 |
| 5 | 计划任务（登录时触发 / 启动时触发） | `schtasks /Query /FO CSV /V` 或 `ITaskService`，过滤非 Microsoft 发布者、`AtLogOn`/`AtStartup` | **P1**：只「禁用」这类，**不碰** `\Microsoft\Windows\...` | 系统任务白名单 |
| 6 | 自动服务（`Win32_Service` StartMode=Auto） | 枚举 | **不动**（不视为「自启项」；改它们会坏系统） | 明确写进「不做」 |
| 7 | UWP StartupTask / Windows 应用的 Startup | `HKCU\Software\Classes\ActivatableClasses\...` 的路由表复杂 | **P2**：列清单、默认不处理，报告可见 | 不扩范围 |
| 8 | `RunOnce\Setup`、安全软件/输入法/音频等 | — | **白名单永不碰** | 防止系统损坏 |

**明确不做**：不改「服务」的启动类型、不删 Run 值、不删 Startup 文件、不改系统级安全功能。所以「所有开机自启项」在本文的意思是**所有会被当作开机自启应用启动、且可以临时、无损恢复的条目**。

### 2.2 临时隔离机制（快照 → 禁用 → 登录 → 恢复）

核心：**绝不直接删**。只改 `StartupApproved` 的启用/禁用标志（Windows 自己用的开关，可逆）或对单个条目做同值的临时备份。

1. **前置**：`computer.startSession()` 在调用 `host.connect()` **之前**调 `beginAutostartIsolation()`。必须在把 RDP 连进子会话之前就把开关改成「禁用」，登录时应用才不会起。
2. **快照**：把要处理的条目写成 JSON（原子写）到 `<dataDir>/session-autostart/<id>.json`：`{ version:1, createdAt, pid, sessionId, state:"prepared", items:[{kind:"hkcu-run"|"startup-folder"|"task", id, path, displayName, originalEnabled, changed:false }] }`。每个条目只存「原来是否存在 + 原值」，不存密码。文件权限：同 description 的窗口 `0600` 等价。
3. **禁用**：通过 `src/desktop/sessionAutostart.ts` 生成 powershell 的一次性脚本（同 `sessionTracker` 的做法）执行；每成功一项就在记录里 `changed:true` **立刻原子回写**（崩溃时知道谁被改过）。失败的条目不 fatal，继续其它。日志写「已临时禁用 N 项开机自启（跳过 M 项系统项）」。
4. **登录窗口**：正常进入现有 Connect 流程（`Wait-ChildSessionConnected` 已经会等到 `explorer` 就绪，即子会话桌面出现）。连接成功即认为「登录已完成」（Explorer 已经起了，Startup 时机已过）。
5. **恢复**：`finally`（连接成功、连接超时、连接抛错、UAC 取消、`stopSession` 任何 reason）都调 `endAutostartIsolation()`：把 `changed:true` 的条目逐条写回原值 → `state:"restored"` → 删除该 id 的 json → 日志「已恢复 N 项开机自启」。**恢复必须不看当前模式**，不管切走/退出都做。
6. **幂等**：恢复按 `originalEnabled` 写回，不看当前值；同一 id 的文件再扫描只重试恢复直到成功。

### 2.3 崩溃恢复（最关键的一条）

- 记录写在 `<dataDir>/session-autostart/*.json`，里面带 `pid`（CLI 进程）。**每次 CLI 启动**（`src/cli.ts` 的主流程）和每次 `startSession` 前，扫目录：对每个未 `restored` 的记录：
  - `pid` 不在（`process.kill(pid,0)` ESRCH）**或** `createdAt` 早于本机这次开机 → 当「上次没来得及恢复」→ **先恢复**（写回原值），成功后删记录，并在日志和 `audit` 记一条 `autostart-restored-on-startup`。
  - pid 还在 → 这是活跃会话，跳过（另一个进程正在用）。
  - 若 `originalEnabled` 不可用（文件坏了）：不猜，记 `warning`，保留文件等人工。
- 不能因为「今天没开 session」就不扫：启动扫描是无条件第一步。
- 关 DSH 崩溃/断电后下次启动自动恢复，是这条的验收点（单测用假 pid 和假文件）。
- 如果恢复时注册表写失败（权限），重试 3 次后记 fault「有 N 项开机自启项未能恢复：<paths>」在 `computer_use` 健康（faults）里显眼提示，绝不 swallow。

### 2.4 实现与类型（预计）

- 新 `src/desktop/sessionAutostart.ts`：纯函数 `enumerateAutostartEntries(deps)`、`planIsolation(snapshot)`、`applyIsolation(...)`、`restoreIsolation(...)`、`recoverStaleAutostartIsolations(...)`；全部依赖注入（`runScript`/`now`/`exists`），默认才真读注册表/跑 PowerShell。
- 新 `scripts/child-session-autostart.ps1`（纯 ASCII，AST 0 错）：`-Action enumerate|disable|restore`，只处理上表 1–4，输出 JSON；不做服务与 OS 任务。
- `src/computer.ts`：`startSession()` 调 `beginAutostartIsolation` + finally restore；`stopSession()` 兜底;启动时 `recoverStale...`。`src/cli.ts` 启动调恢复扫；`src/desktop/sessionHost.ts` 无需改（登录要等 explorer 的现有判断已够）。
- `tests/sessionAutostart.test.ts` 新 + `tests/sessionWiringIntegration.test.ts` 加顺序断言（`host.connect` 前已经 apply、连接抛错 finally restore）。
- docs：`docs/design/session-container-architecture.md` §5 加「子会话登录前临时禁用自启」；`README` 加「这是临时、可恢复的；不碰服务」。

### 2.5 测试/验收（G3）

- [ ] 枚举：用模拟注册表快照含 1/2/3/4/5/6/7 各类，断言**只**选 1–4 的候选 + 排除系统与白名单、排除用户原已禁用的。
- [ ] 顺序：`beginAutostartIsolation` 在 `host.connect` 之前（记录时间顺序），成功/抛错/超时三条路径都在 finally 恢复。
- [ ] 崩溃恢复：写一条 stale 文件（pid 不存在）→ 下一次 `recoverStale...` 写回原值、删文件、log；pid 活着不碰。
- [ ] 恢复幂等：连调两次 restore 不差。
- [ ] 安全：断言脚本绝无 `Remove-Item` Run 值 / `Set-Service -StartupType` 之类；没有 `Win32_Service` 的写操作；白名单测试。
- [ ] 真机（需用户同意）：`startSession` 前读 `HKCU...Run` 快照 N 项；登录后 `Get-Process` 无 QQ/微信；stopSession 后快照完全恢复（值逐条相等）。不能做就如实写「未验证」。
- [ ] typecheck/build/全量 npm test/git diff --check 实际数字。

---

## 3. G4 — 子会话操作时，原机主桌面顶部仍有提示

### 3.1 已确认的缺口

- `src/desktop/session.ts:34-38` 的 `SessionDesktopDeps` **已经有** `sign?: (show:boolean)=>Promise<void>`；但 `src/computer.ts:422-427` 的 `createSessionDesktop({...})` 只传了 `helper, sessionId, audit, onFrame`，**没传 sign** → session 模式下主桌面没有任何横幅。
- 其它两种：`desktop.ts:483-489` 的 sign 依赖 module 级 `window`（当前绑定窗口）→ 无窗口就没有 banner；`screen.ts:151-158` 用 `hands(sign, hwnd:0, bannerText(front))` 可以做全屏 sign（已有可复用路径）。
- 默认文案：`src/desktop/appearance.ts:66` `banner.text = "DSH正在操作{app}"`，`bannerText(app)` 把 `{app}` 换成窗口 app。**没有「子会话」两个字**。

### 3.2 设计

**1）文案模板（不破坏旧的自定义）**：`appearance.banner` 新增两个可选字段（缺失用默认）：

    sessionText: "DSH 正在子会话中操作 {app}"
    sessionTaskText: "DSH 正在子会话中完成 {task}"

`bannerText(app, {mode:"session", task?})`: 当 `mode === "session"` 选 `sessionText`，无 app 时用 `sessionTaskText`。旧 `{app}` 行为不改（已有测试）。`plugin/lib/settings.js` 的 DEFAULT_APPEARANCE 和设置页的 appearance 表单也加这两项（可改）。

**2）用一条主桌面全屏 sign**：新增 `src/desktop/sessionBanner.ts`（或把 screen 的 sign 闭包抽成 `createMainDesktopSign()`）：调用现有 `src/desktop/win32.ps1` 的 `sign` 命令，`{ show:true, hwnd:0, text, hint: appearance.banner.hint, stop: appearance.banner.stop, stopped: ..., style: appearance.banner }`。`hwnd:0` 是 `screen.ts:151-158` 已经证明可用的全屏 banner 路径；**不抢焦点**（既有 `Layer.ShowWithoutActivation`）。

**3）显示时机（在 `session.ts` 的 ops 里）**：
- `startSession` 成功并进入 ready 后（子会话 explorer 已就绪）→ `sign(true, app?)`：先显示「DSH 正在子会话中操作 {app}」；app 从每次 session 动作的 `window.app` / `about` 读（`session.ts` 的 `about` 存在）。
- 每次 session 动作开始 → 更新 `{app}`：text 换成当前窗口 app（同「操作 {application}」）。若本轮只知道任务（例如 `procedure_run`/`computer_use` 的 task 文案），用 `{task}` 模板。task 取自 `activity.json` 的 task 字段（`plugin/lib/activity.mjs` 写 activity 时已有 session/turn/summary 的上下文；加一个只读 `taskLabel` 就行，没就省略）。
- 动作完成或 stop → `sign(false)`（`finally` 里也做，防抛错留横幅）。
- session 整个存续期间，**不因每个动作的 sign(true/false) 闪掉**：让 banner 的显隐只按 `sessionUse !== undefined` / `stopSession` 触发，不按 turn 结束就消失。这是 G4「整段都显示」的核心。

**4）它和 G5 的层级**：主桌面 banner 要 topmost（见 G5），因为用户的原机窗口同样会盖它。和 capsule/thought overlay 不得互相盖：同一个 `Layer` 家族，按 z-order 放 thought 下方即可。

### 3.3 涉及文件（预计）

- `src/desktop/session.ts`（用已存在的 `sign` 依赖；增加可读的当前 app 传递）
- `src/computer.ts:422-427` 把 `sign` 传入 `createSessionDesktop`；起/停时建/关 `sessionBanner`
- `src/desktop/sessionBanner.ts` 新文件（或从 screen.ts 抽公共 `createMainDesktopSign`）
- `src/desktop/appearance.ts`（sessionText/sessionTaskText 与 `bannerText` 参数）；`plugin/lib/settings.js`（DEFAULT_APPEARANCE 同步）、`plugin/lib/client.js`（表单可选）
- `plugin/lib/activity.mjs`（可选 taskLabel）；`src/desktop/overlay.ts` 不改
- `tests/sessionBanner.test.ts` 新、`tests/sessionAdapter.test.ts`、`tests/sessionWiringIntegration.test.ts`、`tests/appearance.test.ts`

### 3.4 测试/验收（G4）

- [ ] 单测（fake session deps）：start 成功→ recorded sign(true) 文本含「子会话」且 `{app}` 被替换；动作开始 app 改变→ 文本更新；stop→ sign(false) 恰一次。
- [ ] 单测：连接失败/startSession 抛错 → finally 一定 sign(false)；不留下 stale banner。
- [ ] 单测：`bannerText(app,{mode:"session"})` 默认返回「DSH 正在子会话中操作 记事本」；无 app 的 task 分支；旧 `bannerText(app)` 原结果不变。
- [ ] 单测：不设 sessionText 的旧 appearance（缺字段）→ 回退默认模板。
- [ ] 真机（需用户同意）：在 session 模式对记事本做一步动作，用主桌面截屏（非子会话 shot）看到顶部「DSH 正在子会话中操作 记事本」；停 session 后消失。未做到如实写。
- [ ] typecheck/build/全量 npm test/git diff --check 实际数字。

---

## 4. G5 — 全模式「DSH 正在操作」悬浮窗检查矩阵

### 4.1 已知道路（代码读结论）

- 胶囊 sign：`src/desktop/win32.ps1:1702-1709` 画 `Layer { TopMost=true, ShowInTaskbar=false, Cursor=Hand }`；`SetWindowDisplayAffinity(0x11)`；150ms 的 Follow 定时；`glow.TopMost = (target == IntPtr.Zero)`（1741）；pointer 在 `:1508/1490-1492` 只在全屏时 topmost。**所以 capsule 自己有 topmost**。
- 思考/步骤浮窗：`src/desktop/overlay.ts` 每 1s（上 32 行 `POLL_MS=1000`、:368 `setInterval(tick, POLL_MS)`）读 activity.json → CLI `startThoughtOverlay` → `scripts/windows-takeover.ps1` 画、**该文件全文 0 个 TopMost / SetWindowPos / SetWindowLong / WS_EX_TOPMOST / BringToFront** → 无置顶管理，必被普通窗口/新开的其它 topmost 遮。**这是已确认的硬伤。**
- `desktop.ts:483-489`: `sign(show)` 只有 module 级 `window` 存在才发 `{show:true,hwnd,text...}`；没有 window 时 `{show:false}`。无窗口阶段（`uia list`、`open` 早期）没有 banner。
- `screen.ts:151-158`: screen 模式 `hands("sign", hwnd:0, bannerText(front))`，全屏 banner 有 entry。
- `session.ts`: `sign` 槽有但 computer 没接（G4）。
- `activity.mjs` 的 indicator 是 `!!(owner && owner.desktop)`；`page_*` 纯网页（DESKTOP_TOOL 也含 page）是否显示由这个 flag，属另一条；不要为 G5 改它。

### 4.2 模式 × 场景 显示矩阵（当前 → 目标）

| 模式 / 场景 | 现有代码入口 | 当前结果 | 判断 | 修复后目标 |
| --- | --- | --- | --- | --- |
| off | 无动作 | 无横幅 | 正确 | 不显示 |
| background：有绑定窗口的普通点击/type | `desktop.ts:483-489` → sign hwnd | capsule TopMost，正常显示 | 正常 | 保持 |
| background：`uia list`/`open` 等尚无 window | `window` null → sign 不发 | **不显示**（无窗口阶段） | 空档 | 显示「DSH 正在操作」（无 app，居中）的全局胶囊，不依赖窗口；或至少不空白 |
| background：目标窗口最小化/被最小化到托盘 | 同上 hwnd 不可见 | 看不到 | 缺口 | 落回 `hwnd:0` 全屏顶部提示 |
| foreground / screen 全屏 | `screen.ts:151-158` sign hwnd 0 | 入口有，真机未逐项验 | 待确认 | 必须 topmost 并选对显示器（见 4.3） |
| session | **`computer.ts:422-427` 未传 sign** | **完全不显示** | 已确认缺口 | G4 的「DSH 正在子会话中操作 …」主桌面横幅 |
| 所有模式：思考/步骤浮窗 | `windows-takeover.ps1` 无 topmost | **被普通窗口遮挡** | 已确认硬伤 | 加 TopMost + 定时重 assert |
| 所有模式：任务出错/超时后 | hide 依赖 finally 是否必经 | 可能残留一个旧横幅 | 待确认 | 统一 finally + 30s 无活动 watchdog 自动收 |
| 用户关 overlayEnabled | `overlay.ts:291-294` | 全部不显示 | 按设置，正确 | 保持 |
| 多显示器 | screen/sign 无显式选择 | 可能出现在错误屏 | 待确认 | 以 DSH 窗口所在/主屏为准，并可选 |
| 独占全屏游戏（D3D fullscreen） | Windows 限制 | 本机 TopMost 也盖不上 | 已知限制 | 文档写明；建议 borderless；不伪造 |
| page_*（专用浏览器） | activity.indicator=false | 不显示 | 设计（未动用户桌面） | 保持 |

### 4.3 根因与修复点

**R1（硬伤，已证）：`scripts/windows-takeover.ps1` 的 progress 窗无始终置顶。**
- 修复：窗体创建后设置 `TopMost = $true`（WinForms 的 `Form.TopMost` 在 Show 后生效），再 `SetWindowPos(hwnd, HWND_TOPMOST=-1, 0,0,0,0, SWP_NOMOVE|NOSIZE|NOACTIVATE)`；用 500ms 的 timer 检查「是否仍被别的 topmost 压在下面」，只 `SetWindowPos` 不 `Activate`（不抢焦点）；窗口创建时 `ShowWindow`（原 `ShowWithoutActivation` 保留）和 `SetWindowDisplayAffinity(0x11)` 也和 sign 同规则。禁用 `overlayEnabled` 时销毁。
- `windows-takeover.ps1` 纯 ASCII 不动（加中文=违规）；注释用英文。

**R2（已证）：session sign 未接线** → 按 G4。
**R3（已证）：background 无 window 时不发 sign** → `desktop.ts sign(show)` 增加 `show && !window` 分支：`driver.call("sign",{show:true, hwnd:0, text:bannerText(undefined), ...})`；有 window 维持原行为。
**R4（待确认）：hide 的 finally** → `turns.ts` 的每条动作 finally 都 `sign(false)`；在 `overlay.ts` 只保留 30s 无 activity 自动 disable；`stopSession` 也强制 `sign(false)`。
**R5（待确认）：多显示器** → 传 screen 的 active monitor bounds；`SetWindowPos NOTOPMOST` 前记录显示。
**R6（待确认）：topmost 被别的 topmost 压** → 统一封装 `EnsureTopMost(hwnd)` 在 show 后 150–500ms reassert，并在检测 `GetWindowLong(hwnd,GWL_EXSTYLE) & WS_EX_TOPMOST==0` 时调；不能死循环抢用户焦点。

### 4.4 涉及文件（预计）与测试

- `scripts/windows-takeover.ps1`（TopMost/SetWindowPos 重 assert；AST 0、非 ASCII 0）
- `src/desktop/win32.ps1`（sign 的 show 后 re-assert；无 window 的 fallback 在 desktop.ts，不在 ps1）
- `src/desktop/overlay.ts`（20/30s 无活动自动 disable；不改 1s POLL 除非另议）
- `src/desktop/desktop.ts`、`src/desktop/screen.ts`、`src/desktop/session.ts`、`src/desktop/sessionBanner.ts`（共同走 `createMainDesktopSign`）
- 新 `tests/windowOverlayTopmost.test.ts`（读 ps1 抽窗源码断言有 TopMost/SetWindowPos 且没有 Activate）；`tests/desktopWindow.test.ts`、`tests/screenMode.test.ts` 同步。
- 验收：矩阵每行至少一条自动化（fake）；真机只做用户同意的那几个并截图；未验证项明确写。

---

## 5. 实施顺序、风险与需要确认的取舍

| 阶段 | 内容 | 依赖 | 预计文件 |
| --- | --- | --- | --- |
| P0（立即、独立） | G5 R1 topmost 修复 + 回归 + G4 的 sign 接线（同一段） | 无 | win32.ps1 / windows-takeover.ps1 / overlay.ts / session.ts / computer.ts |
| P1 | G2 控制桥（step A 加路由保留旧轮询 → step B 删轮询） | G2 可直接做 | sessionControl.ts / cli.ts / routes.js / client.js |
| P2 | G3 autostart（先纯函数 + fake 测试，真机需确认） | 用户同意改注册表 | sessionAutostart.ts / ps1 / computer.ts |
| P3 | 全量门禁 + docs + 真机证据 | 上三者 | 所有 + `docs/design/acceptance/...` |

**风险与取舍（需要用户拍板的只有两项）**：
1. G3 的「所有开机自启项」是否包含**系统级**（HKLM Run、ProgramData Startup、计划任务）？本方案默认「用户级必做；HKLM 要管理员提升，只提示不静默改；服务一律不动」。若用户要求「全部连系统级也禁用」，会扩大权限与破坏面（需 UAC、需要回滚与更多测试），建议先按默认。
2. G4 文案默认是「DSH 正在子会话中操作 {app}」；若「{task}」需要精确任务名，要从 `activity.json` 的 `taskLabel` 取（可能要改 plugin 侧 activity writer）。不要求精确 task 就先只做 {app}。
3. 真机验证（G2 无缝切换、G3 注册表修改、G4 主桌面截图）需用户在场同意，自动测试全部用 fake/inject 的临时数据；不投真实桌面输入、不改系统设置、不 commit/push。

**What this round does not change**：不写代码、不改 `.gitignore`、不跑 build/test、不提交。

---

## 6. 总验收（A3 逐项对照）

- G2 协议/文件：见 §1.2–1.3（HTTP 路由、descriptor、token、file `desktop-mode.json`、`transport`）；失败回退 §1.4；兼容迁移 §1.5；文件 §1.6；测试 §1.7。
- G3 枚举范围 §2.1 表（8 类逐项、默认）；临时隔离 §2.2；崩溃恢复 §2.3；文件/测 §2.4–2.5。
- G4：§3（缺口、模板、sign 通路、文件、验收）。
- G5：§4.2 全模式显示矩阵、§4.3 遮挡原因与修复。
