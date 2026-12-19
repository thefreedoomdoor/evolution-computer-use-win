# 实时模式切换、子会话禁自启、主桌面悬浮提示 — 验收（2026-12-19）

- 任务卡：v16 confirmed（G2 / G3 / G4 / G5）
- 方案：`docs/design/session-realtime-mode-autostart-overlay-plan-2026-12-19.md`
- 基线：`feat/session-container` HEAD `90fed9d`（本轮改动未提交）
- 证据：`docs/design/acceptance/evidence/session-container/realtime-mode-2026-12-19/`

## 结果摘要

| 项 | 状态 | 主要改动文件 | 专项测试 |
| --- | --- | --- | --- |
| G2 即时模式切换 | 完成 | `src/desktop/sessionControl.ts`、`src/cli.ts`、`plugin/lib/routes.js` | `tests/desktopModeControl.test.ts` 7/7 |
| G3 子会话禁自启 | 完成（模块 + 接线） | `src/desktop/sessionAutostart.ts`、`scripts/session-autostart.ps1`、`src/computer.ts`、`src/cli.ts` | `tests/sessionAutostart.test.ts` 34/34、`tests/sessionAutostartWiring.test.ts` 7/7 |
| G4 子会话主桌面横幅 | 完成 | `src/desktop/sessionBanner.ts`、`src/desktop/session.ts`、`src/computer.ts`、`src/desktop/desktop.ts`、`src/appearance.ts`、`plugin/lib/settings.js` | `tests/sessionBanner.test.ts` 8/8、`tests/desktopSign.test.ts` |
| G5 全模式悬浮窗遮挡 | 完成 | `scripts/windows-takeover.cs`、`src/desktop/overlay.ts`、`scripts/build-native.ps1`、`scripts/native/manifest.json` | `tests/windowOverlayTopmost.test.ts` 15/15、`tests/nativeLoader.test.ts` 19/19 |

## G2 — 800ms 文件轮询 → 本地控制接口

- `src/cli.ts` 删掉 800ms 的 `setInterval` 文件轮询（`modeTimer` 不存在）；启动仍用 `startupDesktopMode(dataDir, --desktop)`：保存的 `desktop-mode.json` 优先。
- 常驻控制桥（`startSessionControlServer`，`session-preview-control.json`，127.0.0.1 + 32 字节 token）新增 `GET /desktop-mode`（返回当前 `desktopMode`）与 `POST /desktop-mode`：非法模式 400 `bad-mode`、并发切换 409 `busy`、切换失败 502 `switch-failed`、成功 200 `{ok:true,desktopMode,applied:true}`。
- 设置页 `plugin/lib/routes.js` 的 `POST /set` 改为先 `await sessionControlOf()`：能拿到 `setDesktopMode` 时直接调桥（成功返回 `transport:'control'` 并写回 `desktop-mode.json`）；桥不可达（ECONNREFUSED 等）回退旧行为只写文件（`transport:'saved-only'`），下次启动生效；其它失败 502 不改状态。`GET /read` 在桥可用时附带 `runtimeMode`（以运行中的真实模式为准）。
- 兼容：`GET /read` / `POST /set` 原有形状保持（仅新增 `transport` / `runtimeMode`）；旧测试（无 control）走 saved-only 通过。

## G3 — 子会话登录前临时禁用当前用户的开机自启

- 新模块 `src/desktop/sessionAutostart.ts`：`beginAutostartIsolation`（快照 → 写 `<dataDir>/session-autostart/<id>.json` → 逐项临时禁用）、`endAutostartIsolation`（恢复 + 删快照，失败最多重试 3 次并把 `fault` 留 fault）、`recoverStaleAutostartStores`（启动时恢复遗留快照）。
- 写操作只改 HKCU StartupApproved 的 12 字节开关（可逆），绝不删 Run/RunOnce/启动文件夹；HKLM 系统级 / 服务 / 计划任务只枚举报告；RunOnce 跳过（不可逆）。枚举/开关由 `scripts/session-autostart.ps1` 完成（纯 ASCII，PS 5.1 AST 0 错）。
- 接线：`src/computer.ts` 的 `doStartSession` 在 `host.connect()` 之前 `recoverStaleAutostartStores` + `beginAutostartIsolation`，`finally` 里 `endAutostartIsolation`（成功、失败、取消、stopSession 都恢复）；`src/cli.ts` 的 `serve` 启动时先 `recoverStaleAutostartStores`。失败写入 faults（`session-autostart`）。
- 测试全部用注入的 fake runner（未动真注册表）。

## G4 — 子会话期间主桌面顶部悬浮提示

- `src/appearance.ts` 的 banner 新增 `sessionText`（默认 `DSH 正在子会话中操作 {app}`）与 `sessionTaskText`（默认 `DSH 正在子会话中完成 {task}`）；`bannerText(app, {mode:'session', task})` 选模板，旧 `bannerText(app)` 行为不变；旧 appearance 缺字段回退默认。`plugin/lib/settings.js` 的 DEFAULT_APPEARANCE 同步。
- 新 `src/desktop/sessionBanner.ts` 的 `createMainDesktopSign`：发 `sign` 的 `{show:true, hwnd:0, text, hint, stop, stopped, style}`（全屏顶部胶囊），失败只记 signFault。
- `src/desktop/session.ts` 新增 `sessionAppLabel`（窗口标题优先，退回 exe 名）与 `signThrough`（只转发 show=true，忽略 turns 的 linger hide）；每个动作用当前窗口标题刷新文本。
- `src/computer.ts`：`createSessionDesktop` 传 `sign`；`doStartSession` 成功后 `sign(true, sessionAppLabel(...))`，`stopSession`/失败分支 `closeSessionBanner()` 恰一次 `sign(false)`；`desktop.ts` 的无窗口 `sign` 也发 `hwnd:0` 全屏横幅（不再静默跳过）。

## G5 — 全模式悬浮窗被遮挡的修复

- `scripts/windows-takeover.cs`：新增 `EnsureTopMost(hwnd)`（`SetWindowPos(HWND_TOPMOST, SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE|SWP_NOOWNERZORDER)`）与 `EnsureOverlayTopMost(force)`（500ms 节流，不受 armed/paused 限制），progress/audit 句柄无条件重断言；`progress.Show()` 后立即重断言。不加 `Activate` / `SetForegroundWindow` / `SetFocus`。
- `src/desktop/overlay.ts`：新增 `activityVisible(activity, now, mtime)`（30s 无更新自动 disable；active=false 按 20s linger 收尾），tick 用它下 progress `enabled`。
- 预编译清单：`scripts/build-native.ps1` 加 takeover 编译（WinPS 5.1 走 System.Web.Extensions）；manifest takeover `sourceHash=8e319985deba5bcf`、`sha256=e3e882416265c32585c15d9836166ede1d7b5f427106e82fa04d73c7b200a9cd`、`wcu-takeover-netfx.dll` 125952B；`tests/nativeLoader.test.ts` 同步。

## 门禁（2026-12-19，本机）

- `npm run typecheck`（`tsc --noEmit`）exit 0
- `npm run build`（`tsc -p tsconfig.build.json`）exit 0
- `npm test`：**822 tests / 820 pass / 0 fail / 2 skipped / 50020.2749 ms**，exit 0
- `git diff --check`：exit 0，无输出
- 专项：desktopModeControl 7/7；sessionAutostart 34/34；sessionAutostartWiring 7/7；sessionBanner 8/8；windowOverlayTopmost 15/15；nativeLoader 19/19；回归 12 文件 100+
- 证据文件：`evidence/session-container/realtime-mode-2026-12-19/npm-test-full-2026-12-19.log`、`gate-results-2026-12-19.txt`

## 未验证 / 局限

- **真机验证**：同日随后按 task v17 完成，见 `docs/design/acceptance/realtime-mode-verify-2026-12-19.md`（G2 回环控制桥、G3 注册表临时禁用/恢复、G4 窗口探针、G5 置顶/重断言/自动收起）。本轮实现阶段只用注入 fake 的单测。
- G3 范围按方案默认：只做当前用户级（HKCU StartupApproved）；HKLM 系统级、服务、计划任务只报告不改；RunOnce 不改。
- G4 的 `{task}` 无任务名来源（activity.json 无 taskLabel），未接；只做 `{app}`。
- 多显示器、独占全屏等遮蔽仍见方案 §4.2 的已知限制。
- 本轮实现已提交为 `0157e04`（feat(desktop): instant mode switch, session autostart isolation, session banner and overlay topmost）。
