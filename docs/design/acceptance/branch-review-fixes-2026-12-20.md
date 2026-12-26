# 分支审查 20 项问题修复验收（2026-12-20）

- 分支：`feat/session-container`（基于 `3ed2abd docs(acceptance): add branch review for session container`；本轮改动未提交，`lib/` 已按工作区构建但运行中的 DSH 需完整重启才会加载新模块）
- 审查文档：`docs/design/acceptance/branch-review-session-container-2026-12-20.md`
- 任务卡 v35：按审查文档优先级修复 #1–#20；约束：改 `src/` 不手改 `lib/`，不 build/不重启 DSH，不碰真实用户环境，不伪造成功。
- 范围说明：只处理审查列出的 20 项；不扩展功能、不回退此前轮次已确认的行为。

## 1. 逐项修复

| # | 根因 | 修复 | 测试/验证 |
| --- | --- | --- | --- |
| 1 | 活动子会话控制桥只有 preview/stop，却暴露 set/getDesktopMode，`/set` 必然 502 且不回退；请求默认超时 310s。 | `src/desktop/sessionControl.ts` 描述符加 `capabilities`，只声明实际实现的通道；`resolveSessionControl` 按能力挂方法；`requestDesktopMode` 错误带 `statusCode`，404/405/501→`ENOSYS`，超时→`ETIMEDOUT`。`plugin/lib/routes.js` 新增 `desktopModeControlOf()` 优先常驻预览桥，`setRoute` 对连接类错误/ENOSYS/404 回退 saved-only 200，超时上限 15s 并先保存选择。 | `tests/desktopModeControl.test.ts`：能力字段、无 handler 桥、ENOSYS 与超时回退 saved-only。 |
| 2 | 预览专用会话被当成显式 session：暴露 session 工具、desktopMode 报 session、转显式后关预览误停。 | `src/computer.ts`：仅非 previewOnly 的 sessionUse 计入 revision/tools/desktopMode/decideMode；`startSession` 已有会话时显式选择清 previewOnly 并清 idle，策略借用走 `startSession(false)`；`applyDesktopMode("session")` 对 previewOnly 转显式。 | `tests/sessionWiringIntegration.test.ts`：preview-only 不暴露 session 工具/模式 off、转正后关预览保持。 |
| 3 | 提权启动器暂存目录在 `%TEMP%` 可被同用户替换；worker 信任 `job.scriptsRoot` 并加载其中脚本；helloKey 出现在命令行。 | `src/desktop/sessionLauncher.ts` 改传 `-KeyStdin`，key 写子进程 stdin；`scripts/child-session-launch.ps1` 提权暂存改 `%ProgramData%\EvolutionCu\session-stage`（仅管理员/SYSTEM 可写，校验 ACL、路径边界、脚本 SHA256、`$PSCommandPath`），不读 `job.scriptsRoot`；helloKey 经 stdin/环境变量 `EVOCU_SESSION_HELLO_KEY` 传递；`src/desktop/win32.ps1` 从环境变量回退读取并立即删除。 | `tests/sessionLauncher.test.ts` 31/31（含 key 不进命令行、真实命名管道 round-trip）；`tests/nativeLoader.test.ts` staged 用例。 |
| 4 | `child-session-host.ps1` 初始化 `Form.Show()` 抢焦点。 | 预览窗口初始化改用 `ShowWithoutActivation`/`WS_EX_NOACTIVATE`，首次显示不抢焦点。 | `tests/sessionHost.test.ts` 静态与行为断言。 |
| 5 | 启动项看护只按 leaf/进程名匹配，会误杀解释器/同名/helper。 | `scripts/session-startup-guard.ps1`、`src/desktop/sessionStartupGuard.ts`：按完整路径匹配，解释器与裸命令跳过并记录，排除自身/helper/host。 | 新增 fixture 与单元测试，30/30。 |
| 6 | 子会话宿主清空 `TERMSRV/localhost` 凭据、覆写 HKCU `Servers\localhost` CertHash 不备份、DPAPI 用 LocalMachine。 | `child-session-host.ps1`：只动自有凭据 target；CertHash 先快照、结束恢复；DPAPI 改 CurrentUser 并收紧 ACL。 | `tests/sessionHost.test.ts` 源码与行为断言。 |
| 7 | 环境修复失败仍报 repaired、ServiceDll 未写回、原生 DLL 判定过宽。 | `src/desktop/sessionEnv.ts`、`scripts/child-session-env.ps1`：ServiceDll 写回并读回校验；只有 `ok===true` 才记 repaired；完整路径判定原生 DLL。 | `tests/sessionEnvScript.test.ts` 等 64/64。 |
| 8 | 帧缓冲 id 可预测、CreateFileMapping/CreateEvent 不检查 183、PNG 无上限。 | `src/computer.ts` 帧缓冲 id 加 8 字节随机 nonce；`scripts/child-session-frame-bridge.ps1` 检查 `ERROR_ALREADY_EXISTS`/无效句柄，冲突抛 `FRAME_BUFFER_NAME_CONFLICT`，PNG 上限 16MiB。 | 新增 3 条测试（静态护栏、真实集成冲突拒绝、每次会话 nonce 不同），3/3。 |
| 9 | 全局 WH_MOUSE_LL 常驻、隐藏不卸钩不停表、按下起点不校验。 | `child-session-host.ps1`：仅在预览可见且按下边沿落在 chrome 时启动；隐藏时卸钩、停表、清状态；finally 卸载钩子。 | `tests/sessionHost.test.ts`。 |
| 10 | `whoami` 走 PATH 受 Git Bash GNU whoami 影响。 | `src/desktop/sessionPreview.ts` 使用系统绝对路径解析当前用户。 | `tests/sessionPreview*`。 |
| 11 | 审计 trace 不写每日 JSONL、trace CLI 忽略 `--data`、解码非流式/未捕获错误、旧 JSONL 不兼容。 | `src/audit.ts` 恢复 `audit-YYYY-MM-DD.jsonl` 双写（JSONL 先写，失败只记日志）；`src/cli.ts` trace 子命令尊重 `--data`，流式解码 `createTraceDecoder`，gunzip 错误处理，兼容旧 JSONL，双写去重。 | `tests/audit.test.ts` 22/22、新增 `tests/cli.test.ts` 10/10。 |
| 12 | encoder 失败后仍推进、seq 多进程冲突、prune 删被引用图、sweep 放弃坏段引用。 | `src/audit.ts` 编码失败回滚 encoder；段文件 `openSync(wx)` 独占并重试；prune/sweep 用 `referencedShots()` 保引用，坏段不删。 | 同上。 |
| 13 | 消息 append 前 remember 丢消息、索引未命中重复写、索引不轮转。 | `src/procedures/messages.ts`：append 成功后再 remember/写索引；索引未命中回查日志；轮转先删 `.ready` 再重建分段索引。 | `tests/messagesSink.test.ts` 10/10（新增 3 条）。 |
| 14 | 会话追踪文件非原子、枚举缺失丢记录；停止/启动竞态误伤新会话；停止恒报成功。 | `src/desktop/sessionTracker.ts` 临时文件+rename 原子写，枚举异常/缺失保留记录；`src/computer.ts` 停止串行链 `sessionStopInProgress`、`queueStopAfterCurrentTurn` 等旧停止完成再启动、`stopSessionFromUi` 无会话返回 `not-running`；`plugin/lib/routes.js` stop 路由按 not-running 回 400。 | `tests/sessionTracker.test.ts` 32/32、`tests/sessionWiringIntegration.test.ts` 28/28。 |
| 15 | 宿主 stdin 无 error、spawn error 不拒 pending、`readScriptState` 阻塞。 | `src/desktop/sessionHost.ts`：stdin/child error 记录并通知，拒绝 pending、发布 failed、清理并 kill；`readScriptState` 改异步 execFile 超时 20s。 | `tests/sessionHost.test.ts` 新增 4 条，38/38。 |
| 16 | 帧桥 writeLine 无背压、publishPng 假成功、限帧器校验前耗配额。 | `src/desktop/sessionPreview.ts` 写入等待 drain、发布失败如实返回、校验通过后才扣限帧配额。 | `tests/sessionFrameBuffer.test.ts` 等。 |
| 17 | 浮窗初始 setTimeout 未清、tick 不查 stopping、stdin 无 error。 | `src/desktop/overlay.ts` 保存并清定时器，tick 首行判断 stopping/givingUp，stdin error 结算 pending。 | `tests/desktopOverlay.test.ts` 13/13。 |
| 18 | 设置页忽略 saved-only/runtimeMode；提示音 lastId=0 重放旧 cue、重启 seq 归零。 | `plugin/lib/client.js` 提示音首次只建基线不播，后续按 since=lastId 拉取，localStorage 按 cue 去重 30s；DesktopModeControl 展示 saved-only 提示并可重试。`plugin/lib/foreground-sound.mjs` cue seq 持久化到 `dataDir/foreground-sound-cue-seq.json`。 | 新增 9 条，foregroundSound+pluginClientPreview 38/38。 |
| 19 | `win32.ps1` URL 未转义可注入浏览器开关。 | `scripts/win32.ps1` 参数转义并拒绝空白/控制字符（保持纯 ASCII）。 | `tests/win32UrlEscape.test.ts`。 |
| 20 | 证据 .log 被忽略、文档计数过期、skip 第三种原因、nativeLoader 只判退出码、垃圾目录/密钥忽略缺失。 | `.gitignore` 放行验收证据 log/tap、删除垃圾目录规则、补 `.env`/密钥忽略；`tests/sessionEnvScript.test.ts` 管理员场景改源码断言不再 skip；`tests/nativeLoader.test.ts` cold start 增加类型输出断言；`docs/design/acceptance/session-preview-window-2026-12-20.md` 纠正不可核验计数声明。 | `tests/nativeLoader.test.ts`、`tests/sessionEnvScript.test.ts`。 |

## 2. 验证

- 专项：`node --experimental-strip-types --test tests/*.test.ts`（本轮修改/新增的 20 个测试文件，另 3 个 fixture）→ **368 tests / 368 pass / 0 fail / 0 skipped**，退出码 0；日志 `evidence/branch-review-fixes-2026-12-20/targeted-tests.log`。
- 全量：`node --experimental-strip-types --disable-warning=ExperimentalWarning --test` → **896 tests / 894 pass / 0 fail / 2 skipped**，退出码 0；日志 `evidence/branch-review-fixes-2026-12-20/full-tests.log`。两个 skip 均为需要真实环境的 live 用例（`ECU_EDGE_TEST`、`ECU_DESKTOP_TEST` 未设置时跳过）。
- `tsc --noEmit` 退出码 0（`typecheck.log` 记录 `TSC_EXIT=0`）；`git diff --check` 退出码 0（`git-diff-check.log` 记录 `GIT_DIFF_CHECK_EXIT=0`）。
- 原生 helper 重建：`powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-native.ps1 -Root .` 退出码 0，session sourceHash 更新为 `ef69dd8dae5045be`，DLL sha256 `7565d502981b18b16b06329416ee5cd2c58f8f002a7384f67829f2f105716928`；`tests/nativeLoader.test.ts` 全过。
- 测试用长路径临时目录 `D:\evocu-temp-v35`；默认短 TEMP 触发的 nativeLoader 8.3 短名断言已在 v37（2026-12-21）改为 `realpathSync.native` 规范化并在默认 TEMP 验证通过。
- 文档：`README.md`、`README.en.md`、`AGENTS.md` 测试计数更新为 896/894/0/2；`docs/design/acceptance/session-preview-window-2026-12-20.md` 不可核验的退出码声明已修正。
- 构建（v36）：`npm run build` 退出码 0（`evidence/branch-review-fixes-2026-12-20/build.log` 记录 `BUILD_EXIT=0`）；12 个 `lib/` 产物 `node --check` 全过，`lib/desktop/sessionControl.js` 含 `capabilities`、`lib/computer.js` 含随机 nonce 标记，`lib/desktop/sessionStartupGuard.js` 已生成；未重启 DSH。

## 3. 未做/限制

- 已执行 `npm run build`（v36，退出 0），未重启 DSH（按任务卡约束，重启由用户决定）。
- #3 提权启动器与 #4/#6/#9 等 PowerShell 脚本的真机 UAC/交互路径未在本轮自动验证；由静态护栏、fixture 与单元测试覆盖。
