# 子会话预览独立窗口验收（2026-12-20）

- 分支：`feat/session-container`。该轮改动已包含在 `077c933` 并于 2026-12-20 推送到 fork；本文件后续 v30–v32 记录也已随该提交入库。
- 基线：`82d0b79 docs(acceptance): record real-machine verification of realtime mode switch, autostart isolation and overlay topmost`（审查整改基线为 `3ed2abd`）
- 任务卡 v28：G1 quote m39192「下一步，把子会话预览封装在一个窗口里面，可以由用户调整窗口大小，移动，关闭」；C1 只改子会话预览的窗口呈现与交互，不改采集、控制、停止与设置页打开预览逻辑；C2 改 src 不手改 lib，build/重启先征得同意。
- 任务卡 v29：用户「构建」授权执行 `npm run build`（15:21，BUILD_EXIT=0）；未重启 DSH。
- 范围说明：本轮只改子会话预览的窗口呈现与关闭回报；此前轮次的工作区改动未回退。

## 1. 现状与需求

1. `scripts/child-session-host.ps1` 的预览窗是 `FormBorderStyle.None` 的无边框窗口，没有标题栏和拖拽边框，用户无法用鼠标移动或调整大小；原 `Set-PreviewVisible` 只切换 Opacity 和屏幕位置，也没有关闭动作。
2. 目标：把预览显示成普通可复用独立窗口——拖动标题栏移动、拖边调整大小、点右上角关闭退出预览；关闭只关预览，不结束显式子会话。

## 2. 修改内容

| 文件 | 修改 |
| --- | --- |
| `scripts/child-session-host.ps1:399-421,427-448` | `FormBorderStyle.Sizable`（原 None）；标题 `DSH sub-session preview`；`MinimizeBox=false`、`MinimumSize=640x480`；`FormClosing` 在 `AllowFormClose=false` 时 `e.Cancel=true`，切 `Set-PreviewVisible -Visible $false` 并写 `{"v":1,"event":"preview-hidden"}`；真销毁时 finally 置 `AllowFormClose=true`。预览显示时 `ShowInTaskbar=true`，隐藏时 false；`PreviewLastLocation` 记住用户拖动后的位置。 |
| `src/desktop/sessionHost.ts:96-98,394-399` | `SessionHostEvent` 增加 `{ type: 'preview-hidden'; snapshot }`；收到该事件将 `snapshot.previewVisible=false`、更新 updatedAt 并 emit。 |
| `src/computer.ts:487-500` | activeHost 的 onEvent：`preview-hidden` 调 `activePreview.disable()`；`previewOnly` 临时预览会话用 `setImmediate(stopSession('preview'))` 结束；显式 session 只 `touchSession()` 不停止；忽略其它 host 的事件。 |
| `tests/sessionHost.test.ts:416-444` | 新增：`preview-hidden` 清 previewVisible，仍 ready 且无 disconnect。 |
| `tests/sessionWiringIntegration.test.ts:212-235` | 新增两条：`preview-hidden` 会停临时预览会话；显式子会话收到后仍保持运行。 |

## 3. 验证

- `docs/design/acceptance/evidence/session-preview-window-2026-12-20/typecheck.log` → 文件含 `TSC_EXIT=0`（可读证据）
- `.../targeted-tests.log` → tests 121 / pass 121 / fail 0 / skipped 0（8 个文件）
- `.../full-tests.log` → tests 813 / pass 811 / fail 0 / skipped 2 / duration 41648ms（基线 810/808/0/2，新增 3 条用例）；`full-tests.exit` → EXIT=0
- `.../git-diff-check.log` → GIT_DIFF_CHECK_EXIT=0
- `.../build.log` → `BUILD_EXIT=0`（15:21）；`lib/desktop/sessionHost.js` 与 `lib/computer.js` 均含 `preview-hidden`（各 2 处），`node --check` 两者 exit 0
- 测试：`sessionHost` 的 preview-hidden 契约 1 条；`sessionWiringIntegration` 的 preview-only 自动停止 1 条、显式 session 保持 1 条。

## 4. 限制与待办

- 2026-12-20 15:21 已按用户授权（任务卡 v29）执行 `npm run build`，退出 0；未重启 DSH（C1，用户自行重启）。真实鼠标拖动/缩放/关闭窗口需重启 DSH 后检查。

## 5. v30（2026-12-20）：系统窗口边框交互全失效 → 自绘窗口 chrome

- 任务卡 v30（quote m17206）：「我能看到窗口，但是所有功能都失效，无法移动，无法关闭，无法缩放」。
- 根因：v26 用 `FormBorderStyle.Sizable` 把拖动/缩放/关闭交给 WinForms 系统非客户区，但 `child-session-host.ps1` 的消息循环不是 `Application.Run`，而是 `while(...){...; [Windows.Forms.Application]::DoEvents(); Start-Sleep 30}` 的轮询。实测（修前）：`WindowFromPoint`/`WM_NCHITTEST` 命中正常（HTCAPTION / HTCLOSE），但 `WM_NCLBUTTONDOWN(HTCAPTION)` 后 `GetGUIThreadInfo.moveSize` 始终 0、窗口坐标不变；`SendMessageTimeout(WM_NCLBUTTONDOWN, HTCLOSE)` 1000ms 超时，`WM_CLOSE` 也没有走完关闭。系统非客户区点击没有变成移动/缩放/关闭。
- 修复：`FormBorderStyle=None`，自绘 chrome：32px 顶部 Panel（标题 `DSH sub-session preview`、右侧 40px `X` 按钮调 `$script:Form.Close()`）、右下角 18x18 缩放手柄（`SizeNWSE`）。`MouseDown/MouseMove/MouseUp` 按 `Cursor.Position` 与 `Form.Location/Form.Size` 改窗口（`MinimumSize` 夹限）。走普通客户端消息，不依赖系统非客户区。`Form.Close()` 仍走原 `FormClosing → Set-PreviewVisible false → {"v":1,"event":"preview-hidden"}` 链路。
- 改动：`scripts/child-session-host.ps1:343-344,405,417-475`（自绘 chrome，详见 `git diff`）；`tests/sessionHost.test.ts` 新增 'preview window is borderless with its own drag bar, close button and resize grip'（静态契约：FormBorderStyle.None、ChromeDragStart/Move/End、ChromeGrip、SizeNWSE、ChromeClose）。
- 验证（`docs/design/acceptance/evidence/session-preview-window-2026-12-20/`）：
  - `v30-targeted-tests.log` → tests 122 / pass 122 / fail 0 / skipped 0（8 文件）；`v30-full-tests.log` → tests 814 / pass 812 / fail 0 / skipped 2 / duration 40041ms；`v30-full-tests.exit` → FULL_EXIT=0；`v30-git-diff-check.exit` → GIT_DIFF_CHECK_EXIT=0。`v30-typecheck.log` 当时为 0 字节且没有 `.exit` 旁证，不能据此核验退出码，不再作为可核验证据（v35 的 typecheck 证据见第 8 节）。
  - `v30-interaction-verification.json`：向窗口自己的子 HWND 发 `WM_LBUTTONDOWN→WM_MOUSEMOVE→WM_LBUTTONUP`——标题条拖动 20,20-1300,820 → 77,63-1357,863；缩放手柄 20,20-1300,820 → 20,20-1334,872；X 按钮 → 进程 10756 退出、session-control.json / owned-child-sessions.json 清空（预览隐藏→临时预览会话停）。
  - 合成真实鼠标事件（SetCursorPos+mouse_event）在本自动化会话不送达该窗口（GetForegroundWindow 变 0，坐标不动），未能作行为证据，见同 JSON note。
- 限制：v30 只改 `scripts/child-session-host.ps1` 与 `tests/sessionHost.test.ts`，未改 `src/`、无需再 `npm run build`；重新打开预览会启动新的 host 进程读新脚本（已实测：关开预览后新 proc 10756 的窗口就是自绘 chrome）。

## 6. v31（2026-12-20）：自绘 chrome 真实鼠标仍不可用 → 轮询输入修复

- 任务卡 v31（quote m17513）：「还是无法完成操作」。
- 根因：子会话连上 RDP 后该窗口收不到 `WM_LBUTTONDOWN`/`WM_LBUTTONUP`——WinForms 的 `Application.AddMessageFilter` 点击期间只看到 `WM_MOUSEMOVE`（`200 h=5050148 w=1 l=655640`），没有 `0x201`/`0x202`；`GetGUIThreadInfo` hwndCapture 始终 0。所以 v30 的 `Add_MouseDown` 自绘 chrome 对真实鼠标不触发。对照：直接 `PostMessage` 到标题 label 能拖（20,20-1300,820 → 80,60-1360,860）；普通 WinForms Label 真 `mouse_event` 正常（`v31-minimal-winforms-mouse.log`）；未连接 `MsTscAx` 的 WinForms 也正常（`v31-minimal-rdp-mouse.log`）；窗口 enabled、`WM_NCHITTEST`=HTCLIENT、同完整性 Medium（排除 UIPI）。真实 `mouse_event` 点击只把 foreground 从 Edge 266076 变成预览窗口（整窗激活），坐标不变。**修正 v30 的「合成真实鼠标事件不送达」判断：`SetCursorPos`+`mouse_event` 确实能到窗口，只是按钮消息被吞。**
- 修复：`scripts/child-session-host.ps1` 新增 20ms WinForms Timer 轮询 `GetAsyncKeyState(1)` + `[System.Windows.Forms.Cursor]::Position` 驱动自绘 chrome（不走会被吞的鼠标消息）：action 为空且按下 → ChromeClose→close / ChromeGrip→resize / Chrome→drag；按住时按 delta 更新 Form.Location/Form.Size；松开防抖 `ChromeUpTicks>=3` 才结束（`GetAsyncKeyState` 偶发读 0 不能误当释放），close 且松开时仍在按钮内 → `Form.Close()`。原 v30 的 `Add_MouseDown` 处理器仍保留。`tests/sessionHost.test.ts` 新增静态契约测试 'child-session-host.ps1: chrome input polls GetAsyncKeyState because the connected RDP ActiveX swallows button messages'。
- 验证（`docs/design/acceptance/evidence/session-preview-window-2026-12-20/`）：
  - `v31-targeted-tests.log` → tests 123 / pass 123 / fail 0 / skipped 0（8 文件）；`v31-full-tests.log` → tests 815 / pass 813 / fail 0 / skipped 2 / duration 41938ms；`v31-full-tests.exit` → 0。`v31-typecheck.log` 与 `v31-git-diff-check.log` 当时为 0 字节且没有 `.exit` 旁证，退出码无法核验，不再作为可核验证据（v35 的同类检查见第 8 节）。
  - `v31-interaction-verification.json`：session17 hwnd 3935766 一次连续完成 start 20,20,1300,820 → drag 80,60,1360,860 → resize 80,60,1440,900 → 点 X 后 session-control.json 消失、预览 host 退出。此前 session14/15 分别验证了单次 drag 与单次 X。
  - `v31-chrome-poll-debug.log` 为防抖前的中间调试记录（最后修正后已删除该调试代码）。
- 限制：未 `npm run build`（只改 `scripts/child-session-host.ps1` 与 `tests/sessionHost.test.ts`，`src/` 未变）；重新打开预览起新 host 即读新脚本（已实测）。未重启 DSH。

## 7. v32（2026-12-20）：拖动松开后窗口一直跟随鼠标 → WH_MOUSE_LL 松开事件做释放信号

- 任务卡 v32（quote m17880）：「你这个窗口移动判断怎么无法消除，窗口会一直跟随鼠标」。
- 根因：v31 的释放判断完全依赖 20ms Timer 轮询 `GetAsyncKeyState(1)` 的瞬时采样 + `ChromeUpTicks` 3 tick 防抖。它不接收真正的鼠标松开事件：`GetAsyncKeyState` 是异步键状态，与窗口消息不同步；用户现场松手后采样没有回到 0 时，`$script:ChromeUpTicks` 被反复清零，`$script:ChromeAction` 永远保持 `drag`，每 20ms 的 `Form.Location` 赋值就让窗口一直跟着光标。合成 mouse_event 的简单 drag、20 步连续 drag、快速 click 和 100×20ms 采样都没能复现（采样 nonzero_count=0）——所以改由事件源解决，不再依赖这个采样。
- 修复：`scripts/child-session-host.ps1` 在 v31 轮询块前用 `Add-Type ChildSessionMouseState` 安装 WH_MOUSE_LL 低级鼠标钩子（`SetWindowsHookEx(14)`）：callback 里 `0x0201 WM_LBUTTONDOWN → Down=1`、`0x0202 WM_LBUTTONUP → Down=0`；`$down` 优先取 `[ChildSessionMouseState]::Down -ne 0`（真正收到松开边沿），钩子装不上才退回原 `GetAsyncKeyState` 轮询。20ms Timer、3 tick 防抖、drag/resize/close 状态机保持原样。`tests/sessionHost.test.ts` 新增静态契约测试 'child-session-host.ps1: chrome drag release comes from a WH_MOUSE_LL button hook instead of a sampled key state'。
- 验证（`docs/design/acceptance/evidence/session-preview-window-2026-12-20/`）：
  - `v32-targeted-tests.log` → tests 124 / pass 124 / fail 0 / skipped 0（8 文件，3193ms）；`v32-full-tests.log` → tests 816 / pass 814 / fail 0 / skipped 2 / duration 39032ms；`v32-full-tests.exit` → FULL_EXIT=0。`v32-typecheck.log` 与 `v32-git-diff-check.log` 当时为 0 字节且没有 `.exit` 旁证，退出码无法核验，不再作为可核验证据（v35 的同类检查见第 8 节）。
  - `v32-interaction-verification.json`（session20 hwnd 5507940）：hook 版 start 20,20,1300,820 → drag 80,60,1360,860 → 松开后移光标 500ms 仍 80,60,1360,860（不再跟随）→ resize 80,60,1440,900 → 点 X 后 session-control.json 消失、host 40472 退出。
  - `v32-hook-test.log`：WH_MOUSE_LL 钩子按下时 Down 变 1（5 个 20ms tick），松开回 0。
- 限制：合成 mouse_event 复现不到用户现场的「一直跟随」；改用真正的 WM_LBUTTONUP 事件后，状态机不再依赖可能不回 0 的键状态采样。未 `npm run build`、未重启 DSH（只改 `scripts/child-session-host.ps1` 与 `tests/sessionHost.test.ts`，`src/` 未变）；重新打开预览起新 host 即读新脚本。
