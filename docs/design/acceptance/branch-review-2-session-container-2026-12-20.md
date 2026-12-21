# `feat/session-container` 第二轮只读审查（2026-12-20）

- 分支：`feat/session-container`，基线 `3ed2abd` + 当前工作区未提交修复（对应 `docs/design/acceptance/branch-review-fixes-2026-12-20.md`）
- 性质：**只读审查**，本轮不修改源码
- 验证：
  - `npm run typecheck`：退出码 0
  - `npm test`（Git Bash + 默认 `%TEMP%`）：**896 tests / 893 pass / 1 fail / 2 skipped**；失败仍为 `tests/nativeLoader.test.ts` 缺失 DLL 文案用例（8.3 短路径 `FREEZI~1` vs `freezingcold`）。验收文档的 894 pass 依赖自定义 `D:\evocu-temp-v35`，默认环境不可复现。
  - 两个跳过用例实际是 `ECU_EDGE_TEST` / `ECU_DESKTOP_TEST` 门控的 live 测试（`tests/computerEdgeLive.test.ts:19`、`tests/desktopLive.test.ts:10-12`），**不是** AGENTS.md 与验收文档所称的“非 Windows 用例”。
  - 本轮未执行 build；未重启 DSH。

## 一、已确认修复

- 活动子会话控制桥不再错误暴露桌面模式方法；新增 `capabilities`，设置页改为优先常驻预览桥。
- `previewOnly` 会话不再计入 `tools()` / `desktopMode()` / `revision()`；显式切换会清除 `previewOnly`。
- 提权暂存从 `%TEMP%` 移到 `%ProgramData%\EvolutionCu`，不再读取 `job.scriptsRoot`；正常路径 `helloKey` 改走 stdin，不再出现在命令行。
- `Form.Show()` 已改 `ShowWithoutActivation + WS_EX_NOACTIVATE + SW_SHOWNOACTIVATE`；鼠标钩子仅在预览可见时安装、隐藏时卸载并复位。
- 启动项看护改为完整路径匹配，排除解释器与自身/helper。
- 不再触碰 `TERMSRV/localhost`；CertHash 有快照恢复且不覆盖既有用户值；DPAPI 改 `CurrentUser`。
- 环境修复补上 ServiceDll 恢复、完整路径判定、严格 `ok === true` 解析。
- 帧缓冲 id 加随机 nonce，桥检查 183 冲突并限制 PNG 大小；URL 参数已转义。
- 审计恢复 JSONL + trace 双写；CLI 流式读取、`--data` 读取端生效；消息先 append 后 remember。
- 设置页能区分 `transport:'saved-only'` 与 `runtimeMode`；提示音序号落盘，首次拉取只取基线。

## 二、仍存在 / 新引入的问题

### 严重

1. **提权暂存目录仍可被同用户预建并接管** — `scripts/child-session-launch.ps1:779-873,894-932`
   - `Protect-PrivilegedDirectory` 所有异常被吞（`SetOwner` 非管理员必然失败）；`Test-PrivilegedDirectory` 只查 DACL、不查 Owner、也未拒绝 Deny ACE/父目录 reparse。用户预先创建 `ProgramData\EvolutionCu\session-stage` 后，目录所有者仍是该用户，可凭 Owner 的 `WRITE_DAC` 权限改回 ACL，再替换脚本/job；worker 校验的 `scriptHash` 与 job 同处可写目录，会一起被改。脚本哈希也是“复制后现算”，没有绑定受保护基线。

2. **`helloKey` 仍暴露给同用户其他进程** — `scripts/child-session-launch.ps1:1144-1176,1263-1302`
   - 非管理员把含 `helloKey`、`pipe` 的 handoff 写到 `%TEMP%`，并以 `FileShare.Read` 打开；同用户进程可直接读取该文件，在真正 helper 连接前抢先连上命名管道，截获输入或返回伪造结果。`FileShare.Read` 只防改写，不防读取。

3. **启动/停止并发仍存在竞态，`previewOnly` 转换会丢失** — `src/computer.ts:429-448,372,435-437`
   - `startSession(explicit, previewOnly)` 遇到已有 `sessionStarting` 直接返回旧 Promise，不合并标志：预览启动进行中用户切到 `session`，最终仍是 `previewOnly`，关预览会停掉显式会话。
   - 停止请求在 `host.connect()` 期间调用时，`queueStopAfterCurrentTurn` 立即结束（`current` 尚未赋值），接口已报 stopped，但 connect 仍继续最多 300s；随后 `applyDesktopMode('session')` 会复用这个注定被中止的 `sessionStarting` 并得到 `ABORTED_MESSAGE`。中止结果还会被写入 `sessionStartFailure`，触发 5 分钟冷却。
   - `:435-437` 把 `previewOnly` 转正后 `revision()` 变了、工具表应变化，但没有调用 `options.onToolsChanged()`，MCP 客户端不会刷新工具列表。
   - 预览关闭排队后立刻重新打开同样存在 `onlyIf` 只判对象身份、不判预览是否仍关闭的问题；`previewSession(false)` 若 `host.preview(false)` 抛错仍会跳过 `stopPreviewOnly()`。

4. **`/set` 回退分支吞掉写盘失败并返回 200；超时只放弃等待不中止底层切换** — `plugin/lib/routes.js:454-468`、`src/desktop/sessionControl.ts:217-242`
   - 连接失败/ENOSYS/超时分支内 `writeMode` 抛错被 `catch {}` 吞掉，仍返回 `200 transport:'saved-only'`；注释称“below 还会写”，但已 `return`，实际不会。磁盘/权限失败会被谎报已保存。
   - `requestDesktopMode` 默认仍等 310s；路由 15s 超时后底层请求继续运行，服务端 `desktopSwitchPending` 保持为 true，用户重试得到 409，路由未把 409 作为回退条件而返回 502。超时分支还会在真实切换结果未知时就返回“已先保存”。

5. **审计段裁剪可能删掉活跃/损坏段；追加失败回滚不完整** — `src/audit.ts:356-363,513-548`
   - `pruneEntries` 用默认会 throw 的 `readTraceFile` 计数，损坏或另一进程正在写的半行段 `counts=0`；只要当天 `excess>0`，`0<=excess` 就会整段 `drop`，包括当前正在写的热段，随后 `traceState=null`，后续轨迹散乱。
   - `resetTraceEncoder` 只重建编码器，不截断 `appendFileSync` 失败留下的半行；下一次有效帧会拼在残行后。`claimTraceSegment` 先建空文件，后续失败会留下空段。

### 中

6. **`messages.record` 新 id 每条读完整日志两份** — `src/procedures/messages.ts:191-199`
   - 索引正常时，未命中的 id 仍执行 `logHasId(file, id) || logHasId(.1, id)`，且 `logHasId` 无提前退出，每批 M 条新消息 ≈ M 次完整扫描最多 32MB 日志；批量 100 条就是 GB 级读盘。此修复解决崩溃重复，但带来明显性能退化。

7. **`--data` 读写目录仍不一致** — `src/cli.ts:134`、`src/computer.ts:194`
   - CLI 读 `<data>/audit`，但 `createAudit()` 仍不传 `dataDir`，写入仍落 `auditDir()`（`EVOCU_AUDIT_DIR`/家目录）；自定义 `--data` 时导出/蒸馏会读错目录。

8. **双写去重键清空 `text/result` 可能误删记录** — `src/cli.ts:193-195,209-230`
   - 同一毫秒同动作但文本不同的记录（如两次 `type`）会得到同一 `overlapKey`；若 JSONL 与 trace 写入中断导致数量不等，可能用一条错误抵消另一条，导出/蒸馏丢失记录。此外 `written` 按整天累计，全天大量记录常驻内存。

9. **提示音序号持久化仍有回退/吞 cue 路径** — `plugin/lib/foreground-sound.mjs:238-252`、`plugin/lib/client.js:326-336`
   - 序号文件损坏/丢失归零、写盘失败被吞；已打开页面 `lastId` 较大时会长期吞掉新 cue，与测试/注释“不影响后续提示音”不符；多宿主并发写同一序号文件也会重号。
   - 多标签 ack 的 localStorage `get+set` 非原子，两标签仍可能同时播放；先 ack 后 `play()`，自动播放被拒或播放失败会消耗 ack，30 秒内不再重试。

10. **环境修复先起服务后恢复 DLL；旧版 DPAPI 凭据不兼容** — `scripts/child-session-env.ps1:595-608`、`scripts/child-session-host.ps1:767-804`
    - `Set-ServiceForRepair TermService` 会在恢复 `ServiceDll` **之前**启动服务，被劫持 DLL 先以 SYSTEM 加载；恢复后也未重启服务。
    - `Get-DpapiCredential` 只按 `CurrentUser` 解密，旧版 `LocalMachine` 的 `credential.dat` 直接读不到；写入后才设 ACL 且吞掉失败。
    - `Wait-ChildSessionConnected` 仍忽略 `PreviousSessionId`，warm reuse 复用陈旧子会话仍可能未真正 `RdpOcx.Connect()` 就报 ready。

11. **启动项看护的新豁免可被规避，且放弃了一类真实启动项** — `scripts/session-startup-guard.ps1:41-50,295-316`
    - 解释器类启动项（`powershell.exe -File ...`、`cmd /c` 等）现在被整体跳过，不再隔离；同时保护标记按命令行任意子串匹配，目标启动项参数里带 `win32.ps1` 等字符串即可逃过终止。
    - `$script:ApprovedKeys` 在 `:58-66` 仍被引用但未定义（目前函数未调用），属死代码。

12. **预览帧桥 stdin 无行大小限制** — `scripts/child-session-frame-bridge.ps1:483-516`
    - PNG 16MiB 检查发生在 `ReadLine` 之后；超长单行或超大 JSON 会先完整读入内存/解析，仍可耗尽内存。

### 低 / 测试与文档

13. **能力声明仍粗粒度** — `src/desktop/sessionControl.ts:162-163,286-289`、`plugin/lib/routes.js:454`
    - 只要 `get` 或 `set` 有一个就声明 `desktop-mode`，并给客户端挂上两个方法；只有 get 的桥仍会被调用 set 得到 404。路由回退条件也未覆盖 `ECONNRESET`/`EPIPE`/`ECONNABORTED` 及外部 405/501（仅内部转成 ENOSYS 的 404/405/501）。

14. **测试与验收数字/证据仍不严谨**
    - `AGENTS.md:35` 与 `branch-review-fixes-2026-12-20.md:36` 的“两个 skip 是非 Windows”与实测不符（是 Edge/WeChat live 环境变量门控）；默认 TEMP 下全量仍有 1 个 nativeLoader 失败，需修正测试路径或以文档明确限制。
    - 验收文档称专项覆盖“19 个测试文件”，实际工作区修改/新增 20 个 `tests/*.test.ts`（另 3 个 fixture）。
    - `tests/nativeLoader.test.ts` cold start 断言仍较宽；`tests/sessionEnvScript.test.ts:316-325` 管理员分支只做源码包含检查，标题仍称验证退出码/stderr/无写入。
    - `.gitignore` 放行 `docs/design/acceptance/evidence/**/*.log` 后，30+ 个旧证据日志与新证据都变成未跟踪文件（`git status` 噪声），需决定统一入库或窄范围放行；密钥忽略仍缺 `.npmrc`、`*.p12/*.pfx` 等。

15. **验收文档状态声明** — `docs/design/acceptance/branch-review-fixes-2026-12-20.md:3,41`
    - 文档写“本轮改动未提交”，同时描述 v36 `npm run build` 产物；若 `lib/` 已构建但未提交，需确认运行中的 DSH 不会加载旧缓存（本轮未自行 build 或重启 DSH）。

## 三、建议修复顺序

1. ProgramData 所有者/ACL 与 TOCTOU（#1）、`helloKey` 文件暴露（#2）。
2. 启停竞态与工具刷新（#3）、`/set` 假成功/超时竞态（#4）、审计段裁剪与回滚（#5）。
3. messages 扫描性能（#6）、`--data` 写入端统一（#7）、提示音序号/ack（#9）、环境修复顺序与旧 DPAPI 兼容（#10）。
4. 统一测试计数/跳过声明与证据入库（#14–#15）。
