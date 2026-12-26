# L3 前台授权契约

L3 指**前台模式**（`foreground`）：整个屏幕、真实鼠标键盘。它是能力阶梯的最后一级，只有在 L0–L2 都完成不了、确实必须真实前台输入时才使用。实现见 `src/desktop/l3.ts`、`src/desktop/screen.ts`（每次动作的闸门）、`src/computer.ts`（接线）、`scripts/l3-authorize.ps1`（非抢焦点授权框）与 `src/desktop/win32.ps1` 的 `envstate` / `restorestate`。本文是契约，不含验收数据；标「待补」的是尚未实现的部分。

## 1. 原则

1. **先问用户**：进入前台模式必须由用户先说同意，再由工具调用 `desktop_mode(mode: 'foreground', confirm: true)`；不带 `confirm: true` 只返回提示，不会请求管理员权限。
2. **进入模式还要过 L3**：`startForeground()` 先 `l3.request({ target: about?.exe ? { exe, title } : { screen: true }, action: 'foreground-mode', scope: 'session', reason: '进入前台模式：使用真实鼠标键盘完成必须前台输入的任务' })`；`decision.allowed !== true` 就直接返回 `decision.message`，不启动管理员 helper。
3. **每个真实前台输入都过闸门**：`src/desktop/screen.ts` 的 `L3_ACTIONS` = `open`、`close`、`click`、`drag`、`move`、`type`、`press`、`scroll`。这 8 个动作都先 `l3.execute(...)`；其它动作（`shot`、窗口列表、`uia` 等）不在这组里，不经过 L3 闸门。
4. **默认拒绝**：任何拿不到明确 `allowed: true` 的答复（超时、取消、通知不可用、出错）都不执行。
5. **拒绝只失败当前步骤**：返回 `L3Error(code, message, decision)`（`screen.ts` 的包装转成桌面结果），不改变全局模式，不自动换别的方法硬做，不自动重试。
6. **安全桌面永远拒绝**：锁屏、登录界面、UAC、Windows Security 等不进入提示流程，直接 `L3_SECURE_DESKTOP`。

## 2. 触发条件与调用点

- **进入前台模式**：`desktop_mode(mode: 'foreground', confirm: true)`（或按应用策略需要切 foreground 时）→ `startForeground()` → 上面第 2 条的 `action: 'foreground-mode'` 请求。管理员 helper 启动失败时 `l3.clearGrants()`。
- **前台模式中的每个动作**：`screen.ts` 把 `run` 里的 8 个 `L3_ACTIONS` 包一层：
  - `target` = 当前前台窗口（用 helper `windows` 返回的 `foreground` hwnd 在窗口列表里匹配 `hwnd/pid/exe/title`）；拿不到就用 `{ screen: true }`（整个屏幕 / 当前前台桌面）；
  - `action` = 这个动作名（click/type/...）；
  - `scope: 'session'`、`count: 1`；有 `input.reason` 就一起带上；
  - `out.restore.ok === false` 时，结果文字追加「（现场恢复不完整：…）」并带 `warning`。
- **不触发**：L0 的 `page_*`、只读窗口/截图、`uia op=list`；`desktop_mode=off`；用户没有先说过同意的时候。
- production 用 `createL3Authorizer`；`createExplicitConfirmAuthorizer` 只给嵌入/测试钩子用（`options.foregroundDriver` 在时），不做提示音与通知，不要当生产路径。

## 3. 一次 L3 请求的时序（`createL3Authorizer.request`）

1. 生成 `requestId = l3-<now>-<seq>-<6位随机hex>`，写 `l3-request` 审计（含动作、目标标签、scope、count/durationMs）。
2. **安全桌面检查**：`isSecureTarget(target)`（`exe` 匹配 `logonui|consent|winlogon|lockapp.exe`，或 `title` 匹配 `windows security|用户账户控制|user account control|lock screen|登录|安全桌面`）或 `deps.secureDesktop()`（实际查当前前台窗口 exe 是否 `logonui.exe`/`consent.exe`/`winlogon.exe`/`lockapp.exe`）→ 直接返回 `allowed:false, code:'L3_SECURE_DESKTOP', decidedBy:'policy'`，不响铃、不弹框。
3. **已有会话授权**：`matchingGrant(target, action)` 命中 → `allowed:true, code:'L3_AUTH_ALLOWED', decidedBy:'session-grant'`，不再响铃/弹框。
4. **提示音**：`playL3Alert({ dataDir, requestId })`。读 `<dataDir>/foreground-sound.json`：`enabled === false` → 不放音（走视觉兜底）；`mode === 'custom'` → `<dataDir>/foreground-sound/custom.wav`；否则 `plugin/assets/foreground-sound/<preset>.wav`（只保留 `[a-z0-9_-]`）；没有就用 `chime.wav`。用 PowerShell `System.Media.SoundPlayer.PlaySync()`（2000ms 超时）播放，失败再 `[console]::Beep(880,150)`（1000ms）；还是失败就 `played:false, visualFallback:true`。结果写 `l3-alert` 审计。
5. **非抢焦点通知**：`requestL3Approval` 把 `requestId` 写成 `%TEMP%/evocu-l3/<requestId>.json` 的结果文件，启动 `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File scripts/l3-authorize.ps1 -RequestId ... -Target ... -Action ... -Scope ... -TimeoutMs ... [-VisualFallback]`。窗口是 `NoActivateForm`：覆写 `ShowWithoutActivation=true`，`CreateParams.ExStyle |= 0x08000000 | 0x00000080`（WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW），`TopMost=true`、`ShowInTaskbar=false`，贴主屏工作区右下（460x190、留 16px），**不调用 SetForegroundWindow/SetFocus/AttachThreadInput**。显示 `Target` / `Action` / `Scope`、倒计时、`Deny` / `Allow once` / `Allow session` 三个按钮。
6. 结果文件给出 `decision`（`allow`/`deny`/`timeout`/`cancelled`）、`code`、`scope`、`decidedBy`。脚本自己 250ms 的 Timer 到点写 `timeout`；`l3.ts` 另设 `timeoutMs + 1200` 的硬定时器，到点 `taskkill /PID ... /T /F` 并记 `timeout`；结果文件读不出来按 timeout（默认拒绝）处理；脚本不存在 → `L3_AUTH_UNAVAILABLE`；通知进程起不来 → 同码。
7. **用户答复后**：`allow` → 生成 `L3Decision{allowed:true, decidedBy:'user', soundPlayed: alert.played, visualFallback, ...}`；若用户选 `Allow session` 且请求本身 `scope:'session'`，存授权；特别地，`action === 'foreground-mode'` 的会话授权还会写一条 `action:'*'` 的该 target 授权（覆盖该 target 的后续动作）；用户选 `Allow once` 只这一次。非 allow → 见第 4 节的结果码；写 `l3-decision` 审计。

## 4. 超时默认拒绝与结果码

- 默认超时 `DEFAULT_TIMEOUT_MS = 15000`；单次请求可用 `req.timeoutMs` 覆盖。实际等待 `waitMs = req.timeoutMs ?? timeoutMs`，脚本倒计时文案是 `Auto-deny in N.Ns (timeout defaults to deny)`。
- 超时 → `decision: 'timeout'` → `code: 'L3_AUTH_TIMEOUT'`、`decidedBy: 'timeout'`、`allowed:false`，消息为 `授权超时（<waitMs>ms），默认拒绝：<action> → <目标>`。超时不是放行、不加时、不重弹。
- 其它失败：用户点 Deny → `L3_AUTH_DENIED`；用户关掉授权框 → `L3_AUTH_CANCELLED`；授权通知不可用（脚本缺失、进程起不来、ask 抛错）→ `L3_AUTH_UNAVAILABLE`；安全桌面 → `L3_SECURE_DESKTOP`；快照失败 → `L3_SNAPSHOT_FAILED`；执行抛错 → `L3_EXEC_FAILED`；`L3_AUTH_REQUIRED` 与 `L3_RESTORE_FAILED` 已定义但当前没有抛出路径（待补）。
- 所有非允许分支 `allowed:false`，调用方用 `L3Error.code` / `decision.message` 判断，不需解析文案以外的东西。
- `L3Decision.decidedBy` 取值：`user` | `timeout` | `policy` | `session-grant` | `system`。

## 5. 授权绑定：target / action / count / duration / scope

授权 key = `targetKey(target) + '::' + action`。`targetKey`：`{ screen: true }` → `'screen'`；否则 `exe.toLowerCase()|hwnd|pid|title.toLowerCase()` 四段拼成（缺的段为空串）。匹配规则 `matchingGrant`：`grant.target.screen || target.screen || targetKey(grant.target) === targetKey(target)`，且 `grant.action === '*' || grant.action === action`。所以：

- **target**：绑定到上述四段或整个 screen。`screen` 目标可匹配任何 target（注意这一宽泛性）；target 的 `hwnd`/`pid`/`exe`/`title` 任一不同都不是同一条授权。
- **action**：绑定到动作名。`action: 'foreground-mode'` 的会话授权额外写 `'*'` 通配授权，让该 target 的后续 L3 动作沿用（每次动作仍要过 `l3.execute` 并写审计，不是省略闸门）。其它动作的会话授权只覆盖自己的 action。
- **scope**：`once` 只对本次请求有效（不存 grant）；`session` 存入内存表，`DEFAULT_SESSION_TTL_MS = 30 * 60_000`（30 分钟）后过期；只在「请求是 session 且用户选 Allow session」时才算 session，否则降为 once。`clearGrants()` 在退出前台/关闭桌面控制/切模式时清空；授权只在进程内，不跨重启。
- **count**：`L3Request.count` 会写进 `l3-request` 审计文案；用户选会话级时把它记入 grant 的 `remaining`，每次复用扣 1，用尽即删（一次性授权不存 grant）。
- **durationMs**：`L3Request.durationMs` 同样进审计；会话级 grant 的 `expiresAt = min(now + 30 分钟 TTL, now + durationMs)`，到期自动失效。
- 请求里的 `reason` 只进审计，不参与授权匹配。没有 requestId 绑定：同一 target+action 的任一有效 grant 都会被复用（`hasGrant` 只查 target+action）。

## 6. 现场快照与恢复

`execute()` 在 `request` 之前先 `captureState()`（production 是 `driver.call('envstate')`）：

| 快照字段 | 来源 | 说明 |
| --- | --- | --- |
| foreground | `[Desk]::Foreground()`（hwnd） | 当前前台窗口 |
| focus | `[Desk]::Focus()` | 当前焦点控件/窗口（观测，restorestate 返回里没有单独一项） |
| cursor | `[Desk]::Cursor()` `[x, y]` | 鼠标位置 |
| clipboard | `{ present, text }` | 剪贴板文本；`present=false` 时不动剪贴板 |
| ime | `[Desk]::ImeState(foreground)` | 输入法状态（conversion、open 两项）；null 则不动 |
| display | `[Desk]::DisplaySize()` | 显示器尺寸（只读参考，不恢复） |
| audio | `{ devices: [status...], audiodg: boolean }` | 只读参考/隔离对比，不恢复 |

快照在 `request` 之前做；`captureState` 抛错 → 写 `l3-snapshot` 审计（ok:false），抛 `L3_SNAPSHOT_FAILED`，不请求、不执行。

执行后（**不论 `run()` 成功还是抛错**）若快照存在且有 `restoreState`：`driver.call('restorestate', { state })` → 依次尝试：`[Desk]::Refocus(foreground)`（还回前台窗口与焦点）、`[Desk]::CursorTo(cursor[0], cursor[1])`、`ClipSet(clipboard.text)`（仅 `present`）、`[Desk]::SetImeState(foreground, conversion, open)`。返回值是 `{ foreground, cursor, clipboard, ime }` 四个布尔；任意一项 === false 就 `restore.ok=false`，`detail` 是 `部分现场未恢复：<JSON>`；抛错则 `detail = 恢复现场失败：…`。全部成功 `detail = '前台窗口、焦点、鼠标、剪贴板与 IME 已恢复'`。写 `l3-restore` 审计。

- 若 `run()` 抛错且不是 `L3Error`：`throw new L3Error('L3_EXEC_FAILED', '前台输入执行失败：<failure>' + (restore 不完整时加分号详情), decision)`。
- `screen.ts` 把 `restore.ok=false` 的结果文字加上「（现场恢复不完整：…）」并附 `warning`，让模型能看见；不算静默成功。
- 没有注入 `captureState`/`restoreState` 的测试/嵌入场景就没有恢复这一环；production `computer.ts` 两条都接上（用 `desktopUse.foreground?.driver ?? desktopUse.driver`）。

## 7. 审计事件

每条的公共字段：`at`、`tool: 'desktop'`、`action`（事件名）、`app`（`target.exe ?? (target.screen ? '整个屏幕' : '窗口')`）、可选 `exe`/`title`/`hwnd`、`ok`、`result`（人读文案）、`reason`、`mode: 'l3'`。`safeAudit` 吞掉写审计时的异常——审计绝不弄坏授权。`requestId` 只在 `L3Decision` 里，当前审计条目没有独立 `requestId` 字段（待补）。

| action 事件名 | 何时写 | ok | result 示例 |
| --- | --- | --- | --- |
| l3-request | `request()` 一进来，安全检查之前 | 恒 true | `请求前台授权：动作 click，目标 …，范围 session，次数 1` |
| l3-alert | `playAlert` 返回后 | `alert.played` | `已播放前台授权提示音` / `提示音不可用（…），改用视觉通知` |
| l3-decision | 每个决策产生时（安全拒绝/沿用授权/用户答复/不可用） | `decision.allowed` | `用户已授权（会话级）：…` / `授权超时（15000ms），默认拒绝：…` |
| l3-snapshot | 快照失败 | false | `无法保存前台现场，已拒绝执行：…` |
| l3-execute-start | allowed 后、执行前 | true | `开始执行：click → …` |
| l3-execute-end | `run()` 结束或抛错的 finally | `run` 成功否 | `执行完成（<ms>ms）` / `执行失败（…）：…` |
| l3-restore | 恢复后 | `restore.ok` | 见第 6 节的 detail |

## 8. 与「需要前台操作」提示音的去重冷却衔接

已有的「需要前台操作」提示音（`plugin/lib/foreground-sound.mjs`）在助手回复或桌面工具错误里检测到「需要切到前台」时，写一个 cue 队列供设置页轮询播放。它的冷却：`CUE_GLOBAL_COOLDOWN_MS = 4000`（全局 4 秒）与 `CUE_COOLDOWN_MS = 15000`（同一 sessionId 15 秒），由 `recordForegroundCue(dataDir, info, now)` 判断；队列最多 20 条（`CUE_KEEP`），序号落盘 `foreground-sound-cue-seq.json` + `.bak.json`（防重启归零）。

L3 的提示音与它共用设置（`foreground-sound.json` 的 `enabled` / `mode` / `preset`），但**没有走同一条 cue 通道**：`src/desktop/l3.ts` 不 import `foreground-sound.mjs`，也不调用 `recordForegroundCue`，所以不参与 4s / 15s 冷却。**契约要求（待补）**：L3 请求的提示音必须与「需要前台操作」的提示音共用同一去重冷却——同一 `dataDir` 4 秒内已经响过、或同一 session 15 秒内已经响过，就不再响；一次 `l3-request` 只响一次；被冷却压掉时以 `visualFallback: true` 显示非抢焦点通知，不能因为没声音就不弹。提示音不可用（`played:false`）同样必须走视觉通知。`L3Decision` 的 `soundPlayed` / `visualFallback` 要如实反映（当前已有这两个字段）。

## 9. 安全桌面与硬边界

- 安全桌面/锁屏/UAC：`isSecureTarget` 的 `SECURE_EXE`（`logonui|consent|winlogon|lockapp.exe`）与 `SECURE_TITLE`（`windows security|用户账户控制|user account control|lock screen|登录|安全桌面`），加上 `secureDesktop()` 的当前前台 exe 检查；命中即 `L3_SECURE_DESKTOP`，不响铃、不弹框。
- 不给凭据/密码窗口做任何解锁：不自动填 UAC、不绕过。
- 前台模式需要管理员 helper（`createDesktopDriver({ elevated: true })`）与用户 UAC 确认；UAC 取消则 `startForeground` 失败，已清的 grants 不留。
- `l3.clearGrants()`：退出前台、关闭桌面控制、模式切换时调用；进程退出即无授权。
- 不绕过 L3 的路径：不得用命令行、脚本或别的方式替代前台输入。

## 10. 已知缺口（不在本轮改 src）

- `count` / `durationMs` 只写审计，不扣减/不过期。
- 与「需要前台操作」提示音的去重冷却未接线（第 8 节）。
- 审计条目无独立 `requestId` 字段。
- `L3_AUTH_REQUIRED` / `L3_RESTORE_FAILED` 已定义无抛出路径。
- 未做 L3 的真机验收记录；不要称已通过。
