# 子会话自启项隔离生命周期修复验收（2026-12-19）

- 分支：`feat/session-container`（未提交，按要求不 commit / push）
- 基线：`82d0b79 docs(acceptance): record real-machine verification of realtime mode switch, autostart isolation and overlay topmost`
- 任务卡 v20（quote m13969）：「我经过我的检查，子会话中还是登录了QQ、微信、steam，显然启动项还是正常工作了」。
- 范围说明：本轮只修复子会话自启项隔离的禁用/恢复生命周期与回归测试；不改变注册表写入格式，不改动 `scripts/session-autostart.ps1`，不回退工作区此前遗留改动。

## 1. 根因

1. `src/computer.ts` 的 `doStartSession` 在 `host.connect()` 返回后立刻在 `finally` 里调用 `endAutostartIsolation`，把刚禁用的 `StartupApproved` 条目恢复为启用。
2. `scripts/child-session-host.ps1` 的 `Wait-ChildSessionConnected` 只等到 explorer 进程出现；explorer 稍后才读取 `StartupApproved` 并拉起启动项。恢复发生得太早，QQNT、Steam、Wechat 等仍被正常启动。
3. 复用已有子会话时不会重新登录，因此首次登录已经拉起的启动项会继续存在；隔离只对新的子会话登录生效。
4. 修复前只读检查本机注册表：`HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run` 中 `QQNT`、`Steam`、`Wechat` 均为启用（首字节 `02`），用户启动文件夹为空。证据见 `docs/design/acceptance/evidence/session-autostart-lifetime-2026-12-19/startup-approved-before-fix.json`。

## 2. 修改内容

| 文件 | 修改 |
| --- | --- |
| `src/computer.ts` | 新增 `sessionAutostart` 持有已禁用的快照与依赖；`doStartSession` 在 `host.connect()` 成功后若已取得子会话入口，则把快照交给 `sessionAutostart` 而不再在 `finally` 恢复；连接失败、提前中止或未转移时仍在 `finally` 恢复。`stopSession` 在注销子会话/清理孤儿记录之后恢复，`stopSession` 无活动会话时也恢复残留快照；`computer.stop()` 开头同步恢复，确保主会话退出时启动项立即恢复。恢复失败会保留快照并设置 `session-autostart` fault，成功则清除该 fault。 |
| `tests/sessionAutostartWiring.test.ts` | 更新首条测试为：连接成功后仍保持禁用、快照为 active，切回后台停止子会话后才恢复，且恢复发生在 `host.disconnect` 之后、快照目录清空。恢复失败测试改为停止后才出现 fault；陈旧快照测试末尾停止清理；新增「关闭 Computer 时立即恢复主会话自启项」测试。 |

## 3. 验证结果

- `npm run typecheck` 等价命令 `tsc --noEmit`：退出码 0，日志 `docs/design/acceptance/evidence/session-autostart-lifetime-2026-12-19/typecheck.log`。
- 相关专项 `tests/sessionAutostart.test.ts` + `tests/sessionAutostartWiring.test.ts`：42 tests / 42 pass / 0 fail / 0 skipped，日志 `docs/design/acceptance/evidence/session-autostart-lifetime-2026-12-19/targeted-autostart.log`。
- 全量测试：825 tests / 823 pass / 0 fail / 2 skipped（新增 1 条用例；基线 824/822/0/2），日志 `docs/design/acceptance/evidence/session-autostart-lifetime-2026-12-19/full-tests.log`。全量运行使用 `D:\evocu-full-tests-…` 作为临时目录；若临时目录位于带 8.3 短名的用户目录下，既有的 `tests/nativeLoader.test.ts` 路径断言会因 `FREEZI~1` 与长路径不一致而失败，与本轮改动无关。
- `git diff --check`：无输出，退出码 0。
- 真机行为验证（2026-12-19 20:35 用户完成 `npm run build` 并重启 DSH，构建日志 `build.log`）：
  - 重启后最初仍显示旧子会话（会话 8，19:34 创建），其 QQ/Steam 等进程早于修复构建，不能作为修复效果；已先切到后台结束旧会话并确认启动项恢复（`StartupApproved` 回到 `02`、快照目录清空）。
  - 20:43 重新切到 session 模式创建全新子会话（会话 9，explorer 20:43:29 登录）。子会话存续期间检查 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 全部 14 个值在 `StartupApproved\Run` 均为 `03`（禁用），其中 9 个原为启用的条目（Steam、Wechat、Ditto、QQNT、MCHOSE HUB Watcher、GameViewer、electron.app.Bitwarden、gitport-github、magpie）在快照中记录原值；Run 值本身未被删除。证据 `docs/design/acceptance/evidence/session-autostart-lifetime-2026-12-19/fresh-session-registry-check.json`。
  - 登录后 20:44:49 与 20:45:05 两次检查会话 9 进程：无 QQ、微信、Steam、Ditto、MCHOSE、GameViewer.exe、Bitwarden、gitport 等启动项程序；仅见系统组件与服务派生进程（`GameViewerServer` 由会话 0 的 `GameViewerService` 派生，`SystrayComponent` 由 `sihost` 启动属 ControlCenter3，`avpui` 属 Kaspersky 服务）。证据 `docs/design/acceptance/evidence/session-autostart-lifetime-2026-12-19/fresh-session-process-check.json`。
  - 20:45:56 切回 background 停止子会话后：`owned-child-sessions.json` 不存在、`session-autostart/` 无快照文件、会话 9 消失；原启用的 7 项恢复为 `02`（Bitwarden、magpie 恢复为删除新建值），原本禁用的 EpicGamesLauncher/夸克网盘/Docker Desktop/Mathworks Service Host/sesvc 保持 `03`。证据 `docs/design/acceptance/evidence/session-autostart-lifetime-2026-12-19/after-stop-restore-check.json`。
  - 结论：修复后的新子会话未自动启动/登录 QQ、微信、Steam 等启动项程序；停止子会话后启动项恢复原状态。

## 4. 边界与风险

- 隔离范围仍限定为当前用户 `HKCU` 的 `Run` 与启动文件夹条目（通过 `StartupApproved` 开关），不处理 `HKLM`、计划任务或系统服务。
- 禁用状态会持续整个子会话存续期间；若此期间主会话重新登录或重启 explorer，其启动项也不会自动拉起，停止/退出子会话后恢复。
- 进程被强杀时快照留在 `<dataDir>/session-autostart/`，下次 CLI 启动或下次子会话启动前会按陈旧快照恢复。
