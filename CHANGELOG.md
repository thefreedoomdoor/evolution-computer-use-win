# Changelog

All notable changes to `evolution-computer-use-win` are documented in this file.

## 1.0.0 (2027-01-02)

### Added — 无人值守自动化工作台
- **内置浏览器并发 Tab 池**（`src/browser/tabPool.ts`、`tests/tabPoolConcurrency.test.ts`）：支持 `1..8`（默认 `4`）路独立标签页并发运行，每页独立 `elementRegistry`、MutationObserver 快环缓存与单页串行队列；`ephemeral` 标签页用完即毁，空闲非主会话标签页自动回收，排队支持 `AbortSignal` 取消。
- **Routines 可视化调度与失败自愈闭环**（`src/routines/store.ts`、`src/routines/scheduler.ts`、`tests/routinesScheduler.test.ts`）：支持 `interval`、5 段 `cron` 与跨午夜 `quietHours`、单次超时中止、休眠唤醒补跑（最多 1 次）、连续失败自动熔断暂停并生成带现场包路径的修复工单；硬拒绝 `draft`、`outward`（含控制流嵌套分支）、必填参数与无人值守 L3 前台模式。
- **设置页「例行任务」Tab 与 API**（`plugin/lib/routes.js`、`plugin/lib/client.js`、`tests/pluginRoutinesRoutes.test.ts`）：新增 `/routines/{config,runs,run,toggle,repair-prompt}`、`/messages/recent`（GET 过滤 / 静态加密计数 / DELETE 清空）与 `/plugin-status.routines`；设置页新增「例行任务」Tab（任务启停、立即试跑、运行历史、待修复工单「交由 Agent 修复」指令生成与消息归档只读预览）。
- **一键脱敏诊断与 1.0 契约迁移**（`src/doctor.ts`、`src/migrations.ts`、`src/cli.ts`、`src/index.ts`、`tests/doctor.test.ts`、`tests/migrationsCompat.test.ts`）：新增 `evolution-computer-use-win doctor [--json]`（严格脱敏，绝不输出 `pairingToken` 或密钥）；新增 v0.7–v0.10 历史 Procedure、`appearance.json`、`browser-bridge.json`、`routines.json` 的 `schemaVersion: 1` 无损迁移层。

## 0.10.0 (2027-01-02)

### Added — 日常浏览器轻量化受控桥接（Browser Bridge）
- 新增轻量 MV3 扩展（`bridge-ext/`）、零运行时依赖回环 WebSocket Broker（`src/browser/bridgeBroker.ts`）、跨进程单实例租约宿主（`src/browser/bridgeHost.ts`）与统一路由层（`src/browser/router.ts`）。
- 支持单标签显式授权（`none`/`readonly`/`readwrite`）、30 分钟 TTL、无痕窗口硬拒绝、取消调试持久锁定、密码/OTP/支付控件盲接管与隐私幕布自动解除、设置页实时轮询、「全局急停 / 解除急停」与 `haltCleared` 同步、`handoff` 横幅粘顶显示。
- 同步修复桌面 `open app:"notepad"` 系统目录安全兜底、`type` 无坐标诚实提示、自动蒸馏 `open` 漏读 `fields.path` 与桥接 `page_shot` 文案。

## 0.9.0 (2027-01-01)

### Added — 视觉定位 2.0（多屏 DPI + 本地 SoM/网格）
- **多屏与 Per-Monitor DPI**（`src/desktop/win32.ps1`、`src/desktop/desktop.ts`、`src/desktop/screen.ts`、`src/tools.ts`）：helper 新增 `monitors` 动作，返回物理虚拟桌面拓扑（含负坐标副屏、主屏 ID 与每屏 DPI）；桌面/整屏 `shot` 支持 `monitor`（`primary` / `all` / 显示器 id）并透传虚拟桌面原点；`scripts/native/wcu-win32-netfx.dll` 与 manifest 同步重建。
- **网页 SoM 标框与网格**（`src/browser/page.ts`、`src/browser/pageLib.ts`、`src/tools.ts`、`tests/pageOverlay.test.ts`）：`page_shot` 新增 `overlay: "none" | "som" | "grid"`（`grid` 支持 `8x6` / `12x8`）；截图前瞬时注入标注层并返回编号索引（`formatSomIndex`），截后清理并回滚 `MutationObserver` 快环状态，不污染缓存。
- **桌面 SoM 标框、点击编号与格子放大**（`src/desktop/marks.ts`、`src/desktop/desktop.ts`、`src/desktop/screen.ts`、`src/desktop/win32.ps1`、`tests/desktopOverlay.test.ts`、`tests/desktopHelperOverlay.test.ts`、`tests/nativeLoader.test.ts`）：`desktop shot` 新增 `overlay: "som" | "grid"`、`grid: "12x8" | "8x6"`（整屏另有 `6x6` 细分）与 `monitor`；`click` 支持 `mark`（点 SoM 编号，走窗口缩放换算，未命中报明确错误）；`zoom` 支持 `cell`（如 `D4`，放大 4× 并叠加细分网格）；UIA 控件与 OCR 文本合并去重（UIA 优先）、按阅读顺序编号（上限 80）；整屏 `click`/`right click` 仍受 L3 授权门禁。

### Added — Procedure 轻量控制流原语
- **`ifExists` / `repeatUntil` / `onError`**（`src/procedures/format.ts`、`src/procedures/run.ts`、`tests/procedureControlFlow.test.ts`）：网页/桌面/mixed 流程均支持；`ifExists` 支持 `anchor` + 可选 `timeoutMs` + `then`/`else`；`repeatUntil` 必须显式 `maxIterations`（1..20）并在每轮后按 `stopWhen` 提前结束；`onError: "stop" | "skip" | "repair"`（默认 `stop`）。
- **硬安全边界**：`repeatUntil` 内部禁止 `outward: true`；`outward: true` 步骤禁止 `skip`/`repair`；控制流嵌套最多 2 层；失败返回精确嵌套路径（如 `step[1].repeatUntil[iter=2].step[0]`）与修复现场包；仍参与 `.v<n>.json` 自动回退。

### Added — 后台自动蒸馏与「操作审阅」草稿审批
- **确定性蒸馏核心**（`src/procedures/distill.ts`、`tests/procedureDistill.test.ts`）：零 LLM 调用；`shouldAutoDistill` / `distillAutoDraft` / 草稿读写。一次任务包含 ≥3 个成功状态变更动作且最后一步成功时触发 5 步清洗：剔除失败重试与纯观测、折叠重复点击/被覆盖输入、锚点升级（网页 role/name/css 并过滤动态哈希 class；桌面 UIA/OCR 锚点，否则保留像素坐标与相对坐标/分辨率说明）、自动参数化（`{{arg_N}}` / `{{query}}`，保留 `examples` 实测值）、安全继承（`tainted` / `outward` / `pixel-only` / `foreground` / `script`）。
- **自动触发钩子**（`src/computer.ts`、`src/tool.ts`、`src/browser/page.ts`、`src/tools.ts`、`tests/computerAutoDistill.test.ts`）：`call()` 按工具调用累积轻量轨迹（`ToolResult.trace` 内部元数据；`page_click` / `page_type` 的语义锚点取自 `Page.takeAnchor`），第 3 个成功状态动作后或每次走通时把草稿写入 `<proceduresDir>/_drafts/<id>.json`，清空已消费轨迹避免重复；最后一步失败或动作不足不触发；任何蒸馏失败都不影响工具调用；草稿绝不进入操作库或 `computer_use` 召回（`src/procedures/library.ts` 排除 `_drafts`）。
- **审阅页草稿审批**（`plugin/lib/routes.js`、`plugin/lib/client.js`、`tests/pluginDistillReview.test.ts`）：新增 `GET /procedure-drafts`、`POST /procedure-drafts/approve`、`POST /procedure-drafts/discard`（路径穿越与 409 冲突防护）；设置页「操作审阅」新增「待批准流程草稿（自动蒸馏）」区块，展示步骤摘要、参数列表与风险标签，支持编辑名称/分类后批准入库或丢弃。

### Fixed
- **Windows 控制台窗口不再弹出**（`src/browser/runtime.ts`、`scripts/spawn-hidden.ps1`、`src/browser/edge.ts`、`tests/browserHeaded.test.ts`）：`chrome-headless-shell.exe` 是控制台子系统程序，Windows 11 上 `spawn(..., { detached: true, windowsHide: true })` 仍会为它创建**可见**控制台窗口；不加 `detached` 又会在宿主退出后被杀。headless 启动改由隐藏 PowerShell 助手 `scripts/spawn-hidden.ps1` 执行 `Start-Process -WindowStyle Hidden`（参数经 `quoteWindowsArg` 转义后 base64 传入命令行，PID 写回 `RUNTIME_PID_FILE`），实测无 `ConsoleWindowClass` 窗口、浏览器在父进程退出后仍存活且 `DevToolsActivePort` 正常；有头 `chrome.exe` / 系统浏览器（GUI 子系统）保持 `detached + windowsHide: true`，窗口可见且无控制台。
- **真实 LLM 自动蒸馏修复**（2027-01-02；`src/browser/pageBatch.ts`、`src/tools.ts`、`src/procedures/distill.ts`、`src/computer.ts`、`src/browser/pageLib.ts`、`src/browser/page.ts`、`src/procedures/format.ts`、`src/procedures/run.ts`、`tests/computerAutoDistill.test.ts`、`tests/procedureDistill.test.ts`、`tests/computerPage.test.ts`、`tests/computerFormat.test.ts`）：`page_batch` 为每个子步骤回传解析后的语义锚点与成功标记（失败批次里的部分成功子步骤经错误 trace 进入轨迹），修复模型按 `ref` 数字操作时草稿丢步骤；`page_eval`/批内 `eval` 保留为可回放 `script` 步骤并强制 `script` 风险标记；`page_wait` 与批内 `wait/expect` 蒸馏为 Procedure `wait`（条件等待），页面 `wait` 扩展支持纯秒数盲等且批内盲等不再误当条件等待；同一任务内滚动更新同一份草稿直到批准/丢弃或重新 `open`，触发判定看最后一个状态变更动作成功；`page_type` 对 `<select>` 明确报错「是下拉框，不能直接输入文字；用 page_eval 设置值并触发 change」（此前会静默把文字灌进上一个输入框），蒸馏防御性丢弃 select 上的 type 步骤；新增 8 项回归测试。
- **headless DSH CLI 轮次结束不退出**（`plugin/lib/activity.mjs`）：浮窗 1s 定时器加 `unref()`；VM 实测修复前 30s 仍挂起、修复后 5s 退出。

### Verified
- `npm run typecheck` 0、`npm run build` 0、`npm test` **1,349 项 / 1,347 通过 / 0 失败 / 2 skipped**、`git diff --check` 干净。
- EvoCU-Bench Tool Layer（2027-01-01，Windows 宿主机，Node v24.21.0）：**9/9 PASS**，总耗时 12.7s，工具返回负载 24,873 字符 / 估算 6,222 tokens；T1 100/100（11 轮、0 图）；T5 mixed 回放 1,179ms；T6 回放 61ms vs 基线 788ms（-92%）；T7 双故障自愈 5 轮；T9 跨进程 `DESKTOP_BUSY` 与急停 63ms/13ms；零焦点抢占 / 零剪贴板变更 / 审计金丝雀零泄露。逐题结果见 `bench/evocu-bench/RESULTS.md`。
- Win11 VM（VMware Workstation 17.0.2，Administrator，Node v24.22.3，源码部署 `C:\evocu-src-090c` + 复用插件内置 Chromium 运行时）：`npm test` **1,341 项 / 1,339 通过 / 0 失败 / 2 skipped**；实机脚本验证：`page_type`/`page_click` 自动锚点驱动后生成 `_drafts` 草稿（`{{arg_1}}`=hello，`tainted:false`）、`page_shot overlay:"som"` 标注 3 个元素并带图、`overlay:"grid"` 返回 12×8 网格提示、`procedure_save` + `procedure_run` 的 `ifExists` 控制流返回「完成。」；窗口枚举确认 headless 浏览器不再新增任何 `ConsoleWindowClass` 窗口、父进程退出后进程仍存活且端口文件就绪。
- Win11 VM 双屏异构 DPI（2027-01-02，Virtual Display Driver MttVDD 模拟副屏）：主屏 150% 1920×1073 @(0,0)、副屏 100% 1920×1080 @(-1920,0)、虚拟桌面 3840×1080 origin (-1920,0)；`desktop click` 两屏落点误差均为 **0 px**（≤2 物理像素要求），SoM 标注 `click mark:1` 两屏落点误差均为 **0 px**，`overlay:"grid"` + `zoom cell:"D4"` 两屏正常；证据见 `docs/design/acceptance/v0.9.0-visual-grounding-auto-distill-2027-01-01.md` §2.4 与 `evidence/v0.9.0-2027-01-01-vm/`。
- Win11 VM 真实 LLM 验收（2027-01-02，VM + 本机 magpie 网关 `group/cheap` + EvoCU-Bench 目标服务器）：T2 审批表单首次探索 9 次 LLM 调用 / 70,626 tokens / 34.8s 成功；自动蒸馏出 9 步 page 草稿（`_drafts`，`tainted`+`script` 风险）→ 真实 `POST /procedure-drafts/approve` 入库 `验收/审批表单提交` → 二次执行模型第 1 轮直接调 `procedure_run` 返回「完成。」（触发 LLM 1 次；工具层回放 1,248ms，零 LLM 直接回放 1,063ms），较首次探索 **下降 96.4%（≥70% 达标）**；证据见验收报告 §2.5 与 `evidence/v0.9.0-real-llm-2027-01-02/`。

## 0.8.1 (2027-01-01)

### Fixed
- **L3 前台模式启动失败**（`src/desktop/driver.ts`、`src/computer.ts`、`src/cli.ts`）：
  - `ready()` 里 `starting` 保存的是 `startElevated().then(...)` 生成的新链式 Promise，却拿去和原始 `mine` 比较，`starting !== mine` 恒真：提权助手连上命名管道并通过 hello 校验后立刻被当成“前台模式关掉了”，`desktop_mode foreground` 必失败（约 8–11 秒后返回「前台模式没有打开，仍保持后台模式：前台模式关掉了」）。现用独立的 `attempt = mine` 判定当前启动，`starting` 只用于去重；成功/失败/清理都按 `attempt` 比较。
  - 诊断与错误归因：`deps.log` 记录提权助手启动、启动器退出（退出码/stderr 首行）、管道收到连接、hello 校验耗时与 `stop(reason)`；错误明确区分「前台模式启动已取消（…）」「提权助手启动崩溃：…」「命名管道握手超时：…」，不再笼统报「前台模式关掉了」。`-Verb RunAs` 不能直接重定向 stderr，改为临时 wrapper 捕获提权助手 stderr 与退出码并轮询 `.exit` 快速判定崩溃；`src/cli.ts` 把 `log` 传入电脑；`src/computer.ts` 为 `stopForeground` / `driver.stop` 传停止原因；新增测试缝 `launchElevated`。
  - 回归测试：`tests/desktopDriver.test.ts` + `tests/fixtures/desktop/elevated.mjs` 覆盖提权握手成功、启动器崩溃、UAC 取消、握手超时、停止后重试、连上后助手退出。
- **L3 授权框尺寸**（`scripts/l3-authorize.ps1`、`tests/l3.test.ts`）：原固定 `Height = 190` 时客户区约 150px，而按钮 `Top = 140`、默认高约 23px，三个按钮被裁成约 4px；改为按 `TextRenderer::MeasureText` 实测标题/明细/说明/倒计时与按钮文字动态排版（按钮宽度随文案、换行自动增高、`ClientSize` 由内容计算、贴右下角），保留非抢焦点表单与 `Deny` / `Allow once` / `Allow session` 三按钮。
- **日期硬编码测试**（`tests/audit.test.ts`）：`pruneShots` 用例把旧审计文件日期写死为 2026-01-01、且 `retentionDays` 上限 365，跨年后被 `pruneDays` 先删导致失败；改为相对今天的日期。

### Verified
- `npm run typecheck` 0、`npm run build` 0、`npm test` 1,271 项 / 1,269 通过 / 0 失败 / 2 skipped、`git diff --check` 干净。
- Win11 VM（Win11 VM + DSH 客户端 + VNC 鼠标/键盘）：`desktop_mode foreground(confirm=true)` → 点 `Allow session` → `desktop shot`（只读整屏 1024×573）→ `desktop_mode background`；审计 `l3-decision` / `desktop_mode foreground`（21,167ms）/ `shot`（224ms）/ `desktop_mode background`（114ms）均成功；切回后无提权助手、wrapper 或临时文件残留，`desktop-mode.json` 为 `background`。
## 0.8.0 (2026-12-30)

### Added — 自进化引擎 2.0（P0）
- **Procedure 污点门禁与草稿审阅**（`src/procedures/taint.ts`、`src/tools.ts`、`src/procedures/library.ts`、`plugin/lib/routes.js`、`plugin/lib/client.js`）：
  - 会话读取过不受信任的网页（`page_open`/`page_read`/`page_delta`/`page_shot`/`page_eval`/`page_batch`，按 origin 记，`EVOCU_TRUSTED_ORIGINS` 可白名单）或桌面内容（`uia list/getText`、`shot`、`zoom`、`inspect`/`inspect_window`、`clipboard get`、OCR 读）即标脏。
  - 脏会话调用 `procedure_save` 保存含 `desktop/mixed`、`outward:true` 或 `script` 的操作时自动落为草稿（`draft: true` + `draftNote`），代理不能自清；`procedure_run`、`routines`、旧版本回退都跳过草稿；`computer_use` 目录标注「草稿，待审阅，不能回放」。`EVOCU_PROCEDURE_TAINT=0` 可关。
  - 设置页新增「操作审阅」标签页：列出草稿、草稿原因与逐步 diff，可「批准」（清除草稿并可回放）或「拒绝」（删掉这版草稿并恢复上一版非草稿），带文件 revision 乐观锁（409）。
- **保存时选择器体检（Selector Linter）与 `testId` 锚点**（`src/procedures/lint.ts`、`src/procedures/format.ts`、`src/browser/pageLib.ts`）：
  - 保存时确定性检查哈希 class（CSS-in-JS / CSS Modules / Tailwind 任意值）、过深 `nth-child`/层级、只有 css 的脆弱锚点，在 `procedure_save` 结果里给出警告并引导改用 `role+name`、`text` 或 `testId`。
  - 锚点新增 `testId`（精确匹配 `data-testid`）；`pageLib` 版本升到 3。
- **流程内人工盲接管（`handoff` 步骤）**（`src/procedures/handoff.ts`、`src/procedures/run.ts`、`src/computer.ts`、`plugin/lib/routes.js`、`plugin/lib/client.js`）：
  - 步骤 `{ handoff: { prompt, timeoutSeconds?, verify? } }`（网页/桌面/混合均支持）。跑到时暂停：写 `<dataDir>/handoff.json`，设置页显示「等待你手动操作」横幅与「继续/取消」，`handoff-control.json` 跨进程回传；超 `timeoutSeconds`（默认 600，最大 3600）失败 `HANDOFF_TIMEOUT`，取消 `HANDOFF_CANCELLED`，用户继续后做只读校验（网页 `text/url/anchor`，桌面 UIA 控件文字）再恢复，校验失败 `HANDOFF_VERIFY_FAILED`。
  - 隐私态：等待期间除 `computer_use` 外的工具一律抛 `HANDOFF_ACTIVE`，审计不写截图、浮窗隐藏、会话空闲清理暂停。

### Added — 桌面感知（P0）
- **零依赖 WinRT OCR**（`src/desktop/win32.ps1`、`src/desktop/desktop.ts`、`src/desktop/screen.ts`、`src/desktop/session.ts`、`src/desktop/inspect.ts`、`src/tools.ts`）：
  - helper 新增 `ocr`（Windows.Media.Ocr，无第三方依赖；无语言包/异常分别返回 `OCR_NO_LANGUAGE_PACK` / `OCR_UNAVAILABLE`，不伪造坐标）与 `winstate`。
  - `desktop` 新增 `action=locate_text`（`text` 查文字，省略只出紧凑文字布局）与 `action=click_text`（`match` 选第几个匹配），`shot` 可加 `ocr:true` 返回文字布局（0 图）；`inspect_window` 对无控件树窗口给出 OCR 可用/不可用指引。
- **桌面语义锚点与过期状态拒绝**（`src/procedures/format.ts`、`src/procedures/run.ts`、`src/desktop/desktop.ts`、`src/desktop/batch.ts`）：
  - 桌面 `click`/`type` 步骤可写 `anchor: { automationId?, controlType?, name?, text? }`：回放时优先 UIA（automationId > controlType+name > name）→ OCR 文本 → 存档坐标；锚点未命中用坐标时在结果里写 `anchor-miss` 自愈线索；`strictAnchor: true` 缺失时失败 `DESKTOP_ANCHOR_MISS`。
  - `batch` 与桌面回放开始抓窗口基线（`winstate`），每个动作前比对 hwnd/标题/exe/尺寸（容忍 8px 或 2%），突变立即停在第 N 步并报 `DESKTOP_STATE_CHANGED`；`open` 后重建基线；仅对 `desktop` 单窗口生效。

### Added — 冷启动与浏览器来源（P1）
- **下载器镜像源与 Range 断点续传**（`scripts/fetch-chromium.mjs`）：`EVOCU_CHROMIUM_MIRROR` → npmmirror 镜像 → 官方源依次尝试，每个源都校验固定 SHA-256；断线后续传带 `Range: bytes=N-`（206 追加 / 200 重写 / 416 收尾），保留 30 秒停顿超时与最多 3 次重试。
- **浏览器来源选择（仿 DSH「完全权限」风险弹窗）与只读单标签桥接**（`src/browser/browser.ts`、`src/browser/bridge.ts`、`plugin/lib/routes.js`、`plugin/lib/client.js`）：
  - 设置页「浏览器来源」可在「专用浏览器（内置 Chromium）」与「系统默认浏览器（只读桥接）」之间切换；切到系统默认浏览器前弹出风险确认框（标题「允许读取你的日常浏览器？」+ 4 条风险要点），确认后写 `browser-ui.json` 的 `source`/`bridgeConsent`。
  - 只读桥接复用用户自己用调试端口启动的浏览器（默认 9222，127.0.0.1），只绑定一个标签页；只允许 `page_read`/`page_brief`/`page_location`/`page_extract`/`page_wait`/`page_shot`/`page_delta`，写操作一律 `BRIDGE_READ_ONLY`；不启动/不改用户浏览器 profile。`/browser/bridge/tabs|select|disconnect` 路由管理端口与标签页。
  - 专用浏览器下可勾选「临时借用本机 Edge/Chrome（独立 profile）」（`systemFallback`，仅内置缺失时生效）。
- **DSH 冲突检测**（`plugin/lib/routes.js`、`plugin/lib/client.js`）：读 profile 的 `package.json`/`cordis.patch.yml` 识别其他电脑操控插件（`conflicts`），设置页卡片可一键「停用本插件」（桌面模式写 off）并给出停用对方插件的步骤。
- **EvoCU-Bench 公开基准**（`src/shared/benchMetrics.ts`、`bench/evocu-bench/*`）：题目结果新增工具返回负载 `responseChars` 与 `responseTokensEst`（字符/4 的确定性估算）及汇总均值；新增 `bench/evocu-bench/RESULTS.md` 与 README 基准章节；新增 `npm run bench`（手动 workflow）。

### Fixed
- `scripts/build-installer.ps1` 的中文输出在控制台代码页 936 下仍是 GBK 的问题（v0.7.1 已修，此处补记）；`win32.ps1` 新增 OCR/WinState 后重建 `scripts/native/wcu-win32-netfx.dll` 与 manifest 哈希。
## 0.7.1 (2026-12-30)

### Added
- **Chromium on demand: npm package no longer ships the browser binary** (`package.json`, `plugin/lib/index.js`, `plugin/lib/routes.js`, `plugin/lib/client.js`, `scripts/fetch-chromium.mjs`):
  - The npm tarball excludes `vendor/chromium/win64-*` and keeps only `manifest.json`, `LICENSE.headless_shell`, `NOTICE.md`, and `SBOM.json`, keeping the package far below the 100 MB plugin-marketplace limit. The offline Inno installer (`scripts/build-installer.ps1`) still bundles Chromium.
  - On plugin apply (first start after install/update), if the bundled Chromium runtime is not installed and auto-download is enabled (default), `scripts/fetch-chromium.mjs` runs in the background. `EVOCU_BROWSER_AUTO_INSTALL=0` disables it; the preference is stored in `<dataDir>/browser-ui.json` (`autoInstall`, alongside `headed`).
  - `GET /plugin-status` now returns `browserInstall: { state: 'idle'|'running'|'done'|'failed', kind: ''|'auto'|'manual'|'remove', startedAt, finishedAt, message, output }` plus `autoInstall: boolean`.
  - Settings page 「状态检测 / 专用浏览器」 card: auto-download switch (`POST /browser/auto-install { enabled }`), uninstall button with second confirmation (`POST /browser/install { remove: true }`), live progress polling while running, and failure reason with retry; the existing install/verify button stays.
  - `scripts/fetch-chromium.mjs --remove` deletes `vendor/chromium/win64-*` (including `win64-*.staging-*` leftovers) and default download cache archives (`artifacts/chromium-download/`), keeping manifest/license/notice/SBOM; locked files fail with an explicit error. `--verify` / `--force` / `--zip` are unchanged.
  - After removal, `page_*` fails with the missing-runtime error (`BROWSER_RUNTIME_BINARY_MISSING`); reinstall via the settings button or `node scripts/fetch-chromium.mjs`. Auto-download does not loop on failure — retry manually or on the next start.

### Fixed (review round)
- **Child-session handoff & startup guard** (`scripts/child-session-launch.ps1`, `scripts/session-startup-guard.ps1`): named-pipe client validation now records a reason, `WaitForPipeDrain` is bounded by a timeout, and the handoff pipe variable no longer collides with the case-insensitive `$HandoffPipe` parameter; the startup guard matches targets by full path before querying `CommandLine` (avoids ~30s per-process CIM polling during logon) and records failed watch attempts.
- **Background input red line & L3** (`src/desktop/win32.ps1`, `src/desktop/desktop.ts`, `src/desktop/l3.ts`): UIA patterns without a safe background path are refused before invoking (`UiaRefusedException`), any foreground change is treated as focus theft and fails, `prockill` rejects wildcard names, and real-input actions without the foreground helper return `REAL_INPUT_FOREGROUND_ONLY`; L3 restore reports only fields it actually restored, preserves clipboard formats, clears all grants when a shared grant quota is exhausted, and narrows secure-desktop title matching.
- **Browser policy & whitelist** (`src/browser/browser.ts`, `src/browser/edge.ts`, `src/browser/headed.ts`, `src/browser/page.ts`, `src/browser/pageBatch.ts`, `src/policies.ts`): system Edge/Chrome fallback now obeys the same policy as the bundled runtime (headless default, proxy/cert flags, downloads denied) and fails `BROWSER_POLICY_FAILED` after killing the spawned process; page URL scheme whitelist enforced on `page_open`/batch; headed manifest/hash checks tightened; `maxMode` is preserved when saving policies and invalid values are dropped instead of silently discarded.
- **Settings field preservation** (`plugin/lib/settings.js`, `plugin/lib/routes.js`): appearance normalization keeps the `pip` block so saving other settings no longer drops the PiP configuration.
- **Installer & CI** (`scripts/build-installer.ps1`, `.github/workflows/ci.yml`, `tests/buildInstaller.test.ts`): the installer validates required artifacts (`lib/index.js`, `lib/cli.js`, `LICENSE`, Chromium license/manifest/entry + entry SHA-256) and exits 1 with 「拒绝打包：缺少必需产物：…」 (exit 2 when Inno Setup is absent); CI now treats the full test suite as a blocking gate instead of advisory.

### Fixed (Win11 VM acceptance round)
- **Fresh install of the bundled browser never completed** (`scripts/fetch-chromium.mjs`): extraction validated the entry at its final path while the archive was still staged in `win64-<version>.staging-<pid>` (always failed on a clean install), and the staged-entry check referenced an undefined `ENTRY_REL`; both fixed, with a static test plus a real fresh-install run in the VM.
- **Auto-download could hang forever on a stalled connection** (`scripts/fetch-chromium.mjs`, `plugin/lib/routes.js`): the downloader now races the connect and each body read against a 30-second stall timeout with explicit `reader.cancel()`/`abort()`, retries up to 3 attempts, prefers IPv4, and exits explicitly after a failure (a pending fetch handle used to keep the child alive until the 10-minute install timeout). Progress and failures are appended to `artifacts/chromium-download/download.log`. The install timeout was raised from 10 to 30 minutes because slow NAT links can take longer than 10 minutes for the ~124 MB archive.
- **Installer script printed Chinese as GBK when stdout was redirected** (`scripts/build-installer.ps1`): it now forces `[Console]::OutputEncoding = UTF8` (and keeps its UTF-8 BOM) so tests and logs read the same text on any console code page.

## 0.7.0 (2026-12-28)

### Added & Fixed (verified live on Win11 VM)
- **Desktop mutex, mid-loop emergency halt & policy ceiling** (`src/desktop/desktopLock.ts`, `src/browser/pageBatch.ts`, `src/desktop/batch.ts`, `src/procedures/run.ts`, `src/policies.ts`, `src/computer.ts`):
  - Cross-process `desktop.lock` (`O_CREAT|O_EXCL` atomic create, PID-reuse token guard, `EPERM`-safe liveness probe, heartbeat renewal, never held while waiting on L3 user prompts); conflict returns `DESKTOP_BUSY`.
  - Mid-loop `desktop-stopped` checks and 100ms interruptible waits inside `page_batch`, desktop `batch`, and `procedure_run`.
  - Per-page `pageQueue` serializing concurrent `page_*` calls; `AppPolicy.maxMode` deterministic ceiling (`POLICY_CEILING_EXCEEDED`).
- **Event-driven overlays, full-screen hide fallback & synchronized 3-window lifecycle** (`src/desktop/overlay.ts`, `src/desktop/turns.ts`, `src/desktop/desktop.ts`, `src/computer.ts`, `src/cli.ts`, `scripts/windows-takeover.cs`, `src/desktop/win32.ps1`):
  - Debounced `fs.watch` (`50ms`) on `activity.json` / `appearance.json` with `3s` heartbeat fallback.
  - `DWMWA_TRANSITIONS_FORCEDISABLED` on all overlay forms and synchronized hide/ACK/`DwmFlush`/restore fallback on full-screen `CopyFromScreen` when `captureExcluded === false` (or `EVOCU_FORCE_HIDE_OVERLAYS=1`).
  - `overlay.onVisibility` drives `computer.setOverlayActive()` and `turns.keepSign()` so the thought box, audit box, and top capsule appear and hide together (zero premature capsule disappear during >8s pauses; all three hide together after the 20s turn-end linger).
- **PiP thumbnail overlay** (`src/appearance.ts`, `src/desktop/win32.ps1`, `src/desktop/driver.ts`, `src/computer.ts`):
  - Toggle hotspot on the left side of the top `Sign` capsule (physically separated from right-side `停下`), persisted in `appearance.json` (`pip.enabled`, default `false`).
  - Zero-copy `DwmRegisterThumbnail` for live background windows, falling back to latest captured frame PNG + 500ms fading blue click ripple ring when minimized (`IsIconic`), windowless (headless browser/child session), or unavailable; excluded from capture (`WDA_EXCLUDEFROMCAPTURE`) and full-screen hide fallback.
- **Weighted BM25 catalog recall, `saveAs` / `{{vars.*}}` & mixed procedures** (`src/procedures/catalog.ts`, `src/procedures/format.ts`, `src/procedures/run.ts`, `src/tools.ts`):
  - Chinese bigrams + ASCII word + mixed-boundary tokenization with weighted BM25 (`category > 目录.md > procedure.name > procedure.description`), returning Top 3 close candidates with matched operation summaries.
  - Step-level `saveAs` + `{{vars.xxx}}` interpolation (backward-compatible with `{{param}}` and `script.as`), desktop `uia` procedure steps, and `where: "mixed"` browser+desktop orchestration.
- **Online self-healing loop without new MCP tools** (`src/procedures/run.ts`, `src/procedures/format.ts`, `src/tools.ts`):
  - Non-outward replay failures emit a structured `【修复现场包】` (1-based `step`, `expected`, `wanted`, live semantic `delta` via `Page.delta()`, and ±1 step `snippet`).
  - `procedure_save` adds mutually exclusive `patch` (step-level `replace`/`insert`/`delete` validated by `parseProcedure` with `.v<n>.json` backup) and `fromTrace` distillation modes while keeping `tools/list` unchanged.
- **Recovery hints, full tool-level audit density, redaction & `open(path/file, observe)`** (`src/browser/runtime.ts`, `src/desktop/desktop.ts`, `src/shared/faults.ts`, `src/audit.ts`, `src/desktop/turns.ts`, `src/computer.ts`, `README.md`, `README.en.md`):
  - Actionable recovery hints for `BROWSER_RUNTIME_START_FAILED`/`TIMEOUT`, `L3_SECURE_DESKTOP`, and child-session disconnects.
  - Shared `extractErrorCode()` (including `DESKTOP_STOPPED`); `auditedTool()` and `turns.ts` record `ms` and error code across all tools/actions while preserving the 23-field JSONL and 9-column TSV contracts.
  - Redacts successful `desktop uia` (`setValue`/`getText`) and `procedure_run` outputs as `‹内容已隐去 N 字，不入审计›` (failure diagnostics remain visible).
  - `desktop(open, path/file, observe="delta"|"none")` honors zero-screenshot UIA list/binding via shared `observeBound()`.
  - Streamlined `README.md` and `README.en.md` with accurate 25-tool counts (`14` `page_*`), 4-mode matrix, and consolidated changelog links.

### Verified
- Win11 VM live acceptance: **25** expanded tools (`14` `page_*`), BM25 multi-category + description recall, `where: "mixed"` + `saveAs`/`{{vars.*}}` (0 PNG), failure repair pack + `patch` v2 + `.v1.json`, mid-wait emergency stop (`1542ms`, `DESKTOP_STOPPED`), PiP `280×170` toggle with zero capture recursion, tool-level audit `ms`/code tags (`page_open`/`page_read`/`page_close`/`page_batch`), 0 plaintext token leaks across `uia`/`procedure_run`, `open(path, observe="delta"|"none")` (0 PNG), and synchronized 3-window lifecycle (stayed visible across 1.7–14.0s pause; all three vanished 21.2s after `turn/end`).
- Full test suite: **1,067 tests / 1,065 pass / 0 fail / 2 skipped** (`typecheck` 0, `build` 0, `git diff --check` clean).

## 0.6.4 (2026-12-27)

### Fixed (verified live on Win11 26H2 VM)
- **Child-session environment diagnostics & one-click repair** (`scripts/child-session-env.ps1`, `src/desktop/sessionEnv.ts`):
  - `PendingFileRenameOperations` now triggers `needs-restart` only for Remote Desktop / child-session binaries (eliminating false alarms from unrelated leftovers like `360qpesv64.sys.886`) and reports exact trigger source(s).
  - Probes `LocalMachine\Remote Desktop` TLS certificate store (`securityLayer`, `certCount`, `certValid`), emitting a clear `warn` with remediation guidance when empty or missing a valid private-key certificate.
  - Detects and one-click-repairs disabled/stopped core services commonly stripped in low-RAM Win11 images: `SessionEnv`, `UmRdpService` (`block`, repairable; restarts `TermService` when needed), `LanmanServer`, and `VaultSvc` (`warn`, repairable).
- **Child-session host fast-fail & resilience** (`scripts/child-session-host.ps1`):
  - Reads configured non-default `RDPPort` dynamically and applies it to `AdvancedSettings2/7`.
  - Adds `Reset-RdpClientState` (`Disconnect()` + wait up to 3s) before retries/cleanup to avoid `HRESULT E_FAIL`, shortens L1 (`UseCurrentToken`) timeout to `8s`, and sets `EnableAutoReconnect = $false` during initial connect.
  - Combines `OnDisconnected` event handling with a 2s `RDPClient/Operational` `ID=1026` fallback poll (pure ASCII regex `=\s*(\d+)\)` matching both English and Chinese logs) so disconnect `reasonCode` surfaces immediately on the next CredUI prompt; timeouts now include `[sid/prev/rdpState/extReason]`.
- **Settings preview button loading & deduplication** (`plugin/lib/client.js`): adds `previewBusy` state showing `正在打开… / 正在关闭…`, disables duplicate clicks while `/session/preview` is in flight, and clears stale status text on error.

### Verified
- Win11 26H2 stripped VM live test: after restoring `SessionEnv` / `UmRdpService` / `LanmanServer` / `VaultSvc` and restarting `TermService`, child session 2 connected passwordlessly via `UseCurrentToken` in ~2s with WDDM graphics enabled; preview window opened cleanly with no password prompt.
- Full test suite: **1,037 tests / 1,035 pass / 0 fail / 2 skipped** (`typecheck` 0, `build` 0, `pluginClientPreview` `29/29`, PowerShell AST 0 errors & pure ASCII).

## 0.6.3 (2026-12-27)

### Added (verified live on Win11 VM)
- **Top operation banner for dedicated browser (`page_*`)** (`src/computer.ts`, `src/desktop/sessionBanner.ts`, `src/desktop/win32.ps1`): reuses the main desktop capsule banner (`hwnd: 0, glow: false`) to display `DSH正在操作专用浏览器` during `page_*` calls without stealing focus or adding a full-screen border. Stays visible across consecutive steps, auto-hides after 8s idle, hides immediately on `stop()`, never overrides an active child-session banner, and explicitly re-asserts `capsule.TopMost = true` on `Show()`.
- **On-demand headed (GUI) Chromium installer & hot-switch** (`src/browser/headed.ts`, `scripts/fetch-chromium-headed.mjs`, `src/browser/runtime.ts`, `src/browser/browser.ts`): downloads pinned official Chrome for Testing `159.0.8154.112` (`win64/chrome-win64.zip`) into `~/.evolution-computer-use/chromium-headed/` (keeps the Release tarball lean and survives plugin upgrades). Supports `--dest` / `--verify` / `--force` / `--zip` / `--remove` (also removes empty root dir). Toggling headless ↔ headed hot-switches on the next `page_*` call while preserving the same `profileDir` and logins/localStorage. `BrowserStatus` adds `headed?: boolean`.
- **Settings UI & routes** (`plugin/lib/routes.js`, `plugin/lib/client.js`): added `POST /browser/headed/install` and `POST /browser/headed/mode` (rejects enabling headed before install with HTTP 400), plus the `专用浏览器图形界面（可视化观看）` card with install/verify, headed/headless toggle, and remove buttons. Uninstalled state reports `ok` (not an error).

### Verified
- Win11 VM live acceptance: banner text/no-focus/8s auto-hide, uninstalled HTTP 400 guard, live Chrome for Testing download (307 files / 694.6 MB) + SHA-256 verification, side-by-side visible GUI Chrome window + top banner, `localStorage` (`kept-123`) persisted across headless → headed → headless switches, clean removal.
- Automated tests: **1,032 tests / 1,030 pass / 0 fail / 2 skipped**; targeted re-check after final polish: `browserClose` + `browserHeaded` + `nativeLoader` (`26/26`), `win32.ps1` pure ASCII & AST (`11/11`).

## 0.6.2 (2026-12-27)

### Fixed & Improved (verified with real Win11 VM + `deepseek-flash` LLM retest)
- **Visible text delta in `page_delta` / `page_batch`** (`src/shared/delta.ts`, `src/browser/page.ts`): added `diffTextLines(prev, next)` so non-interactive added text (e.g. search results and newly loaded rows) is appended under `—— 新增文字 ——` even when no controls change (deterministic frequency accounting, capped at 12 lines / 600 chars / 160 chars per line).
- **`page_eval` uninvoked-function guard** (`src/browser/page.ts`, `src/tools.ts`): rejects standalone `() => ...` / `async () => ...` / `function() ...` expressions that evaluate to `undefined` with a clear `return` hint instead of silently returning `null`; updated description to state that `script` runs as an async function body.
- **`desktop` `observe` discoverability** (`src/tools.ts`): documented `observe: "delta"` (0 PNG + UIA list & baseline on `open`) and `observe: "none"` (0 PNG) directly in `desktop`'s description and parameter schema; updated `page_delta` description to mention added text.
- **Session-env local-account false alarm** (`src/desktop/sessionEnv.ts`, `plugin/lib/client.js`, from `ff10982`): when `accountType === 'local'`, no Windows Hello PIN is configured, and the last logon used `PasswordProvider`, `DevicePasswordLessBuildVersion=2` now reports `info` instead of a red repairable `block`, with Autologon guidance on the settings card (Win11 VM red warning pixels: `1360 → 0`).

### Verified (Win11 VM, real `deepseek-flash` LLM across T1–T3)
- **T1–T3 totals** (`v0.6.0` → `v0.6.1` → `v0.6.2`): LLM turns `20 → 25 → 16` (**−36.0%** vs `v0.6.1`, **−20.0%** vs `v0.6.0`); tool calls `17 → 21 → 13` (**−38.1%** vs `v0.6.1`); images `1 (1,956B) → 2 (18,475B) → 0 (0B)` (**−100%**); `promptTokens` `554,587 → 740,078 → 444,290` (**−40.0%** vs `v0.6.1`, **−19.9%** vs `v0.6.0`); tool latency `18,145 → 5,324 → 4,087 ms`; end-to-end latency `52,062 → 47,204 → 31,695 ms` (**−32.9%** vs `v0.6.1`, **−39.1%** vs `v0.6.0`).
- **T3 highlight** (desktop WinForms): model adopted `desktop(open, observe="delta")` + `batch[uia:setValue, uia:invoke, uia:getText, verify:false]`, cutting turns **`10 → 5` (−50%)**, tool calls **`9 → 4`**, images **`1 → 0`**, `promptTokens` **`258,327 → 124,171` (−51.9%)**, and end-to-end **`15,298 → 8,503 ms`**.
- **T1 highlight** (web form/search): `page_eval` worked on first try (no `page_shot`), cutting turns **`10 → 6`**, images **`1 (16,519B) → 0`**, `promptTokens` **`357,843 → 195,247` (−45.4%)**, and end-to-end **`24,174 → 15,240 ms`**.
- **T2** (dynamic list): held at `5 turns / 4 calls / 0 images` (`NEW-TITLE-BETA-A1/B2` returned directly in `page_batch` delta; `t2-irreversible.log` absent).
- Full test suite: **1,024 tests / 1,022 pass / 0 fail / 2 skipped**.

## 0.6.1 (2026-12-27)

### Improved (driven by real LLM A/B testing with `deepseek-flash`)
- **`page_batch` trailing delta header** (`src/browser/pageBatch.ts`): explicitly notes that the final page state delta is already included so models skip redundant trailing `page_read` calls.
- **Bare `wait` guidance** (`src/browser/pageBatch.ts`, `src/tools.ts`): adds a hint when a bare `wait` without `condition` exceeds 2s and updates tool descriptions to prefer `expect` / conditional `wait` (returns immediately when ready instead of sleeping 10s).
- **`desktop(open)` `observe` support** (`src/desktop/desktop.ts`): supports `observe: "none"` (0 PNG) and `observe: "delta"` (fetches `uia op=list`, initializes `lastUia` baseline, 0 PNG — collapsing `open → uia:list` into 1 turn).
- **UIA `batch` example** (`src/tools.ts`): added a concrete `uia setValue → uia invoke → expect` example in the `batch` description to encourage batched desktop sequences.

### Verified
- Full test suite: **1,020 tests / 1,018 pass / 0 fail / 2 skipped**.

### Note on `v0.6.0` benchmark numbers
- The `−78.59%` round-trips / `−89.29%` latency / `−100%` screenshots numbers below were measured on an **isolated local tool-layer scripted benchmark (no LLM in loop)**. Real LLM (`deepseek-flash`) A/B results on T1–T4 showed **−15.8%** tool text bytes, **−8.0%** tool calls (T2: **−33.3%**), hot-session cache hit rate **94.50% → 95.34% (+0.84 pp)**, and verified honest screenshot fallback on Canvas (`T4`).

## 0.6.0 (2026-12-27)

### Added
- **Semantic delta diff engine** (`src/shared/delta.ts`): deterministic `+ / ~ / -` diffing for browser DOM `@ref` controls and Windows UIA trees (`diffControls`, `formatControlDelta`, `parseUiaElements`).
- **Perceptual hash & dirty-region bounding box** (`src/shared/perceptual.ts`): 8×8 luminance block hash (`computeBlockHash`, `hammingDistanceHex`, `perceptuallySimilar`) and thresholded minimal changed rect (`dirtyBoundingBox`, `expandDirtyRect`).
- **Event-driven browser fast loop** (`src/browser/fastLoop.ts`, `src/browser/page.ts`): idempotent read-only `MutationObserver` + `PageFastState` memory cache for 0ms clean `page_delta` reads and coalesced async prefetch.
- **Browser action chunking & delta tools** (`src/browser/pageBatch.ts`, `src/tools.ts`): new `page_delta` and `page_batch` tools (`open`/`click`/`type`/`press`/`scroll`/`wait`/`expect`/`eval`, `optional`, `outward: true` hard stop, trailing delta with 0 screenshots).
- **Upgraded desktop `batch`** (`src/desktop/batch.ts`, `src/tools.ts`): added local `expect` assertions (`title` / `text`), `optional: true` skipping, `outward: true` hard boundary stop (requires `confirm: true`), and `abortOnPopup` real new-window HWND detection.
- **Desktop `observe` mode & UIA `Value` emission** (`src/tools.ts`, `src/desktop/desktop.ts`, `src/desktop/win32.ps1`): exposed and validated `observe: "none" | "delta" | "crop" | "full"` on `desktop`; `UiaRow` now emits `ValuePattern` values (capped at 200 chars, pure ASCII, no BOM); rebuilt deterministic `wcu-win32-netfx.dll`.
- **Safe local micro-macros & A/B metrics** (`src/desktop/microMacro.ts`, `src/shared/benchMetrics.ts`): 4 built-in non-outward micro-macros (`dismiss-modal`, `focus-and-type`, `search-submit`, `uia-set-and-invoke`) and strict recorded-sample benchmark aggregator.
- **Prompt guidance update** (`src/instructions.ts`): steers agents toward `page_delta` / `page_batch` / `batch` + `observe: "none" | "delta"` first.

### Verified (Win11 VM, local tool-layer A/B benchmark)
- Round-trips: **−78.59%** (`t1: 6→1`, `t2: 4→1`, `t3: 4→1`)
- End-to-end tool latency: **−89.29%** (`t1: 1606→63ms`, `t2: 115→53ms`, `t3: 809→155ms`)
- Screenshots: **−100%** (`2/1/2 → 0/0/0`)
- Average response text bytes: **845.3B → 219.7B (−74.0%)**
- Desktop `observe` verified live: `none` (`90ms`, 0 PNG, 12B), `bogus` rejected loudly, `delta` (`337ms`, 0 PNG, `~ [1] Edit Note: alpha -> alphabeta`).
- Full test suite: **1,019 tests / 1,017 pass / 0 fail / 2 skipped**.

## 0.5.0 (2026-12-26)

### Added
- **Bundled Chromium runtime** (`src/browser/runtime.ts`, `vendor/chromium/manifest.json`): version-pinned Chromium headless shell (`159.0.8154.112`) with SHA-256 verification and isolated profile; system Edge/Chrome is used only when `EVOCU_BROWSER_ALLOW_SYSTEM=1` is set explicitly.
- **L3 foreground authorization** (`src/desktop/l3.ts`, `scripts/l3-authorize.ps1`): prompt tone + non-focus-stealing notification, 15s default-deny timeout, target/action/count/duration and once/session binding, state restore, full audit, secure-desktop fail-closed refusal (`L3_SECURE_DESKTOP`).
- **Child-session container (`session` mode)** with environment probe/repair, loopback preview bridge, preview FPS selector, and one-click stop.
- **Plugin status & diagnostics UI** (`状态检测` tab in `plugin/lib/client.js`, routes `GET /plugin-status`, `POST /browser/install`, `POST /quick-selftest`): runtime/build/DLL/browser checks, prebuilt Chromium hash verification & download/install button, latest selftest summary card, and isolated quick self-check runner.
- **Runtime vs saved mode fallback banner** in `DesktopModeControl` when DSH safely falls back `session`/`foreground` to `background` on boot.
- **Background modifier-key guidance & procedure preflight**: `backgroundModifierHint()` in `src/desktop/desktop.ts` adds zero-focus alternatives for common shortcuts (`ctrl+a/c/v/x/s/z`) while keeping `MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`; `preflightDesktopProcedure()` in `src/procedures/run.ts` flags modifier steps before replay in background mode.
- **Precompiled native DLL fast path** (`scripts/native-loader.ps1`, `scripts/build-native.ps1`) with deterministic builds and SHA-256/sourceHash verification for `win32`, `session`, and `takeover`.
- **Foreground prompt sound** (`plugin/lib/foreground-sound.mjs`, `scripts/generate-foreground-sounds.mjs`) with 3 built-in presets, custom WAV upload, and multi-tab deduplicated cue watcher.
- **Trace & visual diff tooling**: `trace export`, `trace distill`, `trace visual`, and CAS-backed screenshot diffing.
- **Background desktop primitives**: `displays`, `registry`, `prockill`, `notify`, `waitfor`, `batch`, plus `uia` controls and `EVOCU_IMAGE_EDGE`.

### Changed & Hardened
- **`Desk.Key` zero-foreground-impact**: removed `AttachThreadInput`, `SetKeyboardState`, and `Thread.Sleep(200)` from `src/desktop/win32.ps1`; single keys use pure `PostMessage`, modifier combos fail loudly with `MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`.
- **Removed global `WH_MOUSE_LL` hook** from `scripts/child-session-host.ps1` in favor of local rising-edge `GetAsyncKeyState(1)` polling only while the preview window is visible.
- **Safe boot mode resolution** (`resolveBootDesktopMode` in `src/desktop/modeFile.ts`): DSH startup respects `desktop-stopped` and never auto-launches `session` or `foreground` (falls back to `background` with `remember: false` without overwriting `desktop-mode.json`).
- **Selftest alignment**: `desktop-window` `shortcut` subcheck now verifies single-key `F9` delivery AND `ctrl+s` refusal (`MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`).
- **Unified version `0.5.0`** across `package.json`, `package-lock.json`, `plugin/package.json`, `server.json`, and `scripts/native/manifest.json`; removed unused legacy `native`/`ocr`/`clipboard` entries from `scripts/native/manifest.json`.
- **Code review hardening across 30+ files**: CSRF loopback `Host` checks, atomic temp writes, UTF-8 byte-safe scanning, fail-closed `secureDesktop`, `timingSafeEqual` hello key, certificate store `try/finally`, CSS `#AARRGGBB` color conversion, and Windows VM 11 acceptance verification.

### Fixed
- Fixed `tests/desktopModeControl.test.ts` stale boot assertion and `tests/fixtures/session-startup-guard-watch.ps1` live host PID collision (`Get-ProtectedProcessIds` stubbed in fixture).
- Fixed missing `?` in `/foreground-sound/audio` URL, `PerAppPanel` `session` labels, `lastGood` optimistic overwrite, and `desktop-mode.json` rollback handling.
