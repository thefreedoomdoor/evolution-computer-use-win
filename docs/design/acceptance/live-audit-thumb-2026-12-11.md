# Go-3 审计浮窗实时缩略 验收 — 2026-12-11

分支 `feat/faster-reaction`。承接 Go-1（headless）与 Go-2（屏外停靠），补上「让用户看得见 agent 正在操作的那个窗口」。只动 `src/`、`scripts/`（浮窗宿主与 native 产物）与设置页。

## 现状与增量

- **已有**：审计浮窗每步的**静态缩略图**（`auditOverlayShowThumb` 开启时，`AuditFrame.LoadThumb` 读 `audit-live.tsv` 第 7 列 `shot` 的 PNG）。
- **本次增量**：把**最新一步**的缩略区变成**实时刷新**——按该步绑定的窗口句柄 `hwnd`，低帧 `PrintWindow` 抓该窗口画面并画进这一行的缩略区。屏外停靠（Go-2）的窗口同样能抓（PrintWindow 与屏幕位置无关）。

## 技术选择（为什么是 PrintWindow 而不是 DWM）

`AuditFrame` 是 `UpdateLayeredWindow` 的 alpha 分层窗口（见 `Present()`）。DWM 缩略图（`DwmRegisterThumbnail`）无法合成进 ULW 分层窗口，所以采用可行性文档里既定的**回退**：低帧（≤ ~450ms/次）`PrintWindow`。视觉结果一致，且额外覆盖屏外窗口；DWM 只对「可见、未最小化」的目标有效。

## 改动

- `src/audit.ts`：`AuditEntry.hwnd?`；`audit-live.tsv` 增加第 8 列 `hwnd`；`flush` 写 8 列，`loadLive` 兼容旧 7 列（补空）。**日文件 JSONL 契约不变**（`hwnd` 只进 audit-live）。
- `src/desktop/turns.ts`：`about?()` 增加 `hwnd`，记录时写进审计。
- `src/desktop/desktop.ts`：`about()` 带出当前绑定窗口的 `window.hwnd`。
- `src/appearance.ts`：`AuditLayout.liveThumb`（默认 `false`）+ 归一化。
- `src/desktop/overlay.ts`：透传 `auditOverlayLiveThumb`。
- `plugin/lib/client.js`：设置页新增勾选「最新一步实时刷新（需开缩略图）」。
- `docs/design/appearance.md`：layout 示例补 `liveThumb`。
- `scripts/windows-takeover.cs`：
  - `Native` 增加 `IsWindow` / `IsWindowVisible` / `IsIconic` / `GetClientRect`。
  - `AuditFrame.Row.hwnd`；`Poll` 解析第 8 列。
  - `UpdateLive()`：跟踪最新行的 `hwnd`，每 ≤450ms `CaptureLive` 一次；换窗/关窗/开关变化时清空或重抓。
  - `CaptureLive()`：`PrintWindow(PW_CLIENTONLY|RENDERFULLCONTENT)` 抓客户区，等比缩到 ≤72×44。
  - `BuildBlock`：**最新一行**用实时图，其余仍用静态 `shot`。
  - `Configure` 读 `auditOverlayLiveThumb`；`Dispose` 释放实时图。
- `scripts/native/wcu-takeover-netfx.dll` + `scripts/native/manifest.json`：按改后的源码重建并更新 `sourceHash`/`sha256`（预编译快路径继续可用，不再回退源码编译）。

## 测试（`npm test` 实跑）

- `tests/audit.test.ts`：原「7 列」用例改「8 列」；新增「第 8 列带绑定的 hwnd，旧 7 列行仍能加载并补空」。
- `tests/appearance.test.ts`：`liveThumb` 默认关、显式开被接受。
- 全量：**362 tests / 360 pass / 0 fail / 2 skipped**（基线 360/358/0/2，新增 2 例）。

## 真机（真实 WinForms 目标窗口 + 落盘 DLL）

用 `scripts/native/wcu-takeover-netfx.dll` 反射构造 `AuditFrame`，喂一条 `hwnd` 指向真实窗口的 audit-live，驱动 `Poll`：

```
liveShot present: True; liveTarget: 1191446 (target 1191446); size: 69x44
```

即：抓到的是**该 hwnd 的窗口内容**、尺寸 69×44。渲染整块面板见证据：最新一行右侧贴上了实时的橙色目标窗口缩略。

- `docs/design/acceptance/evidence/live-audit-thumb/panel.png`（整块审计面板，最新行带实时缩略）
- `docs/design/acceptance/evidence/live-audit-thumb/thumbnail.png`（实时抓到的缩略图本身）

预编译完整性：

```
precompiled=takeover
Import-PackagedHelper takeover: True
```

## 门禁（实跑）

| 门禁 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm test`（全量） | **362 / 360 / 0 / 2 skipped** |
| `git diff --check` | 无输出 |
| `windows-takeover.cs` 编译（PS 5.1 netfx） | COMPILE OK |
| 预编译 DLL 完整性 | `precompiled=takeover`，True |

## 说明 / 边界

- **默认关**：`liveThumb` 默认 `false`，且需 `showThumb` 一起开；不改变现有用户观感。
- 目标**最小化 / cloaked / headless** 时 `CaptureLive` 返回 null，该行回退为原来的静态 `shot` 缩略图，不会伪造。
- 实时刷新最长约 450ms 一次，`PrintWindow` 在 UI 线程同步执行；失败只保留上一帧，不报错、不阻塞操作。
- 与 Go-1 不叠加：headless 浏览器没有窗口可抓，仍用 `page_*` 的 CDP 截图。
