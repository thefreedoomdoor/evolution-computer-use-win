<!-- deep-ptc:project-cards v1 next=R1,F11,Q1,T2 -->
# Project cards

> Maintained by Deep PTC in DeepSeek Harness: edit in a Deep PTC conversation, view 特点卡片 / Project cards.
> User-approved settings guide this project. Features and requirements are records that can be checked and corrected.

## Implemented features / 已实现功能
<!-- card id=features kind=features rev=8 updated=2026-12-17T17:40:00.000Z -->

- **F1** F1 桌面工具已支持 UI Automation：helper op=uia（list 精简元素树 + invoke/setValue/select/toggle/expand/collapse/scrollIntoView，10 秒超时、失效 ref 明确报错），desktop action=uia 接入工具说明/横幅/审计，REAL_INPUT_ONLY 文案改为先试 uia；typecheck/build 0，专项 15/15，全量 237/235/0/2。
- **F2** F2 UIA 错误出口归一化：MethodInvocationException 逐层下钻，模型不再看到 PowerShell 参数包装文案；专项 check 14 覆盖。
- **F3** F3 A23 真机验收（真实子 Agent，后台模式）：记事本 uia list 得 Document "文本编辑器" 0/0，uia setValue 写入 27 字符（标题变 *、状态栏 27 个字符、编辑区零 click/type）；失效 ref 报「找不到编号为 999/999 的控件」；Edge(Chromium) uia list 120 个截断、max:5 生效、无 Document；uia invoke 成功关闭记事本关闭按钮+不保存对话框与 Edge 窗口。
- **F4** F4 已知缺陷（未修）：invoke 让窗口关闭后，工具在取截图阶段报「窗口不见了（关掉了…）：先 desktop open 它」并把这次操作判为失败，实际已成功；建议按「控件消失仍算成功」处理，返回成功并注明窗口已关闭。
- **F5** F5 F4 已修：desktop.ts 新增 WindowGone（visible() 改抛它，文案不变），仅 uia 非 list 分支捕获它并返回「已对「…」执行 …（操作后这个窗口关掉了，窗口绑定已解除。）」不带截图；click/type/shot 等仍在窗口消失时报错。回归 4 例（关窗算成功、click 仍失败、setValue 仍截图、uia list 无容忍）。门禁 typecheck 0、专项 19/19、build 0、全量 241/239/0/2。
- **F6** F6 F5 真机确认（用户重开 DSH、GUI 6833 后）：后台新开空白记事本 → uia list 取 1/0/0/0/0/1 Button "关闭标签页" [Invoke] → invoke 返回「已对「关闭标签页」（Button）执行 invoke。（操作后这个窗口关掉了，窗口绑定已解除。）」，图片数 0、无报错；随后 desktop open 窗口列表已无该记事本。
- **F7** F7 cyble 分支（多 Agent 虚拟鼠标/多指针）按用户说明定位为测试功能，已停止更新，不再作为验收项推进；A16（网页 page_* 驱动虚拟指针与子 Agent 审计）随之作废，代码留在 fork/cyble 7d4b9cc（size-proof 在 856d01e），未合入 main。
- **F8** F8 UIA 已合入 main：merge a19911b（含 ad55279 项目卡、fdb8d55 真机确认），合并后门禁 typecheck 0 / build 0 / 全量 241 tests · 239 pass · 0 fail · 2 skipped · 12155.53ms；fork/main 已更新到 a19911b。cyble 分支保持冻结。
- **F9** F9 工作区已重塑：删除未跟踪 artifacts/（53 文件 316KB）、tools/ 里 9 个零引用 Python 草稿与 .tmp-commit-msg.txt；验收文档引用的 4 个门禁日志和 A23 报告/截图（3 张 PNG sha256 相同，只留 1 帧）迁入 docs/design/acceptance/evidence/2026-12-07-uia 并纳入 git；.gitignore 新增 artifacts/、去掉 tools/；新增根 AGENTS.md（红线、四条命令、目录地图、抽取式 PowerScript/C# 夹具说明、安全不变量、已知坑）。门禁 typecheck 0 / build 0 / 全量 241 tests·239 pass·0 fail·2 skip；提交 a144a2b、b27a3cd 已推 fork/main。
- **F10** F10 会话容器四波次 + 2026-12-17 验收修复（分支 `feat/session-container`，基线 `62de0e7`，本地提交未 push）：`session` 第四模式（`src/desktop/mode.ts`/`policies.ts`/`cli.ts`/`plugin.ts`/`tools.ts`/设置页与按应用策略）、子会话宿主与三级投递（`scripts/child-session-host.ps1` + `src/desktop/sessionHost.ts`、`scripts/child-session-launch.ps1` + `src/desktop/sessionLauncher.ts`、`src/desktop/session.ts`）、会话跟踪与孤儿清理（`sessionTracker.ts`，含 Windows 默认枚举/注销，仅当前用户非 console 非当前进程）、环境探测与一键修复（`scripts/child-session-env.ps1` + `src/desktop/sessionEnv.ts`、`/session/status`、`/session/repair`）、回环控制桥（`sessionControl.ts`，127.0.0.1 + 随机令牌 + confirm）、共享内存预览（`sessionPreview.ts` + `child-session-frame-bridge.ps1`，Global/Local 自动回退、0 fps 不映射、退出/断连释放）、trace 轨迹（`src/trace/*`，512KB/2048 步分段 `.trc` → `.trc.gz`，`mode`/`sessionId` 落盘，`trace export`/`distill`/`visual` 与视觉差分 CAS）、`messages` 有界 LRU + 分段索引、win32 泄漏护栏（128 窗口 LRU / MaxHungUiaThreads=4）、预编译 DLL 快路径（`wcu-win32-netfx.dll`、`wcu-session-netfx.dll`，sourceHash + SHA-256 双校验，可回退 Add-Type）。**真机验收（2026-12-17）**：`setDesktopMode('session')` 成功拉起并复用子会话，`open`/`shot`/`uia`/真实点击与输入可用，审计轨迹带 `mode:"session"`/`sessionId`；修复宿主 stdin 异步读、`Rdp.Ocx` COM 成员、等待新子会话判据、`$Pid` 只读变量、TaskTier `.cmd` 包装、`AdjustTokenPrivileges` BufferLength、`startSession` 并发锁与提前返回 disconnect、预览桥退出状态收敛、隔离桌面 UIA `toggle`（CheckBox/Button 改走 `BM_CLICK`）。**新增“需要前台操作”提示音**：`plugin/lib/foreground-sound.mjs` + 三种内置合成 WAV（`scripts/generate-foreground-sounds.mjs`）+ `/foreground-sound*` 路由 + 设置页「提示音」页签（开关/试听/音量/上传自定义 WAV）+ 客户端轮询播放。**MCP 冲突修复**：删除 DSH profile 中重名的 `mcp-evolution-computer-use` 手工项（备份 `.bak-2026-12-17-mcp-conflict`）。门禁 typecheck 0 / build 0 / `npm test` **727 tests · 725 pass · 0 fail · 2 skipped** / `git diff --check` 0；`.ps1` AST 0 错、纯 ASCII；验收记录见 `docs/design/acceptance/session-container-fixes-2026-12-17.md` 与上一轮验收文档。


## Completed tasks / 已完成任务
<!-- card id=tasks kind=tasks rev=1 updated=2026-12-07T09:11:26.225Z -->

- **T1** [dropped] 为 cyble 分支制定详细技术实现方案，并由子代理实现多 Agent 通过真实鼠标操作完成任务，允许真并行或伪并行。 — 用户认定 cyble（多 Agent 虚拟指针）已停止更新、属测试功能：A16 与 G9 余项作废。其间 UIA 目标已完成并验收：A20–A24 全部通过，代码已推 fork/feat/ui-automation（fdb8d55）。 (12/07)
