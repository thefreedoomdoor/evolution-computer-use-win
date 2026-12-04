# cyble 多鼠标 —— 交接文档（handoff.md）

> 交接时间：2026-12-02 14:21（+08:00）
> 分支 / HEAD：`cyble` / `e231865`（`docs: anchor the handoff note to the size-proof commit`）
> 前置交接：[docs/HANDOFF-cyble-2026-12-02.md](docs/HANDOFF-cyble-2026-12-02.md)

---

## 0. 一句话现状

- **工作区已包含两批未提交（用户要求暂不 commit）的源码与测试改动**：
  1. **A16 真机阻断修复**：已查明 14:01 真机 A16 有点击、有审计行却无物理指针的 3 个生产缺陷并修复，本地真实 `msedge.exe` + `win32.ps1` 实测已产出 `space: "physical"` 与真实屏幕坐标。
  2. **Q3 透传与轨迹增强**：已让多指针探针透传 `DSH_MULTI_POINTER_CAPTURE` / `DSH_MULTI_POINTER_FRAME_TRACE`（并支持 `config` 注入），`TraceLine` 补充 `opacity` / `headingDeg`。
- **门禁已全部过关**（最后一次编辑后实跑）：`typecheck=0`、`build=0`（`lib/` 构建于 `2026-12-02 14:19:10`）、全量 `npm test` `891 tests / 889 pass / 0 fail / 0 cancelled / 2 skipped`（`27127.8286ms`）、`git diff --check` exit `0`。
- **DSH 进程现状（14:20:53 实测）**：`DeepSeek Harness.exe` 进程数 `0`（已退出，尚未重启加载 `14:19:10` 的新 `lib/`）；无残留 `evolution-computer-use` / `a16-diag` Edge 进程。
- **剩余真机验收**：**A16 / Q5**（重启 DSH 后即可复测）、**Q3**（60fps 实屏录屏核验）、**Q4**（十个真实子 Agent 真实工具操控）。

---

## 1. 本轮已完成的工作与改动文件（未 commit）

### 1.1 A16 网页物理指针闭环修复（已通过真机 Edge 端到端验证）

14:01 DSH 真机运行 A16 时，`page_click` 将 `#log` 改为 `CLICKED 2026-12-02T06:01:57.139Z`，`companion-live.json` 出现 `Agent 1 - 3f2788`，但 `pointer-state-36396.json` 停留在 `{"revision":2,"pointers":[]}`。经本地真实 `msedge.exe` + `win32.ps1` 逐层排查，定位并修复以下缺陷：

1. **[src/browser/geometry.ts](src/browser/geometry.ts)**（`readWindow` / `readRenderer` / `pickCandidate`）
   - **根因**：`win32.ps1` 的 `MeasureContent` 枚举浏览器 PID 下所有窗口，真实 Edge 进程必然带有隐藏 `0×0` 辅助窗口（`Touch Tooltip Window`、`IME`、`WorkerW`、`Chrome_WidgetWin_0`、不可见 `DirectUIHWND`）；旧 `readWindow`/`readRenderer` 对所有条目调用 `isRect`（要求 `width > 0 && height > 0`），导致 `readContentAnswer` 整包返回 `null`。另外 Windows 可能在 GUI 进程附着 `50×50` 的 `UAC_InputIndicatorOverlayWnd` / `UAC Input Indicator` 可见浮窗。
   - **修复**：引入 `isRawRect`/`readRawRect`（允许非可见/最小化/遮蔽窗口与不可见 renderer 保留 `0×0` 原始测量，可见候选窗口与可见 renderer 仍严格要求正面积）；在 `pickCandidate` 中跳过 `UAC_InputIndicatorOverlayWnd` 与 `UAC Input Indicator`。
2. **[src/browser/cdp.ts](src/browser/cdp.ts)**（`WITNESS_EXPRESSION`）
   - **根因 1**：在 Chromium/Edge WebIDL 中，`innerWidth`、`innerHeight`、`devicePixelRatio` 是 **`window` 自身的原生 getter**，不在 `Window.prototype` 上（实测 `Object.getOwnPropertyDescriptor(Window.prototype, 'innerWidth') === undefined`）。旧代码要求 `getter(Window.prototype, ...)` 且 `!hasOwn(window, ...)`，导致隔离世界检查 `realmIntact` 在真机 Edge 上恒为 `false`。
   - **根因 2**：JS 模板字符串内的正则 `/\{\s*\[native code\]\s*\}/` 缺少双转义，`\s`、`\[` 被模板插值吞掉。
   - **修复**：导出 `WITNESS_EXPRESSION`；改用 `windowGetter(key)`（接受 `window` 自身原生 getter 或未被遮蔽的 `Window.prototype` 原生 getter）；正则改为 `\\{\\s*\\[native code\\]\\s*\\}`。
3. **[src/browser/page.ts](src/browser/page.ts)**（`place()`）
   - **根因**：`desktop_mode({mode:"background"})` 不预启动 `win32.ps1`；首次 `page_click` 触发冷启动 + C# `Add-Type` 编译 + `browserProfile` 实测可达 `9336 ms`，原 `bounded(..., 3_000)` 直接超时弃用测量结果。
   - **修复**：将 `place()` 内测量超时从 `3_000` 放宽至 `15_000`。
4. **[artifacts/cyble-validation-20261201/a16/a16-probe.ps1](artifacts/cyble-validation-20261201/a16/a16-probe.ps1)**（本地未入库脚本）
   - **修复**：原第 22 行读取 `companion-live.json` 的 `$_.action` / `$_.x` / `$_.y`（字段名错误），实际结构在 `$_.last.kind` / `$_.last.phase` / `$_.last.x` / `$_.last.y`，已修正。

**真机复现验证**（以真实 `createComputerUse` + `win32.ps1` + `msedge.exe` 打开 `http://127.0.0.1:47821/click-target.html` 并 `page_click`）：
- `approaching` / `executing` / `progress` 阶段均实际产出 `space: "physical"` 与物理坐标 `to: {"x":643,"y":759}`。

### 1.2 Q3 捕捉与逐帧轨迹透传（尚未真机录屏验收）

1. **[probes/desktop-multi-pointer/index.mjs](probes/desktop-multi-pointer/index.mjs)**
   - 新增并导出 `helperEnvironment(config, baseEnv)`，`startHelper()` 在 `spawn` 时传入 `{ env: helperEnvironment(config), windowsHide: true, stdio: 'ignore' }`，透传 `process.env` 中的 `DSH_MULTI_POINTER_CAPTURE`、`DSH_MULTI_POINTER_FRAME_TRACE`，并支持探针 `config.capture` / `config.frameTrace` 覆盖。
2. **[scripts/windows-takeover.cs](scripts/windows-takeover.cs)**
   - `TraceFrame` 首次写 `DSH_MULTI_POINTER_FRAME_TRACE` 时自动创建父目录；`TraceLine` 在 `visuals` 每项中追加 `opacity`，并在非 `NaN` 时追加 `headingDeg`。
3. **新增与更新单测**：
   - [tests/browserGeometry.test.ts](tests/browserGeometry.test.ts)（+2 用例）
   - [tests/browserGeometryIntegration.test.ts](tests/browserGeometryIntegration.test.ts)（+1 `vm` 实测 `WITNESS_EXPRESSION` 用例）
   - [tests/desktopMultiPointer.test.mjs](tests/desktopMultiPointer.test.mjs)（+2 用例）
   - [tests/fixtures/pointer-animation.cs](tests/fixtures/pointer-animation.cs) + [tests/desktopPointerAnimation.test.ts](tests/desktopPointerAnimation.test.ts)（`POINTER_ANIMATION_OK 42`）

---

## 2. Antigravity ↔ DSH 自动化边界（已实测确认）

1. **Antigravity 沙箱桌面隔离（`exebox`）**：
   - Antigravity 的 `run_command` 运行在 `WindowStation=WinSta0`、`Desktop=exebox-ZKKNBXVXA6URLVRP6EGFOZRCPZ`。
   - 在该桌面下 Win32 `GetCursorPos` 返回 `ok=False err=5`（`ERROR_ACCESS_DENIED`），会导致 [scripts/windows-takeover.cs](scripts/windows-takeover.cs) `SampleCursor` fail-closed 隐藏指针；且从 `run_command` 启动的 GUI 进程不显示在用户实体桌面 `WinSta0\Default` 上。
   - 因此 **DSH Desktop 必须由用户在实体桌面启动**（不要从 Antigravity shell 里启动它来跑真机指针/录屏验收）。
2. **Web GUI 鉴权与 ACP 核实**：
   - DSH Desktop 的 Web GUI `GET /` 返回 `401 Unauthorized`（`dsh web authentication required; reopen the URL printed by dsh web.`）。
   - `D:\harness-desktop\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host` **不提供 ACP 服务**；`D:\harness-desktop\resources\runtime\cli\bin\dsh.cmd acp` 只是独立的 `acp` profile（stdio JSON-RPC），不能接入 Electron 托管的 `desktop` profile。
   - **配合模式**：由用户在实体桌面操作 DSH UI 发起提示词，Antigravity 负责代码修改、构建、测试、后台起停测试页与采样器（`127.0.0.1` 回环与 `~/.evolution-computer-use` 文件系统互通）。

---

## 3. 工作区与后台任务快照

### 3.1 `git status --short`（未提交，共 10 个已追踪文件修改 + 2 个本地不入库项）

- 已修改（待验收后决定提交拆分）：
  - `M probes/desktop-multi-pointer/index.mjs`
  - `M scripts/windows-takeover.cs`
  - `M src/browser/cdp.ts`
  - `M src/browser/geometry.ts`
  - `M src/browser/page.ts`
  - `M tests/browserGeometry.test.ts`
  - `M tests/browserGeometryIntegration.test.ts`
  - `M tests/desktopMultiPointer.test.mjs`
  - `M tests/desktopPointerAnimation.test.ts`
  - `M tests/fixtures/pointer-animation.cs`
- 未入库本地记录（保留，不入库）：`?? PROJECT-CARDS.md`、`?? docs/design/acceptance/`、`artifacts/cyble-validation-20261201/a16/`。
- `lib/` 已于 `2026-12-02 14:19:10` 重建完成（`npm.cmd run build` exit 0）。

### 3.2 后台任务注意

- 原会话中曾启动 `task-105`（`static-server.mjs` 监听 `127.0.0.1:47821`）与 `task-438`（`a16-probe.ps1` 写 `artifacts/cyble-validation-20261201/a16/a16-history-4.jsonl`，600s）。
- **接手后请先检查**：若本会话关闭导致后台进程被回收，请重新确认 `47821` 是否响应（`Invoke-WebRequest http://127.0.0.1:47821/click-target.html`）并重起 `static-server.mjs` 与 `a16-probe.ps1`。

---

## 4. 接手后的执行顺序

### 第 1 步：完成 A16 / Q5 真机验收

1. 确认用户在**实体桌面**启动了 `DeepSeek Harness.exe`，且宿主 `CreationDate` 晚于 `lib/` 构建时间（`2026-12-02 14:19:10`）。
2. 确认静态测试页在线（否则重起）：
   ```powershell
   & 'D:\Program Files\nodejs\node.exe' `
     'D:/evolution-computer-use/artifacts/cyble-validation-20261201/a16/static-server.mjs' `
     'D:/evolution-computer-use/artifacts/cyble-validation-20261201/a16' 47821
   ```
3. 启动新版采样器（输出到 `a16-history-4.jsonl`）：
   ```powershell
   powershell.exe -NoProfile -ExecutionPolicy Bypass -File `
     "D:/evolution-computer-use/artifacts/cyble-validation-20261201/a16/a16-probe.ps1" `
     -Out "D:/evolution-computer-use/artifacts/cyble-validation-20261201/a16/a16-history-4.jsonl" -Seconds 600
   ```
4. 请用户在 DSH Desktop 中运行 A16 提示词：
   - root：`multi_mouse({enabled:true, task:"验证网页操作驱动多指针与审计"})`
   - 派 1 个真实子 Agent 严格按顺序：`desktop_mode load` → `desktop_mode({mode:"background"})` → `page_open/page_read/page_click/page_shot` load → `page_open("http://127.0.0.1:47821/click-target.html")`（窗口保持可见非最小化）→ `page_read()` → `page_click({ref:1})` → `page_read()` 确认 `#log` 为 `CLICKED ...`
   - 子 Agent 完成后等 ~3 秒让 release 落盘，再 `multi_mouse({enabled:false})`，清理测试浏览器窗口（遵循 Q6 不关已有用户窗口）。
5. 核对三条判据：
   - `a16-history-4.jsonl` 中 `pointer-state-*.json` 出现 `cursorAnchor:"spawn"`、非零物理 `x/y`、`motionMs≈1091`（及结束时 `cursorAnchor:"release"`）；
   - `comp` 行出现 `Agent 1 - <id>|click:...|x,y`（物理坐标非空）；
   - `#log` 为 `CLICKED <ISO时间>`。
6. 写 `artifacts/cyble-validation-20261201/a16/lead-report.md`，停掉测试页服务与采样器，在 `PROJECT-CARDS.md` 中记录 A16 / Q5 结论。

### 第 2 步：Q3 严格 60fps 真实像素核验

- 让用户在实体桌面以环境变量 `DSH_MULTI_POINTER_CAPTURE=1` 与 `DSH_MULTI_POINTER_FRAME_TRACE=<path>` 重启 DSH（或在 `evolution-multi-pointer` config 临时配置 `capture: true`、`frameTrace: ...`，测完恢复）。
- 派真实子 Agent 执行移动/拖动，同时用 ffmpeg/ddagrab 录屏 + 读取 `frameTrace`，核对逐帧提交时间线与视频像素。

### 第 3 步：Q4 十个真实子 Agent 验收

- 派十个真实子 Agent 各自通过操作工具驱动虚拟指针移动并排成一列，保存「工具调用 + 应用响应 + `pointer-state` / `companion-live`」关联证据（不得用代码生成轨迹替代）。

### 第 4 步：交付

- 全部改动最终跑一次 `npm.cmd run typecheck && npm.cmd run build && npm.cmd test` 确认全绿，再分主题 `git commit` 并推送 fork：
  ```powershell
  $env:GIT_TERMINAL_PROMPT='0'; git push fork HEAD:refs/heads/cyble
  ```
- 严禁推 `origin`、严禁 `--force`、严禁 `npm publish`、严禁清默认 arbiter marker / 杀未知 broker。
