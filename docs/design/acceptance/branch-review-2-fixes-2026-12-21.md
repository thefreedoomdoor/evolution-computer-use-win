# 分支第二轮审查 15 项问题修复验收（2026-12-21）

- 分支：`feat/session-container`（基于 `3ed2abd docs(acceptance): add branch review for session container`；本轮改动未提交；已按用户授权执行 `npm run build`（v38，退出码 0），`lib/` 已含本轮修复，运行中的 DSH 仍需完整重启才会加载新模块）
- 审查文档：`docs/design/acceptance/branch-review-2-session-container-2026-12-20.md`
- 任务卡 v37：按审查文档修复 #1–#15；约束：遵守 AGENTS.md（改 `src/` 不手改 `lib/`，测试不碰真实用户环境，构建/重启先征得同意，不伪造成功）。
- 范围说明：只处理审查列出的 15 项；不扩展功能、不回退此前已确认行为。

## 1. 逐项修复

| # | 根因 | 修复 | 测试/验证 |
| --- | --- | --- | --- |
| 1 | 提权启动器暂存目录在 `%TEMP%` 且 ACL/owner/reparse/哈希校验可被同用户绕过。 | `scripts/child-session-launch.ps1`：暂存根迁 `%ProgramData%\EvolutionCu\session-stage`，严格 owner/DACL/Deny ACE/reparse 校验，失败即 throw；`-ExpectedSha256` 基线绑定源/目标脚本哈希；`Get-TrustedJob` 限制在暂存根下。 | `tests/sessionLauncher.test.ts` 新增静态契约与 PowerShell 夹具动态测试，34/34。 |
| 2 | `helloKey` 经 `%TEMP%` handoff 文件暴露。 | `scripts/child-session-launch.ps1`：移除 handoff 文件，改一次性命名管道（仅 SYSTEM/Administrators），校验客户端 PID 与提权后才写入含 `scriptHash` 的 handoff；`src/desktop/sessionLauncher.ts` 用 `-KeyStdin` 传 key。 | 同上 34/34，夹具验证管道 ACL 与拒绝路径。 |
| 3 | 启停并发与 previewOnly 转换竞态：在飞启动标志丢失、停止误报成功、aborted 写冷却、工具表不刷新、旧停止误杀重开预览。 | `src/computer.ts`：在飞启动合并 explicit/previewOnly；停止 dispose 在飞 host 并等待收尾；aborted 不写冷却；转正比较 revision 触发 `onToolsChanged`；预览代次 `previewShown` 防旧停止；关预览抛错仍收尾。 | `tests/sessionWiringIntegration.test.ts` 新增 7 条，与 `sessionCleanup` 合跑 44/44。 |
| 4 | `/set` 回退吞写盘失败；超时只 race 不中止；409/断连未回退。 | `plugin/lib/routes.js`：写盘失败回 500；超时 abort 请求并释放服务端 pending；连接类错误/404/405/501/409/ETIMEDOUT 回退 saved-only 并给明确文案。`src/desktop/sessionControl.ts`：支持 signal/timeout，关闭连接时 abort 并释放占用。 | `tests/desktopModeControl.test.ts` + `pluginClientPreview` 37/37。 |
| 13 | 能力声明粗粒度，get-only 桥仍被调用 set。 | `src/desktop/sessionControl.ts`：拆分为 `desktop-mode-get`/`desktop-mode-set` 并兼容旧聚合名；`resolveSessionControl` 按能力挂方法；`plugin/lib/routes.js` 按 get/set 选桥。 | 同 #4 测试覆盖 get-only/set-only。 |
| 5 | 审计段裁剪遇坏段按 0 成交会删活跃/热段；尾段裁剪方向反；追加失败残行污染后续帧。 | `src/audit.ts`：不可读段计数为 null 永不删/裁；保护当前热段；尾段裁 `slice(excess)`；`resetTraceEncoder` 截掉残行并清空空段。 | `tests/audit.test.ts` 新增 4 条，26/26。 |
| 6 | messages 新 id 每次全量扫两份日志。 | `src/procedures/messages.ts`：索引新增 `.stamp` 记录日志大小，健康路径 O(1)；stamp 失配一次性重建；索引损坏时整批一次回查；`JsonlSink.logScanCount()` 供断言。 | `tests/messagesSink.test.ts` 新增 3 条，13/13。 |
| 7 | `--data` 只影响读端，写入端仍用默认审计目录。 | `src/computer.ts`：`ComputerUseOptions.auditDir`，createAudit 按此目录；`src/cli.ts` `open()` 传 `traceDir(options)`。 | `tests/computerModule.test.ts` 新增「audit files follow dataDir…」。 |
| 8 | 双写去重键去掉 text/result，同毫秒不同文本被误删。 | `src/cli.ts`：新增整条精确键 `exactOverlapKey`，仅旧脱敏轨迹退回宽松键，计数归零即删。 | `tests/cli.test.ts` 新增「trace export does not cancel same-millisecond records whose text differs」，20/20（与 computerModule 合跑）。 |
| 9 | 提示音序号内存/单文件易丢、重号；ack 非原子且先 ack 后播放。 | `plugin/lib/foreground-sound.mjs`：主/备双写、锁内发号、时间基线恢复、rename 重试；`plugin/lib/client.js`：ack 改 `id|at` 两阶段 + Web Locks，播放成功才推进 lastId。 | `tests/foregroundSound.test.ts` + `pluginClientPreview` 45/45。 |
| 10 | 环境修复先起服务后恢复 DLL；旧 DPAPI 读不到；warm reuse 未真正连接。 | `scripts/child-session-env.ps1`：先停 TermService→恢复并校验 ServiceDll→再启动。`scripts/child-session-host.ps1`：DPAPI 兼容 LocalMachine 并迁移 CurrentUser、先收紧 ACL 后写密文；warm reuse 必须 RDP Connected 且拒绝旧 SessionId。 | `tests/sessionEnvScript.test.ts` + `sessionHost` + `sessionEnv` 90/90。 |
| 11 | 启动项看护整体跳过解释器项，保护按命令行任意子串匹配可被规避。 | `scripts/session-startup-guard.ps1` + `src/desktop/sessionStartupGuard.ts`：按可执行路径/解释器脚本参数全路径精确匹配；保护按脚本/安装段/宿主身份；解释器脚本路径无法确定时 warning 跳过；删死代码。 | `tests/sessionStartupGuard.test.ts` + `sessionStartupGuardMatch` + `sessionFrameBuffer` 65/65。 |
| 12 | 帧桥 stdin 无行上限，16MiB 检查在整行读入之后。 | `scripts/child-session-frame-bridge.ps1`：新增 `EvocuBoundedLineReader` 与 `MaxLineBytes(width,height)`，超限在 JSON 解析前拒绝并 exit 3；describe 暴露上限。 | 同上 65/65，帧桥 reader 夹具覆盖超长/无效 UTF-8/边界。 |
| 14 | 测试计数/跳过说明不实；默认 TEMP 下 nativeLoader 短名断言失败；证据日志未跟踪；密钥忽略不全。 | `tests/nativeLoader.test.ts` 用 `realpathSync.native` 规范化期望路径；`AGENTS.md`、`README*.md`、v35 验收文档更正计数与 skip 说明（2 个 skip 为 live 环境变量门控）；`.gitignore` 放行验收证据 log/tap 并补 `.npmrc`/`*.p12`/`*.pfx`，证据日志随本轮入库；v35 文档专项文件数改为 20 + 3 fixture。 | 默认 TEMP 下全量通过（见 §2）。 |
| 15 | v35 验收文档称未提交却描述 `lib/` 构建产物，运行态状态不清。 | `docs/design/acceptance/branch-review-fixes-2026-12-20.md` 头部明确：改动未提交、`lib/` 已按工作区构建、运行中的 DSH 需完整重启才加载新模块；v37 验证时未 build/未重启，随后按用户授权在 v38 完成构建。 | 文档复核。 |

## 2. 验证

- 专项：工作区修改/新增的 21 个 `tests/*.test.ts`（清单见 `evidence/branch-review-2-fixes-2026-12-21/targeted-files.txt`，另有 5 个 fixture）→ **439 tests / 439 pass / 0 fail / 0 skipped**，退出码 0；日志 `evidence/branch-review-2-fixes-2026-12-21/targeted-tests.log`。
- 全量：`node --experimental-strip-types --disable-warning=ExperimentalWarning --test`（默认 `%TEMP%`，未设自定义长路径）→ **932 tests / 930 pass / 0 fail / 2 skipped**，退出码 0；日志 `evidence/branch-review-2-fixes-2026-12-21/full-tests.log`。两个 skip 是 `ECU_EDGE_TEST` / `ECU_DESKTOP_TEST` 未设置的 live 用例；基线 896/894/0/2，新增 36 条。
- `tsc --noEmit` 退出码 0（`typecheck.log` 记录 `TSC_EXIT=0`）；`git diff --check` 退出码 0（`git-diff-check.log` 记录 `GIT_DIFF_CHECK_EXIT=0`）。
- 文档计数：`README.md`、`README.en.md`、`AGENTS.md` 更新为 932/930/0/2；v35 验收文档的 19→20 测试文件、skip 说明、默认 TEMP 限制已更正。
- 构建（任务卡 v38，用户原话「执行构建」）：`npm run build` 退出码 0（`evidence/branch-review-2-fixes-2026-12-21/build.log`，`BUILD_EXIT=0`）；产物核对见 `build-verify.json`：`lib/computer.js` 60284B、`lib/desktop/sessionControl.js` 19880B、`sessionLauncher.js` 16534B、`sessionHost.js` 23739B、`sessionStartupGuard.js` 21276B、`lib/audit.js` 33895B、`lib/procedures/messages.js` 13381B，7 个文件 `node --check` 均退出 0；标记 capabilities 8 处、randomBytes(8) 1 处、-KeyStdin 2 处、preview-hidden 4 处、EvocuBoundedLineReader 4 处、sessionStartupGuard 67 处；旧 `lib/desktop/sessionAutostart.js` 不存在。

## 3. 未做/限制

- 已执行 `npm run build`（v38，退出码 0），但未重启 DSH（按任务卡约束，重启由用户执行）。本轮 `src/`、`plugin/`、`scripts/` 改动需完整重启后生效；运行中的 DSH 仍加载 v36 产物。
- #1/#2 提权正向路径（管理员所有者、真实 UAC worker 连入管道）因当前 shell 非管理员只跑了非管理员与静态分支，需在管理员 PowerShell 用 `tests/fixtures/sessionStageGuard.ps1` 实跑补证；真实 UAC 交互路径未在本轮自动验证。
- #10 真实 TermService 修复、旧 DPAPI 文件迁移、真实 RDP warm reuse 仅由静态护栏/单测覆盖，未在真机执行。
- #12 帧桥未在测试中创建真实命名共享内存对象，只编译 C# 源码并驱动限长 reader；host 循环接线为静态断言。
- #4 路由超时已 abort 在途 HTTP 请求并释放服务端 pending，但 `cli.ts` 的控制桥回调不接收 AbortSignal，底层模式切换仍可能在后台完成并晚到写盘；彻底取消需后续改 `cli.ts`/`computer.ts`。
- 16 条审查项中 #7/#8 由 lead 完成，其余由子代理完成；所有子代理均未 build/commit/重启。
