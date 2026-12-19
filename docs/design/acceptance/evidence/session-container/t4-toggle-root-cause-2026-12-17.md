# T4 — `tests/desktopUia.test.ts` `<12>` toggle 在隔离桌面失败：根因与修复

- 日期：2026-12-17
- 对应设计：`docs/design/session-container-deepseek-fixes-2026-12-17.md` T4（54–65 行）
- 结论：不是测试环境中“窗口状态/消息泵没等”为前提的偶发问题，而是 UIA MSAA 代理的 `TogglePattern.Toggle()` 走 `SetFocus + SendInput`，在非输入桌面上必然失败；已用后台安全的 `BM_CLICK` 路径修复。

## 1. 根因（已证实）

隔离桌面 `WinSta0\exebox-t4` 的窗口站信息（原日志证据 `t4-diag-exebox3.log` 已清理；其第 2–5 行）：

```
STATION name=WinSta0 flags=0x1
DESKTOP name=exebox-t4 flags=0x0 handle=240
INPUT_DESKTOP name=Default handle=2692
BEFORE fg=0 fgClass= active=0 focus=0
```

`uia list` 把 `UIA 勾选` 列为 `CheckBox`、`patterns:["Toggle"]`、`enabled=true`、`focusable=true`、`offscreen=false`（日志证据 `t4-min-exebox-stdout.log` 已清理）。控件不是灰的，也不是离屏，ToggleState 是 `Off`。

WinForms CheckBox 没有原生 UIA peer，UIAutomationCore 由 MSAA 代理 `MS.Internal.AutomationProxies.WindowsButton` 提供 TogglePattern。在隔离桌面上调用 `TogglePattern.Toggle()` 抛出的真实异常（日志证据 `t4-min-exebox-stdout.log` 已清理，P2_ 行）：

```
P2_TOGGLE_EX_TYPE=System.InvalidOperationException
P2_TOGGLE_EX_HRESULT=0x80131509
P2_TOGGLE_EX_MSG=对象的当前状态使该操作无效。
P2_TOGGLE_EX_STACK= 在 MS.Internal.AutomationProxies.Misc.ThrowWin32ExceptionsIfError(Int32 errorCode)
  | 在 MS.Internal.AutomationProxies.Misc.SendInput(Int32 inputs, INPUT& ki, Int32 size)
  | 在 MS.Internal.AutomationProxies.Input.SendKeyboardInputVK(Int16 vk, Boolean press)
  | 在 MS.Internal.AutomationProxies.Misc.SetFocus(IntPtr hwnd)
  | 在 MS.Internal.AutomationProxies.WindowsButton.Invoke()
  | 在 System.Runtime.InteropServices.Marshal.ThrowExceptionForHRInternal(Int32 errorCode, IntPtr errorInfo)
P2_TOGGLE_STATE_BEFORE=Off
P2_TOGGLE_STATE_AFTER=Off
```

调用链是 `WindowsButton.Invoke() -> Misc.SetFocus(hwnd) -> Input.SendKeyboardInputVK -> Misc.SendInput -> SendInput`。`WinSta0\exebox-*` 不是输入桌面（`INPUT_DESKTOP name=Default`，`GetForegroundWindow()=0`），`SendInput` 失败，Win32 错误被 `ThrowWin32ExceptionsIfError` 包成 `E_INVALIDSTATE`（0x80131509，.NET 中文默认文案「对象的当前状态使该操作无效。」）。控件状态没有变（before Off → after Off），`CheckedChanged` 没触发，验证这不是等待/消息泵时序问题。

同一 probe 在 `WinSta0\Default`（输入桌面）成功（日志证据 `t4-min-probe2.log` 已清理：`P2_TOGGLE_STATE_AFTER=On`），所以设计文档记录的「主桌面通过、隔离桌面稳定失败」差异完全吻合。helper 把异常再包成 `控件「UIA 勾选」执行 toggle 失败：对象的当前状态使该操作无效。；先 desktop shot 看一眼当前界面，必要时重新 uia list`（与设计文档 60–61 行的 `<12>` 失败原文一致，见 （日志证据 `t4-repro-exebox-t4-stdout.log` 已清理）。

## 2. 最小实验（证明有后台安全路径）

对同一个 `UIA Check`（hwnd=4784260，ToggleState=Off），在 `exebox-t4` 上分别试：

- `SendMessageW(hwnd, BM_CLICK=0x00F5, 0, 0)`：`P2_BMCLICK_RET=0`，`P2_TOGGLE_STATE_AFTER=On`（日志证据 `t4-min-exebox-bmclick-stdout.log` 已清理）。
- MSAA `AccessibleObjectFromWindow` 的 `IAccessible.accDoDefaultAction(0)`：`P2_MSAA_HR=0x00000000`，`P2_MSAA_ACC_NAME=UIA Check`，`P2_TOGGLE_STATE_AFTER=On`（日志证据 `t4-min-exebox-msaa-stdout.log` 已清理）。

两者都不调用 SetForegroundWindow / SetFocus / SendInput，是窗口消息 / MSAA 调用，隔离桌面也能翻转控件（进而触发 CheckedChanged，`HELPER_AFTER checked=True`）。选用 `BM_CLICK`：`UiaAction` 的 invoke 分支已有 `SendClickToControl` 同一个安全机制，改动面最小。

## 3. 修复（`src/desktop/win32.ps1`）

- `src/desktop/win32.ps1:858-872`：`op == "toggle"` 分支不再直接 `((TogglePattern)pattern).Toggle()`。取 `now.NativeWindowHandle` 与 `now.ControlType`（try/catch 容错）：ControlType 为 `CheckBox` 或 `Button` 且窗口句柄 != 0 时，`SendClickToControl(new IntPtr(toggleNative), 0x00F5, IntPtr.Zero, IntPtr.Zero)`（BM_CLICK）；无自有窗口的控件仍回退 `((TogglePattern)pattern).Toggle()`。注释写明了 MSAA 代理的 SetFocus+SendInput 根因。
- `src/desktop/win32.ps1:882-884`：焦点红线 guard 从 `op == "invoke" && focusStolen` 扩为 `(op == "invoke" || op == "toggle") && focusStolen`（toggle 的 pattern 回退同样不得抢焦点；BM_CLICK 路径不抬窗不抢焦点）。
- `scripts/native/manifest.json:28-29`：`win32.sourceHash` `186e167699efd21e` → `c3e5a79ce8e7b4a2`，`sha256` → `b80becc617a582f6b3f136c532b2a1e1b2ced0e739d1c81ff7d4204ba2992ce8`（`scripts/build-native.ps1` 重建，同时重建 `scripts/native/wcu-win32-netfx.dll`）。
- `tests/nativeLoader.test.ts:153`：固定期望值同步为 `c3e5a79ce8e7b4a2`。
- 备注：`docs/design/ui-automation.md:52` 的映射文字仍写 `toggle -> TogglePattern.Toggle()`；实现现在对窗口控件先用 BM_CLICK，仅在无窗口句柄时回退 TogglePattern。该设计文档不在 T4 可写范围，未改。

## 4. 修复后验证（2026-12-17）

- 隔离桌面（runner 新建 `WinSta0\exebox-t4`）：`node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/desktopUia.test.ts` → `T4_DESKTOP_RUN desktop=exebox-t4 pid=33144 exit=0 ... elapsedMs=16096`；用例 ✔ (15863.5249ms)，tests 1 / pass 1 / fail 0（日志证据 `t4-fixed-exebox-t4-stdout.log` 已清理）。
- 主桌面（`WinSta0\Default`）：同一用例 ✔ (10248.3441ms)，pass 1 / fail 0（日志证据 `t4-main-desktop-after-2026-12-17.log` 已清理）。
- 隔离桌面最小复测：`HELPER_TOGGLE={"op":"toggle","ref":"0/0","name":"UIA Check","role":"CheckBox","patterns":["Toggle"],"gone":false,"focusStolen":false}`，`HELPER_AFTER checked=True`（日志证据 `t4-min-exebox-fixed-stdout.log` 已清理）。
- 专项：`node ... --test tests/win32LeakGuard.test.ts tests/desktopUiaInput.test.ts tests/nativeLoader.test.ts` → tests 50 / pass 50 / fail 0 / duration 36993.0576ms（日志证据 `t4-targeted-tests-2026-12-17.log` 已清理）。
- 相关专项（全部引用 win32.ps1 的 7 个测试文件）：tests 94 / pass 94 / fail 0 / duration 39299.3237ms（日志证据 `t4-related-tests-2026-12-17.log` 已清理）。
- `npm run typecheck` → exit 0。`git diff --check` → 无输出、exit 0。
- `src/desktop/win32.ps1` → `NON_ASCII=0`、PowerShell AST errors = 0（`t4-ps1-ast-check-2026-12-17.txt`）。

## 5. 证据文件（docs/design/acceptance/evidence/session-container/）

- （日志证据 `t4-repro-exebox-t4-stdout.log` 已清理） — 修复前隔离桌面 <12> 失败原文（FAIL:<12> ...）
- （日志证据 `t4-min-exebox-stdout.log` 已清理） — 修复前 probe：Toggle 的 InvalidOperationException 0x80131509 与完整栈、状态 Off→Off
- （日志证据 `t4-min-exebox-bmclick-stdout.log` 已清理） / （日志证据 `t4-min-exebox-msaa-stdout.log` 已清理） — BM_CLICK / MSAA 翻转成功（Off→On）的最小实验
- （日志证据 `t4-min-exebox-fixed-stdout.log` 已清理） — 修复后 helper toggle 成功，focusStolen:false
- （日志证据 `t4-fixed-exebox-t4-stdout.log` 已清理） — 修复后隔离桌面 desktopUia.test.ts 1/1 通过
- （日志证据 `t4-main-desktop-after-2026-12-17.log` 已清理） — 修复后主桌面通过
- （日志证据 `t4-targeted-tests-2026-12-17.log` 已清理） — 三个专项 50/50
- （日志证据 `t4-diag-exebox3.log` 已清理） — 窗口站/输入桌面/foreground 0 的现场
- `t4-desktop-runner.ps1` / `t4-uia-probe2.ps1` / `t4-min-form.ps1` — 可复跑的最小实验脚本（纯 ASCII）
