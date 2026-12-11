# Go-1 headless 网页 + Go-2 屏外停靠 验收 — 2026-12-11

分支 `feat/faster-reaction`。承接 Task 3 评估：虚拟桌面隔离 No-Go，改用两个 `src`-only 的轻量手段实现「不遮挡用户但仍可操作 + 可截图」。只改 `src/`。

## Go-1：专用浏览器 headless（真正无窗口）

### 改动
- `src/browser/edge.ts`：`launchArgs(profileDir, options?)` 支持 `headless`——显式 `{headless:true}` 或环境变量 `EVOCU_BROWSER_HEADLESS=1` 时追加 `--headless=new`；默认仍是有窗口（登录扫码需要可见窗口）。`EVOCU_BROWSER_HEADLESS` 是该能力的开关。

### 测试（`tests/computerEdge.test.ts` 新增 2 例）
- 正向/边界/env：默认**无** `--headless=new`；`{headless:true}` **有**；`EVOCU_BROWSER_HEADLESS=1` **有**；显式 `{headless:false}` 覆盖 env 为**无**。
- headless 仍保留隔离 profile 与调试端口：含 `--user-data-dir=…`、`--remote-debugging-port=0`、`--disable-extensions`，末项 `about:blank`。

### 真机（真实 Edge）
`EVOCU_BROWSER_HEADLESS=1` 启动本机 Edge（临时 profile），`page_open` 本地页 + `page_read`：
```
page_read: saw page content
visible browser windows for this profile: 0
VERDICT: PASS
```
即：**页面内容读得到、这个 profile 没有任何可见窗口**——不遮挡用户。

## Go-2：把本任务新开的窗口移到屏幕外（仍可读可点）

### 改动
- `src/desktop/win32.ps1`：`SetWindowPos` P/Invoke + `MoveOffscreen(hwnd)` / `RestoreOnscreen(hwnd)`：记下原矩形，用 `SWP_NOSIZE|SWP_NOZORDER|SWP_NOACTIVATE`（**不激活、不抢焦点**）把窗口移到“虚拟屏幕左/上之外”（`SM_XVIRTUALSCREEN/SM_YVIRTUALSCREEN` 再减宽高）。派发 `offscreen` / `onscreen`。
- `src/desktop/desktop.ts`：新增 `offscreen` / `onscreen` 动作。**只允许移动本任务里用 `open` 打开、当前绑定的窗口**（`openedThisTask`）；任务开始前就开着的用户窗口一律不动（如实拒绝）。helper 返回 `moved !== true` 时报明确错误，不伪造成功。
- `src/tools.ts`：`DESKTOP_NOTE` 增加两动作说明。

### 测试（`tests/desktopPark.test.ts`，5 例，精确字符串）
- 正向：`open path`（新窗口 9001，任务内）→ `offscreen` 文案逐字、helper 收到 `{hwnd:9001}`；随后 `shot` **仍有图**；`onscreen` 文案逐字、helper 收到 `{hwnd:9001}`。
- 边界：`open app` 绑定的**基线**窗口 → `offscreen` 拒绝，文案逐字「只把本任务里用 open 打开…不动它。」，且**不调用** `offscreen`。
- 拒绝路径：无窗口 → `还没有打开窗口：先 desktop open 一个程序`；helper `moved:false` → `没能把「notepad」的窗口移到屏幕外` / `…放回屏幕`（不伪造）。

### 真机（真实 win32.ps1 + 真实记事本）
```
shot on-screen: image=true
offscreen -> 已把「notepad」的窗口移到屏幕外（不遮挡用户），它仍然可读可点；要放回来用 desktop onscreen。
shot OFF-SCREEN: image=true         ← 屏外仍能截图
click off-screen -> image=present   ← 屏外仍能点击（PostMessage 与位置无关）
onscreen -> 已把「notepad」的窗口放回原来的位置。
finish -> 任务结束，已关闭本任务新开的 1 个窗口。
VERDICT: PASS
```

## 门禁（实跑）
| 门禁 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm test`（全量） | **360 tests / 358 pass / 0 fail / 2 skipped** |
| `git diff --check` | 无输出 |

基线 353/351/0/2 → 新增 7 例（edge 2 + park 5），故 360/358/0/2。未新增任何抢焦点 API（`SetWindowPos` 显式带 `SWP_NOACTIVATE`）。注：其中一次全量跑到一条既有的**计时类**用例偶发失败，连跑两次均回到 0 fail。

## 说明 / 边界
- **Go-1**：headless 没有窗口，登录扫码那类需要可见窗口的流程要临时关掉该开关（默认就是可见）。
- **Go-2**：只移**本任务里 agent 自己打开**的窗口，绝不移用户已有窗口；个别程序会 clamp 位置/拒绝移出屏幕；PrintWindow 对少数 toolkit 不可靠（那些走 UIA/headless，不靠屏外截图）。
- 二者与“审计浮窗缩略图”（Go-3，需改 `scripts/windows-takeover.cs`）还未接上；当前是把这两块地基落地并真机验证。