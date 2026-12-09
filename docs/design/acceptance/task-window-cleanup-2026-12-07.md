# 任务窗口自动清理验收 — 2026-12-07

分支 `main`，工作区 `D:/evolution-computer-use`。新增行为：agent 在一次任务中通过 `desktop open` 新打开的窗口，在任务结束时自动关闭；任务开始前就已存在、或不是本任务打开的窗口，一律不关闭。

## 1. 行为与实现

| 要点 | 实现 |
| --- | --- |
| 基线 | 任务里第一次 `open` 时，把当时已存在的全部窗口记成「基线」集合（`ensureBaselineFrom`）。 |
| 登记新开窗口 | `open` 的 `path`/`file`/`app`/`url(浏览器)` 各分支解析出窗口后，凡**不在基线**里的 `hwnd` 登记进「本任务新开」集合（`registerOpened`）。 |
| 任务结束关闭 | `endTask()`：只关「本任务新开」里、且不属于基线的窗口；复用现有 `close` 语义（窗口消失即成功，4 秒有界等待）；关不掉的逐个按名字报「关不掉…请手动关闭」，不伪造成功。清空登记与基线。 |
| 触发 | ① `desktop` 新动作 `finish`（agent 显式收尾）；② `desktop_mode` 切到 `off` 时自动先 `endTask()` 再收 helper（`src/computer.ts`）。两者都调同一个 `Desktop.endTask()`。 |
| 关系 | `reset()` 一并清空基线与新开集合；基线窗口永不登记，当前操作窗口若是基线也不会被关；只认 `open` 产生的窗口，用户自己开的窗口不在集合里，不动。 |

改动文件：`src/desktop/desktop.ts`（主体）、`src/computer.ts`（mode off 触发）、`src/tools.ts`（说明）、`src/desktop/screen.ts`（前台模式 `finish` 的占位应答）。**后台模式仍严禁抢焦点**：未新增 `SetForegroundWindow`/`SetFocus`/`AttachThreadInput`/`SendInput`。

## 2. 门禁（最终，实跑）

| 门禁 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0（无 TS 报错） |
| `npm run build` | exit 0，`lib/` 重建 |
| `npm test`（全量） | **327 tests / 325 pass / 0 fail / 2 skipped** |
| `git diff --check` | 无输出 |

基线 318/316/0/2 → 新增 **9** 个用例（`tests/desktopTaskWindows.test.ts`），故 327/325/0/2。

## 3. 三件套测试（`tests/desktopTaskWindows.test.ts`，9 例）

- **正向**：任务中用 `open path` 打开的一个/两个窗口在 `finish` 后被关闭，文字精确为「任务结束，已关闭本任务新开的 N 个窗口。」；开始前的窗口保留。
- **边界**：`open` 一个已存在的（基线）程序不会登记、不被关（返回「本任务没有新打开需要关闭的窗口（一开始就开着的窗口都保持原样）。」）；任务中出现但非 agent 打开的窗口不关；二次 `finish` 不重复误关；`reset()` 后重新计任务。
- **拒绝路径**：关不掉的窗口按名字报「「…」 关不掉（可能不接受关闭请求，比如模态对话框），请手动关闭。」，且不出现「已关闭」字样（不伪造成功）；部分关掉部分关不掉时两段都如实说。

## 4. 真机验证

### 4.1 真实 helper + 真实窗口（直接驱动 `src/desktop/desktop.ts` + `win32.ps1`）

脚本用真实 `createDesktopDriver`（win32.ps1）+ `createDesktop`：
```
baseline: 7 windows (QQ | Edge | Telegram | cc-haha | magpie | 资源管理器 ...)
open path -> 已启动 C:\Windows\System32\notepad.exe（窗口：记事本）
new windows after open: 1 -> 无标题 - Notepad
finish -> 任务结束，已关闭本任务新开的 1 个窗口。
new windows remaining after finish: 0
baseline windows all still present: true
VERDICT: PASS
```

### 4.2 DSH（另开的 `DeepSeek Harness`，`test` 工作区，路径 `D:\test`）

先 `npm run build`，再**完整重开 DSH**（新起的 DSH 进程晚于构建，加载了新 `lib/`）。在该 `test` 工作区新建会话，用 `desktop` 工具执行演示。agent 报告（标准模式、deepseek 集合 routing group Max、完全权限）：

1. ✅ 切换到 background（后台）模式。
2. ✅ `desktop open path=C:\Windows\System32\notepad.exe`，截图中确认出现「无标题 - Notepad」窗口。
3. ✅ 调用 `finish`，返回「任务结束，已关闭本任务新开的 1 个窗口。」
4. ✅ 复核：记事本已被自动关闭，当前窗口列表里没有 Notepad；原有窗口仍在——DeepSeek Harness 主窗口、Microsoft Edge（含 B站页面）、cc-haha、QQ、Clash Verge、magpie、文件资源管理器。

独立核验（进程/窗口）：
```
notepad processes: 0
DSH 主窗口标题: 演示任务窗口自动清理功能 — DeepSeek Harness（仍在）
```

结论：**任务中新开的窗口被关闭，任务开始前就存在的窗口保持不变**，与设计一致。

## 5. 说明 / 边界

- 前台模式（整屏）不自动关窗，`finish` 在那里返回「前台模式不做自动关窗…」，避免误关用户屏幕上的窗口。
- 只登记 `open` 实际解析到 `hwnd` 的窗口；``url`` 走系统浏览器（非 agent 自带浏览器）时拿不到 `hwnd`，不登记、不关闭（那是用户浏览器）。
- 关闭有 4 秒有界等待；拒绝关闭的窗口如实报告，不计入“已关闭”。
