# Session 容器 Wave 3 接线终验记录 — 2026-12-17

- 分支：`feat/session-container`（基线 `62de0e7`）
- 结论：**核心接线功能与真机 E2E 实测通过**，但验收审计发现若干遗留缺陷与待完善项（已整理为可派发给 DeepSeek 的改动任务书 [session-container-deepseek-fixes-2026-12-17.md](file:///D:/evolution-computer-use/docs/design/session-container-deepseek-fixes-2026-12-17.md)）。**尚未 commit、未 merge、未 push。**

## 1. 本轮最终代码状态后的门禁结果

1. **`npm run typecheck`**：退出码 0。
2. **`npm run build`**：退出码 0（重建 `lib/` 与 `plugin` 运行时依赖）。
3. **`scripts/build-native.ps1 -Check`**：退出码 0，输出 `OK win32`、`OK session`（`wcu-session-netfx.dll` `sourceHash = 1b239333ab700278` 与 `manifest.json` 保持一致）。
4. **PowerShell AST 与纯 ASCII 检查**（`child-session-env.ps1`、`child-session-frame-bridge.ps1`、`child-session-host.ps1`、`child-session-launch.ps1`、`build-native.ps1`、`native-loader.ps1`、`src/desktop/win32.ps1`）：全部 `AST=0`、`NONASCII=0`。
5. **`git diff --check`**：退出码 0（无输出）；`node --check plugin/lib/client.js` / `plugin/lib/routes.js`：退出码 0。
6. **专项与全量测试**：
   - `tests/wave3Integration.test.ts`：**12/12 pass**（含 `sessionPreview` 在 `computer.ts` 内的 `0 Hz` 零分配 / 限帧流式投递 / `0 fps` 或 `disconnect`/`off` 释放 / `ready` 失败回滚，以及 Windows 真实命名共享内存段 `WritePng` + `SetFps(120)` + `unmap` 释放）。
   - `tests/nativeLoader.test.ts`：**19/19 pass**（含 `child-session-host.ps1` 与 `child-session-launch.ps1` 命中预编译 `wcu-session-netfx.dll`、`WCU_DISABLE_PRECOMPILED=1` 回退源码编译，以及临时 `StageDir` 下 `child-session-launch.ps1` 通过 `StagedJob.scriptsRoot` 仍命中快路径）。
   - **全量 `npm test`（最终代码状态下）**：`678 tests / 675 pass / 1 fail / 2 skipped / 51950.8135 ms`（2 条 skipped 为非 Windows 专用跳过；唯一失败为 `tests/desktopUia.test.ts:18` 第 `<12>` 步 `toggle flips the checkbox` 在当前 CC-Haha 隔离桌面 `WinSta0\exebox-*` 下返回「对象的当前状态使该操作无效」，该文件与 `win32.ps1` UIA toggle 逻辑均未改动，在 2026-12-17 主桌面控制台会话实跑日志 （日志证据 `w2-npm-test-full-2026-12-17.log` 已清理） 中为通过）。

## 2. 真机 E2E 实测证据

证据文件：[w3-wired-e2e-2026-12-17.json](file:///D:/evolution-computer-use/docs/design/acceptance/evidence/session-container/w3-wired-e2e-2026-12-17.json)（基于 `lib/index.js` 在独立临时 `dataDir`/`EVOCU_AUDIT_DIR` 运行，未污染 `~/.evolution-computer-use`）。

| 检查项 | 实测结果 |
| --- | --- |
| 进入 `session` 模式 | `setDesktopMode('session')` 耗时 11,069 ms，进入子会话 #2（`error: null`） |
| 开启预览（60 fps） | `control.preview(true, 60)` 返回 `visible: true, enabled: true, fps: 60, allocatedBytes: 12292096, generation: 1, framesName: "Local\\evocu_session_2_30816_frames"` |
| 子会话桌面动作 + 共享内存流式写帧 | `open`（Notepad）+ `shot`（`1024x602`）+ `uia list`（5 元素）均成功；跨进程以 `MemoryMappedFile.OpenExisting` 探测 `Local\evocu_session_2_30816_frames`，读回 `"2,60,1024,602"`（已发布第 2 帧） |
| 动态切帧率（120 fps） | `control.preview(true, 120)` 保持 `generation: 1` 不重新分配；探测系统共享内存头读回 `"2,120,1024,602"` |
| 关闭预览与释放 | `control.preview(false)` 返回 `enabled: false, fps: 0, allocatedBytes: 0, unmaps: 1`；再次 `OpenExisting` 抛出 `FileNotFoundException`（`closed: true`） |
| 退出与审计回放 | `setDesktopMode('off')` 成功退出；`audit-live.tsv` 为 9 列 3 行；`trace-2026-12-17.1.trc` 与 `cli trace export --format md` 正常产出，含 `通道：子会话容器 #2` |
| 环境残留检查 | `Get-Service 'EvolutionCuChildSessionSvc*'` 为空（无临时服务残留） |

## 3. 未验证项与当前环境事实（如实记录）

- **UAC 取消路径、凭据梯度 L2/L3、设置页真实浏览器点击**：未实测。
- **`probeSessionEnv()`**：当前仍报 `status: "needs-restart"`（`rebootPending: true` / `childSessionsEnabled: true` / `childSessionId: 2` / `isAdministrator: false`）。
- **`qwinsta` 观察到 `Session 2 (Disc)` 在 `setDesktopMode('off')` 后仍留存**：见问题清单 T1。
- **非管理员下共享内存为 `Local\` 命名空间**：中完整性（Medium IL）宿主缺少 `SeCreateGlobalPrivilege`，`-Namespace Auto` 按设计降级到 `Local\` 并如实上报 `framesName`，跨会话直接访问见问题清单 T2。

## 4. 下一步修复任务

已识别的所有代码/体验/测试环境与文档问题见：[session-container-deepseek-fixes-2026-12-17.md](file:///D:/evolution-computer-use/docs/design/session-container-deepseek-fixes-2026-12-17.md)。
