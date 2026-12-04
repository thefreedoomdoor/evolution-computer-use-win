<!-- deep-ptc:project-cards v1 next=R17,F24,Q10,T8 -->
# Project cards

> Maintained by Deep PTC in DeepSeek Harness: edit in a Deep PTC conversation, view 特点卡片 / Project cards.
> User-approved settings guide this project. Features and requirements are records that can be checked and corrected.

## 技术栈
<!-- card id=c1 kind=setting category=stack rev=1 updated=2026-11-25T11:55:01.898Z -->

- **R1** 运行时为 Node ≥ 22.16，包使用 ESM（package.json 的 type 为 module）。
- **R2** 源码用 TypeScript 编写，由 src 构建到 lib；类型检查命令为 npm run typecheck（tsc --noEmit）。
- **R3** 插件前端保持纯 JavaScript，不新增打包器、框架或第二套构建链。
- **R4** 构建命令为 npm run build，测试命令为 npm test（node --test）。


## 代码与提交约定
<!-- card id=c2 kind=setting category=conventions rev=1 updated=2026-11-25T11:55:39.048Z -->

- **R5** 改动遵循现有目录与模块边界，不夹带无关重构、重命名或新框架。
- **R6** 每次改动先跑 npm run typecheck 与全部 npm test，全部通过后再提交。
- **R7** 提交信息沿用 Conventional Commits 风格，如 fix(plugin): …、fix(desktop): …、docs: …。
- **R8** 新增或修复行为必须带覆盖该行为的测试；未运行或未通过的检查不得在回复里标为通过。


## 桌面并发与验收安全约束
<!-- card id=c3 kind=setting category=constraints rev=2 updated=2026-11-25T12:25:35.628Z -->

- **R9** 多 Agent 桌面操作以窗口级仲裁为硬约束：同一窗口按到达顺序串行，不同窗口只有证实彼此隔离后才允许并行。
- **R10** 同时运行的 Agent 各用独立 --profile，不同浏览器或进程不得共用同一份浏览器配置。
- **R11** 未确认前一笔冲突操作已收尾前，不得向同一冲突范围放行新的输入；窗口级仲裁不得退化为全局无锁交错输入。
- **R12** 隔离 Desktop 验收不得改动主 DSH profile、正式安装路径或生产路由；结束后停止临时实例并清理端口。临时实例应该在用户确认任务完成后删除


## 验收与交付工作流
<!-- card id=c4 kind=setting category=workflow rev=1 updated=2026-11-25T11:56:33.763Z -->

- **R13** P1 可信身份验收必须在真实隔离 Desktop 中跑完整多 Agent 并发场景：至少两个直接子 Agent 加一个嵌套孙 Agent，根不额外标记。
- **R14** P1 之外的功能允许先以离线或单元测试验证，不强制每个小改动都启动真实桌面。
- **R15** 真机验收前记录启动命令、隔离环境与端口；结束后保存报告、截图和日志，并清理临时实例与端口。
- **R16** 交付前逐条核对已确认的验收项；未完成或无法验证的项目必须明确列出，不能用推断代替实测。


## Completed tasks / 已完成任务
<!-- card id=tasks kind=tasks rev=9 updated=2026-11-26T09:18:34.535Z -->

- **T1** [done] 多指针功能直接安装到真实 DSH 上，不走隔离实例，并让用户在一个小时内看到多指针成果。 — 多指针插件已加载到真实 DSH，实时显示 3 个子 Agent 指针；typecheck 与 244 项测试通过。 (11/25)
- **T2** [done] 开始测试多子智能体，验证它们是否能同时操作桌面。 — G2/A2 完成：不同窗口可并行（4 段重叠共 1152ms），同一窗口发生逐字符交错；报告与证据已归档。 (11/25)
- **T3** [done] 继续测试多子 Agent 的鼠标点击并发：打开多个网页，并让多个 Agent 同时点击。 — G3/A3 完成：两个真实子 Agent 在独立浏览器 profile 中同时打开两个网页并各点击 8 次；16 个可信点击事件，成对到达差 0–5ms，证明真正并行无串扰，证据已归档。 (11/25)

- **T5** [done] 完成 cyble 分支局部几何/补间代码与详细实施清单：底边+25%、渲染目标60fps；历史脚本测试运动提交59.992fps，回归310项中308通过、2跳过。仅局部代码与文档已交付，严格检测告警保留；真实多子 Agent 操控功能验收未通过，S1–S6未实施。 (11/26，验收口径已更正)
- **T7** [done] 核实这段动画的轨迹是代码生成，还是真实子智能体通过操作工具产生，并明确告知用户。 — 来源核实与验收记录纠正完成：十指针轨迹由脚本生成，真实多子 Agent 操控验收未通过；两份报告、实施清单及项目记录已更正，Q3/Q4仍待完成。 (11/26)


## Implemented features / 已实现功能
<!-- card id=features kind=features rev=29 updated=2026-12-01T15:00:10.132Z -->

- **F1** 多指针使用白色泛光轮廓、半透明淡色简约三角形，底边加长25%，尖端和高度不变，保留跨屏与混合DPI绘制。入口 [windows-takeover.cs](<scripts/windows-takeover.cs>) 的 MinimalTrianglePath/DrawArrow；2026-11-28最终stage-150全量806项中804通过、0失败、2跳过，离线 POINTER_RENDER_OK 15 通过。历史十指针实录由脚本计算轨迹、真实子Agent仅等待，不证明真实操控，真机验收仍未通过。
- **F2** [writer](<src/desktop/pointerState.ts>)、[入口](<probes/desktop-multi-pointer/index.mjs>)和[renderer](<scripts/windows-takeover.cs>)正式默认1200ms派出/移动/归并：固定当前段截止、仅保一个latest目标，末段后新采cursor归并；自然缺行保ghost，显式off/stop即时清空。保留单调时钟、忙帧合并、持久DIB及真实Path；修release-first透明、末帧遗漏和跨快照生命期防复活。2026-11-29 typecheck/build exit0，专项197/197，全量847项845通过/0失败/2实屏跳过，原生动画40/生命周期21/绘制15通过；真实1200ms与严格60fps仍未验收。
- **F3** 仲裁不确定错误在原句后附 source/phase/reason，区分 broker lost、socket close、旧poison拒绝，缓存已知持租来源而不被waiter覆盖；不改变FIFO、unknown阻断或持久marker安全语义。入口 [arbiter.ts](<src/desktop/arbiter.ts>)。2026-11-28最终stage-150类型/构建exit 0；真实wire broker专项连续10轮各22/22，全量806项中804通过、0失败、2项真机跳过。当前DSH宿主实际错误来源与多Agent真机尚未验收。
- **F7** 多鼠标展示拒绝depth=0但agentId非rootId的矛盾事件，且在root、请求绑定、生命期水位等状态写入前拒绝；新动作无可信物理点时最新审计坐标为null，不继承上一笔，0及负坐标仍保留。入口 [身份守卫](<plugin/lib/multi-mouse-runtime.mjs#L405-L413>)、[坐标赋值](<plugin/lib/multi-mouse-runtime.mjs#L500-L503>)。2026-11-28stage-150相关专项98/98、全量804通过/0失败/2跳过；未知网页物理点只记审计，不等于网页可视闭环。
- **F8** native 网关在 agent/created 早于 subagent residency 时先注册稳定 agent-scoped schema，root 暂不可解保持空身份、不发布 actor、不执行；首次正式 exec.agent/live registry/同步 rootOf 与取消/停下校验通过后绑定 root/caller 一次，后续改根仍拒绝。入口 [native-tools.ts](<src/native-tools.ts#L784-L847>)、[created 接管](<src/native-tools.ts#L1131-L1257>)；回归 [nativeTools.test.ts](<tests/nativeTools.test.ts#L1648-L1876>)。2026-11-28最终 typecheck/build exit 0，native 60/60，全量814项812通过/0失败/2live跳过；当前DSH真实2子1孙及A7–A16/Q3–Q5尚未验收。
- **F9** Sign 横幅独立编译时不再直接引用 Desk；[win32 助手](<src/desktop/win32.ps1#L35-L41>)通过纯 CLR Action 同步调用 MarkAborting，Halt 在视觉工作前置位 volatile 停止标志。新增[离线回归](<tests/desktopSign.test.ts#L135-L150>)验证生产编译块、CLR线程与Halt/ResetAct。2026-11-28 typecheck/build exit0，专项6/6；[全量](<artifacts/cyble-validation-20261128/sign-160-161-1795872688623-full.tap#L844-L851>)815项813通过/0失败/2live跳过；当前宿主真机输入仍未验收。
- **F10** 多指针[入口](<probes/desktop-multi-pointer/index.mjs#L179-L295>)用runtime/module保存writer所有权、不读写ctx.pointerWriter，告警ctx.logger.warn；保留startup错误回传/回滚、幂等卸载与晚结果不复活。[隔离回归](<tests/desktopMultiPointer.test.mjs#L778-L1253>)执行生产正文、受限ctx及两条单写者守卫。2026-11-29类型/构建exit0、专项162/162、全量831项829通过/0失败/2实屏跳过；离线绘制15/动画31/生命周期20。当前宿主已见状态文件/helper，真实孙Agent一次复选框点击有界面响应和depth2审计投影；完整多Agent/实屏指针可见仍未验收。
- **F13** 主思考[activity](<plugin/lib/activity.mjs>)按可信根与任务epoch统计desktop/page在途，只保根文本；首次子操作可建空根框，不借child身份或思考。跨turn保在途、旧finally仅收原owner；最后电脑操作结束后30秒收起，普通文本/工具不续命，off/换epoch即时隐藏。2026-11-30 增加 native 裸工具名兼容：desktop、desktop_mode、page_*、computer_use、procedure_*、inbox_read 整串锚定，保留 MCP 前缀路径，不放宽任意名称。[黑盒回归](<tests/activityMultiThought.test.mjs>)23/23；typecheck/build exit0、全量851项849通过/0失败/2实屏跳过；提交858b48ebfde0f88b7fb07f9c111ea564f484dff9已推fork cyble。A18主框实屏尚未验收。
- **F14** native 传输主思考浮窗启动链：src/plugin.ts 的 native 分支按设置插件 defaultDataDir 规则（EVOCU_DATA_DIR 或 ~/.evolution-computer-use）读取 activity.json 并调用 startThoughtOverlay，默认启用、overlayEnabled:false 禁用，overlay.stop() 与 gateway.dispose() 同 ctx.effect 清理。回归 tests/nativeTools.test.ts 61/61，全量 848 项 846 通过/0 失败/2 实屏跳过，typecheck/build exit 0；提交 8b8c3005178360632cac5da269acdebf29c1c0b5 已推 fork cyble。A18 实屏主框尚未验收。
- **F15** 主思考框 activity 在 ctx.subagents.rootOf(agent) 缺失或抛错时，只沿 agent.session.header.origin==='subagent' 的 parentSession 链最多 8 层用 ctx.agents.get 解析根会话，父无 id 不伪造 root，普通根保留 session 回退；直接子 Agent 事件因此唤醒 root 主框。入口 plugin/lib/activity.mjs，回归 tests/activityMultiThought.test.mjs 25/25（新增 rootOf 缺失/抛 UNAUTHORIZED 两例）。2026-11-30 typecheck/build exit 0，全量 853 项 851 通过/0 失败/2 实屏跳过；提交 5db083e5b431b9eb76ee2d23c7474131c0b32ceb 已推 fork cyble。A18 实屏仍未验收。
- **F16** 主思考 activity 订阅多鼠标 runtime 的 action：只接受 selected+enabled root、depth>0、agentId!==rootId、带 requestId 的子动作；同一 requestId 只在首个非终止 phase ensureRootHolder 后 beginRootOp，终止 phase 配对 endRootOp，只唤醒 root holder，不写 child 文本，不改 FIFO/unknown/marker/身份安全；卸载同时退订 mode/action 并清 childOps。入口 [activity.mjs](<plugin/lib/activity.mjs#L221-L226>)、[action 处理](<plugin/lib/activity.mjs#L480-L504>)、[订阅](<plugin/lib/activity.mjs#L849-L853>)。2026-11-30 专项 28/28，typecheck/build exit 0，全量 856 项 854 通过、0 失败/取消、2 个既有实屏 live 跳过。runtime action 不带 desktop/page 类型，本路径统一按 desktop holder 唤醒，Q5 网页闭环仍需单独验收；A18 实屏未过。
- **F17** F17 2026-11-30 A18/A19 实屏补记：A18 在子 Agent open+6次move 的 08:32:38.4–08:33:18.3Z 窗口采样中看到主思考框 2180,70,360x240、审计框 1754,70,420x340 与横幅 1870,70,300,115，结束后 activity 为 false 且窗口枚举 0；A19 唯一 move(500,300) 的 pointer-state 记录 motionMs=1200，用户目视确认约1秒平滑移动并结束收回。A17/A18/A19 三项整改验收成立；A7–A16、Q3–Q5 与完整 G9 仍未验收。
- **F18** F18 2026-12-01 Q7/Q8/Q9 三项界面整改：多鼠标模式开启时 [渲染器](<scripts/windows-takeover.cs#L787-L800>) 用 AuditOverlayWanted 抑制主对话审计（companionOverlayEnabled 为真时关闭 AuditFrame，关闭后恢复 auditOverlayEnabled 行为）；指针派出/移动/归并默认改为 1091ms（1200/1.1），[外观 schema](<plugin/lib/settings.js>) 与 [服务端](<src/appearance.ts>) 双端新增 pointer.speed（默认1.1、0.5–2.0），[入口](<probes/desktop-multi-pointer/index.mjs>) 每个 action 按 speed 计算 motionMs，显式 config.motionMs 仍优先，[设置页](<plugin/lib/client.js>) 多鼠标页新增指针速度滑块（约 Xms 提示）；归并全程保持不透明，到达真实光标那一帧立即隐藏，不再透明度渐隐，并在到达分支先补完 heading 再消失，避免落点角度冻结在中点。typecheck/build exit 0，五个专项 78/78（POINTER_ANIMATION_OK 41、POINTER_LIFECYCLE_OK 21），全量 868 项 866 通过/0 失败/2 实屏 live 跳过；提交 defa4896d674cf812590a4f59245c0aa0d3327a9 已推 fork cyble。本条把 F2 的默认 1200ms 更新为 1091ms；Q7/Q8/Q9 实屏目视与 A7/A8/A11–A13/A16 仍未验收。
- **F19** F19 陈旧标记与孤儿 broker 自动接管：仲裁 broker 在 marker 属主 pid 已死（ESRCH）且标记年龄≥10s 时，二次比对 id/at/pid 后把旧标记改名 *.stale-<at>-<8位hex> 并重新授予；未满宽限只等待不报错，损坏/异管道/活 pid 仍 fail-closed；宿主退出且无正常持有者时 broker 自退释放管道，orphan 不删 marker 也不放行新输入。入口 src/desktop/arbiter.ts。回归 tests/desktopArbiterBroker.test.ts 56/56，全量 875 项 873 通过/0 失败/2 实屏 live 跳过，typecheck/build exit 0。真实宿主接管复测与 Q7–Q9/A8 实屏未做。
- **F20** F20 2026-12-01 Q7/Q8/Q9 真实采样补记：window-sampler-v6 共3122 ticks，activity 447 ticks（16:05:55.753–16:06:50.318），主思考框 360x240@2180,70 与子 Agent 审计 300x115@1870,70 各 451 ticks，主审计 420x340 为 0，companion rows 最大 1；pointer-history-v6 记录真实 move 后 motionMs=1091、opacity=1、cursorAnchor=spawn，归并 seq3 为 cursorAnchor=release、opacity=1、motionMs=1091，16:08:04 清空；渲染器在到达帧隐藏，writer 行约3.9秒后 sweep 属墓碑保留。验收报告 [lead-report.md](<artifacts/cyble-validation-20261201/q789/lead-report.md>)。这证明 Q7/Q8/Q9 在真实子 Agent 操作下成立；A7/A8/A11–A13/A16/Q3–Q5 仍未整体验收。
- **F21** **F21** 后台窗口 type 目标选择修复：`src/desktop/win32.ps1` 在目标线程无焦点（hwndFocus=0）时，改用 TypingTarget 选取可接收字符的控件——顶层自身是 Edit/RichEdit 类则用它，否则枚举可见子控件取第一个 Edit/RichEdit*，都没有则抛“窗口在后台没有可接收字符的控件，这一步没有输入。”，不再假报已输入；不激活窗口、不抢前台，Key/Focused/click/drag/move 与 FIFO/unknown/marker 语义不变。回归 `tests/desktopBackgroundType.test.ts` + `tests/fixtures/desktop-background-type.ps1`（抽取生产原文编译进桩 Desk，只记录 PostMessage）。2026-12-01 typecheck/build exit 0，专项 1/1，全量 876 项 874 通过/0 失败/2 实屏跳过；提交 526493817e040b7684a9d2b6325a4fc073051de4 已推 fork cyble。真实 A8 同窗并发重测仍未进行。
- **F22** **F22** A8 同窗并发整笔原子串行（2026-12-01 真实验收）：两个真实直接子 Agent 对同一记事本窗口各做 40 笔 desktop type（每笔 300 字符）。采样器 819 ticks（18:02:14–18:13:30）记录 18:04:51–18:05:40 期间 A 增 2400、B 增 1200 同时推进，证明真重叠；最终正文 27,030 字符（30 标记 + 90×300），UIA 分段校验 ALL_MULTIPLE_OF_300=True、ALTERNATING=True（无相邻同字符段）、A=13500/B=13500 与各自笔数精确吻合。单笔耗时两档（0.7–4s 快路径 / 12–40s 抢同窗慢路径）符合窗口级 FIFO 排队。对照 11-25 旧结果（逐字符交错 `[sshhaarreedd--ba]] BABABAB...`），修复后整笔原子性成立。前置依赖 F21 后台 type 修复（5264938）。证据 [lead-report.md](<artifacts/cyble-validation-20261201/a8b/lead-report.md>)。限制：这是文本落字顺序与时间重叠证据，非像素级；拖动等其它操作类型的同窗原子性未验证。
- **F23** A16 网页指针闭环的尺寸一致证明：`readViewportWitness` 原为占位实现（量到视口却无条件拒绝「还不能证明与原生内容区是同一表面」），导致网页点击有审计无坐标、不派指针。现由 [cdp.ts](<src/browser/cdp.ts>) 把 `devicePixelRatio` 纳入隔离世界读数（原生 getter + hasOwn 否定 + finite 校验 + 拒绝 ≤0 或 >8），并让 `readViewportWitness` 透出视口；[geometry.ts](<src/browser/geometry.ts>) 的 `measure` 在 viewportCss 之后、measureScale 之前按 |render widget 物理尺寸 − CSS 视口 × dpr| ≤ RECT_SLACK + dpr 双轴判定，不符即返回 null 而不猜位置，evidence 记录尺寸/dpr/容差。viewportCss、measureScale、toPhysical、pickCandidate 与全部既有拒绝分支未改。回归新增 dpr 非法六态、超容差拒绝、dpr 与像素不符拒绝、边界恰好相等仍成功、RECT_SLACK 守卫，以及尺寸不符退回无位置、witness 拒绝理由与 tab viewport 逐字一致；三条旧用例按语义变化改写为 `['window','physical']` 且 `to` 深等 `{x:142,y:164}`。2026-12-01 typecheck/build exit 0，专项 98/98，全量 886 项 884 通过/0 失败/2 实屏跳过；提交 856d01ed4490e13dc79d37133d6f7cbffc81b5c7 已推 fork cyble。边界：尺寸推定非身份证明，限一个可见 render widget、无 pinch、单显示器 DPI；真实网页 page_click 驱动指针与子审计的真机复测仍未做。


## User requirements / 用户要求
<!-- card id=requirements kind=requirements rev=7 updated=2026-12-01T08:15:59.406Z -->

- **Q1** [done] 虚拟鼠标光标造型应为简约三角形、轮廓边缘泛白光，保留半透明效果及每个子 Agent 独立身份，不能用彩色文字标签替代虚拟光标。
- **Q2** [done] 虚拟指针三角形的底边在原基线上加长25%，保持尖端位置、三角形高度、简约造型、白色泛光和半透明效果不变。
- **Q3** 正式覆盖层补间和新演示均以60fps为目标，须用成功提交时间线和真实实录像素核验，不得仅将旧画面重复导出为60fps。现有证据仅为脚本渲染测试，严格逐指针每帧像素检测未通过，真实子 Agent 操控下的验收未完成。
- **Q4** 十指针演示用于验证多子 Agent 真实操控的有效性：十个真实子 Agent 须通过操作工具驱动各自虚拟指针移动并排成一列，保留操作调用、应用响应与对应指针/审计关联证据。代码生成轨迹不能通过验收；此前T4完成结论已撤回，需求仍未完成。
- **Q5** 本轮多鼠标功能同时覆盖 desktop 与网页 page_* 操作入口；网页真实操作必须驱动对应虚拟指针并显示子 Agent 最近操作审计。未知物理坐标仅记审计，不算网页可视功能验收通过。
- **Q6** 测试结束后清理确认由本轮Agent新开的测试应用窗口；不关闭用户已有同名窗口，遇未保存内容或归属不明先停止并询问。
- **Q7** [done] 电脑或网页操作仍在进行时主思考框必须可见；多鼠标模式下只显示主思考框与多鼠标/子 Agent 审计，不再显示主对话审计；结束后仍按既有无电脑操作超时规则收起。
- **Q8** [done] 真实工具驱动的派出、移动和正常归并补间默认 1091ms（1200ms 基础上快 10%），并提供用户可调速度设置；正常结束不得提前截断，保留显式关闭/紧急停止与身份、FIFO、unknown 安全语义。
- **Q9** [done] 虚拟鼠标归并回真实鼠标时全程保持可见，到达真实鼠标位置后立即消失，不再使用透明度渐隐。
