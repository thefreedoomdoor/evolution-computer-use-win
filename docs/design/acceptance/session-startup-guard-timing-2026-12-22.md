# 子会话启动项看护时序修复（2026-12-22）

- 分支：`feat/session-container`，工作区基于 `9f1d16b`（改动未提交；未 build、未重启 DSH）。
- 任务卡：v39（「为什么问题又回来了，现在子会话启动的时候启动项还是正常启动了」）、v40（「你怎么把我steam关了？我玩游戏呢」）。
- 范围：只改子会话启动项看护的启动时机、看护窗口，以及启动失败时对已登录子会话的注销；不写任何开机自启注册表数据。

## 1. 根因

20:14 真机复现（`evidence/session-startup-guard-timing-2026-12-22/repro-monitor-2026-12-22.log`，每 120ms 记录新进程与所在会话）：

| 时间 | 事件 |
| --- | --- |
| 20:14:14 | 主会话 1 的 steam.exe（pid 38568）在运行 |
| 20:14:16 | 只有 `session-startup-guard.ps1` 的 enumerate 扫描（不是 watch 看护） |
| 20:14:20 | child-session-host.ps1（pid 34012）登录子会话 3 |
| 20:14:27 | 会话 3 的 explorer（pid 10508） |
| 20:14:29–20:15:26 | 会话 3 陆续出现 GameViewerServer、MCHOSE HUB、steam.exe（pid 28328，20:14:53）、WeChat、Ditto、QQ、MCHOSE HUB Watcher |
| 20:14:53–57 | 主会话 Steam 的 Slay the Spire 2（AppID 2868840，ProcID 24272）退出（Steam console_log.txt 20:14:57 `Game process removed`）；20:15:22 用户重开主会话 Steam（pid 3900）后，会话 3 的 Steam 消失 |
| 20:15:18 | 切换请求 502，desktop-mode.json 写回 off |

根因有两条：

1. **看护启动太晚、窗口太短**：`beginSessionStartupGuard` 只在 helper 投递成功后启动，且 `STARTUP_GUARD_WINDOW_MS` 只有 20 秒；explorer 在登录后 26 秒（Steam）、59 秒（GameViewer）才拉起启动项，看护已经结束。
2. **投递失败留下孤立子会话**：DSH CLI 进程（pid 33232）不是管理员，`child-session-launch.ps1` 走 UAC RunAs 提权；UAC 被取消/忽略时约 60 秒后返回 502。`doStartSession` 的投递失败分支只调用 `releaseLocal()` 释放本地资源，没有注销已经登录的子会话 3（`qwinsta` 显示会话 3 Disc），它的 explorer 继续按启动项拉起 Steam/QQ/微信等。Steam 单实例跨会话接管，把主会话正在玩的游戏关掉了。

## 2. 修改内容

| 文件 | 修改 |
| --- | --- |
| `src/desktop/sessionStartupGuard.ts` | `STARTUP_GUARD_WINDOW_MS` 从 20_000 改为 180_000，覆盖 explorer 登录后拉起启动项的整个阶段。 |
| `scripts/session-startup-guard.ps1` | 默认 `-WindowMs` 改为 180000；`WindowMs=0` 表示立即到期。脚本仍是只读看护：只在子会话内按完整路径结束命中目标，不写注册表。 |
| `src/computer.ts` | `host.connect()` 拿到 `childSessionId` 后立即启动看护（在 helper 投递之前），覆盖投递/UAC 等待期间 explorer 拉起的启动项；`releaseLocal()` 先停看护，再在已登录但未接管的子会话上调用 `resolveSessionLogoff()` 注销（记录「已注销未接管的子会话：<id>」）。投递失败、投递后中止、启动异常三条路径都走 `releaseLocal()`。 |
| `tests/sessionStartupGuardWiring.test.ts` | 首条测试断言看护在投递之前启动（`guard-start < deliver`）；新增「投递失败注销子会话并停看护」「投递挂起时中止启动也会注销并停看护」两条。 |
| `tests/sessionStartupGuard.test.ts` | 断言默认看护窗口为 180000（TS 常量与脚本默认值）。 |

## 3. 验证

- `npm run typecheck`：退出 0（`evidence/session-startup-guard-timing-2026-12-22/typecheck.log`）。
- 相关专项（`tests/sessionStartupGuardWiring.test.ts`、`tests/sessionStartupGuard.test.ts`、`tests/sessionWiringIntegration.test.ts`、`tests/sessionLauncher.test.ts`）：100 tests / 100 pass / 0 fail / 0 skipped（`targeted-tests.log`）。
- 全量：934 tests / 932 pass / 0 fail / 2 skipped（`full-tests.log`；基线 932/930/0/2，新增 2 条）。
- `git diff --check`：无输出，退出 0（`git-diff-check.log`）。
- 现场：20:13:51 注销孤立子会话 3 后 `qwinsta` 只剩会话 1；主桌面 Steam（pid 3900）、QQ、微信、Ditto、GameViewer 等均在运行。

## 4. 限制与后续

## 4. 构建

- 20:58 按用户长期授权（「构建每次自动跑，不需要我确认」）执行 `npm run build`：退出码 0，日志 `evidence/session-startup-guard-timing-2026-12-22/build.log`。
- 产物核验（`build-verify.json`）：`lib/computer.js`（61151 字节）含 `childSessionId`、`已注销未接管的子会话`、connect 后启动看护；`lib/desktop/sessionStartupGuard.js`（21535 字节）含 `180_000`；两者 `node --check` 退出 0。
- 未重启 DSH；需用户完整重启宿主后新模块才生效。

## 5. 限制与后续

- DSH 以非管理员运行时，子会话 helper 投递需要用户确认 UAC 提权；取消会返回投递失败，现在会立即注销刚登录的子会话，不再留下孤立会话和启动项。
- 看护只在登录后 180 秒内工作（本次复现最晚的启动项在登录后 59 秒出现）。
- 已构建但未重启：需要用户完整重启 DSH 后生效。以后改完 `src/` 会自动 `npm run build`，不再先问用户。
