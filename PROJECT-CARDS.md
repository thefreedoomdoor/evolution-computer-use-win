<!-- deep-ptc:project-cards v1 next=R22,F12,Q1,T28 -->
# Project cards

> Maintained by Deep PTC in DeepSeek Harness: edit in a Deep PTC conversation, view 特点卡片 / Project cards.
> User-approved settings guide this project. Features and requirements are records that can be checked and corrected.

## Implemented features / 已实现功能
<!-- card id=features kind=features rev=9 updated=2026-12-19T10:31:36.212Z -->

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
- **F11** F11 2026-12-19 实时模式切换 + 子会话禁自启 + 主桌面悬浮提示（G2–G5）：设置页切换经回环控制桥 POST /desktop-mode 即时生效（删 800ms 文件轮询）；子会话登录前临时禁用当前用户开机自启（HKCU StartupApproved 可逆，崩溃可恢复）；子会话期间主桌面顶部「DSH 正在子会话中操作 {app}」横幅；windows-takeover 悬浮窗 TopMost 500ms 重断言 + overlay 30s 无活动自动隐藏。门禁 typecheck 0 / build 0 / npm test 822 tests 820 pass 0 fail 2 skipped / git diff --check 0。


## Completed tasks / 已完成任务
<!-- card id=tasks kind=tasks rev=27 updated=2026-12-22T13:00:01.538Z -->

- **T1** [dropped] 为 cyble 分支制定详细技术实现方案，并由子代理实现多 Agent 通过真实鼠标操作完成任务，允许真并行或伪并行。 — 用户认定 cyble（多 Agent 虚拟指针）已停止更新、属测试功能：A16 与 G9 余项作废。其间 UIA 目标已完成并验收：A20–A24 全部通过，代码已推 fork/feat/ui-automation（fdb8d55）。 (12/07)
- **T2** [done] 在本对话引导为 evolution-computer-use 建立项目特点卡片：核实现有卡片与仓库约定，一次问清技术栈、 — 已建立 4 张已批准设置卡（技术栈、代码规范、系统与数据约束、协作与提交推送），共 21 条规则（R1–R21）。 (12/18)
- **T3** [done] 先对当前 evolution-computer-use 版本完成程序自动化调用测试，再输出一份可直接粘贴到 DSH 会话 (12/18)
- **T4** [done] 修复 DSH 会话内首次调用 desktop_mode 返回 unknown tool 的懒加载工具表刷新竞态。 (12/18)
- **T5** [done] 修复设置页「子会话环境与预览」里“预览帧率”下拉展开后选项文字不可见（白底白字）的 UI 缺陷，并统一修复同页共享样式的 (12/18)
- **T6** [done] 查明并修复子会话预览消失、无法正常预览子会话的问题，并让明确指向子会话的 computer-use 请求实际在子会话中执 (12/18)
- **T7** [done] 设置页点击「打开预览」时，如果没有运行中的子会话，弹出消息框询问“当前没有运行中的子会话，是否要打开新预览会话？”，提供 (12/19)
- **T8** [done] 2026-12-19 实时模式切换、子会话禁自启、主桌面悬浮提示（G2–G5）实施与验收：即时模式控制桥、sessionAutostart、sessionBanner、overlay TopMost。（12/19）
- **T9** [done] 修复设置页“电脑操作模式”保存不生效：重新进入设置界面时总是回到默认后台模式。 — G2–G5 已实现并本地提交 0157e04；门禁 822/820/0/2。 (12/19)
- **T10** [done] 在真实机器上对 G2–G5 实施做真机验证：即时模式切换、子会话开机自启隔离、子会话主桌面悬浮提示、全模式悬浮窗置顶。 (12/19)
- **T11** [done] 修复子会话横幅/全屏框的触发条件：刚把操作模式切换为子会话、还没执行任何子会话操作时，不应出现全屏框和「DSH 正在子会 (12/19)
- **T12** [done] 查明并修复子会话启动后仍运行用户启动项的问题：子会话登录后不应自动启动/登录 QQ、微信、Steam 等用户启动项程序。 — 子会话启动项隔离修复完成：子会话全程保持禁用、停止/退出后恢复，真机新子会话未启动 QQ/微信/Steam 等启动项。 (12/19)
- **T13** [done] 查明并修复：明明正在子会话中操作，设置页仍提示“当前没有运行中的子会话”，无法直接打开子会话预览。 (12/19)
- **T14** [done] 查明并纠正上一轮“子会话启动项隔离”对真机开机自启的误伤：只让子会话不自动启动用户启动项，不动真机自己的开机自启设置；恢 — v24 完成：已纠 v20 误伤（共享 HKCU StartupApproved），当前与基线一致无残留；新隔离只读扫描+子会话进程看护，测试通过。 (12/20)
- **T15** [done] 按用户授权执行 npm run build，把 v24 的子会话启动项隔离修复编译进 lib 产物。 (12/20)
- **T16** [done] 把子会话预览封装在一个窗口里，用户可以调整窗口大小、移动窗口、关闭窗口。 (12/20)
- **T17** [done] 按用户授权执行 npm run build，把已完成的子会话预览独立窗口修复编译进 lib 产物。 (12/20)
- **T18** [done] 查明并修复子会话预览窗口虽已显示但无法移动、无法关闭、无法缩放的问题，让拖动、缩放、关闭都可用。 (12/20)
- **T19** [done] 查明并修复：v30 自绘 chrome 之后，子会话预览窗口仍无法移动、缩放、关闭。 (12/20)
- **T20** [done] 修复子会话预览窗口 v31 的拖动状态不结束问题：鼠标左键松开后窗口应立即停止跟随鼠标。 (12/20)
- **T21** [done] 把当前工作区的改动提交并推送到远端 fork。 (12/20)
- **T22** [done] 按该分支审查文档的结论与优先级，修复它列出的 20 个问题（先 #1、#2、#4、#5、#6、#3，再 #7–#9 与 (12/20)
- **T23** [done] 按用户要求执行 npm run build，把审查 20 项修复编译进 lib 产物。 (12/20)
- **T24** [done] 按 branch-review-2-session-container-2026-12-20.md 的严重/中/低优先级 (12/21)
- **T25** [done] 按用户授权执行 npm run build，把第二轮审查 15 项修复编译进 lib 产物。 (12/21)
- **T26** [done] 查明并修复：子会话启动时用户启动项（如 QQ、微信、Steam 等）仍正常启动，启动项看护没有生效。 (12/22)
- **T27** [done] 每次改完 src 后自动执行 npm run build 把修复编译进 lib，不再先征询用户确认；当前先把 v40 的 (12/22)


## 技术栈与实现边界
<!-- card id=c1 kind=setting category=stack rev=1 updated=2026-12-18T05:20:43.716Z -->

- **R1** 使用 Node.js ≥22.16 的 ESM 与 TypeScript strict（NodeNext 模块解析）；测试框架只用 node:test + node:assert/strict。
- **R2** 新增功能优先用 Node/TS 实现；只有必须调用系统能力时才使用 PowerShell/C# helper，并说明 Node/TS 为什么做不到。
- **R3** 逐步减少 PowerShell/C# helper 中的可迁移逻辑；迁移前保持现有工具行为与安全不变量，不破坏已有调用方。
- **R4** DSH 设置页保持纯 JS、无独立构建链；预编译 DLL 继续通过 sourceHash + SHA-256 双校验加载，改动原生脚本后同步重建 DLL 与校验值。


## 代码规范与验证
<!-- card id=c2 kind=setting category=conventions rev=1 updated=2026-12-18T05:21:27.177Z -->

- **R5** 改逻辑只改 src/ 与对应的脚本源文件，不手改 lib/ 构建产物；构建会删除并重新生成 lib/。
- **R6** 新增或修改行为必须补齐三件套测试：正向、边界、拒绝路径；测试只用 node:test + node:assert/strict。
- **R7** 错误文案等对外契约用精确 assert.equal 断言，不放宽为 includes；改动既有文案时同步更新所有引用它的断言。
- **R8** PowerShell 生产脚本保持纯 ASCII；改动 PowerShell/C# helper 时运行对应的抽取式夹具与护栏测试，不放宽生产断言。
- **R9** 提交信息使用 Conventional Commits；桌面、系统或真机行为改动在 docs/design/acceptance/ 留下可核验证据，未跑过的检查不写成已通过。


## 系统与数据约束
<!-- card id=c3 kind=setting category=constraints rev=1 updated=2026-12-18T05:22:16.213Z -->

- **R10** 不伪造成功：拿不到窗口、控件、坐标或截图时明确报错，绝不返回伪造坐标、“已输入”或成功结果。
- **R11** 后台模式不抢焦点：不调用 SetForegroundWindow、SetFocus、AttachThreadInput、SendInput 强制输入生效；需要真实前台输入时必须先征得同意并走前台模式。
- **R12** 测试不得触碰真实用户环境：使用临时目录与临时 EVOCU_* 环境变量隔离，不投真实桌面输入、不清真实 ~/.evolution-computer-use、不触发真实 UAC、服务安装或系统重启。
- **R13** 任何修改注册表、服务、计划任务、真实系统配置，或需要 UAC 提权、真实桌面输入的操作，必须先得到用户明确同意并留存证据。
- **R14** 只向 fork（thefreedoomdoor/evolution-computer-use-win）推送；不推 origin、不 force push、不 npm publish，不把凭据写入仓库。
- **R15** 构建会删除 lib/；若当前 DSH 正在加载 lib/ 模块，先征得同意再构建，并且不回退或覆盖用户未提交的无关改动。


## 协作、提交与推送
<!-- card id=c4 kind=setting category=workflow rev=1 updated=2026-12-18T05:22:57.867Z -->

- **R16** 小改由主代理自主完成；独立、可并行的模块可派子代理协作，写入范围互斥，主代理负责接口约定、合并、最终 diff 复核与验收。
- **R17** 大改动开始前先给出简短计划：目标、涉及文件或模块、验证方式和明确不做的事；范围升级时先更新计划。
- **R18** 禁止并行 build 或 build 与测试同时运行；最终由主代理串行执行 npm run typecheck → npm run build → npm test → git diff --check，并报告实际退出码与计数。
- **R19** 门禁通过后可本地 commit；push 前必须再次征得用户明确同意，且只推 fork（thefreedoomdoor/evolution-computer-use-win）。
- **R20** 提交前确认 git status 只包含本次要提交的文件、git diff --check 无输出；不提交临时产物、构建缓存或凭据。
- **R21** 遇到用户要求暂停、范围冲突或未预期风险时，先说明影响并等待用户确认后再继续执行。
