# 多智能体分工执行计划（DeepSeek v4.1 Flash 团队版）

> 对应架构设计：[session-container-architecture.md](./session-container-architecture.md)
> 适用团队模型：**全部执行 Worker 为 `deepseek v4.1 flash`**（由 1 名主控/集成协调者调度波次与合流）
> 目标：并行推进多通道执行引擎、`session` 容器后台保底、全程内存防泄漏与极简可复原轨迹压缩，**保证零文件冲突、零红线越界、每波次独立可验收**。

---

## 0. 针对 `deepseek v4.1 flash` 团队的调度规则（必读）

Flash 模型推理快、吞吐高，但容易在跨文件隐式约定、并行改同一文件或宽泛需求上出现漂移。本计划采用以下 6 条硬约束：

1. **严格文件互斥（Disjoint Write Sets）**：同一 Wave 内并行运行的 Worker **不允许写入任何重叠文件**；所有跨越多个模块的公共接线（如 `src/computer.ts`、`src/tools.ts`、`src/audit.ts`、`plugin/lib/routes.js`）全部留给本波次的 **Integrator** 在 Worker 验收后串行合流。
2. **先冻契约再开工**：每个 Worker 任务卡都预先锁死导出的 TypeScript 类型/函数名/报错语义，Worker 只按契约实现与写单测，不自行改名或发明参数。
3. **禁止并行运行 `npm run build`**：`AGENTS.md` 规定 `npm run build` 会先 `rmSync('lib')` 再编译。**Worker 一律只跑 `npm run typecheck` 和自己的单文件 `node --test`**；只有波次结束时的 **Integrator** 串行执行 `npm run build` 与全量 `npm test`。
4. **单测三件套与精确断言**：每个 Worker 必须交付「正向 + 边界 + 拒绝路径」三类用例，只用 `node:test` + `node:assert/strict`；错误文案用 `assert.equal` 精确校验，不放宽成 `includes`。
5. **PowerShell 与环境红线**：
   - 改逻辑只改 `src/` / `scripts/` / `plugin/`，**严禁手改 `lib/`**；
   - 所有 `.ps1` 文件必须**纯 ASCII**（中文错误文案放 TypeScript 层或 C# `\uXXXX`）；
   - 不改动用户真实 `~/.evolution-computer-use`、不投递真实桌面输入、不触发真实 UAC；一律用临时目录、`EVOCU_*` 环境变量和 mock 桩测试。
6. **不伪造成功**：拿不到窗口、子会话、坐标、句柄或解码校验失败时必须明确报错/抛异常，禁止返回假成功。

---

## 1. 团队角色编制（每波次 1 协调者 + 3~4 名并行 Flash Worker）

| 角色代号 | 职责边界 | 允许执行的验证命令 |
| --- | --- | --- |
| **Coordinator / Integrator** | 派发任务卡、审阅 diff、修改共享接线文件、跑全量门禁与真机验收 | `typecheck`、`build`、全量 `npm test`、`git diff --check` |
| **Flash-W*（模块 Worker）** | 仅修改自己任务卡列出的 **Owned Files**，其余文件只读参考 | `npm run typecheck`、单文件 `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<自己的>.test.ts`、PS 语法/ASCII 检查 |

---

## 2. 分波次详细分工清单

### Wave 0（Phase 0）：四模式骨架 + 孤儿回收 + 极简可复原轨迹 + 堆内存边界

> **本波次特点**：100% 纯 TypeScript / JS + 离线单测，**完全不碰 Windows 注册表、服务或真实子会话**；4 名 Flash Worker 可完全并行开发。

| 工单 | Worker | 独占写入文件（Owned Files） | 冻结接口与核心交付 | 验收测试（三件套） |
| --- | --- | --- | --- | --- |
| **W0-A** | Flash-1 | `src/desktop/sessionTracker.ts`<br>`tests/sessionTracker.test.ts` | 实现 `createSessionTracker(filePath, deps?)`（对齐 `OwnedChildSessionTracker.cs`）：`recordSession(id)`、`clearSession(id)`、`cleanupOrphanedSessions(enumerateOther, logoff, activeId?)`；基于 `Date.now() - os.uptime() * 1000` 计算开机基准时间（±5 分钟容差），自动丢弃跨重启旧记录。 | `tests/sessionTracker.test.ts`：正向清理孤儿会话；保留 `activeId`/非本人或控制台会话；跨重启旧 ID 不误杀 + 坏 JSON 容错。 |
| **W0-B** | Flash-2 | `src/trace/codec.ts`<br>`src/trace/cas.ts`<br>`src/trace/archive.ts`<br>`src/trace/index.ts`<br>`tests/traceCodec.test.ts` | 实现极简可复原轨迹引擎：<br>1. `codec.ts`：`createTraceEncoder` / `decodeTrace`（上下文帧 `["c", cid, {...}]` + 毫秒差分 `dt` + 省略默认值的稀疏动作帧 `["a", ...]` + 隐私脱敏前置钩子，**100% 双向无损复原**回完整 `AuditRecord`）；<br>2. `cas.ts`：`storeVisualBlob` / `gcVisualBlobs`（`shots/blobs/<sha256-16>.<ext>`，重复帧 0 字节追加，引用计数回收）；<br>3. `archive.ts`：单段超过 512KB / 2048 步或跨天用 `node:zlib` 压缩为 `.trc.gz`，先校验解压完整再删原段。 | `tests/traceCodec.test.ts`：100 条多样动作双向编码→解码逐字段 `assert.deepEqual`；重复截图 CAS 0 增量 + 引用计数保留/删除；`.trc.gz` 压缩率与损坏行容错（历史行可复原）。 |
| **W0-C** | Flash-3 | `src/procedures/messages.ts`<br>`tests/messagesSink.test.ts` | 将 `createJsonlSink` 全量常驻内存 `Set<string>` 改造为**有界 LRU 缓存 + 分段磁盘索引检查**（限制内存条目上限如 `MAX_IN_MEMORY_IDS = 10_000`），保持原有 AES-GCM 加密、兼容旧明文行与 16MB `.1` 轮转语义不变。 | `tests/messagesSink.test.ts`：保留原有加密/解密/明文兼容测试；新增超 LRU 上限后跨重启/跨多批次依然不重复写同一 `id`，内存结构有界。 |
| **W0-D** | Flash-4 | `src/desktop/mode.ts`<br>`src/policies.ts`<br>`plugin/lib/settings.js`<br>`plugin/lib/routes.js`<br>`plugin/lib/index.js`<br>`plugin/locale/zh.json`<br>`plugin/locale/en.json`<br>`tests/desktopMode.test.ts`<br>`tests/policiesPerception.test.ts`<br>`tests/pluginRoutes.test.ts`<br>`tests/pluginPoliciesPerception.test.ts` | 扩展模式枚举：<br>- `DesktopMode`: `'off' \| 'background' \| 'session' \| 'foreground'`；<br>- `PolicyMode`: `'background' \| 'session' \| 'foreground'`（`app-policies.json` 旧文件向后兼容）；<br>- 插件 `MODES`、`Config` Schema、`validatePoliciesPayload` 接受 `'session'`，保持 `sameOrigin` 跨站保护不变。 | 更新并扩充 4 个测试文件：`'session'` 合法解析；未知模式拒绝 exact 错误文案；旧策略文件兼容。 |

**W0-Integrator（合流收口，串行）**：
- 修改：`src/audit.ts`（接入 `src/trace/` 落盘，**`audit-live.tsv` 写入逻辑零破坏兼容**，消除 `pruneEntries` 整文件大读）、`src/cli.ts`（`--desktop session` + `trace export` 子命令）、`src/plugin.ts`、`src/desktop/desktop.ts`（`refuseRealInputOnly` / `ELEVATED` 提示优先推荐 `session`）、`src/desktop/inspect.ts`（`inspect_window` 增加 `session` 路由建议）、`src/computer.ts`（Phase 0 阶段切 `session` 诚实返回“子会话后端尚未连接，待 Phase 2 启用”）、`src/tools.ts`（`desktop_mode` 文案说明 4 种模式）、`plugin/lib/client.js`（UI 增加 `session` 选项）。
- 同步更新受影响断言：`tests/audit.test.ts`、`tests/desktop.test.ts`、`tests/desktopInspect.test.ts`、`tests/computer*.test.ts`。
- 门禁：`npm run typecheck` → `npm run build` → `npm test` → `git diff --check`。

---

### Wave 1（Phase 1）：环境探测、UAC 一键修复与 Helper 长跑防泄漏

> **本波次特点**：3 名 Flash Worker 并行；涉及 `.ps1` 的任务必须附带 PowerShell AST 与纯 ASCII 验证，且严禁在单测中改动宿主系统配置。

| 工单 | Worker | 独占写入文件（Owned Files） | 冻结接口与核心交付 | 验收测试（三件套） |
| --- | --- | --- | --- | --- |
| **W1-A** | Flash-1 | `scripts/child-session-env.ps1`<br>`tests/sessionEnvScript.test.ts` | 纯 ASCII `.ps1`，支持 `-Action probe`（只读 JSON 输出）与 `-Action repair`（需管理员，否则退出 1）：<br>- `probe` 检查 64位/Win11 显示修正/`wtsapi32` 4 个导出/`AllowRemoteConnections`（Home 提示不阻断）/`TermService`+`Schedule` 状态/`ServiceDll` 是否指向 `termsrv.dll`（识别 RDP Wrapper）/`bEnumerateHWBeforeSW`/`AVCHardwareEncodePreferred`/`ImageQuality`/`DWMFRAMEINTERVAL`/`fDenyTSConnections`/端口监听/`localhost` DNS 回环/`DevicePasswordLessBuildVersion`/`LimitBlankPasswordUse`/`mstscax.dll` CLSID。<br>- `repair`：启用 `WTSEnableChildSessions(true)`、启动 `TermService`/`Schedule`、写 `fDenyTSConnections=0`、放行**仅本地回环/子网** 3389 规则、设置 GPU/编码优化；**严禁静默修改 `LimitBlankPasswordUse`**。 | `tests/sessionEnvScript.test.ts`：AST 解析 0 错 + `nonAscii=0` + 安全护栏扫描（`probe` 分支不含写注册表/调用 `WTSEnableChildSessions`；不包含裸修改 `LimitBlankPasswordUse`）+ 本机只读 `-Action probe` 返回结构校验。 |
| **W1-B** | Flash-2 | `src/desktop/sessionEnv.ts`<br>`tests/sessionEnv.test.ts` | 实现 `probeSessionEnv(deps?)`、`diagnoseSessionEnv(raw)`、`repairSessionEnv(deps?)`（通过依赖注入跑脚本 / UAC）：<br>- 准确识别需重启、Home 版风险、第三方 `ServiceDll`、微软无密码账户指引、空密码策略阻塞；<br>- 修复路径必须显式传入 `confirm: true`，否则直接拒绝；UAC 取消返回明确中文提示。 | `tests/sessionEnv.test.ts`（全 mock 注入，不碰真实系统）：正常就绪报告；Home/RDP Wrapper/无密码/重启待办诊断；缺 `confirm` 与 UAC 取消拒绝。 |
| **W1-C** | Flash-3 | `src/desktop/win32.ps1`<br>`tests/win32LeakGuard.test.ts` | 在 `Desk` 类中增补内存与句柄防泄漏护栏（纯 ASCII，不改既有方法签名）：<br>1. `PruneStaleWindows()`：清理 `!IsWindow(hwnd)` 失效句柄对应的 `uiaIdentities`、`uiaTimeouts`、`uiaCooldownUntil`、`parkedRects`，并做 128 窗口 LRU 上限淘汰；<br>2. `Desk.Uia` 新增全局滞留僵尸 STA 线程计数与上限（`MaxHungUiaThreads = 4`），超限拒绝新建 UIA 线程并返回明确提示改用 `shot`。 | `tests/win32LeakGuard.test.ts`：用 `Get-MatchingBrace` 抽源码或只读编译验证 `PruneStaleWindows` 淘汰已关闭/超限句柄、滞留线程超限熔断报错、且保留 `win32.ps1` 纯 ASCII 与原有 `desktopUiaInput.test.ts` 全绿。 |

**W1-Integrator（串行）**：
- 接入 `src/init.ts`（`init` 报告增加只读 `sessionEnv` 检查项，不主动改系统）、`src/computer.ts`（`computer_use` 健康报告汇总子会话就绪度）、`plugin/lib/routes.js`（新增受 `sameOrigin` 保护的 `GET /session/status` 与 `POST /session/repair`）。
- 门禁：`npm run typecheck` → `npm run build` → `npm test` → `git diff --check`。

---

### Wave 2（Phase 2）：`session` 容器核心闭环（RDP 宿主 + 3 级投递 + 混合适配器）

> **本波次特点**：3 名 Flash Worker 分别负责「宿主」「投递器」「适配器」，接口在派发前完全冻结，无文件交叠；合流后需在真实交互桌面跑端到端验证并存证。

| 工单 | Worker | 独占写入文件（Owned Files） | 冻结接口与核心交付 | 验收测试（三件套） |
| --- | --- | --- | --- | --- |
| **W2-A** | Flash-1 | `scripts/child-session-host.ps1`<br>`src/desktop/sessionHost.ts`<br>`tests/sessionHost.test.ts` | 实现常驻本地回环 RDP 宿主：<br>- `.ps1`（纯 ASCII）：WinForms STA + `AxHost`（`MsTscAx.MsTscAx.10..9` 回退 `8B918B82-...`）+ `ConnectToChildSession=true`；离屏透明防 DWM 节流；stdin/stdout JSON 指令（`connect`、`preview`、`status`、`disconnect`）；<br>- 四级凭据（`UseCurrentToken` → 凭据管理器/DPAPI → `CredUI` 含 `NetUserGetInfo(24)`/`GetUserNameExW` 锁定用户名；密码绝不进 Node 日志/stdin）；<br>- TS 层 `createSessionHost(deps?)`：管理宿主子进程、超时、516 断连自动抓 `DescribeRdpServiceState` 诊断、`GetTermServiceProcessId` 重启识别、空闲休眠释放与崩溃清理。 | `tests/sessionHost.test.ts`：PS AST/ASCII 校验 + `createSessionHost` 全 mock 测试（连接就绪、复用已连会话、516 断连诊断、取消凭据失败、preview/disconnect 生命周期）。 |
| **W2-B** | Flash-2 | `scripts/child-session-launch.ps1`<br>`src/desktop/sessionLauncher.ts`<br>`tests/sessionLauncher.test.ts` | 实现高可靠跨会话投递器（吸收 `ChildSessionProcessLauncher.cs` + spike 经验）：<br>- Node（medium IL）建命名管道 `\\.\pipe\evolution-cu-session-<rand>` + 24 字节 `hello` key 校验；<br>- `.ps1`（纯 ASCII）实现 3 级回退：直接 `CreateProcessAsUserW`（`IsUserAccountSid` + `TokenLinkedToken` 提权关联令牌）→ `-StagedJob` 无空格 JSON 一次性 SYSTEM 计划任务 → `OpenSCManagerW`/`CreateServiceW` 临时 LocalSystem 服务；<br>- 实现 `shouldKeepDirectLaunch` 护栏，避免低权 helper 提前占掉单连接管道；绝不使用 `CreateProcessWithTokenW`。 | `tests/sessionLauncher.test.ts`：PS AST/ASCII + 护栏扫描（禁止 `CreateProcessWithTokenW`）；mock 管道握手（正确 key 放行、错误 key 拒绝销毁、UAC 取消失败、Task 失败自动走 Service 回退、超时清理临时文件）。 |
| **W2-C** | Flash-3 | `src/desktop/session.ts`<br>`tests/sessionAdapter.test.ts` | 实现 `createSessionDesktop(deps)`（复用 `turns.ts`、`watching.ts`、`recording.ts`、`batch.ts`、`inspect.ts`）：<br>- 全部窗口列举、启动、UIA、截屏、`r*` 真实输入均经子会话 helper 管道执行；<br>- 同时开放 `uia`（零图首选）+ 窗口 `shot` + 全屏 `screen` + `rclick`/`rdrag`/`rmove`/`rtype`/`rkey`/`rscroll` + `batch`；<br>- 支持主桌面 `halt()`（立刻切断操作并停 helper）、审计标记 `mode:'session'` + `sessionId`；<br>- 浏览器 URL 优先建议 `page_*` 或独立临时 profile，防止跨会话 profile 锁死。 | `tests/sessionAdapter.test.ts`（假 driver）：`uia` 零图成功路径、窗口/全屏 `shot` + `rclick`/`rtype`、`batch` 25 步一图、`halt()` 拦截与释放、审计记录含会话通道字段、窗口消失不伪造成功。 |

**W2-Integrator & Real-Machine Acceptance（串行）**：
- 修改：`src/computer.ts`（接入 `sessionHost` + `sessionLauncher` + `session` + `sessionTracker`，实现按应用策略借用 `session` 与空闲/退出清理）、`src/tools.ts`（`desktop_mode(mode="session", confirm=true)`、路由/错误提示）、`src/cli.ts`、`plugin/lib/routes.js`（`/session/preview`、`/session/stop`）。
- 门禁：`npm run typecheck` → `npm run build` → `npm test` → `git diff --check`。
- **真机交互桌面实测**：实跑 `session` 启动 → 子会话内开程序/`uia`/`rclick`/`rtype`/`batch`（主桌面鼠标不动）→ 预览开关 → 主桌面「停下」→ 异常强杀后重启验证 `sessionTracker` 孤儿清理；存证写入 `docs/design/acceptance/session-container-YYYY-MM-DD.md` + `evidence/`。

---

### Wave 3（Phase 3）：极速预编译 DLL + 共享内存预览 + 视觉差分与过程回放

> **本波次特点**：前两波次稳定后再做性能优化与高级回放特性，同样 3 路互斥并行 + 1 路集成验收。

| 工单 | Worker | 独占写入文件（Owned Files） | 冻结接口与核心交付 | 验收测试（三件套） |
| --- | --- | --- | --- | --- |
| **W3-A** | Flash-1 | `scripts/build-native.ps1`<br>`scripts/native/manifest.json`<br>`scripts/native/wcu-win32-netfx.dll`<br>`scripts/native/wcu-session-netfx.dll`<br>`tests/nativeLoader.test.ts` | 按 [native-loader.ps1](file:///D:/evolution-computer-use/scripts/native-loader.ps1) 规范，把 `win32.ps1` 核心类与子会话原生类编译进预编译 DLL 并更新 SHA-256 + `sourceHash` 清单；源码变动时自动降级 `Add-Type` 源码编译，不破坏现有加载契约。 | `tests/nativeLoader.test.ts`：清单哈希与实际 DLL/源码一致校验；`WCU_DISABLE_PRECOMPILED=1` 回退源码编译成功；冷启动耗时对比记录。 |
| **W3-B** | Flash-2 | `src/desktop/sessionPreview.ts`<br>`scripts/child-session-frame-bridge.ps1`<br>`tests/sessionFrameBuffer.test.ts` | 吸收 `ChildSessionFrameBuffer.cs` 实现跨会话 `Global\evocu_<id>_frames`（SDDL 跨会话权限 + 3 槽无锁环形缓冲 + 事件同步）与按需预览窗；支持 30/60/120 fps 设置（写 `DWMFRAMEINTERVAL` 需管理员）；关闭预览立即 `UnmapViewOfFile` 归还 ~25MB 共享内存，无预览 0 Hz 零分配。 | `tests/sessionFrameBuffer.test.ts`：PS AST/ASCII + 环形槽写入撕裂检测逻辑单测 + 预览开关资源释放检查。 |
| **W3-C** | Flash-3 | `src/trace/visualDiff.ts`<br>`src/trace/distill.ts`<br>`src/procedures/format.ts`<br>`src/procedures/run.ts`<br>`tests/traceVisualDiff.test.ts`<br>`tests/desktopProcedure.test.ts` | 1. `visualDiff.ts`：周期关键帧 + 脏矩形增量裁剪与无损叠加复原任意步画面；<br>2. `distill.ts`：从紧凑轨迹提取干净步骤序列生成 `procedure` 草稿；<br>3. `format.ts`/`run.ts`：`DesktopProcedure.where` 新增 `'session'`（沿用 `outward` `confirm:true` 与 `window` 指纹守卫）。 | `tests/traceVisualDiff.test.ts` 与 `tests/desktopProcedure.test.ts`：关键帧+脏矩形合成逐像素还原测试；轨迹蒸馏 JSON 合法性测试；`where:'session'` 回放正向/缺 `confirm` 拒绝/窗口不符拒绝。 |

**W3-Integrator（最终合流与发布前验收）**：
- 修改：`src/desktop/win32.ps1`（接入 `native-loader.ps1` 加载头与帧缓冲写入口）、`src/audit.ts` / `src/cli.ts`（接通 `visualDiff` 与 `trace distill`）、`plugin/lib/client.js`（完善 4 模式卡片、按应用 `session` 下拉、环境检测/一键修复、帧率与预览开关、一键停下按钮）、`docs/design/appearance.md`、`README.md`、`README.en.md`。
- 最终门禁：`npm run typecheck` → `npm run build` → 全量 `npm test` → `git diff --check` → 真机压测（冷启动、长跑内存平稳、轨迹压缩比与复原校验、归档验收报告）。

---

## 3. 给 `deepseek v4.1 flash` Worker 的标准派发模板

Coordinator 下发每个工单时，直接套用下面模板并填入上表对应字段（防止 Flash 代理越界改文件或漏跑测试）：

```markdown
你是本仓库（D:\evolution-computer-use）的专项实现工程师。请严格遵守以下边界完成你的单个任务卡：

【任务卡编号】W0-B（示例）
【独占可写文件】仅允许新建/修改以下文件，其它任何文件只读禁止修改：
- <列出 Owned Files>

【必读参考文件（只读）】
- AGENTS.md
- docs/design/session-container-architecture.md（对应章节）
- <列出接口依赖文件>

【冻结接口与功能要求】
<直接粘贴上表该工单的导出签名、参数结构、精确错误文案和内存/压缩不变量>

【强制红线】
1. 绝对不要修改 lib/、不要运行 npm run build（由集成者统一串行构建）。
2. 所有 .ps1 文件必须纯 ASCII（非 ASCII 字符放 TS 层或 C# \uXXXX）。
3. 严禁修改用户真实 ~/.evolution-computer-use、系统注册表或发送真实桌面输入；测试全部使用临时目录 / EVOCU_* 环境变量 / mock 桩。
4. 单测只用 node:test + node:assert/strict，必须覆盖「正向 + 边界 + 拒绝路径」，错误文案用 assert.equal 精确匹配。

【完成前自检并汇报】
1. 运行 npm run typecheck（退出码 0）。
2. 运行你的专项测试：node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/<你的>.test.ts（贴出 exact 计数）。
3. 若改了 .ps1，跑 PowerShell AST 解析与 nonAscii=0 检查。
4. 汇报改了哪些文件、跑了哪些命令与原始通过数字，未涉及的不编造。
```
