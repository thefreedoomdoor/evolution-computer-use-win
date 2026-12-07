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

## 红线

1. **改逻辑改 `src/`，不要改 `lib/`**。`lib/` 是 `npm run build` 的产物，构建会先整目录删掉再编译。
2. **后台模式不许抢焦点**：不调用 `SetForegroundWindow` / `SetFocus` / `AttachThreadInput` / `SendInput` 去“让输入生效”。要真实前台输入必须走前台模式并先征得用户同意。
3. **不伪造成功**：拿不到窗口、控件、坐标、截图就报明确错误，绝不返回伪造的 0,0 或“已输入”。
4. **测试不许动用户的真实环境**：不投真实桌面输入、不清真实 `~/.evolution-computer-use` 的 arbiter marker、不删用户 profile；用临时目录/临时 `EVOCU_DATA_DIR` 隔离。
5. **只推 `fork`**（`thefreedoomdoor/evolution-computer-use-win`）。不推 `origin`、不 force push、不 `npm publish`。

## 四条命令

```powershell
npm run typecheck                 # tsc --noEmit，先跑这个
npm run build                     # 先 rmSync(lib) 再 tsc，禁止与别的构建/测试并行
npm test                          # node --experimental-strip-types + node:test 全量
node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/desktopUiaInput.test.ts   # 单文件
```

- Node `>=22.16`，ESM，`moduleResolution: NodeNext`，`strict`。
- 全量基线（当前 main）：**241 tests / 239 pass / 0 fail / 2 skipped**。两个 skip 是「非 Windows」用例，在 Windows 上不应出现第三种跳过理由。
- `build` 的 `rmSync(lib)` 会删掉正在运行的 DSH 正在加载的模块；宿主在使用时先问，别自己删。

## 目录地图

| 路径 | 里面是什么 |
| --- | --- |
| `src/desktop/` | `win32.ps1`（helper：窗口/输入/截图/UIA）、`desktop.ts`（工具动作与文案）、`driver.ts`（把请求喂给 helper 并解析回复）、`turns.ts`（一次动作的租约与审计） |
| `src/browser/` | 专用浏览器（独立 profile）、CDP 页面操作 `page_*` |
| `src/mcp/` | stdio MCP 服务的工具定义与传输 |
| `src/apps/`、`src/procedures/`、`src/inbox/` | 应用目录、学会的操作（回放/修复）、信箱汇总 |
| `src/` 根文件 | `plugin.ts`（DSH 插件接线）、`computer.ts`（Computer = 工具集 + 仲裁 + 浏览器）、`tools.ts`（工具说明与参数）、`policies.ts`（按应用前后台策略）、`appearance.ts`、`audit.ts`、`instructions.ts`、`selftest.ts`、`cli.ts`、`index.ts` |
| `plugin/` | DSH 侧：`locale/{zh,en}.json`（卡片标题 = `meta.title`）、`lib/client.js`（设置页，纯 JS 无构建链）、`lib/routes.js`、`lib/settings.js`、`lib/activity.mjs`、`icon.svg` |
| `scripts/` | `windows-takeover.ps1/.cs`（前台接管与浮窗绘制）、`native-loader.ps1`（预编译 DLL 快路径）、`scan-apps.ps1`、`selftest-*.ps1`、`verify-background.*` |
| `tests/` | 37 个文件，`tests/fixtures/` 放 PowerShell/C# 夹具 |
| `docs/design/` | 设计契约（`appearance.md`、`ui-automation.md`、`verification-background.md`）与验收记录 `docs/design/acceptance/`（证据在其 `evidence/` 子目录，纳入 git） |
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

- 后台输入走 `PostMessage`：不移动真实光标、不激活窗口、不改用户焦点；因此**点击**在 Chromium/Electron/WinUI 等“只认真实输入”的应用里可能无效——`REAL_INPUT_ONLY` 命中时先建议 `uia`，仍不行再请用户同意切前台。
- `uia`：独立 STA 线程 10 秒超时，超时**不报成功**而是「结果不确定，先 desktop shot 看一眼」；失效 `ref` 要求重新 `uia list`；不抢焦点。
- `uia` 动作用户关掉窗口算成功（返回「操作后这个窗口关掉了，窗口绑定已解除」）；`click`/`type`/`shot` 遇到窗口消失仍然报错。
- 浏览器动作走独立 profile（`~/.evolution-computer-use/browser/...`），从不动用户自己的浏览器；物理坐标证明失败时**照常执行、只记审计**，不编造屏幕位置。
- 每个动作必须经 arbiter 拿租约、留审计；同窗口串行，未知结果不放行。

## 插件元数据

- 插件卡片标题/描述读 `plugin/locale/zh.json`、`en.json` 的 `meta.title` / `meta.description`（当前标题 `evolution-computer-use-win`）。改完刷新插件页，缓存顽固时完整重开 DSH。
- 补丁入口行显示模块名（`evolution-computer-use-win/plugin` 等），要改名得给每个入口补语言资源。
- 设置页是纯 JS（`plugin/lib/client.js`），没有构建步骤；改完直接刷新。

## Git 与文档

- 提交信息用 Conventional Commits（`fix(desktop): …`、`docs: …`、`chore(plugin): …`）。
- 分支：`main` 是主线；特性分支做完合回 `main` 再推 `fork`。`artifacts/` 是本地运行日志/临时证据，**不入库**；要留证据就放 `docs/design/acceptance/<主题>-<日期>.md` + `…/evidence/<主题>/`。
- `PROJECT-CARDS.md` 记录已实现能力（F）、需求（R）与已完成任务，别手改结构，用 `project_cards` 工具维护。
- 用户向文档是 `README.md` / `README.en.md`；设计契约放 `docs/design/`。

## 已知坑

- **PowerShell 5.1 重定向默认 UTF-16**：`Out-File`/`>` 出来的日志要用 `-Encoding utf8`，否则读取时像二进制。
- 在 PowerShell 字符串里写**反引号**或裸 `---` 行会破坏解析（前者是转义符，后者被当成运算符）；写脚本用单引号 here-string，或改用 Node 写文件。
- `app.asar` 只能读、不能被 grep/native glob 直接访问；用 read 工具读，单次 `limit` ≤ 2000，长文件分段。
- DSH GUI 端口 GET 返回 **401** 是登录保护，不是服务挂了；Redline 预览代理是另一个端口（`/p/<url>` 返回 200）。
- `node` 装在 `D:\Program Files\nodejs\`，别硬编码 `C:\Program Files\nodejs`。
- 改了 `src/` 要 `npm run build` 并**完整重开 DSH**（宿主按模块缓存，刷新页面不够）。
- 测试里的临时目录用完要删；真实 `%TEMP%\helper.log`、`~/.evolution-computer-use/*` 不是你的垃圾场。
- 别在测试运行期断言真实默认 marker 的存在性——那会污染用户的输入仲裁状态。

## 提交前检查

1. `npm run typecheck` 退出码 0。
2. 相关专项通过（贴数字，不贴“应该没问题”）。
3. `npm run build` 0，再 `npm test` 全量回到 241/239/0/2（或明确说明新增用例数）。
4. `git diff --check` 无输出；`git status` 只剩你打算提交的文件。
5. 真机行为改动要在 `docs/design/acceptance/` 留证据；没跑过的检查不要写成“已通过”。
