# 子会话预览竞态与横幅光框修复验收（2026-12-19）

- 分支：`feat/session-container`（未提交，按要求不 commit / push）
- 基线：`82d0b79 docs(acceptance): record real-machine verification of realtime mode switch, autostart isolation and overlay topmost`
- 任务卡 v23：G1 quote m33707「为什么明明正在子会话中操作，但是还是显示没有正在运行的子会话？」；G2 quote m35435「还有，DSH正在操作子会话，为什么会有在原桌面的框」。
- 范围说明：本轮只改设置页预览的状态竞态、子会话横幅的绘制开关与对应测试；此前轮次的工作区改动未回退。

## 1. 根因

### 1.1 子会话运行中，设置页仍弹「当前没有运行中的子会话」

1. `plugin/lib/routes.js` 的 `sessionStatusRoute` 在返回前 `await mod.probeSessionEnv()`（PowerShell 环境探测），之后才 `await sessionControlOf(false)` 并写 `{ok:true,value:report,running:Boolean(active)}`。用真实同源 HTTP 服务器跑该 handler，两次响应耗时 1616ms、1411ms，且都是 `running:true`、`diagnosis.status:'ready'`（`evidence/session-preview-race-glow-2026-12-19/status-latency.log`）。
2. `plugin/lib/client.js` 的 `SessionPanel` 里 `running` 初始 `false`、`busy` 初始也是 `false`；挂载或切模式触发的 `check()` 要等上面的探测返回后才 `setRunning(data.running === true)`。等待期间用户点「打开预览」→ `requestPreview()` 走 `if (!running) { setConfirmPreview(true); return; }`，弹出「当前没有运行中的子会话，是否要打开新预览会话？」；探测返回 running=true 后这个框也不会自动消失。截图里报告已写「当前已有活动的子会话。」但仍显示确认框，与此吻合。
3. 另一个缺口：确认框弹出后状态才变成 running=true 时，用户刚才的「打开预览」没有着落（还需再点一次）。

### 1.2 子会话操作时原桌面出现全屏边缘光框

1. `src/desktop/sessionBanner.ts` 的 `createMainDesktopSign` 以 `hwnd: 0` 调用 `sign`，对应 `src/desktop/win32.ps1` 的 `Sign.Show`；`Follow()` 对 `target == IntPtr.Zero` 同时画顶部横幅胶囊和全屏边缘 glow（`glow.TopMost = target == IntPtr.Zero`）。
2. 光框本应只属于有目标窗口的主桌面窗口高亮；子会话横幅是 windowless sign，因此原桌面出现多余的蓝色全屏边。

## 2. 修改内容

| 文件 | 修改 |
| --- | --- |
| `plugin/lib/client.js` | `SessionPanel(props)` 读取 `mode`；`busy` 初始 true（首屏即「检查中」，:359）；`requestPreview()` 加 `if (busy) return;`（:449）；新增 effect：`confirmPreview && running && !busy` 时 `setConfirmPreview(false)` + `togglePreview(true)`（:456）；「打开预览」按钮 `disabled: busy && !preview`（:483）。 |
| `src/desktop/win32.ps1` | 新增 `static bool showGlow = true;`（:1229）；`Sign.Show(..., string styleJson, bool withGlow)` 增参数并写 `showGlow`（:1746）；`!showGlow` 时隐藏 glow 并在 `Follow()` 的 glow 分支提前 return（:1650、:1748）；`glow.TopMost = target == IntPtr.Zero && showGlow`（:1752）；`Status()` 加 `signGlow`。PowerShell sign 处理读 `$a.glow`，缺省 true（其他调用方行为不变）。 |
| `src/desktop/sessionBanner.ts` | `createMainDesktopSign` 的 sign 参数加 `glow: false`（:24）。其他 sign 调用方（screen.ts、desktop.ts 的窗口高亮）不传，默认仍画光框。 |
| `tests/pluginClientPreview.test.ts` | 新增两条竞态回归：首次检查 pending 时「打开预览」禁用、点击不弹框，check 回来 running=true 后可打开；确认框弹出后才查清 running=true 时自动收框并打开预览。 |
| `tests/sessionBanner.test.ts` | 原 sign 断言补 `glow: false`；新增静态守卫，断言 helper 的 `showGlow` 默认 true、TopMost 条件、隐藏分支和 `$a.glow` 解析。 |

## 3. 验证结果

- `node node_modules/typescript/bin/tsc --noEmit`：退出码 0，`evidence/session-preview-race-glow-2026-12-19/typecheck.log`。
- 相关专项（`pluginClientPreview`、`sessionBanner`、`desktopSign`、`desktopScreen`、`sessionWiringIntegration`、`desktopModeControl`、`win32LeakGuard` 共 7 个文件）：**64 tests / 64 pass / 0 fail / 0 skipped**，退出码 0，`evidence/session-preview-race-glow-2026-12-19/targeted-tests.log`。
- 全量测试：**828 tests / 826 pass / 0 fail / 2 skipped**（43227ms，退出码 0；上一轮 825，本轮新增 3 条），`evidence/session-preview-race-glow-2026-12-19/full-tests.log`。
- `git diff --check`：退出码 0，无输出，`evidence/session-preview-race-glow-2026-12-19/git-diff-check.log`。
- `/session/status` 延迟探针：1616ms、1411ms，两次都 `running:true`（`status-latency.log`）。

## 4. 现场状态与限制

- 本轮没有执行 `npm run build`，也没有关闭或重启 DSH（C3：需先征得用户同意）。`src/desktop/win32.ps1` 与 `src/desktop/sessionBanner.ts` 的改动尚未进入运行实例的 `lib/`；`plugin/lib/client.js` 的设置页改动刷新页面即可读到。
- 上述为源码级单元/静态验证：`pluginClientPreview` 用 mini React harness 模拟确认框竞态，`sessionBanner` 静态守卫约束 glow 开关。真实 DSH 运行实例里的界面表现需在用户同意构建并重启 DSH 后复验。
- 本轮未回退、未提交此前轮次的工作区改动；`git status` 仅显示本轮及此前未提交的任务文件。
