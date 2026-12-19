# 子会话预览消失与浏览器路由修复验收（2026-12-18）

- 分支：`feat/session-container`（未提交，按要求不 commit / push）
- 基线：`29c9e77 fix(desktop): persist mode switches, keep lazy tools expanded, flag stale shots`
- 用户任务：修复「子会话预览消失、无法正常预览」；让「使用 computer-use 从子会话打开浏览器，打开 B 站」真正在子会话执行，而不是落到主桌面 / 本机浏览器。
- 范围说明：工作区还包含此前任务遗留的未提交改动（MCP 懒加载修复 `PROJECT-CARDS.md` / `src/mcp/server.ts` / `tests/mcp.test.ts`，以及帧率下拉对比度修复 `plugin/lib/client.js` 与对应测试 / 文档）；本次没有覆盖或回退它们。

## 1. 根因

### 1.1 子会话预览静默消失

1. `src/computer.ts` 的 `touchSession()` 对所有 session 都设置 `sessionIdleMs`（默认 5 分钟）计时器；到时执行 `stopSession('idle')`，关闭预览、控制桥、helper 与宿主进程，`desktopMode()` 回落到 `background`。
2. 打开预览只调用宿主显隐和 `preview.enable(fps)`，没有续期空闲计时器；用户正在看预览仍会被当成空闲回收。
3. 运行态回到 `background` 后，`desktop-mode.json` 仍写着 `session`；`src/cli.ts` 的轮询只在文件文本变化时调用 `setDesktopMode`，所以再点同一个「子会话」不会重启；`stopSession('ui')` 也没有把实际模式写回文件。

### 1.2 子会话打开网页落到主桌面

1. `src/desktop/session.ts` 的 `open(url)` 原先不启动子会话浏览器，而是直接返回「用 page_* 工具」的提示；`src/tools.ts` / `src/instructions.ts` 的说明也引导模型使用主桌面专用浏览器 `page_*`，导致审计里出现 `page_open https://www.bilibili.com`（无 session 通道）与 `browser` 目录写入。
2. 子会话直接启动默认浏览器时，Chromium 会通过跨会话 singleton 管道把 URL 交给主桌面已开的同 profile 浏览器窗口；需要在子会话使用独立 profile 启动，才能真正停留在子会话。

## 2. 修改内容

| 文件 | 修改 |
| --- | --- |
| `src/computer.ts` | `SessionUse` 增加 `explicit`：用户显式选择 session（`desktop_mode` 带 `confirm:true` 等）时不再设置空闲回收；按应用策略借用的 session 仍保留空闲回收；空闲回调里若预览正在启用则续期；打开/关闭预览与控制桥路径续期；`stopSession('ui')` 写回实际模式，避免界面与运行态脱节。 |
| `src/desktop/session.ts` | `open(url)` 校验 http(s) 后调用 `wrap('url', { url, isolated: true })`；成功时返回「已在子会话里打开 …（用子会话独立的浏览器配置，不占主桌面）。」，不再导向 `page_*`。 |
| `src/desktop/win32.ps1` | 新增 `Open-IsolatedSessionUrl`：按 `UrlAssociations\http\UserChoice` 识别默认浏览器（Edge / Chrome / Brave / Firefox），用子会话专用 profile `%LOCALAPPDATA%\evolution-computer-use\session-browser\<kind>` 在目标会话启动；识别不了时回退普通默认浏览器行为并如实返回。 |
| `src/tools.ts` | `SESSION_NOTE` 明确：用户要求从子会话打开浏览器或网页时用 `open(url=...)`，不要改用主桌面 `page_*`；`page_open` 描述同步补充该边界。 |
| `src/instructions.ts` | 工具总说明改为四模式，并说明子会话有独立桌面与默认浏览器，从子会话打开网页用 desktop `open(url=...)`，不要用 `page_*`。 |
| `tests/sessionAdapter.test.ts` | 更新 `open(url)` 用例为隔离浏览器启动与精确返回文案；补充失败拒绝路径。 |
| `tests/sessionWiringIntegration.test.ts` | 更新显式 session 空闲保持、按应用策略借用回收、URL 走 `url` op 的集成断言。 |
| `tests/nativeLoader.test.ts` | 测试 harness 固定 `CurrentUICulture=en-US`（仅测试代码），让 .NET Framework 异常英文精确断言不随系统显示语言变化；产品代码未改。 |

## 3. 门禁（本机最终结果）

- `npm run typecheck`：退出码 0。
- `npm run build`：退出码 0。
- `npm test`：**744 tests / 742 pass / 0 fail / 2 skipped / 0 cancelled / 45254.8664 ms**，退出码 0。
- `node --check plugin/lib/client.js`：退出码 0。
- `git diff --check`：无输出，退出码 0。
- `tests/nativeLoader.test.ts` 单跑：19 tests / 19 pass / 0 fail，退出码 0。

门禁日志见 `evidence/session-container/session-preview-url-fix-2026-12-18/` 下 （日志证据 `typecheck-2026-12-18.log` 已清理）、（日志证据 `build-2026-12-18.log` 已清理）、（日志证据 `npm-test-full-2026-12-18.log` 已清理）、（日志证据 `native-loader-test-after-locale-fix.log` 已清理）、（日志证据 `git-status-2026-12-18.txt` 已清理）。

## 4. 真机验证（Windows 11 Pro 26200，子会话 2）

验证使用真实子会话宿主与真实本机 Edge（当前进程为 Medium IL 非管理员，未改系统设置、未触发 UAC、未重启）。脚本与原始结果均已归档。

### 4.1 显式 session 不再被空闲回收，预览可开可关

- 证据：`result-keepalive-preview.json`、`preview-on.png`、（日志证据 `windows-on.txt` 已清理）、（日志证据 `log-keepalive-preview.txt` 已清理）、`e2e-session-preview.mjs`。
- `setDesktopMode('session')` 11,805 ms 成功，模式为 `session`。
- 超过空闲阈值（测试设为 900 ms）后仍为 `session`，`session-control.json` 描述符仍存在。
- 通过控制桥打开预览：HTTP 200，`visible:true`、`preview.enabled:true`、`fps:60`、`allocatedBytes:12,292,096`，帧缓冲名 `Local\evocu_session_2_12992_frames`（Medium IL 无 `SeCreateGlobalPrivilege`，按契约回退 `Local\`）。
- 关闭预览：HTTP 200，`visible:false`、`preview.enabled:false`、`allocatedBytes:0`，统计 `allocations:1`、`unmaps:1`。
- `preview-on.png` 为主桌面截图，可见子会话预览窗口画面。

### 4.2 从子会话打开 B 站使用子会话浏览器，不占主桌面

- 证据：`result-openurl.json`、`process-snapshots.json`、（日志证据 `log-openurl.txt` 已清理）、`preview-on.json`、`main-preview-openurl.png`、（日志证据 `log-openurl-shot.txt` 已清理）、`e2e-openurl.mjs`、`e2e-openurl-shot.mjs`。
- `setDesktopMode('session')` 11,389 ms 成功；`open(url: https://www.bilibili.com)` 返回「已在子会话里打开 https://www.bilibili.com（用子会话独立的浏览器配置，不占主桌面）。」。
- 进程快照显示 14 个 Edge 相关进程位于 **session 2**，命令行包含 `--user-data-dir="C:\Users\freezingcold\AppData\Local\evolution-computer-use\session-browser\edge"`，未在主桌面 session 1 启动该 URL。
- 子会话窗口列表出现「无标题 - 个人 - Edge」与「哔哩哔哩 … - 个人 - Edge」；`main-preview-openurl.png` 记录主桌面上打开的子会话预览画面。
- 预览打开返回 HTTP 200，`visible:true`、`enabled:true`、`allocatedBytes:12,292,096`，帧缓冲名 `Local\evocu_session_2_37064_frames`。
- `audit-live.tsv` 记录 `open` / `shot` 行且末列通道为 `session`；结束后一键停下成功，模式回到 `off`。

## 5. 未验证项与限制

- **真实 DSH 设置页点击未在本次改动后复测**：当前运行中的 DSH 宿主 / MCP 进程仍加载旧构建，需重启 DSH 后才会加载新 `lib/`；本次真机验证通过 `lib/computer.js` 与真实控制桥 / 子会话宿主完成。
- 共享内存帧缓冲当前使用 `Local\`（Medium IL 权限边界），跨会话 `Global\` 路径未在本机验证。
- 未测试 UAC 提权路径，未修改系统注册表或电源/会话设置。
- 按要求未 commit / push。
