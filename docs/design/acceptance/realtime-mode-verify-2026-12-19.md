# 实时模式切换、子会话禁自启、主桌面悬浮提示 — 真机验证（2026-12-19）

- 任务卡：v17 confirmed（G1 真机验证；A1–A5）
- 方案：`docs/design/session-realtime-mode-autostart-overlay-plan-2026-12-19.md`
- 实施验收：`docs/design/acceptance/realtime-mode-autostart-overlay-2026-12-19.md`（基线 90fed9d；实现提交 0157e04）
- 证据：`docs/design/acceptance/evidence/session-container/realtime-mode-verify-2026-12-19/`（35 个文件，来自 `artifacts/realtime-e2e-2026-12-19/` 原样拷贝）

## 环境（实测）

- Windows 11 Pro，build 26200；屏幕 2560×1440；当前交互会话为主桌面会话 1；DSH Web GUI `http://127.0.0.1:11125`。
- DSH 主进程 `DeepSeek Harness.exe` pid 44324；MCP CLI 进程 `DeepSeek Harness.exe D:\evolution-computer-use\lib\cli.js serve --desktop background` pid 7188（18:27:52 启动，加载 0157e04 构建后的 `lib/`）。
- 常驻控制桥：`C:\Users\freezingcold\.evolution-computer-use\session-preview-control.json` = pid 7188、port 13500（token 不录，读文件取；见 `runtime-control-bridge.json`）。
- 开始时 `desktop-mode.json` = `{"desktopMode":"background"}`；`session-control.json` / `owned-child-sessions.json` 不存在；`session-autostart/` 目录为空。
- 全部调用走 127.0.0.1 回环控制桥（与设置页 `POST /set` 调用的同一条 handler）。未触发 UAC，未改 HKLM / 系统策略；G3 的 HKCU StartupApproved 临时改写由隔离模块在会话起止时自动恢复。

## 结果汇总

| 项 | 结果 | 关键证据 |
| --- | --- | --- |
| G2 即时模式切换 | PASS | g2-00、g2-01、g2-03、g2-04 |
| G3 子会话禁自启 | PASS | g3-00 到 g3-05 |
| G4 子会话主桌面横幅 | PASS（文字不能截屏直读，见下） | g4-05、g4-07、g4-01/04 |
| G5 悬浮窗置顶 | PASS | g5-01 到 g5-04 |
| 收尾复原 | PASS | g2-02、g3-05、g4-07 |

## G2 — 即时模式切换（A1，PASS）

1. `GET http://127.0.0.1:13500/desktop-mode` → 200 `{"ok":true,"desktopMode":"background"}`（`g2-00-get-before.json`）。
2. `POST .../desktop-mode {"mode":"session"}` → 200 `{"ok":true,"desktopMode":"session","applied":true}`，elapsedMs 22657（`g2-01-post-session.json`）。返回瞬间 `session-control.json` 出现（pid 7188, port 5871）、`owned-child-sessions.json` 出现（sessionId 4）、`desktop-mode.json` 变 session。
3. 反向 `POST .../desktop-mode {"mode":"background"}` → elapsedMs 3106，200 applied:true；随后 `session-control.json` / `owned-child-sessions.json` 消失、`desktop-mode.json` 回到 background（`g2-03-switch-back-observation.json`、`g2-02-final-state.json`）。重复切换还成功拿到 20999ms / 22440ms 的返回（`g3-04`、`g3-03` 的 elapsed）。
4. 800ms 文件轮询已删：`src/cli.ts` 中 `setInterval`、`modeTimer`、`desktopModeFilePath` 各 0 次（`g2-04-source-check.txt`）。设置页 `POST /set` 现在 `await sessionControlOf()` 直调桥的 `setDesktopMode`（单测 `tests/desktopModeControl.test.ts` 7/7 覆盖 `transport:'control'`、失败回退 `saved-only`）。
5. 说明：本轮没有在浏览器里点设置页按钮，而是 POST 同一回环控制接口（设置页最终也调它）；该接口返回 `applied:true` 的同时模式已生效。

## G3 — 子会话禁自启（A2，PASS）

- 基线（切换前）`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`：23 个值、11 个 02 开头（启用）→ `g3-00-startup-approved-run-before.json`。
- 会话启动过程中（`g3-04-autostart-states-2026-12-19.json`）：t=3425ms 快照 state `prepared` changed 0 → t=4743ms state `active` changed **9**；样本 `approvedBefore":"AgAAAAAAAAAAAAAA"`（02）被写成 03 开头。`g3-02` 的轮询 trail 峰值 changed=8，names = QQNT、Steam、Wechat、Ditto、GameViewer、gitport-github、electron.app.Bitwarden、magpie。`g3-03` diffHex：Ditto / GameViewer / gitport-github 从 `020000000000000000000000` → `030000000000000000000000`。快照文件在 `session-autostart\autostart-1797679060324-7188-8fcc1a07.json`（一轮）出现，结束后被删。
- 退出回到 background 后：`session-autostart/` 目录为空；再次读注册表 23 个值、与基线逐项（hex 小写比较）一致 `sameAsBaseline:true` → `g3-05-startup-approved-after.json`；`g2-02-final-state.json` autostartDir=[]。
- 范围：只改当前用户级 HKCU StartupApproved（含 Run 与 StartupFolder 枚举到的项）；HKLM 系统级、服务、计划任务只报告不改，RunOnce 不改（实现验收文档已注明）。

## G4 — 子会话主桌面横幅（A3，PASS）

- session 期间窗口枚举 `g4-05-window-survey-session.txt`（24 个可见顶层窗，2560×1440）：sign helper（pid 38972，`powershell ... win32.ps1`）有 hwnd 329672，ex 0x08090088，rect 1088,6→1472,64（384×58，顶部居中），和 hwnd 329732，ex 0x080900A8，rect 0,0→2560,1440（全屏层）；class 均为 `WindowsForms10.Window.8.app...`。ex 均含 WS_EX_TOPMOST（0x8）。同类窗口在切换前不存在（`g4-06-processes-session.json` 里 38972 是 session 期间的 win32.ps1）。
- 切回 background 后：同一 hwnd 329672 / 329732 都变为 IsWindowVisible=False（`g4-07-after-stop-window-scan.txt`）→ 停止子会话即收起。
- 文字不能截屏直接读：`g4-01-screen.png` 正常屏幕截图，但横幅窗口设了 `SetWindowDisplayAffinity(0x11, WDA_EXCLUDEFROMCAPTURE)`，裁切 `g4-02/03-banner-crop.png` 与 PrintWindow `g4-04-printwindow.png` 都全黑；GetWindowText/UIA 都拿不到自绘文字。文案改由代码 + 单测验证：`bannerText(app,{mode:'session'})` → 「DSH 正在子会话中操作 {app}」、`sessionTaskText` → 「DSH 正在子会话中完成 {task}」（`tests/sessionBanner.test.ts` 8/8、`tests/desktopSign.test.ts`）；会话中 desktop shot 命中的当前窗口是「QQ」（窗口标题喂 sessionAppLabel）。
- 局限：`{task}` 无任务名来源，未接（仅保留参数/模板）。

## G5 — 全模式悬浮窗置顶（A4，PASS）

- 写 `activity.json` active:true（模拟 `activity.mjs` 形状）后 2.5s，pid 16092（`windows-takeover.ps1`）出现两个可见窗：hwnd 21891296，ex 0x080900A8，rect 1754,70→2174,410（420×340）；hwnd 5506424，ex 0x080900A8，rect 2180,70→2540,310（360×240）→ `g5-01-overlay-windows-after-activity.txt`。此前该 pid 只有 5 个隐藏基础窗。
- 置顶被降级后：`SetWindowPos(hwnd, HWND_NOTOPMOST=-2, flags 0x13)` → 两窗 ex 0x80900A8 变 0x80900A0 → 800ms 后都回 0x80900A8（500ms `EnsureOverlayTopMost` 重断言）→ `g5-02-topmost-demote-reassert.txt`。
- 把 `activity.updatedAt` 改旧 40s → 2.5s 后两 progress 窗消失（30s 无活动自动收起）→ `g5-03-idle-autohide-window-scan.txt`。
- 全模式：background 模式下同一 activity 写法同样出现两个 topmost 窗（`g5-04-background-overlay-windows.txt`，随后还原 activity.json 后 visible=0）；session 模式见上。代码层 `EnsureOverlayTopMost` 在 armed/paused 判断之前无条件调用（500ms 节流），不依赖模式；off / foreground 未单独做窗口探针。
- 收尾：activity.json 还原为原字节；回 background 成功（2797ms）；`g2-02-final-state.json` desktopMode background，session-control/owned 不存在，autostartDir=[]。

## 复现与回滚

- 回滚：所有临时状态由同一控制桥 `POST /desktop-mode {"mode":"background"}` 或停止 session 触发，已确认 desktop-mode.json 回到 background、session 控制文件消失、注册表 StartupApproved 与基线逐项一致、activity.json 恢复原字节、无残留快照。
- 未改动/未验证：未点真实设置页浏览器按钮（走同一控制桥 handler，已由 `tests/desktopModeControl.test.ts` 与 `tests/pluginRoutes.test.ts` 覆盖路由）；未跑 foreground/dock 的浮窗截图；独占全屏 / 多显示器遮挡仍按方案 §4.2 的已知限制。

## 关联看门

- `npm run typecheck` exit 0、`npm run build` exit 0、`npm test` 822 tests / 820 pass / 0 fail / 2 skipped / 50020.2749 ms、`git diff --check` exit 0（实施验收文档 `realtime-mode-autostart-overlay-2026-12-19.md` 的记录）。
- 本轮只写文档与证据文件（不改代码），故未重新跑全量；证据原件在 `artifacts/realtime-e2e-2026-12-19/`。
