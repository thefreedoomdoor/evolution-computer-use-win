# evolution-computer-use-win

[English](README.en.md) | 简体中文

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.16-informational)](package.json)
[![Windows](https://img.shields.io/badge/desktop-Windows%2010%2F11-0078D4)](package.json)
[![MCP](https://img.shields.io/badge/protocol-stdio-6E4AFF)](https://modelcontextprotocol.io)

面向高确定性、可审计、省 Token 长任务的 **Windows 自进化自动化引擎**（DSH 插件 + stdio MCP 服务）。如果你只是想随便点点网页，轻量浏览器桥接插件就够了；如果你需要**高频复用、低成本重放、无人值守跑长任务不翻车**，才该用这个项目。

运行时为 **Node 唯一主进程 + 受管内置 Chromium 子进程**（固定版本 `159.0.8154.112`，独立 profile，默认无头；可选配 `bridge-ext/` 轻量 MV3 扩展按标签页桥接日常 Edge/Chrome）。npm 包**零运行时依赖**、不含 Chromium 二进制（tarball 约 1.5MB），安装/更新后首次启动在后台自动下载（可关）；离线安装器仍自带 Chromium。

## 核心亮点

- **零运行时依赖与供应链透明**：`dependencies` 为空（`package-lock.json` 仅含 5 个开发/类型包，无 `cross-spawn`）；历史 `0.5.0–0.7.x` 的传递依赖告警已随依赖树收口彻底清理。
- **无人值守工作台（v1.0.0）**：内置浏览器并发 Tab 池（默认 4 路、上限 8 路，零串台/空闲回收）、Routines 可视化调度（`interval` / `cron` / `quietHours` / 连续失败自动熔断与修复工单，`procedure_save` 后自动关单）、`evolution-computer-use-win doctor [--json]` 严格脱敏诊断、以及 `schemaVersion: 1` 无损迁移。
- **日常浏览器受控桥接（v0.10.0）**：可选 `bridge-ext/` MV3 扩展 + 回环 WebSocket Broker（默认关闭、默认只读、单标签授权、30 分钟 TTL、无痕窗口硬拒绝、密码/OTP/支付隐私幕布与 `handoff` 自动解除）。

- **四模式隔离运行**：隔离浏览器、L1 后台窗口、Win11 子会话容器、L3 前台授权；跨权限绝不静默自动升档。
- **高速低 Token 管线**：`page_delta` / `page_batch`、`MutationObserver` 快环内存缓存、语义增量与新增文字 diff、感知哈希脏区裁剪、桌面 `observe: "delta" | "none"` 与 UIA `batch`。
- **Prompt Cache 友好**：`--lazy-tools`（DSH 插件默认开启）展开后冻结 `tools/list`；在线修补与蒸馏复用 `procedure_save`，不膨胀工具列表。
- **自进化操作库与混合编排**：操作为可读 JSON 文件（保留 `.v<n>.json` 历史），支持 `computer_use` BM25 召回、`saveAs` / `{{vars.*}}`、`where: "mixed"` 浏览器+桌面混合流程，以及失败现场包 + 局部 `patch` / `fromTrace` 在线自愈。
- **视觉定位 2.0 与自动蒸馏（v0.9.0）**：多屏 / Per-Monitor DPI 与 `monitor` 截图；网页与桌面 `overlay: "som" | "grid"` 标框/网格（桌面 `click(mark)`、`zoom(cell)`，UIA+OCR 合并去重）；Procedure `ifExists` / `repeatUntil` / `onError` 控制流；走通的轨迹自动蒸馏为待审阅草稿（`procedures/_drafts/`），在设置页「操作审阅」批准入库。
- **实时可视化与零 LLM 审计**：顶部操作胶囊（含无头浏览器提示）、双击 `Esc` / 按钮急停、思考与审计浮窗、可选画中画缩略窗（`DwmRegisterThumbnail` + `IsIconic` 最新帧回退与点击落点淡出）、全屏截屏原子隐藏防套娃；所有护栏走 0ms 确定性规则，不引入额外审计模型。
- **自动化验证**：1,377 个 `node:test` 测试用例（1,375 通过 / 0 失败 / 2 个需真实环境的 live 用例默认 skip），CI 覆盖 `typecheck` 与全量测试。

> **演示占位**：后续可在此补入实测动图（如 `![高速网页批处理](docs/demo-web-batch.gif)`、`![纯后台操作桌面软件](docs/demo-desktop-bg.gif)`）。

## 四模式能力对照

| 模式 | 适用场景 | 是否抢焦点/键鼠 | 底层机制 | 权限与安全边界 |
| --- | --- | --- | --- | --- |
| **隔离浏览器**（`page_*`） | 网页检索、表单、登录态自动化 | 否（默认无头；可按需安装有头 GUI 观看） | 内置 Chromium `159.0.8154.112` + 内置 CDP + 独立 profile | 仅允许 `http(s)`/`about:blank`；禁止下载；顶部显示 `DSH正在操作专用浏览器` |
| **L1 后台**（`background`） | 普通 Win32 / WinForms 桌面软件 | 否（不激活窗口、不移真实光标） | `PrintWindow` / UIA / 纯 `PostMessage` | 拦截管理员窗口（`ELEVATED`）、浏览器内核/Java/Qt 等非后台目标及修饰键组合（`MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`） |
| **Win11 子会话**（`session`） | 需要真实输入但不想占用主桌面的任务 | 否（运行在独立虚拟桌面） | Windows Local Child Session + 动态 `RDPPort` | 依赖 `SessionEnv`/`UmRdpService` 等系统服务与账户密码（首次或 Autologon）；设置页提供诊断与一键修复 |
| **L3 前台**（`foreground`） | 游戏、UAC/管理员窗口或仅接受真实输入的程序 | 是（真实鼠标键盘） | 命名管道前台接管 + 浮窗绘制宿主 | 必须先获用户同意 + 提示音/非抢焦点 L3 授权（15s 超时默认拒绝）；锁屏/安全桌面直接拒绝（`L3_SECURE_DESKTOP`） |

## 快速上手

### 1. 安装（推荐最新版 DSH）

```powershell
# GitHub 简短命令安装（锁定已发布版本）
dsh plugin --profile desktop add thefreedoomdoor/evolution-computer-use-win#v0.9.0

# 或安装 Release 包（免 git、免构建；npm 包不含 Chromium，首次启动自动下载）
dsh plugin --profile desktop add "https://github.com/thefreedoomdoor/evolution-computer-use-win/releases/download/v0.9.0/evolution-computer-use-win-0.9.0.tgz"
```

安装完成后**完整重启 DSH**。npm 包不含 Chromium 二进制（解压后运行时约 230MB）：插件加载时若内置 Chromium 未安装且自动下载为开（默认开），会在后台自动下载并安装；完成后即可使用 `page_*`。

- **关闭自动下载**：设置页「状态检测」的「专用浏览器」卡片关掉「安装插件后自动下载内置浏览器」，或启动 DSH 前设置环境变量 `EVOCU_BROWSER_AUTO_INSTALL=0`。
- **手动安装 / 修复 / 卸载**：设置页「状态检测」可点「下载并安装 / 检查修复专用浏览器」；卸载点「卸载内置浏览器」（需二次确认）。也可在包目录执行 `node scripts/fetch-chromium.mjs`（卸载加 `--remove`）。
- **离线安装器**：`scripts/build-installer.ps1` 生成的 Inno 安装器仍自带 Chromium，不依赖首次下载。
- **本地开发**：`git clone` → `npm install` → `npm run build` → `dsh plugin --profile desktop add "link:$PWD"`。

> 未专门适配其他操作系统、其他 Agent 客户端或旧版 DSH。若此前装过独立的 `dsh-evolution-desktop-mode`，请先移除以免插件 id 冲突。

### 2. 日常使用

- **状态检测与浏览器窗口**：设置页「状态检测」可校验/安装/卸载内置 Chromium、开关安装后自动下载（下载中显示进度并轮询状态，失败显示原因并可重试）、查看最近自测摘要、运行快速自检，并按需安装/热切换有头图形界面 Chromium（保留同一 `profileDir` 与登录态）。
- **紧急停止**：双击 `Esc` 或点击顶部横幅右侧 **「停下」**，会立即中止 `page_batch`、桌面 `batch` 与 `procedure_run` 剩余子步骤并写入 `desktop-stopped`。
- **画中画缩略窗（PiP）**：入口位于顶部胶囊横幅左侧（与右侧「停下」物理隔离），默认收起，状态持久化到 `appearance.json`。鼠标穿透且纳入 `WDA_EXCLUDEFROMCAPTURE` 及整屏截图原子隐藏兜底。

## 工具总览（共 25 个）

- **网页（14 个）**：`page_open`、`page_read`、`page_delta`、`page_batch`、`page_click`、`page_type`、`page_press`、`page_scroll`、`page_wait`、`page_eval`、`page_shot`、`page_tabs`、`page_switch`、`page_close`。
  - `page_batch` 单轮连跑多步、默认末尾附控件与新增文字增量，优先使用 `expect` / 条件 `wait`。
  - `page_eval` 按 async 函数体执行，需显式写 `return`。
  - `page_shot` 支持 `overlay: "som" | "grid"`（`grid` 可选 `8x6` / `12x8`）瞬时标框/网格，返回编号索引。
- **操作库与检索（5 个）**：`computer_use`（BM25 召回分类与操作，分数接近返回 Top 3）、`procedure_run`（含回退最近 2 版与非外发失败修复现场包）、`procedure_save`（支持 `json` / `patch` / `fromTrace` 三选一，保留 `.v<n>.json` 历史）、`procedure_note`、`procedure_routines`；流程步骤支持 `ifExists` / `repeatUntil`（显式 `maxIterations`，内禁 `outward`）/ `onError`（`stop` / `skip` / `repair`）控制流，走通轨迹自动蒸馏到 `procedures/_drafts/` 供「操作审阅」批准。
- **桌面控制（4 个）**：`desktop`（支持 `observe: "none" | "delta" | "crop" | "full"`、`overlay: "som" | "grid"` + `grid`/`monitor`、`click(mark)`、`zoom(cell)` 及 `uia`/`clipboard`/`paste`/`displays`/`registry`/`prockill`/`notify`/`waitfor`）、`batch`（支持 UIA 组合、`expect`/`optional`/`outward`/`abortOnPopup`/`verify:false`）、`inspect_window`、`desktop_mode`。
- **辅助（2 个）**：`init`（扫描软件并加密写入 `apps-index.enc` + 运行首次自测）、`inbox_read`。

<details>
<summary>常用环境变量与本地数据文件</summary>

### 常用环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `EVOCU_DATA_DIR` | `~/.evolution-computer-use` | 数据根目录（测试隔离用） |
| `EVOCU_LAZY_TOOLS` | 插件默认 `1` | 懒加载工具清单，展开后冻结 `tools/list` |
| `EVOCU_IMAGE_EDGE` | `1024` | 截图长边像素上限（256–2048） |
| `EVOCU_BROWSER_ALLOW_SYSTEM` | `0` | 仅显式设为 `1` 时允许回退系统 Edge/Chrome |
| `EVOCU_BROWSER_AUTO_INSTALL` | `1` | 设为 `0` 时禁用安装/更新插件后的后台自动下载内置 Chromium |
| `EVOCU_BROWSER_PROXY` | 空 | 专用浏览器代理（`http`/`https`/`socks4`/`socks5`） |
| `EVOCU_FORCE_HIDE_OVERLAYS` | `0` | 设为 `1` 时整屏截图强制原子隐藏浮层 |
| `EVOLUTION_CU_NO_AUTO_INIT` | `0` | 跳过启动自动扫描与自测 |
| `EVOCU_ACTIVITY_FILE` / `EVOCU_AUDIT_DIR` | 数据目录下 | 覆盖浮窗状态或审计目录 |

### 数据目录关键文件（`<data>`）

| 路径 | 用途 |
| --- | --- |
| `browser/`、`chromium-headed/` | 独立无头 profile 与按需安装的 GUI Chromium |
| `procedures/` | 分类目录、操作 JSON、`.v<n>.json` 历史与 `目录.md` |
| `apps-index.enc`、`messages.jsonl` | AES-256-GCM 加密软件表与消息记录 |
| `appearance.json` | 横幅、思考/审计浮窗及 `pip` 开关持久化 |
| `app-policies.json` | 按应用策略（支持 `mode` 与 `maxMode` 上限） |
| `desktop-mode.json`、`desktop-stopped` | 运行模式与急停标记（`session`/`foreground` 启动时安全回落 `background`） |
| `browser-ui.json`、`foreground-sound.json` | 有头/无头、自动下载（`autoInstall`）、浏览器来源（`source`/`systemFallback`/`bridge`）、前台授权提示音设置 |
| `owned-child-sessions.json`、`session-control.json`、`session-preview-control.json` | 子会话归属与回环控制桥描述 |
| `desktop.lock`、`overlay.lock` | 跨进程桌面互斥锁与浮窗单实例锁 |
| `handoff.json`、`handoff-control.json` | 人工盲接管（handoff）等待态与设置页「继续/取消」回传（结束即清理） |
| `audit/` | 23 字段 `audit-YYYY-MM-DD.jsonl`、9 列 `audit-live.tsv`、紧凑 `.trc(.gz)` 与 CAS 截图 |
| `init-report.json` / `.md`、`startup-report.json` | 自测报告与启动摘要 |

</details>

## 架构、安全边界与排障

- **并发与防误触**：同进程 `pageQueue` 串行化 `page_*`；跨进程 `desktop.lock`（原子创建 + token 防 PID 复用 + 心跳续租，等待 L3 授权弹窗时不持锁）防止定时任务与交互任务交错键鼠，冲突报 `DESKTOP_BUSY`。
- **确定性权限围栏**：`app-policies.json` 支持 `maxMode`；超上限报 `POLICY_CEILING_EXCEEDED`。不自动从后台/子会话静默切到前台。
- **审计回溯**：`audit/` 与 `audit-live.tsv` 自动附加耗时 `ms`、错误码与策略标签（保持 23 字段 JSONL 与 9 列 TSV 格式兼容），不记录输入明文与页面正文。
- **常见边界与恢复**：
  - `ELEVATED` / `REAL_INPUT_ONLY` / `MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`：按报错提示改用 `uia`、`paste`、`page_*`、子会话或经用户确认的 L3 前台模式。
  - `BROWSER_RUNTIME_*`：检查杀软/代理拦截，或执行 `node scripts/fetch-chromium.mjs --verify` / 到设置页重装专用浏览器；卸载后使用 `page_*` 会报缺少运行时（`BROWSER_RUNTIME_BINARY_MISSING`），点设置页「下载并安装专用浏览器」或运行 `node scripts/fetch-chromium.mjs` 即可恢复。
  - `L3_SECURE_DESKTOP`：锁屏或 UAC 安全桌面下直接拒绝，解锁或处理弹窗后重试。
  - **精简版 Win11 子会话**：若提示服务缺失或断连，到设置页「子会话环境」执行检查与一键修复（恢复 `SessionEnv` / `UmRdpService` / `LanmanServer` / `VaultSvc` 并校验 `LocalMachine\Remote Desktop` 证书库）。

## 开发与校验

```powershell
npm run typecheck
npm run build
npm test
git diff --check
```

改动 `src/desktop/win32.ps1` 或 `scripts/windows-takeover.cs` 的已编译 C# 部分后需运行 `scripts/build-native.ps1` 重建原生 DLL；`win32.ps1` 与 `child-session-*.ps1` 须保持纯 ASCII 无 BOM。

## 基准（EvoCU-Bench）

工具层 9 题（A 浏览器 / B 桌面 / C 混合 / D 自进化 / E 安全）在隔离靶场里确定性复现，一条命令：

```powershell
npm run bench    # 等价于 node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/run.ts
```

最近一次 Windows 宿主实测（2027-01-01，Node v24.21.0，v0.9.0）：**9/9 PASS**，合计耗时 12.7s，工具返回负载 24,873 字符 / 估算 6,222 tokens（`Math.ceil(字符/4)`，确定性估算，不是真实模型 tokenizer 计数）；T1 100/100（11 轮、0 图）、T5 mixed 回放 1,179ms、T6 回放 61ms vs 基线 788ms（-92%）、T7 双坑串行修复 + `.v1/.v2` 备份通过；零焦点抢占 / 零剪贴板变更 / 审计金丝雀零泄露。逐题表、口径与四模式矩阵见 [`bench/evocu-bench/RESULTS.md`](bench/evocu-bench/RESULTS.md)；真实 LLM 的轮次/Token 对照见 [`bench/evocu-bench/AGENT_TASKS.md`](bench/evocu-bench/AGENT_TASKS.md)。手动 CI：`.github/workflows/bench.yml`（`workflow_dispatch`）。
## 更新记录

完整发布历史与实测基准见 [CHANGELOG.md](CHANGELOG.md)。

- **当前版本（`v0.9.0`）**：视觉定位 2.0（多屏 Per-Monitor DPI 与 `monitor` 截图；网页/桌面 `overlay: "som" | "grid"` 标框与网格，桌面 `click(mark)` / `zoom(cell)`，UIA+OCR 合并去重）；Procedure 控制流 `ifExists` / `repeatUntil` / `onError`；后台自动蒸馏与「操作审阅」待批准草稿（`procedures/_drafts/`）；修复 Windows 上 headless 浏览器启动弹出可见控制台窗口（改由隐藏 PowerShell 助手 `Start-Process -WindowStyle Hidden` 启动，宿主退出后仍存活可接管）。
- **上一版本（`v0.8.1`）**：修复 L3 前台模式启动失败（提权助手连上命名管道后被误判为“已停止”，`desktop_mode foreground` 必失败）；启动失败明确区分用户停止 / 提权助手启动崩溃 / 命名管道握手超时并补诊断日志；L3 授权框按实际字体与文本自适应尺寸，按钮不再被裁；顺带修复跨年失效的审计清理测试。
- **上一版本（`v0.8.0`）**：自进化引擎 2.0（脏会话保存桌面/outward/script 操作先落**草稿**，设置页「操作审阅」看 diff 批准/拒绝；保存时选择器体检 + `testId` 锚点；`handoff` 人工盲接管步骤与隐私态）；桌面感知补齐（零依赖 **WinRT OCR**：`desktop` 新增 `locate_text` / `click_text` / `shot ocr:true` 文字布局，`inspect_window` 给 OCR 指引；桌面步骤语义锚点 `automationId/controlType+name/OCR 文本` 优先、坐标兜底，`DESKTOP_STATE_CHANGED` 过期状态拒绝）；**浏览器来源**设置页可选「专用浏览器」或「系统默认浏览器（只读单标签桥接，切换时弹仿 DSH 完全权限风险确认框）」，专用浏览器下可勾选临时借用本机 Edge/Chrome；下载器支持镜像源与 HTTP Range 断点续传；DSH 冲突检测与一键停用本插件；EvoCU-Bench 增加工具返回负载字符/估算 tokens 与公开 `RESULTS.md`。
- **更早版本（`v0.7.0`）**：桌面互斥锁与子步骤急停、`fs.watch` 浮窗刷新与整屏隐藏兜底、画中画缩略窗（PiP）、思考框/审计框/顶部胶囊三框同进退、BM25 检索与 `saveAs` / `{{vars.*}}` / `mixed` 流程、失败修复现场包与 `procedure_save(patch/fromTrace)`、全工具审计耗时/错误码与 UIA/`procedure_run` 脱敏、`desktop(open, path/file, observe="delta"|"none")` 及文档重构。
- **更早版本（`v0.6.4`）**：精简版 Win11 子会话环境诊断与一键修复、`child-session-host.ps1` 动态 `RDPPort` / `Reset-RdpClientState` / `ID=1026` 快速失败、设置页预览防连点。

## 许可与致谢

MIT。合并自 [chenkezhen480/evolution-computer-use](https://github.com/chenkezhen480/evolution-computer-use) 与 [Yu-tao-Li/dsh-computer-use-win](https://github.com/Yu-tao-Li/dsh-computer-use-win)，详见 [NOTICE.md](NOTICE.md)。由 [thefreedoomdoor](https://github.com/thefreedoomdoor) 维护。
