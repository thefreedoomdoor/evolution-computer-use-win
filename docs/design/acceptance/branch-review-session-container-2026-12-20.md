# `feat/session-container` 分支只读审查（2026-12-20）

- 分支：`feat/session-container` @ `077c933`（与 `fork/feat/session-container` 同步；工作区另有未提交的 `PROJECT-CARDS.md`）
- 范围：`main...HEAD`，17 个提交、244 个文件（约 3.1 万行新增），覆盖 `src/`、`scripts/`、`plugin/lib/`、`tests/` 与 `docs/design/acceptance/`
- 性质：**只读审查**，本轮不修改源码
- 验证：
  - `npm run typecheck`：退出码 0
  - `npm test`（Git Bash 环境）：**816 tests / 812 pass / 2 fail / 2 skipped**
    - `tests/nativeLoader.test.ts`：缺失 DLL 精确文案用例因临时目录短路径大小写（`FREEZI~1` vs `freezingcold`）失败
    - `tests/wave3Integration.test.ts`：`whoami /user` 命中 Git Bash 的 GNU `whoami`，报 `extra operand '/user'`
  - 未运行 `npm run build`（会 `rmSync(lib)`，且可能 DSH 正在加载，按 AGENTS 约定需先询问）
  - `git diff --check` 无输出

---

## 严重

### 1. 有活动子会话时，设置页切换模式必然 502，且不回退
- 位置：`src/computer.ts:515-518`、`src/desktop/sessionControl.ts:269-273,217-235`、`plugin/lib/routes.js:438-448`
- 活动子会话控制桥只实现 `preview`/`stop`，但 `resolveSessionControl` 无条件包装 `setDesktopMode`/`getDesktopMode`；`/set` 优先选择活动桥后 POST `/desktop-mode` 得到 404，客户端抛无 `code` 的普通 Error；路由只对 `ECONNREFUSED`/`EHOSTUNREACH`/`ENOENT` 回退，直接返回 502，不写模式文件也不尝试预览桥。
- `requestDesktopMode` 超时 310s，超时错误同样没有 `code`，路由无上限，会长时间挂住设置页请求。
- 建议：活动桥补 `setDesktopMode/getDesktopMode`，或路由识别 404/超时/不支持并回退；路由层加超时上限。

### 2. “预览专用会话”越权改变模式/工具表；转显式会话后关预览会误停会话
- 位置：`src/computer.ts:594-596,589,672,410-412,494-496,371-373`
- `tools()` / `desktopMode()` / `decideMode()` 只要 `sessionUse` 存在就按 `session` 暴露桌面工具与模式；用户只在设置页点“打开预览”，Agent 也会看到 `session` 模式并可用桌面工具，原有 `background` 策略会被路由到子会话。
- `startSession(true)` 对已存在的预览会话只设 `explicit=true`，不清除 `previewOnly`；关闭预览时 `preview-hidden` / `stopPreviewOnly` 仍执行 `stopSession('preview')`，把刚显式选择的 session 模式停掉。
- 建议：预览专用会话不计入 `desktopMode`/`tools`/`decideMode`；转显式时同时 `previewOnly=false`；补相应测试。

### 3. 提权启动器暂存目录可被同用户篡改（本地权限提升）
- 位置：`src/desktop/sessionLauncher.ts:376`、`scripts/child-session-launch.ps1:894-935,614-640,761-799`
- `StageDir` 建在 `%TEMP%`，同用户低权限进程可在 UAC/计划任务执行前替换暂存脚本或 job；提权 worker 还信任 job 中的 `scriptsRoot` 并 `. $nativeLoaderPath`，可把任意目录的 `native-loader.ps1` 以 SYSTEM 执行。
- `helloKey` 通过命令行参数传递，同用户进程可读命令行后抢先连接命名管道，截获输入或伪造回复。
- 建议：提权侧只在仅管理员可写目录创建暂存与脚本，校验脚本哈希，不信任 job 的 `scriptsRoot`；hello key 改走 stdin/env 或不经过命令行的握手。

### 4. 后台模式会抢焦点（红色线）
- 位置：`scripts/child-session-host.ps1:592`（初始化）、`:399-414`（窗口创建）
- 初始化时直接 `$script:Form.Show()`，没有 `ShowWithoutActivation` / `WS_EX_NOACTIVATE` / `SW_SHOWNOACTIVATE`；WinForms `Show()` 默认激活窗口，即使位于 `-32000` 且透明，仍可能切走用户主桌面前台。
- 建议：自绘窗口重写 `ShowWithoutActivation=true` 并加 `WS_EX_NOACTIVATE`；显示预览也不要用激活式 `Show`。

### 5. 启动项看护按进程名/文件名匹配，可能误杀助手自身或无关进程
- 位置：`scripts/session-startup-guard.ps1:155-176,192-203`、`src/desktop/sessionStartupGuard.ts:321-324`
- `Test-ProcessTarget` 只比较 `GetFileName(path)` 或进程名，命中后直接 `Stop-Process -Force`；Run 项是 `powershell.exe -File ...`、`cmd.exe`、`rundll32.exe`、`wscript.exe` 时会杀掉子会话内所有同名进程（含子会话 helper，通常就是 PowerShell），同 leaf 不同目录的无关程序也会被杀。
- 建议：有完整路径时按完整路径（或目录+名称）匹配；排除 helper/host 及自身进程；解释器类宿主默认跳过或限制启动时间晚于会话登录。

### 6. 宿主会删除用户真实 RDP 凭据并覆盖其证书信任配置
- 位置：`scripts/child-session-host.ps1:666-675,835,866,381-392,631,647`
- `Clear-SavedCredential` 删除 `TERMSRV/localhost`，失败路径会清掉用户在凭据管理器保存的 RDP 凭据。
- `Set-LoopbackCertificateTrust` 取最新一张 Remote Desktop 证书覆写 `HKCU\...\Servers\localhost\CertHash`，不备份、不恢复、不校验 thumbprint。
- 凭据用 `LocalMachine` DPAPI 而非 `CurrentUser`。
- 建议：只操作工具自有 target；修改前快照并恢复原 `CertHash`；不触碰 `TERMSRV/localhost`；DPAPI 改 `CurrentUser` 并收紧文件 ACL。

### 7. 子会话环境修复误报“已修复”，原生 DLL 判定过宽
- 位置：`src/desktop/sessionEnv.ts:423-425,560-593,237-240`、`scripts/child-session-env.ps1:530-640,226-232`
- `termService.serviceDll` 标为 `repairable:true`，但 `Invoke-Repair` 没有恢复 `ServiceDll` 的任何 change，修复后依然被第三方 DLL 接管却返回 `ok:true`。
- 修复输出非 JSON、缺少 `ok` 字段时仍按 `repaired` 返回（只检查 `ok===false` 与 `changes[].ok===false`）。
- 原生判定只比较 leaf 或后缀 `\system32\termsrv.dll`，`C:\evil\system32\termsrv.dll` 会通过；`$expectedDll` 计算后未使用。
- 建议：修复区真正恢复 ServiceDll 并输出逐项结果；解析必须要求明确 `ok===true`；按 `%SystemRoot%\System32\termsrv.dll` 全路径比较。

### 8. 帧缓冲命名对象可预测、可被抢占，缺少边界校验
- 位置：`src/computer.ts:466`、`scripts/child-session-frame-bridge.ps1:221-223`
- id 为 `session_<childSessionId>_<pid>`，可预测；`CreateFileMappingW/CreateEventW` 未检查 `ERROR_ALREADY_EXISTS`。若对象预先存在，后续按自身尺寸假设读写可能越界/崩溃，或打开他人预建对象泄露画面。
- 帧桥无传入 PNG 字节上限校验；对象已存在时传入的 DACL 不生效。
- 建议：随机 nonce 作 id；检查 183 冲突直接拒绝并验证既有对象大小/所有者/DACL；限制 PNG 字节数。

### 9. 预览窗口拖动/关闭可被跨区域鼠标操作误触发；全局鼠标钩子常驻
- 位置：`scripts/child-session-host.ps1:471-530,506-520`
- 初始化即安装 `WH_MOUSE_LL` 全局低级鼠标钩子，从未卸载；隐藏预览时不停止定时器也不复位状态。
- `ChromeWatch` 在任意位置按下后，光标移到标题栏/关闭按钮即启动拖动或关闭，未校验按下起点。
- 建议：仅当按下边沿命中 chrome 才启动；隐藏时卸载钩子、停表、清状态；钩子在 `finally` 中 `UnhookWindowsHookEx`。

---

## 中

### 10. `resolveCurrentUserSid` 依赖 PATH 中的 `whoami`
- 位置：`src/desktop/sessionPreview.ts:993`
- `execFile('whoami', ...)` 在 Git Bash/含 MSYS 的 PATH 下命中 GNU `whoami`，报 `extra operand '/user'`，`wave3Integration` 实测失败。
- 建议：用 `${process.env.SystemRoot}\\System32\\whoami.exe` 或 Windows API。

### 11. 审计 JSONL 契约被破坏；trace CLI 忽略 `--data` 且不健壮
- 位置：`src/audit.ts:540-565`、`src/cli.ts:175,193,234,132-149,141-149`、`docs/design/appearance.md:123,145`
- `record()` 只调用 `writeTrace`，不再写 `audit-YYYY-MM-DD.jsonl`，`dayFile` 成死代码；文档仍声明服务端写 JSONL、trace 是“额外表示”。
- `trace export/distill/visual` 全部调用 `auditDir()`，忽略 `--data`。
- `readTraceText` 把所有行读入数组再 join（非文档所称流式），`createGunzip` 未挂 error 监听；`legacyTraceRecords` 的 `JSON.parse` 未捕获；`decodeTrace` 默认 `throw`，一条残行导致整天导出失败；`distill` 不兼容 export 支持的旧 JSONL。
- 建议：恢复双写或同步契约/消费者；trace CLI 显式接收目录；逐行容错解码并兼容旧格式。

### 12. trace 写入/垃圾回收有数据损坏风险
- 位置：`src/audit.ts:296-297,280,386-396,510-517`
- 先 `encoder.encode()` 再 `appendFileSync`，追加失败后 encoder 状态已推进，下一条会引用未落盘的 context。
- `nextTraceSeq` 仅扫目录取 max+1，多进程同一天会撞名并交错写入。
- `pruneShots` 只按 mtime 删除最旧截图，不检查 trace 引用；`sweepBlobs` 对有坏行的段直接 catch 并放弃该段全部引用，仍被引用的 blob 会被 GC 清掉。
- 建议：成功写入后再推进 encoder（失败回滚）；seq 独占创建或加锁；GC 保留坏段引用。

### 13. `messages.ts` 重试时静默丢消息，重启后可能重复写入
- 位置：`src/procedures/messages.ts:139-196`
- 在 `appendFileSync` 前就 `remember(record.id)`；追加失败后同进程重试命中缓存返回 `written:0`，消息永久丢失。
- `.ready` 存在时 `diskHas` 只查索引；append 后、`addToIndex` 前崩溃，重启后会重复写入同一条。索引不随日志轮转清理，长期增长。
- 建议：成功追加后再 remember；索引缺失时回查日志或支持重建；索引条目随轮转淘汰。

### 14. 会话追踪文件非原子写、枚举缺失丢记录；停止/启动竞态
- 位置：`src/desktop/sessionTracker.ts:114-125,180`、`src/computer.ts:318-346,341,350-353`、`plugin/lib/routes.js:806-808`
- `saveEntries` 直接非原子 `writeFileSync`；不在枚举结果中的条目被直接丢弃，瞬时枚举失败使孤儿记录永久消失。
- `stopSession` 在 `sessionUse=undefined` 后多次 await；期间新会话启动时，旧 `cleanupOrphanedSessions(..., 旧 sessionId)` 可能把新会话当作孤儿 logoff，`closeSessionBanner` 也会收起新横幅。
- `stopSessionFromUi` 无条件返回成功；`/session/stop` 的 `not-running` 分支因常驻预览桥始终有 `stop` 而不可达，实际没运行也报停止成功。
- 建议：追踪文件原子写、缺失枚举保留条目；启停串行化或按 epoch 跳过清理；停止路由改用仅活动桥并据实返回。

### 15. `sessionHost` 错误路径会长时间挂起或触发未捕获异常
- 位置：`src/desktop/sessionHost.ts:181-205,199,225-240,432,437`
- `child.stdin.write` 无 `error` 监听，宿主崩溃后写入可能触发未处理 EPIPE。
- `child.on('error')` 只打日志，不拒绝 pending；spawn 失败时 `exit` 不触发，`connect()` 等满 300s。
- `readScriptState` 用同步 `execFileSync`（最长 20s），断开诊断时阻塞事件循环。
- 建议：监听 stdin error；spawn 错误立即拒绝 pending 并发布 failed；诊断改异步。

### 16. 帧桥后端写入无背压/失败反馈，`publishPng` 存假成功
- 位置：`src/desktop/sessionPreview.ts:1066-1069,919-923`
- `writeLine` 忽略 `stdin.write()` 返回值，PNG 生成跟不上时写缓冲无限增长；`latestPng` 只用于就绪前，就绪后无帧合并。
- `publishPng` 未检查后端是否真的写入（无 `writePng` 或桥已关闭也返回 `true`）；限帧器在参数校验前消耗配额。
- 建议：`writeLine` 处理 drain/返回结果，忙时只保留最新帧；桥关闭或无实现时返回 false。

### 17. 浮窗 `stop()` 在启动 500ms 内会漏出“僵尸助手”；stdin 无错误监听
- 位置：`src/desktop/overlay.ts:402,300-310,404-414,268-278`
- 初始 `setTimeout(tick, 500)` 未保存、不会清除；`tick` 不检查 `stopping`，`stop()` 杀助手并释放锁后，500ms 的 tick 仍会重新认领锁并 spawn 新助手。
- `command()` 写 `proc.stdin` 未监听 `error`，可能触发未处理 EPIPE。
- 建议：保存并清除初始定时器，`tick` 首行检查 `stopping`，stdin 注册 error 监听。

### 18. 设置页文案忽略 `saved-only` 回退；提示音存在旧 cue 重放/漏播
- 位置：`plugin/lib/client.js:556-566,668,322-351`、`plugin/lib/routes.js:446,457`、`plugin/lib/foreground-sound.mjs:241-272`
- 客户端只按 `ok` 更新模式并固定显示“选择后立即生效……无需重启”，忽略服务端 `transport:'saved-only'` 与 `/read` 的 `runtimeMode`。
- 提示音监听器以 `lastId=0` 启动，页面刷新或首次打开会重放当前宿主进程中上一条历史 cue；多标签页各播一次；宿主重启后 cue `seq` 归零而页面保留旧 `lastId`，会长期吞掉新提示音。
- 建议：按 `transport`/`runtimeMode` 提示“已保存，下次启动生效”；首次拉取只取基线不播旧 cue，cue 使用持久递增序号或 ack。

### 19. 子会话打开 URL 的参数未转义
- 位置：`scripts/win32.ps1:1988,2001`
- `$Url` 直接拼进浏览器 `ArgumentList`；虽校验 `^https?://`，但 URL 含空格会被拆成额外参数，可注入浏览器开关（如 `--disable-web-security`）。
- 建议：对 URL 做 Windows 命令行参数转义，拒绝含空白/控制字符的 URL。

### 20. 测试、验收证据与文档不可核验/不一致
- `.gitignore:18-19` 忽略 `*.log`/`*.tap`：`session-preview-window-2026-12-20` 盘上 30 个文件仅 9 个入库；`session-banner-preview-2026-12-19/`、`session-preview-race-glow-2026-12-19/` 整个目录被忽略。
- `docs/design/acceptance/session-preview-window-2026-12-20.md` 称 `v30-typecheck.log → TSC_EXIT=0`，该文件 0 字节且无 `.exit`；v31/v32 的 `git-diff-check.log` 为空且缺 `.exit`；多处写“未提交”，实际已进入 `077c933`/`82d0b79`。
- 测试数字过时：README 写 739 用例，AGENTS 基线仍为 241/239/0/2，当前实际 816。
- `tests/sessionEnvScript.test.ts:316` 的 `skip: probeIsAdmin` 在管理员 Windows 上产生第三种跳过理由；`tests/nativeLoader.test.ts:200-233` 的 cold start 用例仅断言退出码 0。
- `.gitignore` 新增忽略 `%SystemDrive%/`、`NVIDIA Corporation/`、`undefined/`，工作区根确实存在 `%SystemDrive%` 与 `NVIDIA Corporation` 垃圾目录，会掩盖脚本路径变量未展开的根因；缺少 `.env`/私钥忽略项。
- 分支与 `main` 已分叉：`main` 的 `0b5890e`（重写 `.gitignore`）不在本分支，本分支另有同内容 `9147ce0`，合并时大概率冲突。
- 建议：验收证据放行或改存可入库摘要，补退出码证据；同步 README/AGENTS 数字；统一非 Windows skip 条件；定位并清除根目录垃圾目录后收窄 `.gitignore`；合并前处理与 `main` 的 `.gitignore` 分叉。

---

## 优先级建议

1. 先修功能与红线项：`#1` 活动会话模式切换 502、`#2` 预览专用会话越权/误停、`#4` 后台抢焦点、`#5` 启动项误杀、`#6` 凭据/证书破坏、`#3` 提权暂存 EoP。
2. 再处理 `#7`–`#9` 与 trace/audit/messages 的数据一致性问题（`#11`–`#14`）。
3. 最后统一测试、验收证据与文档（`#20`），并补齐各修复对应的正向/边界/拒绝路径测试。
