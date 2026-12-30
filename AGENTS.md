# AGENTS.md

给在本仓库里干活的编码代理看的说明。先读「红线」，再看你要碰的那一块。

## 这是什么

Windows 上的**电脑操作**能力，一份代码两种用法：

| 用法 | 入口 | 说明 |
| --- | --- | --- |
| DSH 插件 | `plugin/lib/index.js`（经 `plugin/cordis.patch.yml` 挂载） | 设置页、按应用策略、思考/审计浮窗外观 |
| MCP 服务 | `lib/cli.js`（bin `evolution-computer-use-win`） | stdio MCP，供任意 agent 客户端调用 |
| JS 库 | `lib/index.js` | 供别的程序直接嵌入 |

真正的“手”是本机 helper：`src/desktop/win32.ps1`。它逐行读 JSON 请求、逐行回 JSON 应答，把输入投给目标窗口而**不移动用户的鼠标键盘**。

浏览器这一半走**插件内置的 Chromium headless shell**：版本固定 159.0.8154.112，`vendor/chromium/manifest.json` 带 SHA-256 校验，独立 profile、默认无头，CDP 完全内置。系统 Edge/Chrome 只在显式 `EVOCU_BROWSER_ALLOW_SYSTEM=1` 时作为兜底，不是前提。运行时口径是 **Node 唯一主运行时 + 受管 Chromium 子进程**（外加本机 helper），不要再用旧的“单 Node 进程、无运行时依赖”说法。

首次自测的浏览器流程必须在内置 Chromium 下跑：`browser.status()` missing 或抛错记 **failed**（不 skip，附 code/detail/hint 修复建议）；文档没有默认程序只写 warning 并用 `scripts/document-viewer.ps1` 内置查看器回退，不判失败。L3 前台授权见 `src/desktop/l3.ts` 与 `scripts/l3-authorize.ps1`：只在确实必须真实前台输入时，先提示音 + 非抢焦点通知，15 秒超时默认拒绝，绑定 target/action/count/duration 与 once/session，执行后恢复现场、全程审计，拒绝只失败当前步骤。能力矩阵 L0–L3 见 `docs/design/capability-matrix.md`（不得宣称任意软件后台成功）。

## 红线

1. **改逻辑改 `src/`，不要改 `lib/`**。`lib/` 是 `npm run build` 的产物，构建会先整目录删掉再编译。
2. **后台模式不许抢焦点**：不调用 `SetForegroundWindow` / `SetFocus` / `AttachThreadInput` / `SendInput` 去“让输入生效”。要真实前台输入必须走前台模式并先征得用户同意，再走 L3 授权（提示音 + 非抢焦点通知，超时默认拒绝）。**唯一例外**：`desktop.ts` 的 `giveBack` 只在 `launch` / 从托盘唤起（`fromTray`）/ 打开文档（`openDocument`）等 ShellExecute 或程序自己抢了焦点之后，调用 helper 的 `refocus` 把用户原来的窗口还回去，且 `front == to` 时 helper 直接返回、不调用 `SetForegroundWindow`。后台 helper（不带 `-Pipe`/`-Key`）对 `rdrag`/`rclick`/`rtype`/`rkey`/`rscroll`/`rmove`/`rclose` 一律报错拒绝（`REAL_INPUT_FOREGROUND_ONLY`），真实鼠标键盘输入只在管理员前台 helper（带 `-Pipe`/`-Key`）或子会话 helper 里可用。
3. **不伪造成功**：拿不到窗口、控件、坐标、截图就报明确错误，绝不返回伪造的 0,0 或“已输入”。
4. **测试不许动用户的真实环境**：不投真实桌面输入、不清真实 `~/.evolution-computer-use` 的 arbiter marker、不删用户 profile；用临时目录/临时 `EVOCU_DATA_DIR` 隔离。
5. **只推 `fork`**（`thefreedoomdoor/evolution-computer-use-win`）。不推 `origin`、不 force push。允许 `npm publish`（2026-12-30 用户更新；发布前确认版本号与包内容，npm 包不含 Chromium 二进制）。

## 四条命令

```powershell
npm run typecheck                 # tsc --noEmit，先跑这个
npm run build                     # 先 rmSync(lib) 再 tsc，禁止与别的构建/测试并行
npm test                          # node --experimental-strip-types + node:test 全量
node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/desktopUiaInput.test.ts   # 单文件
```

- Node `>=22.16`，ESM，`moduleResolution: NodeNext`，`strict`。
- 全量基线（当前分支 feat/session-container，2026-12-26 起）：**1,000+ tests / 0 fail / 2 skipped**（以最新全量输出为准）。两个 skip 是需要真实环境的 live 用例（`ECU_EDGE_TEST`、`ECU_DESKTOP_TEST` 环境变量未设置时跳过）；其余用例在 Windows 上不应跳过。
- `build` 的 `rmSync(lib)` 会删掉正在运行的 DSH 正在加载的模块。用户 2026-12-22 长期授权：**改完 `src/` 后自动执行 `npm run build`，不用先问**；但不关闭/重启 DSH 宿主，重启由用户自己完成。

## 目录地图

| 路径 | 里面是什么 |
| --- | --- |
| `src/desktop/` | `win32.ps1`（helper：窗口/输入/截图/UIA）、`desktop.ts`（工具动作与文案）、`driver.ts`（把请求喂给 helper 并解析回复）、`turns.ts`（一次动作的租约与审计）、`l3.ts`（L3 前台授权：提示音/非抢焦点通知、超时默认拒绝、绑定与恢复、审计） |
| `src/browser/` | 内置 Chromium 无头浏览器运行时：`runtime.ts`（manifest/哈希校验、受管子进程、策略）、`browser.ts`（`page_*` 的 CDP 页面操作、独立 profile）；`edge.ts` 是系统 Edge/Chrome 的显式 fallback |
| `src/mcp/` | stdio MCP 服务的工具定义与传输 |
| `src/apps/`、`src/procedures/`、`src/inbox/` | 应用目录、学会的操作（回放/修复）、信箱汇总 |
| `src/` 根文件 | `plugin.ts`（DSH 插件接线）、`computer.ts`（Computer = 工具集 + 仲裁 + 浏览器）、`tools.ts`（工具说明与参数）、`policies.ts`（按应用前后台策略）、`appearance.ts`、`audit.ts`、`instructions.ts`、`selftest.ts`、`cli.ts`、`index.ts` |
| `plugin/` | DSH 侧：`locale/{zh,en}.json`（卡片标题 = `meta.title`）、`lib/client.js`（设置页，纯 JS 无构建链）、`lib/routes.js`、`lib/settings.js`、`lib/activity.mjs`、`icon.svg` |
| `scripts/` | `windows-takeover.ps1/.cs`（前台接管与浮窗绘制）、`native-loader.ps1`（预编译 DLL 快路径）、`scan-apps.ps1`、`selftest-*.ps1`、`verify-background.*`、`document-viewer.ps1`（内置文档查看器）、`l3-authorize.ps1`（L3 非抢焦点授权框） |
| `tests/` | 37 个文件，`tests/fixtures/` 放 PowerShell/C# 夹具 |
| `docs/design/` | 设计契约（`appearance.md`、`ui-automation.md`、`verification-background.md`、`bundled-chromium-runtime.md`、`l3-authorization.md`、`capability-matrix.md`、`distribution-readiness.md`）。验收报告与证据目录 `docs/design/acceptance/` 仅留本地（已 `.gitignore`，不入库）。 |
| `docs/experiments/` | 历史实验台账，只读参考 |

## 两套“手”的区别

- **`src/desktop/win32.ps1`**：幕后助手。自带 C#（`Add-Type` 编译），一个进程服务所有动作；后台模式用窗口消息，前台模式带 `-Pipe -Key` 走命名管道。错误出口统一归一化（`MethodInvocationException` 下钻），模型只看到干净句子。
- **`scripts/windows-takeover.ps1` + `.cs`**：前台接管与浮窗（思考框、审计框、横幅、指针覆盖层）的绘制宿主，需要管理员权限时用它。

改 helper 的 PowerShell/C# 时注意：**测试夹具会去生产文件里抽取原文再编译**（见下），改签名、改花括号、改字符串字面量都可能让夹具编译失败——这是有意的耦合，不要为了“让夹具过”而放宽生产断言。

## 测试怎么写

- 只用 `node:test` + `node:assert/strict`；不引新测试框架。
- `tests/fixtures/*.ps1` 常见套路：`Get-MatchingBrace` 扫描生产文件，抽出目标方法原文，塞进带桩的类里编译，断言方法与护栏（例如「不许出现 `SetForegroundWindow`」）。改生产方法名前先跑对应专项。
- 断言用**精确字符串**（`assert.equal`），错误文案本身就是对外契约；不要用 `includes` 放宽。
- 需要真实窗口的用例：起 WinForms 夹具、走真实 helper 子进程、结束时有界清理；非 Windows 直接 `t.skip`。
- 不联网、不启动真实浏览器 profile、不打真实桌面输入；假 CDP/假 driver 比真环境更受欢迎。
- 新增行为至少三件套：正向、边界、拒绝路径。改动既有文案要同步改所有引用它的断言。

## 安全不变量（改桌面/浏览器前必读）

- 后台输入走 `PostMessage`：不移动真实光标、不激活窗口、不改用户焦点；`Desk.Key` 已彻底移除 `AttachThreadInput` / `SetKeyboardState` / `Thread.Sleep(200)`，单键走纯 `PostMessage`，修饰键组合明确报 `MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND`（并附 UIA / paste / L3 / 子会话替代建议）。`src/desktop/win32.ps1` 须保持纯 ASCII 且无 UTF-8 BOM。
- 启动防误启：`resolveBootDesktopMode()`（`src/desktop/modeFile.ts`）遇 `desktop-stopped` 停机；保存为 `session` / `foreground` 时启动阶段安全回落到 `background`（`remember: false`，不覆写用户 `desktop-mode.json`）。
- 子会话宿主机（`scripts/child-session-host.ps1`）严禁安装全局 `WH_MOUSE_LL` 钩子；预览显隐时仅用本地 `GetAsyncKeyState(1)` 上升沿轮询。
- `uia`：独立 STA 线程 10 秒超时，超时**不报成功**而是「结果不确定，先 desktop shot 看一眼」；失效 `ref` 要求重新 `uia list`；不抢焦点。
- `uia` 动作用户关掉窗口算成功（返回「操作后这个窗口关掉了，窗口绑定已解除」）；`click`/`type`/`shot` 遇到窗口消失仍然报错。
- 浏览器动作默认走**内置 Chromium 无头 shell** 的独立 profile（`~/.evolution-computer-use/browser/...`）；系统 Edge/Chrome 仅在 `EVOCU_BROWSER_ALLOW_SYSTEM=1` 或设置页显式开启「临时借用本机 Edge/Chrome（独立 profile）」时作为 fallback。**唯一例外（2026-12-30 用户批准）**：用户在设置页把「浏览器来源」切到「系统默认浏览器（只读桥接）」并在风险弹窗确认后，可**只读、单标签**附加用户日常浏览器（只允许 `page_read`/`page_brief`/`page_location`/`page_extract`/`page_wait`/`page_shot`/`page_delta`；不点击、不输入、不执行脚本、不打开/切换/关闭标签页，不启动或修改其 profile，读取记审计并进入会话污点）。物理坐标证明失败时**照常执行、只记审计**，不编造屏幕位置。
- **L3 前台授权**（`src/desktop/l3.ts`）：只在必须真实前台输入时才走；先提示音 + 非抢焦点通知，超时默认拒绝；授权绑定 target/action/count/duration 与 once/session；执行后恢复现场并全程审计；拒绝只失败当前步骤；锁屏/UAC 安全桌面直接拒绝（`L3_SECURE_DESKTOP`）。
- 每个动作必须经 arbiter 拿租约、留审计；同窗口串行，未知结果不放行。

## 插件元数据

- 插件卡片标题/描述读 `plugin/locale/zh.json`、`en.json` 的 `meta.title` / `meta.description`（当前标题 `evolution-computer-use-win`）。改完刷新插件页，缓存顽固时完整重开 DSH。
- 补丁入口行显示模块名（`evolution-computer-use-win/plugin` 等），要改名得给每个入口补语言资源。
- 设置页是纯 JS（`plugin/lib/client.js`），没有构建步骤；改完直接刷新。

## Git 与文档

- 提交信息用 Conventional Commits（`fix(desktop): …`、`docs: …`、`chore(plugin): …`）。
- 分支：`main` 是主线；特性分支做完合回 `main` 再推 `fork`。`artifacts/` 与 `docs/design/acceptance/` 是本地运行日志/验收报告与证据，**不入库**。
- `PROJECT-CARDS.md` 记录已实现能力（F）、需求（R）与已完成任务，别手改结构，用 `project_cards` 工具维护。
- 用户向文档是 `README.md` / `README.en.md`；设计契约放 `docs/design/`。

## 已知坑

- **PowerShell 5.1 重定向默认 UTF-16**：`Out-File`/`>` 出来的日志要用 `-Encoding utf8`，否则读取时像二进制。
- 在 PowerShell 字符串里写**反引号**或裸 `---` 行会破坏解析（前者是转义符，后者被当成运算符）；写脚本用单引号 here-string，或改用 Node 写文件。
- `app.asar` 只能读、不能被 grep/native glob 直接访问；用 read 工具读，单次 `limit` ≤ 2000，长文件分段。
- DSH GUI 端口 GET 返回 **401** 是登录保护，不是服务挂了；Redline 预览代理是另一个端口（`/p/<url>` 返回 200）。
- `node` 装在 `D:\Program Files\nodejs\`，别硬编码 `C:\Program Files\nodejs`。
- 改了 `src/` 要 `npm run build`（按上面的长期授权自动执行，不用先问）并**完整重开 DSH**（宿主按模块缓存，刷新页面不够；重启由用户操作）。
- 测试里的临时目录用完要删；真实 `%TEMP%\helper.log`、`~/.evolution-computer-use/*` 不是你的垃圾场。
- 别在测试运行期断言真实默认 marker 的存在性——那会污染用户的输入仲裁状态。

## 提交前检查

1. `npm run typecheck` 退出码 0。
2. 相关专项通过（贴数字，不贴“应该没问题”）。
3. `npm run build` 0，再 `npm test` 全量全绿（仅 2 个 live skip，或明确说明新增用例数）。
4. `git diff --check` 无输出；`git status` 只剩你打算提交的文件。
5. 真机行为改动要在本地留存验收证据；没跑过的检查不要写成“已通过”。
