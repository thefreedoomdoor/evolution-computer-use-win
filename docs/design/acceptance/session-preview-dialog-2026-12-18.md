# 无活动子会话时预览确认框与临时预览会话验收（2026-12-18）

- 分支：`feat/session-container`（未提交，按要求不 commit / push）
- 基线：`29c9e77 fix(desktop): persist mode switches, keep lazy tools expanded, flag stale shots`
- 任务卡 v8 的 G1（quote m20304）：没有运行中的子会话时，设置页点「打开预览」要弹出消息框询问「当前没有运行中的子会话，是否要打开新预览会话？」，提供「是」「否」；否关闭消息框，是打开新预览会话并显示预览；用户关闭预览时关闭这次预览会话。
- 范围说明：工作区还包含此前任务遗留的未提交改动；本轮只处理这组预览确认/临时预览会话行为与相关测试，未覆盖或回退其它改动。

## 1. 实现结果

1. 无活动子会话点「打开预览」：`plugin/lib/client.js` 的 `SessionPanel` 现在读 `/session/status` 的 `running`。没有 running 时并不直接发 `/session/preview`，先显示 role=alertdialog 的消息框，文案精确为「当前没有运行中的子会话，是否要打开新预览会话？」，按钮为「是」「否」。
2. 选「否」：只 `setConfirmPreview(false)` 关闭消息框，不调用 `togglePreview`，也不发 `/session/preview` 请求。选「是」：`confirmOpenPreview` 关闭消息框并调用 `togglePreview(true)`（带上当前 fps），走原来的预览开关路径。
3. 选「是」且没有会话时：`plugin/lib/routes.js` 的 `/session/preview` 经 `sessionControlOf(true)` 回退到常驻预览控制桥（`src/desktop/sessionControl.ts` 的 `SESSION_PREVIEW_CONTROL_FILE` / `resolvePreviewSessionControl`），调用 `src/computer.ts` 的 `previewSession(true, fps)`。`previewSession` 发现 `!sessionUse` 时执行 `await startSession(false, true)`，拉起一个 `previewOnly` 的临时预览子会话。
4. 关闭预览：`previewSession(false)` 做 `host.preview(false)` → `preview.disable()` → `stopPreviewOnly()`，仅当 `current.previewOnly` 为真时 `setImmediate(() => stopSession('preview'))`。普通的显式 session（`explicit:true`）不受影响：关闭预览只隐藏预览，不误停已有会话；`explicit` 的 session 也无空闲回收。
5. `SessionUse` 新增 `explicit` / `previewOnly` 两个字段；`touchSession()` 对 explicit 直接 return。`previewSession` 的 reply 带 `running: sessionUse === current && !(current.previewOnly && !shown)`，让设置页在「是」之后把按钮切到「关闭预览」。
6. `src/cli.ts` 启动常驻的预览控制桥（`startSessionControlServer({ fileName: SESSION_PREVIEW_CONTROL_FILE, preview: previewSession, stop: stopSessionFromUi })`），`/session/status` 返回 `running`。
7. `src/desktop/sessionTracker.ts` 的真机 bug 修复：`WTSGetActiveConsoleSessionId` 的 DllImport 从 wtsapi32.dll 改为 kernel32.dll；`selectWindowsOtherSessions` / logoff 脚本不再把 winStationName 为空的真实子会话过滤掉（只排除 console/services）。这保证关闭预览后的 `stopSession('preview')` 真的能注销本次子会话。
8. 测试夹具 `tests/fixtures/desktop-uia.ps1`：去掉 Windows PowerShell 5.1 在 `BeginErrorReadLine()` 线程池回调中「线程没有可用来运行脚本的运行空间」的 DataReceivedEventHandler stderr 采集（RedirectStandardError=false，不再 BeginErrorReadLine）。此失败在干净的 HEAD worktree 同样复现（证据 desktopUia-baseline-2026-12-18.log，日志证据已清理），属既有测试环境问题，只改了测试夹具，不改产品。

## 2. 测试与门禁（本机最终结果）

- `node --check plugin/lib/client.js`：退出码 0。
- `npm run typecheck`：退出码 0。
- `npm run build`：退出码 0。
- `npm test`：**749 tests / 747 pass / 0 fail / 2 skipped / 0 cancelled / 30570.6054 ms**，退出码 0（log: （日志证据 `npm-test-full-2026-12-18.log` 已清理）。
- 相关测试 7 个文件：**100 tests / 100 pass / 0 fail / 23026.4211 ms**，退出码 0（日志证据 `targeted-tests-2026-12-18.log` 已清理）。含 `tests/pluginClientPreview.test.ts` 的新用例「没有运行中的子会话时点「打开预览」先弹确认框，点「否」只关闭消息框、不发请求」「没有运行中的子会话时确认「是」才请求预览，之后关闭预览会通知服务端关闭预览会话」；`tests/sessionWiringIntegration.test.ts` 的「previewSession starts a temporary preview session when none is running and closing the preview stops it」「closing the preview keeps an explicit session running」；`tests/wave3Integration.test.ts` 的 persistent preview bridge 用例。
- `git diff --check`：无输出，退出码 0。
- 失败→修复的记录：最早一次全量 749/746/1/2（唯一失败 desktopUia）。单跑同失败；用 `git worktree add --detach D:\evolution-computer-use-base2 HEAD` 的干净基线也 exit 3762504530，证明非本次源码引入。按上文修夹具后单跑 1/1 pass（9252ms），再全量 749/747/0/2。证据：（日志证据 `desktopUia-isolated-2026-12-18.log` 已清理）、（日志证据 `desktopUia-isolated-fulllenv-2026-12-18.log` 已清理）、（日志证据 `desktopUia-direct-fixture.log` 已清理）、（日志证据 `desktopUia-baseline-2026-12-18.log` 已清理）。

## 3. 真实设置页验证（virtual-harness 隔离 DSH 实例 ui-check，真实设置页 + headless Chrome CDP）

- 隔离实例：`virtual-harness ui-check`，页面地址取自 runtime.json；设置页是真实的 `evolution-computer-use-win` 插件页。使用临时 EVOCU_DATA_DIR；为绕过 vharness 只把 EVOCU_DATA_DIR 传给 plugin routes 的边界，把 CLI 写出的真实 `session-preview-control.json` 复制到 artifact data 目录（见前面说明）。
- 确认框（verify-dialog.mjs）：无活动子会话时点「打开预览」→ alertdialog 文本 `当前没有运行中的子会话，是否要打开新预览会话？\n是\n否`，buttons 为 [是,否]；点「否」后 dialog 消失、回到「打开预览」、/session/preview 请求数为 0。截图：`dialog-open.png`、`dialog-after-no.png`。
- 确认「是」（verify-yes-after-tracker-fix.json，2026-12-18 14:43Z）：click 后 openElapsed=28712 ms，state `{close:true, open:false, notice:"已打开子会话预览（60 fps）。"}`；请求序列 3 条（GET /session/status → POST /session/preview {visible:true,fps:60} → GET /session/status）。点「关闭预览」后 closeElapsed=269 ms，state notice「已关闭子会话预览。」；finalReqs 5 条（多了 POST /session/preview {visible:false} → GET /session/status）。关闭后 tasklist session 2 的进程数为 0，session-control.json / owned-child-sessions.json 不存在，desktop-mode.json 为 background。截图：`yes-preview-open.png`、`yes-preview-closed.png`。
- 已有活动子会话时关闭预览只隐藏预览不误停：由 `tests/sessionWiringIntegration.test.ts` 的 `closing the preview keeps an explicit session running` 与 `an explicitly chosen session mode survives the idle threshold` 覆盖。
- 备注：`verify-yes-after-tracker-fix.json` 里的 `state.error` 是脚本扫描整页文本时匹配到的产品文案（含「失败」字样）不是运行时报错；其它断言字段均已通过。

## 4. 未做 / 限制

- 未 commit/push（任务约束）。
- 真实验证走的是 virtual-harness 的隔离 DSH，不是当前正在使用的 Web GUI；使用 headless Chrome 的 CDP 模拟点击，未改系统设置、未投真实桌面输入、未触发 UAC。
- 没有做「已有活动子会话关闭预览只隐藏」的真机端点复测，只有集成测试覆盖（见上）。

## 5. 证据文件（本目录）

- 截图：dialog-open.png、dialog-after-no.png、yes-preview-open.png、yes-preview-closed.png
- 脚本：verify-dialog.mjs、verify-yes.mjs
- 结果：verify-yes-after-tracker-fix.json、verify-yes-result.json
- 门禁/诊断：npm-test-full-2026-12-18.log、targeted-tests-2026-12-18.log、build-2026-12-18.log、desktopUia-*.log（日志证据均已清理）
