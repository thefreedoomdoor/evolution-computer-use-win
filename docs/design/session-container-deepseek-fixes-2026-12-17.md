# Session 容器分支（feat/session-container）验收问题与改动任务书

> 给执行代理（DeepSeek）的改动说明：请先通读仓库根目录 [AGENTS.md](file:///D:/evolution-computer-use/AGENTS.md) 红线后再动手。不要手动改 `lib/`（由 `npm run build` 生成）；测试必须使用临时目录与 mock / `EVOCU_*` 隔离；所有新增/修改文案用 `assert.equal` 精确断言。

---

## T1（P1 · 必修）：子会话生产态清理缺失与 `startSession` 并发保护

**文件**：[src/computer.ts](file:///D:/evolution-computer-use/src/computer.ts)（约 `L239-L325`、`L660`）与 [src/desktop/sessionTracker.ts](file:///D:/evolution-computer-use/src/desktop/sessionTracker.ts) / [src/desktop/sessionHost.ts](file:///D:/evolution-computer-use/src/desktop/sessionHost.ts)

**问题描述**：
1. `src/computer.ts:255` 在 `stopSession` 里调用 `current.tracker.cleanupOrphanedSessions(options.sessionEnumerate ?? (() => []), options.sessionLogoff ?? (() => false), current.sessionId)`，**没有提供 Windows 生产默认实现**，导致真实运行时退出 `session` 模式后从不枚举也从不注销孤儿子会话（真机 `qwinsta` 观察到 `Session 2` 在 `off` 后长期保持 `Disc` 留存）。另外请核对架构契约 [session-container-architecture.md](file:///D:/evolution-computer-use/docs/design/session-container-architecture.md) §5.3 的策略：退出 `session` 时是否只清理孤儿还是也按策略注销本次受管子会话（避免浏览器/应用长期驻留后台占用内存），并确保绝不误注销控制台会话或非当前用户会话。
2. `startSession()`（`L261`）只有 `if (sessionUse) return undefined;` 检查，**没有 `sessionStarting` 进行中互斥 Promise**；若外部并发触发 `setDesktopMode('session')` 与按应用策略 `open`，可能同时拉起两份 `sessionHost` 并泄漏其一。
3. `startSession()` 中 `!delivery.ok` 或 `typeof link.onLine !== 'function'` 提前返回分支仅调用 `host.dispose()`，未先尝试 `host.disconnect()`；`computer.stop()`（`L660`）使用 `void stopSession('exit')` 触发异步清理，需确认无未捕获异常及控制桥关闭竞争。

**改动要求**：
- 为 `sessionEnumerate` 与 `sessionLogoff` 补齐 Windows 生产默认实现（仅在无测试注入时使用，枚举当前用户非 console/非当前进程会话并调用 `WTSLogoffSession`），并与 `sessionTracker` 现有单元测试隔离。
- 为 `startSession()` 增加并发复用的 in-flight Promise 锁；异常退出或提前返回分支确保释放 `host` / `preview` / `unbindHostEvent`。
- 补充单元/集成测试覆盖：并发 `startSession()` 只调用一次 `host.connect()`；生产默认清理逻辑的安全边界（绝不注销 console / 当前会话 / 他人会话）。

---

## T2（P1 · 必修）：共享内存帧桥异常退出同步 & 跨会话 `Global\` 说明/去重

**文件**：[src/desktop/sessionPreview.ts](file:///D:/evolution-computer-use/src/desktop/sessionPreview.ts)（约 `L981-L1105`）、[scripts/child-session-frame-bridge.ps1](file:///D:/evolution-computer-use/scripts/child-session-frame-bridge.ps1)

**问题描述**：
1. `createFrameBufferBridgeBackend` 在 `child.on('exit')`（`L1066-L1074`）时把 `entry.closed = true`，但如果桥进程是在 `ready` **之后**意外崩溃退出，上层 `SessionPreviewController` 仍保持 `mapping !== null`，导致 `controller.getState().enabled` 依然返回 `true`（直到手动 `disable()`/`close()`）。
2. `flushPending`（`L998-L1002`）与 `writePng`（`L1084-L1087`）中重复写了同一段 `pngBase64` JSON 序列化逻辑，应抽出共用辅助函数。
3. 真机验证现象：主进程为标准权限（Medium IL）时缺少 `SeCreateGlobalPrivilege`，`CreateFileMappingW("Global\\...")` 会被系统以 Win32 错误码 `5`（拒绝访问）拦截，当前 `-Namespace Auto` 回退至 `Local\evocu_<id>_frames`（仅限主桌面所在同一会话内可见，例如 DSH/主会话预览可读）。若后续需要**子会话（Session 2）与主会话跨会话直接读写共享内存**，不能由未提权 Node 主进程创建 `Global\`，应改为在提权侧（如随包已提权的子会话 helper 或提权托管宿主）创建 `Global\evocu_<id>_frames`。

**改动要求**：
- 为 `createFrameBufferBridgeBackend` / `SessionPreviewController` 补齐“桥进程已 `ready` 后意外退出时的状态回收或只读可感知回调”（避免 `controller.getState().enabled` 虚报为启用且静默丢帧），并在 `tests/wave3Integration.test.ts` 补一条“桥进程中途退出后状态收敛”的测试。
- 抽取 `serializePngCommand` / `encodePngBase64` 共用 helper，消除 `sessionPreview.ts` 重复代码。
- 在架构或代码注释中明确 `Auto` 回退 `Local\` 与跨会话 `Global\` 的权限边界；如当前架构允许非管理员主会话仅用 `Local\` 同步给主桌面阅读端，同步更新文档契约。

---

## T3（P1 · 前端体验边界）：设置页 `SessionPanel` 预览状态同步与 `0 fps` 提示

**文件**：[plugin/lib/client.js](file:///D:/evolution-computer-use/plugin/lib/client.js)（约 `L190-L245`）

**问题描述**：
1. 用户把「预览帧率」选为 `0（不预览）` 后点击「打开预览」按钮，请求 `{ visible: true, fps: 0 }` 后服务端诚实返回 `{ visible: false }`，但前端提示文案直接显示 `'已关闭子会话预览。'`，语义别扭（用户点的是打开预览）。
2. 当预览处于打开状态（`preview === true`，按钮显示「关闭预览」），若后台因空闲超时或外部 `desktop_mode('off')` 停掉了子会话，用户在面板点击「关闭预览」会收到 HTTP 400（`status: 'not-running'`，`当前没有正在运行的子会话。`），此时 `preview` 状态不会被复位为 `false`，按钮卡在「关闭预览」。

**改动要求**：
- 点「打开预览」时若 `targetFps === 0`，直接给出明确提示（或拦截提示 `'当前帧率为 0（不预览），请先选择 30/60/120 fps'`）而不发无效的“开启”误导文案。
- 在 `togglePreview` 收到 `data && data.status === 'not-running'` 时，同步 `setPreview(false)` 并保留清晰的错误提示。
- 保持纯 JS（无构建链），跑通 `node --check plugin/lib/client.js` 与 `tests/pluginRoutes.test.ts` / `tests/wave3Integration.test.ts`，并在真实 DSH 设置页做一次点击实测截图存证（此前未做真实浏览器点击验证）。

---

## T4（P2 · 排查环境差异）：`tests/desktopUia.test.ts` 第 `<12>` 步在隔离桌面下失败

**文件**：[tests/desktopUia.test.ts](file:///D:/evolution-computer-use/tests/desktopUia.test.ts)、[tests/fixtures/desktop-uia.ps1](file:///D:/evolution-computer-use/tests/fixtures/desktop-uia.ps1)、[src/desktop/win32.ps1](file:///D:/evolution-computer-use/src/desktop/win32.ps1)

**现象描述**：
- 在 2026-12-17 主桌面控制台会话（`WinSta0\Default`）实跑记录 [w2-npm-test-full-2026-12-17.log](file:///D:/evolution-computer-use/docs/design/acceptance/evidence/session-container/w2-npm-test-full-2026-12-17.log) 中，该用例通过（`11763ms`）。
- 在当前 CC-Haha 隔离桌面（`WinSta0\exebox-*`）下，无论全量并发还是单独执行 `node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/desktopUia.test.ts`，均稳定在第 `<12>` 步失败：
  `FAIL:<12> toggle flips the checkbox the window is holding the helper refused: 控件「UIA 勾选」执行 toggle 失败：对象的当前状态使该操作无效。；先 desktop shot 看一眼当前界面，必要时重新 uia list`

**改动/排查要求**：
- 确认 `win32.ps1` 的 `Uia` `toggle` 分支与 `desktop-uia.ps1` 在非交互/隔离桌面窗口站下的真实原因（WinForms `CheckBox` `TogglePattern` 与当前窗口状态/消息泵/桌面活跃态关系），在不削弱生产红线与测试断言的前提下，确定是测试环境前置说明还是可通过显式消息泵同步/窗口状态判定修复，使原因清晰可复现。

---

## T5（P2 · 文档、脚本整洁与功能卡片收尾）

**文件**：
- [README.md](file:///D:/evolution-computer-use/README.md)（`L419` 测试数量仍写 `670 / 668 / 2`）
- [README.en.md](file:///D:/evolution-computer-use/README.en.md)（`L418` 测试数量仍写 `670 / 668 / 2`）
- [docs/design/acceptance/session-container-2026-12-17.md](file:///D:/evolution-computer-use/docs/design/acceptance/session-container-2026-12-17.md)（`L55-L56` 仍标注 `sessionPreview` 与 `wcu-session-netfx.dll`「尚未接入」，已被本轮接线覆盖）
- [scripts/child-session-host.ps1](file:///D:/evolution-computer-use/scripts/child-session-host.ps1) & [scripts/child-session-launch.ps1](file:///D:/evolution-computer-use/scripts/child-session-launch.ps1)
- [PROJECT-CARDS.md](file:///D:/evolution-computer-use/PROJECT-CARDS.md)

**改动要求**：
1. 更新 `README.md`、`README.en.md` 中的测试数、Wave 3 共享内存预览生命周期与 `wcu-session-netfx.dll` 接入状态说明。
2. （可选）保持 `SESSION_SOURCE_HASH`（`1b239333ab700278`）完全不变的前提下，检查 `child-session-host.ps1` 与 `child-session-launch.ps1` 两处从 sibling `.ps1` 提取 C# `@'...'@` 块并调用 `Import-PackagedHelper -Name session` 的逻辑是否可通过 [native-loader.ps1](file:///D:/evolution-computer-use/scripts/native-loader.ps1) 提供公共小函数收敛（注意 `child-session-launch.ps1` 在临时 `StageDir` 下也要继续命中快路径，且保证 `.ps1` 仍为纯 ASCII、`AST=0`、`build-native.ps1 -Check` 通过）。
3. 待上述修改完并在交互桌面跑过全量四门禁（`npm run typecheck` → `npm run build` → `npm test` → `git diff --check`）及真实设置页点击检查后，在支持 `project_cards` 工具的 DSH 会话中补记 `F10` 功能卡并本地提交。
