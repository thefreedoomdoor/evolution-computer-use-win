# Session 容器真机验收记录 — 2026-12-17

- 任务：w2-int 后续（tree-1b27b447296ac907，Session 容器多通道执行引擎四波次实施 · Wave 2 真机复验）
- 结论：**真机 session 模式端到端打通**：`setDesktopMode('session')` → 子会话宿主连接 → helper 投递 → 子会话内 open/shot/uia/真实输入 → 审计轨迹记录 `mode: 'session'`、`sessionId` → 切回 `off`。四门禁通过。

## 1. 环境与就绪判断

- 用户已重启 Windows（LastBootUpTime 2026-12-16 22:26:27）。重启后 `probeSessionEnv` 仍报 `needs-restart`（`summary: 子会话环境需要重启 Windows 后生效。`），逐项核对三个待重启标志：`PendingFileRenameOperations` 仍为 true（仅 `*1\??\C:\Windows\System32\gamingservicesproxy_17.dll.0` 一项，与本项目无关的 Gaming Services 待改名文件），`CbsRebootPending` 与 `WindowsUpdate\Auto Update\RebootRequired` 均为 false。
- 处理：不篡改注册表、不再重启；按实质就绪继续真机验证，并在本记录如实写明该事实。`childSessionsEnabled=true`、`termServiceStatus=Running`、`serviceDll` 为原生 `C:\WINDOWS\System32\termsrv.dll`、`rdpWrapperDetected=false`、`fDenyTSConnections=0`、`rdpPort=3389`、`portListening=true`、`localhostLoopback=true`、`mstscaxAvailable=true`、`isAdministrator=false`（当前进程 Medium IL、拆分令牌管理员；UAC 策略 `ConsentPromptBehaviorAdmin=0` 即自动提权）。
- 证据：`docs/design/acceptance/evidence/session-container/w2-probe-session-env-2026-12-17.json`。

## 2. 真机 session 端到端结果

真机 E2E 脚本：`docs/design/acceptance/evidence/session-container/w2-e2e-session-2026-12-17.mjs`，结果 `w2-e2e-session-2026-12-17.json`。

1. **宿主连接**：`createSessionHost` 启动 `scripts/child-session-host.ps1`（WinForms STA + AxHost `MsTscAx`），`connect` 约 3–5 秒返回 `state=ready`、`childSessionId=2`、`credentialLevel=current-token`（L1 `UseCurrentToken` 生效）、`termServiceProcessId=2348`；子会话 2 已是登录桌面（explorer、Notepad、QQ、微信、Everything 等在 session 2 内）。热复用既有子会话，无需重复登录。
2. **helper 投递**：`deliverSessionHelper` 走三级梯子。当前进程为 Medium IL 拆分令牌时 `direct` 层失败（`errorCode=5`，详情见 §3 第 9 条），`task` 层经 UAC worker 提权成功（`ok:true, tier:'task', elevated:true, message:'Launched the child session helper elevated.'`），helper 连回 `\\.\pipe\evolution-cu-session-<rand>` 并用 24 字节 key 完成 hello 握手。证据：`w2-deliver-success-2026-12-17.json`（`elapsed=7373ms, pid=45792`）。
3. **模式切换**：`c.setDesktopMode('session')` 返回，`c.desktopMode() === 'session'`，`setElapsed=10965ms`（包含宿主连接 + 投递 + 握手）。
4. **子会话内动作**：`desktop open` 返回「开着的窗口：*session container e2e 2026-12-17 he - Notepad、Everything、Applications - 文件资源管理器、QQ、微信。」；`desktop shot` 成功（1024×602，截图存 `shots/blobs/b9c939986822bc82.png`，30,337B）；`desktop uia list app:'Notepad'` 返回 5 个元素（`Document "文本编辑器"`、`TabItem "session container e2e 2026-12-17 he. 已修改。"` 等）。
5. **真实输入**：`desktop type` 不带坐标时只向子会话当前前台窗口发 SendInput，若目标未聚焦则文字不会落入（返回「已输入。」但截图无字符）；改用 `rclick`/带 `x,y` 点击聚焦后 `type` 连续 38 字符完整进入 Notepad（标题变为 `*session container e2e ... - Notepad`、标签显示「已修改」）。截图：`w2-session-typed-2026-12-17.png`。使用建议：真实输入前先 `rclick` 或带坐标，或改用 `uia setValue`。
6. **切回与清理**：`c.setDesktopMode('off')` 成功，`modeAfterOff='off'`；子会话 helper/host 按 stopSession 清理（host.disconnect/dispose、tracker.clearSession），并清空 session-control 描述符。
7. **审计与轨迹（架构 §7）**：`EVOCU_AUDIT_DIR` 指向独立目录下的 `audit-live.tsv` 为 9 列（第 9 列 `session`）；`lib/cli.js trace export --date 2026-12-17 --format jsonl` 输出三条记录（open/shot/uia），每条末尾带 `"mode":"session","sessionId":2`；Markdown 导出显示 `- 通道：子会话容器 #2`。证据：`w2-audit-live-2026-12-17.tsv`、`w2-trace-export-2026-12-17.jsonl`、`w2-trace-export-2026-12-17.md`。

## 3. 真机调试中发现并修复的问题

1. `scripts/child-session-host.ps1`：`[Console]::In.ReadLineAsync()` 在 PowerShell 中第二次调用会同步阻塞到下一行（实测 stdin 读循环卡死）→ 改用 `New-Object System.IO.StreamReader([Console]::OpenStandardInput())` 并调用 `ReadLineAsync()`。修复后 `status` 1.7 秒应答。
2. `scripts/child-session-host.ps1`：RDP 控件 `$script:Rdp` 是 AxHost 包装对象，COM 成员在 `$script:Rdp.Ocx` 上（原先 `$script:Rdp.Connect()` 报「不包含名为 Connect 的方法」）→ 新增 `$script:RdpOcx`，UserName/Domain/ClearTextPassword/Server/DesktopWidth/DesktopHeight/ColorDepth/AdvancedSettings2.SmartSizing/DisplayConnectionBar/RedirectDrives/RedirectPrinters/AdvancedSettings9.EnableCredSspSupport/Connect/Disconnect 等 20 处改走 `$script:RdpOcx`；AxHost 自身方法不变。修复后 `connect` 回 `state=ready, childSessionId=2`。
3. `scripts/child-session-host.ps1`：`Wait-ChildSessionConnected` 原来只判断 `$sid -gt 0`，若系统里残留上一个子会话 id，Connect 后会立刻把旧 id 当成功返回，导致 helper 投递到错误会话（`WTSQueryUserToken` 失败 code5）→ 增加 `-PreviousSessionId` 参数（只接受不同于上一个的 id）与 `Test-ChildSessionDesktopReady`（用 `Get-Process explorer` 的 SessionId 判断桌面已登录）；各凭据梯度 Connect 前记录 `$previous` 并传入。
4. `src/desktop/sessionHost.ts`：`SESSION_HOST_CONNECT_TIMEOUT_MS` 45s → 300s（覆盖 L1 等待 45s 再进入 CredUI 人工输入的耗时）。
5. `scripts/child-session-launch.ps1`：PowerShell 自动变量 `$PID` 大小写不敏感，参数 `[int]$Pid` 触发「无法覆盖只读变量 Pid」→ 全部改名 `$ProcessId` / `-ProcessId`；`tests/sessionLauncher.test.ts` 29/29。
6. `scripts/child-session-launch.ps1`：`Invoke-TaskTier` 的计划任务命令行超过 schtasks `/TR` 261 字符限制 → 用 stageDir 下 `child-session-task.cmd` 包装后注册任务。
7. `scripts/child-session-launch.ps1`：`TryEnablePrivilege` 调用 `AdjustTokenPrivileges` 时 `BufferLength=0`，权限实际未启用（`GetLastError=1300 ERROR_NOT_ALL_ASSIGNED`）→ 改为 `Marshal.SizeOf(typeof(TOKEN_PRIVILEGES))`。修复后 SYSTEM 下 `WTSQueryUserToken` + `CreateProcessAsUserW` 链路成功启动进程进入子会话。
8. 审计落盘丢失通道：`src/desktop/session.ts` 给审计加了 `mode:'session'`、`sessionId`，但 `src/audit.ts`、`src/trace/codec.ts` 的白名单拷贝把它们丢掉 → `AuditEntry`/`AuditRecord`/`TraceContext` 增加可选 `mode`/`sessionId`；`audit-live.tsv` 增第 9 列 `mode`；trace 上下文帧写入并还原（`contextKey` 8 元组）；jsonl 导出仅在存在时追加两键（旧 23 字段记录不带）；`src/cli.ts` markdown 通道行；同步 `tests/audit.test.ts`、`tests/traceCodec.test.ts`。
9. 可诊断性：`scripts/child-session-launch.ps1` `LaunchDirect` 最后失败文案追加 `Last attempt: <真实错误>`（原先统一 code5 掩盖真实错误码）；`src/computer.ts` `startSession` 在 `host.connect` 前 `mkdirSync(options.dataDir,{recursive:true})`（`createComputerUse` 不会自动建 dataDir，缺失时 CreateProcessAsUserW 报 267 被误报为 code5）。
10. `scripts/build-native.ps1` 重建 native 清单与 DLL：宿主/启动脚本改动后 session 源码哈希变化（`01005a6296eb32c8` → `1b239333ab700278`，`wcu-session-netfx.dll` sha256 `12aea976…` → `287c0562…`）；同步 `tests/nativeLoader.test.ts` 的固定哈希期望。`wcu-win32-netfx.dll` 哈希不变（`186e167699efd21e`）。

## 4. 门禁（2026-12-17 14:1x 串行复跑）

- `npm run typecheck`：exit 0
- `npm run build`：exit 0
- `npm test`：672 tests · 670 pass · 0 fail · 2 skipped · 32762.7546ms，exit 0（日志见 evidence （日志证据 `w2-npm-test-full-2026-12-17.log` 已清理）；较 W3 门禁 670/668 增加 2 条：audit 与 traceCodec 的 session 通道用例）
- `git diff --check`：exit 0（无输出）
- PowerShell 语法与纯 ASCII 检查：`child-session-host.ps1` / `child-session-launch.ps1` / `child-session-env.ps1` / `child-session-frame-bridge.ps1` / `win32.ps1` 均 AST=0、NONASCII=0。
- 专项：`tests/sessionLauncher.test.ts` 29/29、`tests/sessionHost.test.ts` 24/24、`tests/audit.test.ts` + `tests/traceCodec.test.ts` 47/47、`tests/nativeLoader.test.ts` 通过（见最终日志）。

## 5. 收尾清理

- 之前多次失败投递留下的 11 个 `EvolutionCuChildSessionSvc*` 已停止服务（残留为 Stopped）临时服务，已用提升权限的 `sc.exe delete` 删除（证据 （日志证据 `w2-cleanup-services-2026-12-17.log` 已清理）；无 `EvolutionCu*` 计划任务残留。
- 删除了仓库根目录的测试残留目录 `D:\evolution-computer-use\%SystemDrive%`（仅含 IE 缓存 `.db` 文件，未跟踪）与 `C:\Windows\Temp\w2-int-npmtest-2.log`。

## 6. 未验证 / 已知限制（如实记录）

- UAC 取消路径未实测：本机 `ConsentPromptBehaviorAdmin=0`，提权自动通过，没有弹出可取消的确认框；`sessionLauncher` 的 UAC 取消文案由单测覆盖（`tests/sessionLauncher.test.ts`）。
- L2（凭据管理器/DPAPI 保存凭据）与 L3（CredUI 弹窗人工输入）凭据梯度未实测：本机 L1 `UseCurrentToken` 直接成功。
- 共享内存帧缓冲（`src/desktop/sessionPreview.ts` + `scripts/child-session-frame-bridge.ps1`）已接入 session 生命周期：`src/computer.ts` 的 `startSession` 创建 `createSessionPreviewController`（默认后端 `createFrameBufferBridgeBackend`），`/session/preview` 控制可见性与帧率（0 fps 不开启映射，`disable()` 立即解除映射），宿主断连事件会 `disable()`；单测 `tests/sessionFrameBuffer.test.ts` 26/26。
- `wcu-session-netfx.dll` 已随 `scripts/build-native.ps1` 构建并纳入 manifest 校验，且 `scripts/child-session-host.ps1` 与 `scripts/child-session-launch.ps1` 已通过 `scripts/native-loader.ps1` 走预编译快路径（失败/哈希不符时回退 `Add-Type`）；`wcu-win32-netfx.dll` 已接入 `src/desktop/win32.ps1` 预编译快路径。
- 设置页（`plugin/lib/client.js`）的 session 卡片、环境检测/一键修复、停止按钮仅在 Node 集成测试覆盖；预览按钮的 fps=0 拦截与 `not-running` 复位两个分支已在隔离 DSH Web + headless Chrome 中真实点击验证（证据 `t3-*`），其余按钮未在真实浏览器逐一点击。
- 主桌面隔离：子会话内动作只影响 session 2 的窗口；用前台窗口/光标抽查时用户本人也在操作主桌面，无法做严格的零干扰证明，仅以子会话 Notepad 实际收到文本、主桌面未被激活作为观察证据。
