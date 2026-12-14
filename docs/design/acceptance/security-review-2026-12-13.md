# 安全审查与红线例外记录（2026-12-13）

只读审查 `evolution-computer-use-win` 后形成的结论与处置。审查覆盖 `src/`（含 `src/desktop/win32.ps1` 这只“手”）、`plugin/lib/`、`scripts/`、`tests/` 抽样与 `docs/` 抽查。

- **本轮已修复**：插件本机写接口的跨站防护、审计不再持久化键入内容、点击坐标边界。
- **按设计与权衡保留**：后台 `open` 归还焦点、后台 `Key` 用 `AttachThreadInput`、全局键盘钩子等，下面逐条记录理由（并作为 `AGENTS.md` 红线 #2 的**受控例外**）。
- **后续建议**：其余中低风险项。

---

## 一、本轮代码修复

| 项 | 位置 | 处置 |
| --- | --- | --- |
| 本机写接口可被 CSRF（切模式到 foreground→UAC、传字体、删文件） | `plugin/lib/routes.js`（`sameOrigin` + `guarded`）；测试 `tests/pluginRoutes.test.ts` | 写接口（非 GET/HEAD/OPTIONS）在 `Sec-Fetch-Site: cross-site/same-site`、或 `Origin` 与 `Host` 不符、或 `Origin: null` 时返回 403；只读 GET 不受影响，无来源头的非浏览器客户端仍可写。 |
| 审计日文件明文持久化键入内容（可能是密码/私聊） | `src/audit.ts` `concealText()` + `record()` 的 `text` 字段；测试 `tests/audit.test.ts` | 落盘改写字数提示 `‹已隐去 N 字›`，不写字符；`detailOf`（审计窗）仍只显示“输入 N 个字”，与既有 `recent()`“只记做了什么、不记打了什么”的原则一致。 |
| 点击坐标边界差一像素 | `src/desktop/desktop.ts` `onWindow()`；测试 `tests/desktop.test.ts` | `x > width` 改 `x >= width`（像素下标 0..宽-1），`y` 同。 |
| `page_eval` 描述误导（“碰不到电脑上的文件”） | `src/tools.ts` `page_eval` description | 改为如实说明：读不到本机文件，但可读页面 DOM/cookie/localStorage 并以已登录身份发请求，提示勿在此 profile 登录敏感账号。 |
| 审计把页面/信箱/剪贴板内容写进日文件 | `src/audit.ts` `concealResult()`；`tests/audit.test.ts` | `page_read`/`page_eval`/`inbox_read` 与 desktop `clipboard` 的 result 只写 `‹内容已隐去 N 字，不入审计›`；普通动作结果照旧。 |
| 回放盲点像素坐标、窗口变了可能点到别处 | `src/tools.ts` `runStored()` + `procedure_run` 的 `confirm` 参数；`tests/desktopProcedure.test.ts` | `where` 为 desktop/screen 且（含旧版本）有 `outward` 步骤时，必须带 `confirm:true` 才回放，否则拒绝并列出会外发的步骤、一步都不跑。 |
| `messages.jsonl` 明文保存私聊内容 | `src/procedures/messages.ts`；`tests/messagesSink.test.ts`、`tests/computerModule.test.ts` | 每条记录用既有 AES-GCM（`src/apps/crypto.ts`，密钥按机器身份派生）逐行加密后落盘，旧明文行仍能读；超过 16MB 轮转到 `<file>.1`；同一 id 仍只记一次（含轮转副本）。 |

对应提交：`fix(plugin): reject cross-site writes…`、`fix(desktop): reject click coordinates…`、`fix(audit): never persist what the agent typed`、`fix(audit): keep page/inbox/clipboard content out of the log`、`fix(procedures): require confirm before an outward desktop replay`、`fix(messages): encrypt and rotate the message log`。

---

## 二、按设计/权衡保留（含红线例外声明）

### E1. 后台 `open` 之后归还焦点（`SetForegroundWindow` / `AttachThreadInput` / `keybd_event`）
- 位置：`src/desktop/desktop.ts` `giveBack()` → `refocus` 动作；`src/desktop/win32.ps1` `Refocus()`（`AttachThreadInput` 后 `keybd_event(0,0,0,0)` 再 `SetForegroundWindow`）。
- 为什么存在：后台 `open` 一个没开的程序 / 从托盘唤起时，`ShellExecute` 或程序自己会把新窗口带到前台。`giveBack` 是把**用户原本的前台窗口**要回来，属于“归还”，不是“抢”。
- 为什么不算越界：`Refocus` 开头 `if (GetForegroundWindow() == to) return true;`——焦点没被抢走时**根本不会调用** `SetForegroundWindow`；只有确实被抢走才归还，且调用方 `giveBack` 会复核 `list().foreground` 是否已回到原窗口，未成功最多重试 3 次。
- **红线例外结论**：这是后台模式下唯一会改变前台窗口的路径，**限定为“把被 ShellExecute/程序自己抢走的焦点还回去”**。`AGENTS.md` 红线 #2“后台不许抢焦点”按此解释：不得为“让输入生效”而抢前台；归还用户原本的焦点不属于此列。后续若要彻底消除，需要改成不激活的启动方式（`ShowWindow(SW_SHOWNOACTIVATE)` / `SetWindowPos(...SWP_NOACTIVATE)`，避免 `ShellExecute` 到前台），属于启动机制改造，非本轮范围。

### E2. 后台 `Key()` 使用 `AttachThreadInput` + `SetKeyboardState`
- 位置：`src/desktop/win32.ps1` `Key()`（`AttachThreadInput(me, thread, true)`、`SetKeyboardState`、末尾 detach）。
- 为什么存在：向目标窗口投递 `Ctrl+…` 组合键时，`PostMessage` 投出的 `WM_KEYDOWN` 读不到修饰键状态，需要让目标线程的输入队列看到 Ctrl 按下。
- 为什么不算越界：不改前台、不移动指针；只在投递期间 attach 目标**自身**线程并在 `finally` 里 detach、恢复键状态。
- 局限（如实记录）：跨完整性（目标是管理员进程）时 `AttachThreadInput` 会失败，退化为只投修饰符消息，组合键可能**静默不生效**。
- **红线例外结论**：`AGENTS.md` 红线 #2 列举了 `AttachThreadInput`，此处按“不抢焦点、只为让投递的按键被正确解读、且恢复现场”记为例外。后续可评估是否有不 attach 的替代。

### E3. 全局低级键盘钩子（停止键）
- 位置：`src/desktop/win32.ps1` 的 `Run()` 安装 `SetWindowsHookEx`（id 13 = `WH_KEYBOARD_LL`），`Keys()` 只识别“半秒内两次 ESC”，其余 `CallNextHookEx` 原样放行。
- 权衡：能力上可观察全系统按键（最小权限问题），但代码只读 ESC、不记录其它键。
- 建议（后续）：改用 `RegisterHotKey` 只注册 ESC 单键，避免全局钩子。

---

## 三、其余确认问题与后续建议

- **H3 残余（敏感数据）**：审计 `result` 已对页面/信箱/剪贴板内容脱敏，`messages.jsonl` 已逐行加密+轮转（见上）。仍**未**处理：`plugin/lib/activity.mjs` 的 `activity.json` 明文含 reasoning（这是思考浮窗的数据源，去掉 reasoning 会破坏该功能 → 需要的是收紧文件 ACL/退出清理，而非删除字段），以及 `src/procedures/library.ts` 的操作文件存 `type.text` 字面密码。说明：操作库**没有删除 API**（只有保存/版本），所以“删除时清理 `.v*`”暂无入口，属误报。建议：activity 收紧权限、保存操作时对疑似密钥脱敏。
- **M4 `init` 自测触碰真实程序**（`src/selftest.ts`）：`selftest` 会打开真实 `notepad.exe`、用默认程序打开临时文档。多数动作针对专用 HUD 夹具窗口、`close` 关闭的是被 adopt 的窗口而非任意前台，但确实启动/关闭真实程序。建议：全程隔离夹具、`close` 前校验 hwnd 属于本测试、默认可关闭真实输入项。
- **M5 过程回放**（`src/procedures/run.ts`）：`script` 步骤可执行任意 JS。**已加**：含 `outward` 步骤的 desktop/screen 回放必须 `confirm:true`；`DesktopProcedure` 新增可选 `window{exe,title}` 指纹，保存时按首步 `open` 匹配保守采集，回放 `open` 后校验、程序不符就拒绝（见 2026-12-14 升级）。**仍缺**：窗口尺寸指纹、`script` 步骤限能力/签名。
- **M6 浏览器 CDP 本地调试端口**（`src/browser/edge.ts`）：**已修竞态**——`runningPort` 不再无条件删除 `/json/version` 暂未应答的端口文件，只删除超过 30 秒的陈旧文件，避免把“刚启动、只是还没应答”的浏览器当死掉（`tests/computerEdge.test.ts`）。**仍存**：`--remote-debugging-port=0` 绑 `127.0.0.1` 无鉴权，本机同用户进程可读 `DevToolsActivePort` 控制该 profile（CDP 本身无鉴权，属本地威胁模型）；建议收紧 profile 目录 ACL 并在文档注明。
- **M7 重复审计（已排除）**：`src/computer.ts` 的 `auditedTool` 开头 `if (name === 'desktop') return;`，桌面动作只由 `turns` 记一次；原先的“疑似重复”不成立。
- **L2 `PostMessage` 返回值被忽略**（`src/desktop/win32.ps1` `Click`/`Type`）：对管理员/现代应用可能静默失败；已由截图 diff 提示（`src/desktop/desktop.ts` `shot()`“画面和上一步一模一样→可能没生效”）缓解，属启发式。
- **L4 上传字体交给 GDI 解析**（`src/desktop/win32.ps1` `Uploaded()`；上传入口 `plugin/lib/routes.js`）：字体解析器是内存破坏面。**投递面已被本轮 CSRF 防护缩小**（跨站 POST 被拒）；仍建议在低权限/独立进程解析或更严校验。
- **L6 `batch` 最多 25 步无逐步校验**（`src/desktop/batch.ts`）：设计取舍，建议文档强调只放“确定”步骤、避开破坏性操作。
- **L7 `hold` 最长 10 秒且按住期间不可中断**（`src/desktop/desktop.ts` `MAX_HOLD_SECONDS`）：已由注释说明。

---

## 四、红线与安全不变量核对

- 后台 click/scroll/move/drag 走 `PostMessage`，不移动真实光标、不激活窗口：**符合**。
- 真实输入（`rclick/rtype/rkey/…`）仅在前台模式（`src/desktop/screen.ts`）使用：**符合**。
- 拿不到窗口/坐标/截图时报明确错误、未发现伪造 `0,0`：抽查**符合**。
- 测试隔离：`tests/` 用 `EVOCU_DATA_DIR`/`EVOCU_AUDIT_DIR`/`EVOCU_POLICIES_FILE` 临时目录：**符合**；`selftest` 属产品自测、非测试套件（见 M4）。
- 会主动改变前台/输入队列的三处（E1/E2/E3）已在上文登记为**受控例外**及其边界与理由。

---

## 五、验证记录

本轮改动均经以下门禁（详见各提交）：

- `npm run typecheck`：0。
- `npm run build`：0（改 `src/` 后重建 `lib/`）。
- `npm test` 全量：见提交说明/CI；新增 `tests/pluginRoutes.test.ts`（7 例），并在 `tests/audit.test.ts`、`tests/desktop.test.ts` 增补边界用例。
- `git diff --check`：无空白错误。

> 本文件是审查与例外记录，不是声称“所有问题已消除”。第二、三节列出的项在后续迭代中仍需按建议处理。

---

## 六、对照官方 dsh-windows-mcp 的能力升级（2026-12-14）

对照官方插件（bridge → CursorTouch/Windows-MCP），按性价比补齐：

- **常用原语（已做）**：`desktop` 新增 `displays`（显示器几何）、`registry`（只读：hive/path/name）、`prockill`（pid 或 name，拒绝 csrss/winlogon/lsass 等关键进程）、`notify`（托盘气泡，短命子进程不阻塞；标题/正文走环境变量，不进命令行）、`waitfor`（等标题含 text 的窗口出现）。均 PowerShell 层实现，未动 C#；单测见 `tests/desktop.test.ts`。
  - **坑（重要）**：Windows PowerShell 5.1 按系统 ANSI 代码页读取无 BOM 的 `.ps1`，PS 层直接写 UTF-8 中文会变乱码甚至破坏解析（全角括号尤甚）。因此 `win32.ps1` 必须**纯 ASCII**，面向模型的中文一律放在 TypeScript 或 C# 的 `\uXXXX`。
- **输入覆盖面（部分）**：DESKTOP_NOTE 明确"截图是缩放的、坐标用截图 0..宽-1、窗口变了要重新 shot"；只认真实输入的程序仍走"请用户切前台（一次 UAC）"的既有路径。未做自动切前台（需用户授权，不做隐式提权）。
- **UIA 快照（已做）**：`uia list` 上限 300→500，向成熟 Snapshot 靠。
- **工程化（部分）**：`EVOCU_IMAGE_EDGE`（256–2048，默认 1024）可调截屏长边以省 token；新增 GitHub Actions 门禁（typecheck+build 硬门，test 建议性）。**lazy tool schema（已做）**：`tools/list` 首轮只出 `computer_use`/`desktop_mode`，调用 `computer_use` 后经 `notifications/tools/list_changed` 展开为全量（未加载时若 filter 为空则回退全量，绝不返回空表）；CLI `--lazy-tools`/`EVOCU_LAZY_TOOLS=1` 开启，DSH 桥默认开启（`config.lazyTools=false` 可关），普通 `serve` 仍默认全量以保持既有契约。
- **护城河（已做）**：procedures 增加窗口指纹（见 M5），叠加审计与 `confirm` 门。

对应提交：`feat(desktop): displays/registry/prockill/notify/waitfor`、`feat(desktop): configurable shot edge, uia list cap 500, CI gate`、`feat(procedures): replay guards on the saved window; clearer pixel note`、`feat(mcp): lazy tool schema — small bootstrap list, expanded on demand`。
