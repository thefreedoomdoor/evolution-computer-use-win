# 子会话启动项隔离误伤修复验收（2026-12-20）

- 分支：`feat/session-container`（未提交，按要求不 commit / push）
- 基线：`82d0b79 docs(acceptance): record real-machine verification of realtime mode switch, autostart isolation and overlay topmost`
- 任务卡 v24：G1 quote m36789「不是，我让你把子会话的开机自启关了，你怎么把我真机的开机自启也关了？」
- 范围说明：本轮废弃上一轮 v20 的「改 HKCU StartupApproved」隔离，改为只读扫描 + 子会话进程看护；并核对被误改的真机开机自启状态。此前轮次的工作区改动未回退。

## 1. 根因

1. v20 的 `src/desktop/sessionAutostart.ts` 在 `beginAutostartIsolation` 里把 `HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run` 与 `StartupApproved\StartupFolder` 的 `StartupApproved` 值写成 12 字节 `03 00 ...`（`bytes[0]=3`＝禁用）。`HKCU` 是当前 Windows 用户共用的注册表；主桌面和子会话是同一个用户的两个登录会话，Task Manager 的「启动」页也读这一份值——所以子会话运行期间，用户真机自己的开机自启也被关掉。v20 停止子会话后会恢复（原值快照），但运行期间的禁用就是用户看到的问题，且应用崩溃/强杀后残留的窗口也存在。
2. v20 当时留下了运行中证据：`docs/design/acceptance/evidence/session-autostart-lifetime-2026-12-19/fresh-session-registry-check.json`（2026-12-19T20:44:49+08:00）有 9 个值被改成 `03 00...`：Steam、Wechat、Ditto、QQNT、MCHOSE HUB Watcher、GameViewer、electron.app.Bitwarden、gitport-github、magpie；其中 7 项原值 `AgAAAAAAAAAAAAAA`（`02`＝启用），2 项原本没有值。20:45:56 停止后 `after-stop-restore-check.json` 显示已恢复/删除。
3. 2026-12-20 13:37 只读复核（`evidence/session-autostart-misfire-2026-12-20/current-startup-approved-state.json`）：`StartupApproved\Run` 23 项、`StartupApproved\StartupFolder` 4 项（全 02）；23 项 hex 与 2026-12-19 改动前基线 `docs/design/acceptance/evidence/session-container/realtime-mode-verify-2026-12-19/g3-00-startup-approved-run-before.json` 逐字节相同（`restore-record.json`：`sameMultiset:true`、`byteExact:true`；02 启用 11、03 禁用 12）；`~/.evolution-computer-use/session-autostart` 为空。结论：当前没有仍被关闭的残留，**没有再次写注册表**，以原记录比对为准（result `restored-verified-no-residual`）。

## 2. 修改内容

| 文件 | 修改 |
| --- | --- |
| 删 `src/desktop/sessionAutostart.ts`、`scripts/session-autostart.ps1` | 删除 v20 的 `beginAutostartIsolation` / `endAutostartIsolation` / 快照 / `recoverStaleAutostartStores` 与写入 StartupApproved 的 PowerShell 路径；不再有任何改 HKCU 的代码。 |
| 新增 `src/desktop/sessionStartupGuard.ts` | 保留只读 `scanAutostart`（:131）与候选分类；新增 `parseStartupCommandExecutable`（:283）、`startupGuardNamesFromExecutable`（:296）、`planSessionStartupGuard`（:308）、`enumerateAutostartEntries`（:347）、`beginSessionStartupGuard`（:382）。`beginSessionStartupGuard` 启动 20 秒（`STARTUP_GUARD_WINDOW_MS=20_000`，`STARTUP_GUARD_POLL_MS=200`）的看护子进程。 |
| 新增 `scripts/session-startup-guard.ps1` | `-Action enumerate` 只读枚举；`-Action watch` 按 `SessionId` 过滤 `Get-Process`，只对匹配 targets 的进程 `Stop-Process -Force`（:192、:200）。全文件无 Set-ItemProperty / New-ItemProperty / Remove-ItemProperty / Set-Content 等写操作。 |
| `src/computer.ts` | :42 import 新模块；:432-451 启动前只读扫描并 `planSessionStartupGuard`；:497-499 在 `host.connect()` 拿到 `childSessionId` 后 `beginSessionStartupGuard(connection.childSessionId, startupGuardPlan, startupGuardDeps)`；:228-237 `stopSessionStartupGuard`，:321/324/:515/:871 在停止路径调用。旧 `restoreSessionAutostart` 状态已删。 |
| `src/cli.ts` | 删除 `recoverStaleAutostartStores` import 与 CLI 启动时的 stale 清理块。 |
| 删 `tests/sessionAutostart.test.ts`、`tests/sessionAutostartWiring.test.ts`；新增 `tests/sessionStartupGuard.test.ts`、`tests/sessionStartupGuardWiring.test.ts` | 新单测移植旧 scan 用例（17 条）并覆盖 parse/plan/enumerate/begin/stop/只读守卫与旧文件不存在；新 wiring 7 条覆盖 enumerate<connect<guard-start、connect 失败、扫描/看护失败仅记日志、mocked host 不注入 deps 时不扫描、stop/第二次 session 等。 |

关键行为：子会话启动前只读枚举已启用的 HKCU Run / StartupFolder（白名单除外）；`host.connect()` 返回 `childSessionId` 后，看护只在**该子会话 SessionId 内**按可执行文件名 / 路径匹配并结束用户启动项拉起的进程，持续 20 秒；不写注册表、不改启动文件夹、不动服务/计划任务（这些仍 reportOnly）。子会话结束 / computer.stop() 立即停掉看护。

## 3. 验证（记录在同目录 `evidence/session-autostart-misfire-2026-12-20/`）

- `typecheck.log`：`tsc --noEmit` 退出 0（`TSC_EXIT=0`）。
- `targeted-tests.log`：15 个 session 相关测试文件，264 tests / 264 pass / 0 fail / 0 skipped，exit 0（15504ms）。含新增 `tests/sessionStartupGuard.test.ts` 17 条与 `tests/sessionStartupGuardWiring.test.ts` 7 条。
- `full-tests.log`：全量重跑 **810 tests / 808 pass / 0 fail / 2 skipped**，exit 0（38300ms）；`TEMP=D:\evocu-full-tests-v24`。首跑 `full-tests-run1.log` 为 810 / 807 pass / 1 fail（`tests/desktopUia.test.ts:27:10` `1 !== 0`），该文件单独重跑 exit 0（1/1 pass，9347ms）后全量重跑通过——属并行时序 flaky，本轮未改 desktopUia。
- `git-diff-check.log`：`git diff --check` 无输出，`GIT_DIFF_CHECK_EXIT=0`。
- `guard-enumerate-smoke.json`：用 Windows PowerShell 5.1 实跑 `session-startup-guard.ps1 -Action enumerate`：exit 0，输出 13127 字符，keys 完整，candidates=1。另 watch 空 targets 100ms 实跑返回 `{"ok":true,"action":"watch","sessionId":1,"killed":[]}`。
- build.log：用户确认 v25 后执行 `npm run build`，`BUILD_EXIT=0`（14:12）；`lib/desktop/sessionStartupGuard.js` 存在（15790 bytes，node --check 0），旧的 `lib/desktop/sessionAutostart.js` 不存在。

## 4. 边界与未做

- v24 收尾时未执行 `npm run build`；用户随后回复「构建」并确认任务卡 v25 后，已于 14:12 执行 `npm run build`（退出 0，`build.log`）：`lib/desktop/sessionStartupGuard.js` 存在（15790 bytes，node --check 0），`lib/desktop/sessionAutostart.js` 不存在。没有关闭/重启 DSH（重启由用户自行完成）——运行中的 DSH 需完整重启后才加载新代码，真机「新子会话不再拉起启动项」需重启后复验。上面的 264/810/typecheck 是源码级测试证据。
- 看护只在 connect 后的 20 秒窗口内轮询、按进程名/路径匹配、只杀 `SessionId` 等于子会话 ID 的进程；不修改任何真机开机自启数据。机器级启动项、计划任务、服务仍只报告不处理（与旧分类一致）。
- 本轮未回退、未提交此前轮次的工作区改动。
