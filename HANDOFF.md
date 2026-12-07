# HANDOFF — evolution-computer-use-win

> 交接时间：2026-12-07 17:45（Asia/Shanghai）。新会话从第 2 节开始做，别从第 1 节重新调研。
> 仓库：`D:\evolution-computer-use`，分支 `main`，HEAD `1f75142`，与 `fork/main` 完全一致，工作树干净。

## 1. 一分钟现状

| 项 | 状态 |
| --- | --- |
| 主线代码 | `main`，含 UIA（UI Automation）能力，已合并（merge `a19911b`） |
| 门禁 | `typecheck` 0、`build` 0、全量 **241 tests / 239 pass / 0 fail / 2 skipped** |
| 最近交付 | UIA 真机验收（A23）、「uia 关窗算成功」修复（F4→F5→真机确认 F6）、工作区清理 + `AGENTS.md` |
| cyble 分支 | 多 Agent 虚拟指针，用户定性为**测试功能、已停更**，代码留在 `fork/cyble` `7d4b9cc`，**未合入 main**，不要再推进 |
| 已知缺陷 | 无阻断级；只有设计性限制（见第 9 节） |
| 远端 | `fork` = thefreedoomdoor/evolution-computer-use-win（唯一的推送目标）；`origin` = chenkezhen480/evolution-computer-use（上游，只读） |

## 2. 新会话开场清单（照做即可）

1. 读根目录 [AGENTS.md](AGENTS.md)——红线、命令、目录地图、已知坑都在里面，**先读它再改代码**。
2. `git -C D:/evolution-computer-use status --short` 确认干净；分支应为 `main`。
3. `npm run typecheck`，再看 `npm test` 尾部数字是否回到 241/239/0/2（首次跑约 10 秒，全量约 10–60 秒）。
4. 如果任务涉及真机行为：确认 DSH 宿主是**在最近一次 `npm run build` 之后**启动的（见第 6 节），否则加载的是旧 `lib/`。
5. 需要真机操作时，先 `desktop_mode` 切后台，再 `deep_ptc_tools({action:"load",names:["desktop"]})`，**下一 step** 才能调用 `desktop`（工具表按会话刷新，同 step 里 load 完立刻调用会 `unknown tool`）。

## 3. 这个项目是什么

Windows 上的电脑操作能力，一份代码三种用法：

| 用法 | 入口 | 说明 |
| --- | --- | --- |
| DSH 插件 | `plugin/lib/index.js`（Cordis 插件名 `evolution-desktop-mode`，包名 `evolution-computer-use-win`） | 设置页、按应用前后台策略、思考/审计浮窗外观、多鼠标开关 |
| MCP 服务 | `node lib/cli.js serve`（bin `evolution-computer-use-win`，默认子命令 `serve`） | stdio MCP，可用子命令：`serve / resume / routines / status / init` |
| JS 库 | `lib/index.js` | 供别的程序嵌入 |

真正的“手”是 `src/desktop/win32.ps1`：逐行读 JSON、逐行回 JSON，后台模式用窗口消息投递，不移动用户鼠标键盘；前台模式带 `-Pipe -Key` 走命名管道。浮窗与前台接管是另一套：`scripts/windows-takeover.ps1` + `scripts/windows-takeover.cs`。

## 4. 环境与安装（本机实测）

- Node：`D:\Program Files\nodejs\node.exe`（v24.21.0），npm 11.19.0。**别写 C 盘路径**。
- 依赖已装（`node_modules/` 在仓库里，28MB）；`lib/` 是产物，构建会先删再编。
- DSH 安装：`D:\harness-desktop\resources\app.asar\dsh\`，当前宿主 GUI `http://127.0.0.1:7816`（每次重开都会换端口，别写死）。
- 插件挂载方式：profile `C:/Users/freezingcold/.dsh/profiles/desktop/node_modules/evolution-computer-use-win` 是**指向本仓库的 Junction**；profile 的 `cordis.patch.yml` 里有一条 `name: evolution-computer-use-win`，config 里 `desktopMode: background`。
- 运行数据目录：`C:/Users/freezingcold/.evolution-computer-use/`（`apps-index.enc`、`activity.json`、`appearance.json`、`arbiter/`、`browser/`、`procedures/`）。这里的文件是用户状态，**不要清**。
- 插件卡片标题来自 `plugin/locale/{zh,en}.json` 的 `meta.title`，现在是 `evolution-computer-use-win`。

## 5. 命令速查

```powershell
npm run typecheck      # tsc --noEmit
npm run build          # 先 rmSync(lib) 再 tsc；宿主运行时它会短暂缺文件，别和测试并行
npm test               # node --experimental-strip-types + node:test
node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/desktopUiaInput.test.ts   # 单文件
node lib/cli.js status # MCP 侧状态；serve / routines / resume / init 同理
```

日志重定向必须 `Out-File -Encoding utf8`（PS 5.1 默认 UTF-16，读起来像乱码/二进制）。

## 6. 改了代码怎么生效（最容易踩）

1. `npm run build`（`lib/` 重建）。
2. **完整退出 DSH 再重开**——宿主按模块启动时加载，刷新页面无效；重开后 GUI 端口会变。
3. 只想改设置页外观（`plugin/lib/client.js`、`locale/*.json`）时不必重建 `lib/`，刷新插件页即可；缓存顽固再完整重开。
4. 判断端口是不是本 GUI：`GET /` 返回 **401** 是登录保护（正常），Redline 预览代理是另一个端口（`/p/<url>` 返回 200）。
5. 宿主会自起 arbiter broker（`DeepSeek Harness.exe -e "…net.createServer…"`）。**不要手动杀它**；只有当它处于 fenced（marker 与自己的 pipe 不符）且用户明确同意时才停。

## 7. 已经完成、可以直接依赖的能力

- **UIA（本次主要交付）**：`desktop` 工具新增 `action=uia`
  - `op=list`：`ref role "name" id=… [patterns] @x,y wxh`，默认 120、上限 300、深度 12，截断时首行写「只列了前 N 个」。
  - `op=invoke/setValue/select/toggle/expand/collapse/scrollIntoView`：独立 STA 线程 **10 秒超时**；超时报「结果不确定，先 desktop shot 看一眼」，**不报成功**。
  - 失效 ref 报「找不到编号为 X 的控件，界面可能变了，请重新 uia list」。
  - 动作用户关掉窗口时算成功：「已对「…」执行 …（操作后这个窗口关掉了，窗口绑定已解除。）」，不带截图（F5 修复）。
  - 真机事实：记事本/计算器/资源管理器可用；**Edge/Chromium 网页内容不进 UIA 树**（只有外壳），网页继续用 `page_*`（CDP）。
- **错误归一化**：helper 的 `MethodInvocationException` 逐层下钻，模型只看到干净句子。
- **测试体系**：37 个测试文件；PowerShell/C# 夹具**从生产文件抽取原文再编译**，改生产方法签名/花括号会让夹具报错——这是有意的耦合。
- **工作区**：无 `artifacts/`、无 `tools/` 草稿；验收证据在 `docs/design/acceptance/evidence/` 并纳入 git。

## 8. 分支与推送

| 分支 | 状态 | 说明 |
| --- | --- | --- |
| `main` | **活跃**，= `fork/main` | 唯一主线 |
| `feat/ui-automation` | 已合入 main（tip `ad55279`，合并提交 `a19911b`） | 可归档 |
| `cyble` | **冻结**（`7d4b9cc`） | 多 Agent 虚拟指针测试功能，用户已停更；值钱的提交：size-proof `856d01e`、A8 并发修复、Q7/Q8/Q9 |
| `develop`、`feat/desktop-mode-switch` | 旧分支（`25ac6e8`、`fc18429`） | 早于当前主线，别在上面继续开发 |

推送规则：只推 `fork`，不推 `origin`、不 force、不 `npm publish`；提交用 Conventional Commits；`artifacts/` 已加入 `.gitignore`，证据要进 `docs/design/acceptance/`。

## 9. 待办 / 可选改进（没有阻断项）

1. **补丁入口行仍是模块名**：插件面板里 `evolution-computer-use-win/plugin` 这类条目显示的是模块名而不是友好标题。要改得给每个入口补语言资源，非紧急。
2. **后台点击的物理限制**：Chromium/Electron/WinUI/Java 等只认真实输入的应用，后台 `PostMessage` 点击不生效（不是 bug）。工具已提示先试 `uia`，再不行请用户同意切前台。文档见 `AGENTS.md` 安全不变量一节。
3. **数据目录里有 40+ 个历史 `pointer-state-*.json`**（cyble 时期按 PID 生成，多数 15–28 字节的空状态）。可选择性清理，**但不要动 `arbiter/` 与 `apps-index.enc`**。
4. **项目卡 F4 与 F5 并存**：F4 是“已知缺陷”的历史记录，F5 是修复记录，读的时候以后者为准。
5. 若要做 cyble 的封装/合流，先让用户确认——目前明确“停止更新”。

## 10. 红线（改代码前必读）

1. 改逻辑改 `src/`，不改 `lib/`（`lib/` 是产物）。
2. 后台模式不许 `SetForegroundWindow`/`SetFocus`/`AttachThreadInput`/`SendInput`；要真实前台必须走前台模式并先获得用户同意。
3. 不伪造成功：拿不到窗口/控件/坐标就报明确错误，不返回假的 0,0。
4. 测试不投真实桌面输入、不清真实 arbiter marker、不删用户 profile；用临时目录/`EVOCU_DATA_DIR` 隔离。
5. 只推 `fork`。

## 11. 已知坑

- PowerShell 5.1 重定向默认 UTF-16 → 用 `-Encoding utf8`。
- PowerShell 字符串里的反引号、裸 `---` 行会破坏解析；写脚本用 here-string 或让 Node 写文件。
- `app.asar` 只能读、不能被 grep/native glob 直接访问；用 read 工具，单次 `limit` ≤ 2000。
- DSH GUI 端口 401 = 登录保护，不是故障。
- build 后必须完整重开 DSH，刷新不够。
- 子 Agent 的工具表在会话开始时定型：先切 `desktop_mode`，**再** `deep_ptc_tools load desktop`，下一个 step 才调用。
- 真实 `%TEMP%\helper.log`、`~/.evolution-computer-use/*` 不是垃圾场，别拿来当测试输出。

## 12. 关键文件索引

| 想改什么 | 去哪 |
| --- | --- |
| 工具动作与中文文案 | `src/desktop/desktop.ts`（`run.*`、`REAL_INPUT_ONLY`、`WindowGone`） |
| helper 协议 / 输入 / UIA / 截图 | `src/desktop/win32.ps1` |
| 工具说明与参数 schema | `src/tools.ts` |
| 动作租约、审计、横幅分工 | `src/desktop/turns.ts`、`src/audit.ts` |
| 浮窗外观与设置项 | `src/appearance.ts`、`plugin/lib/settings.js`、`docs/design/appearance.md` |
| 设置页 UI | `plugin/lib/client.js`（纯 JS，无构建链） |
| 插件卡片标题/描述 | `plugin/locale/zh.json`、`en.json` 的 `meta.title` |
| 浏览器/CDP | `src/browser/` |
| MCP 工具面 | `src/mcp/` |
| 浮窗绘制（C#） | `scripts/windows-takeover.cs` |
| 设计与验收文档 | `docs/design/`、`docs/design/acceptance/` |

## 13. 证据在哪

- UIA 验收：[docs/design/acceptance/ui-automation-2026-12-07.md](docs/design/acceptance/ui-automation-2026-12-07.md)（§1 交付、§2 门禁、§5 A23 真机、§6 限制、§7 F4 修复与真机确认）
- 原始证据：同目录 `evidence/2026-12-07-uia/`（门禁 4 份日志 + 两个子 Agent 报告 + `_raw.json` + 1 张截图，截图三张同 sha256 已去重）
- 设计契约：[docs/design/ui-automation.md](docs/design/ui-automation.md)
- 项目记录：`PROJECT-CARDS.md`（F1–F9、已归档任务）

## 14. 本次交接时的实况快照

- `git rev-parse HEAD` = `1f751424e67b05a7b205fa631382af076ccbfe0f`；`fork/main` 同值；`git status --short` 为空。
- 宿主：DSH GUI `http://127.0.0.1:7816`，profile `desktop`，宿主进程 `DeepSeek Harness.exe`。
- 门禁：typecheck 0 / build 0 / 全量 241 · 239 pass · 0 fail · 2 skipped。
- 未运行的后台任务：无。

> 新会话开场一句话模板：
> 「读 `D:/evolution-computer-use/HANDOFF.md` 与 `AGENTS.md`，确认 main 干净、门禁绿，然后做 ……」
