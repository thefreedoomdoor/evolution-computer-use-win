# cyble 多 Agent 真实多鼠标实现方案

状态：已冻结架构并进入分工实现（2026-11-26）
分支：cyble
仓库：当前工作区（相对路径以仓库根为准）

> 交付边界：本文是方案与验证历史账本。`artifacts/`、`reports/` 内的日志、截图、浏览器资料与原始报告属于未提交的本机证据，不随 Git 仓库或 npm 包交付；这些证据链接仅在保留原产物的本地工作区可用，不能作为他人已可复现或真机已验收的证明。

## 1. 结论

首版采用“当前任务开关 + 共享全局 FIFO 输入仲裁 + 可信原生网关 + 真实动作事件驱动指针”的混合方案。多鼠标默认关闭；只有用户要求或 Agent 明确启用当前任务时才显示分身。所有正式鼠标、拖动、滚轮、键盘和截图归属由同一笔逻辑动作 lease 保护，首版全局单槽串行，视觉上可以同时显示多个 Agent 的指针，但真实输入不会跨进程交错。

首版不以脚本轨迹、等待中的子 Agent 或合成视频作为功能证据。通过条件是：可信 Agent 身份 → 原生工具调用 → broker lease → 真实 Win32 输入 → 应用响应/截图 → 同一 requestId 的动作审计和指针事件，链路完整可回放。

## 2. 不可变需求契约

| ID | 要求 | 类型 | 验收方式 | 优先级 |
|---|---|---|---|---|
| A7 | 指针移动使用流畅补间；移动中三角尖端指向目标，到达后平滑恢复正常倾斜 | 功能/视觉 | 真实 move/drag 事件与逐帧状态、像素回归 | M |
| A8 | 多 Agent 真实输入互不干扰；同一窗口不交错、不误投 | 安全/功能 | 两进程同窗冲突、不同窗口并发、应用文本/点击响应核对 | M |
| A9 | 多鼠标模式只保留主对话思考框 | UI | 真实模式截图与布局检查 | M |
| A10 | 思考框左边按子 Agent 纵向堆叠审计框，每人只保留最近操作 | UI | 多 Agent 动作事件截图/状态文件 | M |
| A11 | 每个分身从派出时的真实鼠标位置流畅派生 | 视觉/功能 | GetCursorPos 采样与 spawn 事件关联 | M |
| A12 | 所有正式移动和拖动全程补间 | 功能 | move/drag 的真实 path、motionMs、逐帧覆盖层状态 | M |
| A13 | 子 Agent 完工后返回当前真实鼠标位置并平滑消失 | 视觉/功能 | disposed/end、真实光标采样、release path 与截图 | M |
| A14 | 操作提示只显示“DSH正在完成{任务}”，不显示 App 名 | UI/文案 | banner 文案和任务状态快照 | M |
| A15 | 有开关，默认不常驻，仅按需进入多鼠标模式 | 功能/配置 | 默认 off、手动/native 启用、epoch 隔离回归 | M |
| C12 | 主代理只做产品/架构、合并、测试；实现代码由子代理完成 | 工作流 | 分支/提交审查 | M |
| C13 | 电脑任务优先鼠标，其次键盘，最后执行环境命令 | 交互约束 | 工具调用审计 | M |
| C14 | 炫技视觉优先，但不牺牲真实操控和隔离 | 产品约束 | 视觉验收与 A8 同时通过 | M |
| C15 | 重要改动验证后 commit 并 push | 交付 | 每阶段提交、远端 ref 记录 | M |

明确不做：不把代码生成轨迹当真实操控；不把不同窗口自动视为已隔离；不默认开启多鼠标；不让 overlay 反向路由输入；不使用 args.agentId、环境变量或 activity owner 猜 Agent 身份；不使用 TTL 在未知输入状态下强行释放 lease；不新增云服务、框架或第二套构建链。

## 3. 现状与缺口

现有 src/computer.ts 每个 stdio 进程维护独立 browser/driver/desktop/turns；src/desktop/turns.ts 只保证单实例 FIFO。历史实测证明两个独立服务对同一记事本窗口会逐字符交错，因此必须新增跨进程共享 broker；不同窗口并发只有在隔离证据充分后才能开放，首版不开放。

src/desktop/driver.ts 的持久 helper 提供真实输入与结构化回传；现有结果不足以把物理屏幕坐标和实时进度送给 overlay。src/desktop/win32.ps1 的 ClientToScreen、GetCursorPos 和拖动中真实进度可复用；不得在动作完成后重放整条旧路径充当实时操作。

scripts/windows-takeover.cs 已有 F1 简约三角、跨屏 DPI 解析、F2 200ms/60Hz animator。缺口是 heading、opacity、path、spawn/release 生命周期；这些扩展必须保持默认参数路径的逐像素兼容。

现有 plugin/lib/activity.mjs 能从 tools/execute 获取可信 exec.agent 并显示主活动，但缺少真实 ActionEvent 消费和每 Agent 最近操作的 Companion 状态。插件设置页、桌面模式状态和 native gateway 尚未共享同一任务开关。

## 4. 候选路径与收敛

### 路径 A：采购/外接桌面自动化产品

复用第三方多指针/输入产品，再把 DSH 事件映射进去。A8、可信 Agent 身份和 DSH lease 归属无法被第三方完整证明，覆盖率低于 100%，直接淘汰。

### 路径 B：复用现有 DSH 插件、Win32 helper 和 C# overlay，增加可信 native gateway 与共享 broker（推荐）

优点：复用当前 F1/F2 绘制和 DSH lifecycle；输入、身份、审计、指针事件可使用同一 requestId；改动集中在现有模块边界。缺点：需要跨进程共享 broker、取消 token 和宿主 ToolDefinition 接线；实施复杂度中等。

### 路径 C：把全部 Agent 收敛到单一桌面服务

输入串行容易证明，但需要重写现有 stdio 进程边界、浏览器/桌面会话和故障恢复，既有插件兼容风险最大。可作为路径 B 失败后的反转方案。

收敛：路径 A 因身份和隔离覆盖不足淘汰；路径 C 保留为反转条件；选择路径 B，因为它覆盖 A7-A15、保留现有真实输入能力，并能在首版用全局 FIFO 证明 A8。未虚构成本、工期或加权分数；用户尚未提供 deadline、人力或预算，且当前执行器不可用于运行评分脚本。

## 5. 总体架构

```mermaid
flowchart TD
  H[DSH Agent / exec.agent] --> G[Native Gateway / 活对象身份校验]
  G --> C[ComputerUse / caller 能力校验]
  C --> T[Turns / 整笔动作上下文]
  T --> B[跨进程全局 FIFO / lease]
  B --> D[Desktop 与 Screen Driver]
  D --> W[Win32 helper / 物理坐标与取消收尾]
  W --> APP[真实应用]
  W --> E[实时 ActionEvent / requestId 与任务 epoch]
  E --> R[MultiMouse Runtime / 按 root 的任务开关]
  R --> PW[Pointer Writer / spawn 与 release]
  PW --> CS[C# Overlay / 原生光标采样与方向补间]
  RC[当前真实鼠标 / GetCursorPos] --> CS
  R --> AW[主 Activity 与 Companion 状态]
  AW --> CF[左侧子 Agent 审计框]
```

可信身份只在 Native ToolDefinition.execute 的 execution.agent 获取；gateway 验证 registry object identity，并计算 root/lifetime/depth。MCP stdio 兼容路径仍可工作，但标记 legacy，不能宣称可信多 Agent 身份验收。

## 6. 关键实体与不变量

TrustedCallerContext：identity、agentId、rootAgentId、depth、lifetime、sessionId（仅参考）。Agent 对象用 WeakMap 保存 lifetime；恢复后复用 id 也视为新生命周期。

ActionContext：requestId、leaseId、hwnd、area、seq。由 turns 在 acquire 后通过 AsyncLocalStorage 注入，模型参数无法填写或覆盖。内部 driver 调用只能复用上下文，后台 hwnd 越界立即拒绝。

ActionEvent：kind=desktop-action、requestId、seq、leaseId、actor、clientVersion、snapshotVersion、hwnd/area、phase、action、space=physical、from/to/path、sampleMs、motionMs、durationMs、sampleSource、ok/reason、at。所有层透传 requestId，不得重新生成。

ModeSnapshot：rootId、enabled、task、epoch。单一事实源由 multi-mouse-runtime.mjs 提供；enabled 或任务发生变化时递增该 root 的 epoch。每个 requestId 在开始时绑定 epoch，后续阶段沿用，旧任务迟到事件不得进入新任务。模式使用独立 multi-mouse-mode.json，不改普通 desktop-mode.json。默认 enabled=false；重启不自动恢复旧开启态，须由当前活任务明确启用。task 永不自动拼接 App 名。

Pointer state：id、epoch、label、color、x/y（有真实操作目标时才提供的物理屏像素尖端）、cursorAnchor（spawn/release）、seq、sampleMs、motionMs、headingDeg、headingRestore、opacity、ordinal、path。状态文件由 probe 持有的唯一 writer 原子 rename 写；runtime 不创建第二个 writer，gateway 不写 pointer state。writer 不驱动真实鼠标。

派出/归并采样由现有原生 C# renderer 的 GetCursorPos 完成，不新增采样进程、不使用异步驱动的旧缓存冒充当前位置。首次读取 id+epoch 时，spawn 语义和动作目标必须在同一状态中成立：有目标则从刚采样的真实鼠标补间到目标，无目标则在真实鼠标处待命；不能依靠连续两次 flush 恰好被逐帧读到。release 新 seq 重新采样归并终点并淡出，同一指针的多屏帧复用同一次采样；重复状态不重采，采样失败隐藏并记录原因，禁止虚构 0,0 或屏幕中心。

不变量：同一 lease 内完成 approach→input→settle→截图；未知/poison 输入不释放；指针只消费事件不能路由；默认 heading 缺省保持 F1；opacity=1、heading canonical、无 path 时逐像素兼容。

## 7. 模块职责和写域

- input worker：src/desktop/arbiter.ts、driver.ts、turns.ts、desktop.ts、screen.ts、win32.ps1、computer.ts、tool.ts、tools.ts 及对应输入测试；只负责身份上下文透传、lease、真实输入和物理坐标事件。
- gateway worker：src/plugin.ts、src/native-tools.ts（新）、tests/nativeTools.test.ts；只负责宿主原生注册、Agent object identity/root 校验和每 Agent ComputerUse 实例。
- runtime/overlay worker：plugin/lib/multi-mouse-runtime.mjs、activity.mjs、index.js、routes.js、client.js、src/desktop/overlay.ts 及插件测试；只负责任务开关、ActionEvent 消费、Companion 状态桥和 UI。
- pointer worker：scripts/windows-takeover.cs 的 PointerVisual、PointerFrame、MultiPointerAnimator、MultiPointerFrame、MinimalTrianglePath/DrawArrow helper 及 tests/desktopPointer*.；不得改输入/gateway。
- pointer writer worker：src/desktop/pointerState.ts（新）、probes/desktop-multi-pointer/index.mjs、tests/desktopMultiPointer.test.mjs；只将可信 ActionEvent/生命周期快照写成物理 pointer state。
- companion worker：同一 C# 文件只改 CompanionFrame/CompanionOverlayHost 专区及其离屏测试；不改 PointerFrame/F1/F2。
- lead：只写本方案、任务卡、合并/冲突决策、最终测试和交付记录；不写实现/测试源码。

## 8. 输入时序

1. Native gateway 收到 execution.agent，验证 agent 对象仍在 ctx.agents registry，rootOf(caller) 稳定。
2. computer.call 生成 callId；每个逻辑桌面 action 用独立请求计数生成 requestId。同一 requestId 内每个 phase 使用严格递增的事件 seq，请求计数与事件 seq 不混用。
3. turns 向全局 broker FIFO acquire；排队 signal 取消即移除，在飞 signal/停止动作必须传到 cancel token 并等待真实收尾。
4. actionStorage.run 注入 lease；driver 复用 lease，调用 helper。
5. helper 由 ClientToScreen/CursorSink 生成物理 from/to/path，循环检查 cancel token；未知状态先 poison。
6. 结果截图、视图版本和应用响应仍在 lease 内完成。
7. driver 同步 emit ActionEvent；runtime、pointer writer、activity 同步消费，不能阻塞输入。
8. 可信 Agent live/disposed 通过 gateway 和 runtime lifecycle 总线交给唯一 writer，不能由 probe 另算 lifetime/depth。disposed 后 writer 发布 release 新 seq，原生 renderer 采样当前真实鼠标并补间归并、opacity 下降；保留状态至归并完成后再删除。

## 9. 视觉与动画

canonical 三角尖端朝左上，CANONICAL_TIP_DEG=-135°。真实 heading=atan2(dy,dx)，字形旋转 theta=heading+135°，绕 tip 旋转；heading 插值走 [-180°,180°] 最短弧。到达后在 min(120ms,motionMs) 内回到 canonical。

spawn 从原生 renderer 在出生时 GetCursorPos 采样的真实物理点开始，opacity 0→1；move/drag 使用真实进度连续 retarget 和 per-motion motionMs，不能在松开后重演拖动；release 返回原生 renderer 在归并开始时重新采样的真实光标位置，opacity 1→0。C# 60Hz 用绝对 deadline；写频率不参与刷新调度。

## 10. UI 与文案

多鼠标开启时隐藏子 Agent 思考窗，只保留主思考窗。CompanionFrame 位于主思考窗左侧，每个 Agent 一行，仅保留最近 ActionEvent，按稳定 ordinal 从上到下。root Agent 不进入子 Agent 堆叠。横幅固定显示“DSH正在完成{task}”，不显示 app。

设置页提供“本任务启用多鼠标”开关，默认关闭；原生 multi_mouse 工具调用同一 runtime.publishMode。普通 desktopMode 前后台设置保持现有行为，不把桌面模式默认值偷偷改为 off，除非单独需求确认。

## 11. 失败、取消与恢复

排队 AbortSignal 不投递；在飞取消写 token，helper 补 UP/KEYUP 后返回 cancelled；driver finally 确认 helper 已退出再 release。helper 失联、超时或 pressed 状态未知时标记 poison，冻结对应全局 broker，不自动 TTL 解锁、不重放。

runtime、pointer writer 和 Companion 消费者崩溃不能影响输入；同步 bus listener 隔离异常。状态文件采用临时文件 + 原子 rename；按 root、Agent lifetime、requestId/seq 和任务 epoch 拒绝重复或过期数据。展示层仅接受可信且已转换为物理屏坐标的动作；未知结果不得显示为成功。插件重启仅恢复任务说明、epoch 和显式选择，不恢复旧开启态，不重放输入。

## 12. ADR

| 决策 | 备选 | 选择 | 理由 | 反转条件 |
|---|---|---|---|---|
| 身份 | args/env/activity owner；宿主 execution.agent | execution.agent + object identity | 不可伪造且支持 lifetime | 宿主不再向 Native ToolDefinition 提供 agent，且官方替代能证明对象身份 |
| 并发 | 每进程锁；窗口锁；共享 broker | 首版全局 FIFO broker | 确保同窗及全局焦点/剪贴板不交错 | 有跨窗口隔离白名单、不同桌面槽和完整真机证据 |
| lease | 每条 Win32 消息；整笔逻辑动作 | 整笔含截图 | 防止输入和结果归属串扰 | 工具协议能提供等价原子事务并有应用级确认 |
| 开关 | 常驻；全局+任务两级；任务单级 | 任务单级 runtime.mode | 与 A15 一致，减少状态分裂 | 用户要求管理员级禁用或多 profile 全局策略 |
| 事件桥 | stdout；共享内存；文件；in-process bus | 可信入口同步 emit + 原子 sidecar | 复用现有 DSH/插件边界，故障可降级 | gateway 与插件必然跨独立进程且不能共享宿主事件桥 |
| 路径动画 | 代码轨迹；真实 helper 进度 | 真实 progress 连续 retarget + C# tween | 满足真实操控验收，不在动作结束后重放旧轨迹 | helper 无法提供实时物理进度时阻断 A12 |
| 出生/归并采样 | JS 同步缓存；跨 helper 异步采样；原生 renderer 现场采样 | 现有 C# renderer GetCursorPos + 单状态 cursorAnchor | 不依赖过期缓存、额外进程或两次文件写恰好逐帧可见 | renderer 无法取真实光标时阻断 A11/A13，不能降为虚构坐标 |

## 13. 里程碑与依赖

S0：方案与合同冻结（本文件、事件字段、写域）完成。
S1：input worker 完成 broker、ActionContext、物理事件、move schema；依赖无。
S2：gateway worker 完成可信 Native ToolDefinition、每 Agent ComputerUse；依赖宿主接口核对，可与 S1 并行。
S3：runtime/overlay worker 完成任务开关、ActionEvent 消费、Companion sidecar；依赖 ActionEvent 字段，可与 S1/S2 并行。
S4：pointer worker 完成 heading/opacity/path 与回归；依赖 pointer state contract，可与 S1 并行。
S5：pointer writer 完成真实动作到 state 文件桥；依赖 S1 的 ActionEvent，可先用 fixture。
S6：companion worker 完成左侧堆叠框；依赖 S3 sidecar schema。
S7：lead 集成、typecheck、全量 test、真机最小验证；S1-S6 必须全部完成。
S8：阶段提交并推送；只在验证证据归档后执行。

可并行：S1/S2/S3/S4；S5 在 S1 合约稳定后接入；S6 在 S3 后接入；S7/S8 严格串行。

## 14. 验收矩阵

A7：真实 move/drag ActionEvent 的 heading/path 与 C# 逐帧日志；canonical 和 opacity=1 离屏像素回归。
A8：至少两个独立 Agent；同窗 300+ 字符不得交错；同窗点击不得错投；不同窗口只有在 broker 证据明确后才可报告伪并行。
A9/A10：mode on 截图仅主思考窗；Companion 每个可信子 Agent 最近动作各有独立框，根不入列、不得重复；顺序与最近 seq 正确，模式切换立即清除旧 child/lingering 展示。
A11/A13：记录 spawn/release 的 GetCursorPos、pointer state 和屏幕截图，三者 request/lifetime 可关联。
A12：drag path 至少包含 helper 真实 20 点；C# 每帧在 path 上或连续 retarget，不能以预先脚本轨迹替代。
A14：横幅文本精确匹配，app 字段不得进入展示文案。
A15：默认 off；publishMode 递增 epoch；关闭后旧指针/审计事件不可残留。
A16：至少一个能力受支持的可见普通网页中，真实 page 点击/滚动须有应用响应、可信 ActionEvent、当次原生内容区/viewport 测量、指针和最近操作审计，按同一 requestId/lifetime 对齐；正式 createComputer → createBrowser → Page 路径必须确实使用生产 provider。另测隐藏 tab、scratch、截断/多义候选、unsupported、页面属性篡改、导航旧 context 及未支持 pinch 变换均 fail-closed：只审计、无虚构 physical 点；read/wait/shot 不制造鼠标轨迹。全部返回 null 只能说明拒绝门禁生效，不能替代网页可视功能正例通过。

## 15. 测试分层

离线单测：broker FIFO/取消/poison、ActionContext 范围检查、requestId 透传、move schema、normalizeActionEvent、runtime bus/epoch、pointer heading/opacity/path、Companion 最近一条。

集成测试：两个独立 stdio worker 共用 broker；同窗输入应用响应；helper stdout 物理坐标；overlay sidecar；宿主 Native ToolDefinition object identity。

真机验收：记录启动命令、profile、端口、Agent parent/child/grandchild、应用标题和截图/日志；结束停止临时服务并清理端口。真实动作调用、应用响应、ActionEvent、pointer state、Companion 行必须使用同一 requestId/lifetime 对齐。

## 16. 成本、风险和回滚

当前无用户给定 deadline、人力或预算，不虚构人天/费用；实施按 S1-S8 的依赖拆分，以实际子代理完成时间记录。主要风险是宿主 Native ToolDefinition 签名变化、跨进程 broker 可用性、helper 取消状态不明、覆盖层和输入时序分离。每项以 fail-closed、poison、事件审计和旧路径兼容兜底。

回滚顺序：关闭任务开关 → 停止 pointer writer/Companion → 保留 legacy MCP 输入但禁用多鼠标展示 → 如 broker 失败恢复原 driver 单实例并明确 A8 未验收；不得自动恢复未知 pressed 状态。每个阶段单独 commit，必要时回退到上一阶段提交。

## 17. 交付门槛

所有实现代码由子代理提交到 cyble；lead 只检查 diff、解决冲突、运行 npm run typecheck、npm test 和必要真机测试。未运行或失败的检查不得标为通过。push 前归档测试输出、commit、remote/ref 和未完成项；A7-A16 任一项未实测则不得宣称功能完成。

## 18. 整合阻断检查与执行顺序

源码交付、独立静态审查、正式回归、真实操控验收是四种不同证据。共享任务的 completed 只表示对应源码或审查报告已经交付，不能代替 A7-A16 通过。

1. 输入停止必须可从不带调用异步上下文的按钮、计时器和停文件回调发起；只能取消所属 ComputerUse 实例，正在进行的长按或拖动必须收到取消信号并执行 UP。helper 退出未确认时保持仲裁阻断；快速关闭再开启不能绕过旧进程收尾。
2. queued/granted/type/key 等无坐标事件仍可更新审计，但不能创建可被其他指针刷新带出的无目标光标，也不能把活 Agent 的 lifetime 标为已退役。同一 request 后续首条真实坐标必须仍可携带 spawn 锚点并正常派出。
3. 逐文件检查最终 diff 与现有改动，先运行 npm run typecheck，再运行 npm run build 生成正式 lib 产物，随后运行全部 npm test。probe 的生产路径只加载 lib/desktop/pointerState.js，测试必须使用本次构建，不能用源码 fallback 或旧产物替代。原生像素、动画、生命周期及 Companion fixture 必须实际编译运行。已有 F1/F2 的造型与补间历史记录仅作为回归基线，不充当本轮通过证据。
4. 核对可安装产物中的正式导入路径；使用可信宿主身份完成至少两个直接子 Agent 加一个嵌套孙 Agent 的输入、取消及展示验证。至少一次同窗冲突必须实际排队，整笔输入与结果截图之间不得插入其他 Agent 输入。
5. 十指针验收由十个真实子 Agent 调用操作工具驱动，保存调用、应用响应、原始 ActionEvent、指针状态与审计的关联时间线。不得以主代理脚本计算轨迹或动画替代；60fps 仍按 Q3 用提交时间线和真实实录像素核验。
6. 验收归档后才提交并阶段 push；命令失败、未执行、真机未验证及未推送必须分别列明。

历史执行限制已解除：2026-11-27 用户重载全部工具状态后，lead 以原 PowerShell 执行器验证恢复，当前为 PowerShell 5.1、Node 24.21.0，分支 cyble。此前 ENOENT 期间只完成源码或静态审查；恢复后的真实命令结果另见第24节，不追认旧的未运行检查为通过。

## 19. 网页入口追加范围与接线方案（2026-11-26）

用户已选择“desktop 和网页工具都纳入”。这是一项追加验收范围，不以桌面入口通过代替网页入口通过，也不以无坐标审计代替可见虚拟指针。主代理仍只负责方案、协调和最终整合验证，实现与测试源码由子代理编写。

1. **接入层与复用**：在生产 Page 方法层接入实际网页动作，使 page_*、操作回放和 routines/scratch 共用可信事件链。复用 computer.call → withCall → 当前实例仲裁器 → onAction → runtime → 指针与审计；不得另造身份通道或从网页、工具参数取得 agent/root/lifetime。浏览器排队必须保持每笔调用自己的身份与取消上下文，不得沿用队列上一位调用者。
2. **真实动作与证据**：导航、点击、输入、按键、滚动及脚本执行须如实记录；CDP 指令实际提交及响应与动作事件关联。观察、等待及无坐标操作不能伪造移动轨迹。真实鼠标/键盘输入组成的一笔动作整段持租，初期可保守全局串行，不以尚未证明隔离的并行换取视觉效果。
3. **取消与不明结果**：不能以 Promise.race 的取消返回替代底层输入收尾。取消后不得继续发送下一步输入；已按下的键或按钮必须尝试并确认释放。无法证明超时或断连后的收尾时，应维持结果不明与阻断，不把下一位放入同一冲突范围。
4. **坐标提供方**：按独立浏览器 profile、CDP target 与可验证的原生窗口/内容区关联物理屏幕坐标；页面 CSS 坐标不是物理坐标。不得使用固定标题栏高度、猜测 DPI 或网页可改写的 screenX/screenY 补齐。生产映射方案须处理窗口移动、缩放、负屏幕坐标与混合 DPI，并区分当前可见标签页和后台 scratch。未知映射只保留无坐标审计，不生成幽灵指针；该情形仍是网页可视验收未完成，不是降级验收通过。
5. **分工与写域**：task-57 由 browser-action-author 编写 browser/page.ts、browser/browser.ts、browser/cdp.ts 的动作接线与浏览器行为测试，并最小扩展 desktop/arbiter.ts 的 RunActionOptions.space 与各阶段默认坐标空间；桌面默认 physical 不变，复用已有 poison(reason)，不新增同义 API。task-58 由 pointer-writer 先只读核实生产坐标来源；geometry.ts 与专用几何测试保留给其后续独立任务，不能与动作负责人同写。需要修改 computer.ts、共享输入 helper 或其他所有者文件时先协调具体写域，避免并发覆盖。任务卡状态 completed 只表示对应源码或静态报告交付。
6. **验证门槛**：行为测试使用生产 Page/Browser 和受控 CDP，验证排队身份、信号、事件顺序、成功/失败/不明结果、释放与无坐标行为。恢复执行器后按第18节先 typecheck、build、全量测试，再以真实子 Agent 操作实际网页，核对应用响应、指针位置、审计身份与动作时间线；至少覆盖点击、输入、滚动、取消和窗口几何变化，保留 F1/F2 造型及补间回归。未经运行不得填写通过。

网页租约裁决：page_eval 与其他页面变更操作同样持有全局输入租约；为保证互不干扰，接受最长十秒脚本导致的保守串行等待。Promise.race 超时、CDP 断连或取消返回不能证明脚本已经停止；必须确认底层执行终止与按键/按钮释放，否则以 Uncertain 保持阻断。队列等待者各自保留可信调用身份和宿主信号，行为回归必须直接覆盖生产队列与 Page 方法。生产几何提供方是 A16 的必要接线，恒 null 的默认值仅能作为失败闭合边界，不能算网页可视功能交付。

跨进程仲裁补充：task-53 首版测试使用镜像 broker 服务端，尚不构成生产 broker 的运行证据。task-59 改为直接执行生产 BROKER_SOURCE 并从真实协议与工作体顺序观察结果；禁止把复制算法的测试冒充生产实现验收。

## 20. 网页生产几何与正式适配器整合门槛（2026-11-26）

1. **依赖顺序**：task-58 只读调查已交付；task-61 由 input-architect 新增只读 content helper，task-62 由 pointer-writer 在 task-57 与 task-61 完成后实现 geometry.ts，task-63 再由 browser-action-author 将解析器接入 createComputer/createBrowser 正式路径。纯注入式几何单测、恒 null 默认值或未接入正式运行路径，均不构成 A16 可视功能交付。task-64 对 task-57 的可信上下文、取消、释放与租约收尾作独立只读复审。
2. **只读内容区合同**：content 查询按原生枚举返回顶层与 renderer 候选及物理屏幕矩形；pid 与 hwnd 同时给出必须核对归属，不能静默忽略。renderer 的 parent 明确指已验证归属的顶层 hwnd。缺失和多义结果不伪造零坐标，合法负坐标和 -1 保留；不激活窗口、不切换标签、不注入输入，不加入 INPUT_OPS。
3. **候选不等于映射证明**：Chrome_RenderWidgetHostHWND 类名、可见标志或顶层客户区本身不能证明它就是目标网页的可见 viewport。profile 必须精确解析并规范化 --user-data-dir 参数；CDP DIP 边界与 Win32 物理矩形必须有可验证的同空间关联，禁止直接比较或以简单除 DPI 猜测全局坐标。顶层客户区含浏览器 UI，不能作为弱证据坐标退化输出。目标、内容区、可见标签或坐标空间任一无法唯一证明时返回 null，仅记审计。
4. **测量与验证**：每笔真实输入重新测量，不跨动作缓存；内容区物理尺寸与 CDP Page.getLayoutMetrics 的 CSS viewport 尺寸必须对应同一 target，不能使用页面可改写的 screenX/innerWidth 补齐。恢复执行后必须验证独立 profile、main/scratch、窗口移动与 resize、页面缩放、混合 DPI 与负坐标。取得真机证据前，此链路仅标为实现或静态审查，A16 与 Q5 仍未通过。

5. **保守排他映射**：正式适配器可以采用 exact profile → 对应浏览器进程 → 完整且唯一的原生顶层窗口及可见 renderer → 对应 CDP window 与可信可见 document 的排他证明。任何一层缺失、多义、枚举截断、隐藏或不可证均返回 null；不能以大小形状相似、标题名称相同或简单 DIP 比例冒充归属证明。UIA 选中 TabItem/Document 结构未经本机核验，本轮不将其作为既成证据追加实现。
6. **尺寸定义与接缝**：根元素 clientWidth 不含滚动条，Window.innerWidth 包含滚动条（[MDN clientWidth](https://developer.mozilla.org/en-US/docs/Web/API/Element/clientWidth)、[MDN innerWidth](https://developer.mozilla.org/en-US/docs/Web/API/Window/innerWidth)）；不能先验将 root clientWidth 与 CDP cssLayoutViewport 之差当作滚动条宽。隔离世界测量须区分含滚动条 viewport 与排滚动条 client，并验证页面属性篡改、导航旧 context、unsupported fail-closed；zoom/pinch 全覆盖仍待实测。端口接缝采用实例内部或依赖工厂创建 provider，保留现有 geometry 直接注入兼容，不为此新增 Browser.port 公有 API。 witness 应先提供同 target、可信且完整的 viewport 测量，再计算 renderer/对应 CSS 尺寸；不能在 witness 前因经典滚条尺寸差提前拒绝。无滚条时 inner/root 相同的双重匹配属于等价值，不按歧义误拒；单轴滚条不要求两轴分类相同。pinch/visual viewport 变换未经证明时维持 null，不以“仅审计 scale”掩盖未支持的坐标变换。始终不激活窗口或标签页来制造可见性证据。 CDP 原始协议的 LayoutViewport/VisualViewport clientWidth/Height 均标明排除滚动条，因此匹配实测 root client 的值不是自动矛盾；完整 inner 始终是对应完整 renderer 的候选分母，same-surface 仍须生产证明。VisualViewport.offsetX/Y 是相对布局视口的偏移；pageX/Y 是相对文档的滚动位置，不得将普通滚动误作 pinch/pan（[CDP 原始协议](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/json/browser_protocol.json)）。

## 21. 网关重载生命周期整合门槛（2026-11-27）

静态发现：每次安装网关均将 lifetimeSeq 从零重计，而共享多鼠标 runtime 和指针 writer 会保留已释放/退休生命周期的拒绝记录。浏览器 profile 的随机 namespace 只隔离目录，不隔离数值 lifetime；同 agent 在网关重载后可能被误判为旧动作。task-65 交回 gateway-architect 在原生网关与其测试内最小修复，要求可信 lifetime 跨安装/重载唯一、单调且为正安全整数；不得通过清 tombstone 或放宽旧 life 门禁掩盖冲突。

回归必须使用真实共享 runtime 验证旧 gateway 动作、释放、新 gateway 同 id 真动作及迟到旧 action/dispose；仅 fake bus、目录不同或源码存在不等于此链路通过。F1/F2 造型、补间与调度不因该返修改变，正式运行验证仍按第18节进行。

可用性边界另记：当前网关卸载的等待有 grace deadline，但按同 id 串行的 start 仍可能等待未返回的旧 factory，部分 begin 分支直接等待旧 stop；不能把有界卸载等同于有界新实例启动。本轮未将此等待行为记为测试通过或修复完成。

## 22. 网页生产接线首版复核阻断（2026-11-27）

task-63 的 completed 仅表示首版源码交付，不表示第20节证明链已完成。lead 已静态确认下列差距，必须在正式验收前补齐，不能把它们仅列为已接受限制：

1. **租内测量**：首版 Page.act 在 runAction 求租前调用 place；排队期间窗口移动或 resize 会使物理坐标过期。task-68 已交首批租内测量源码，lead 已实读，但尚未运行回归。进一步实读 PageLib.point 会先 scrollIntoView，因此最终顺序必须在同一 lease 内完成定位（含定位滚动）→ 最终内容区/viewport 测量 → 取消检查 → 真实 CDP 输入，不能使用定位滚动前的映射。queued/granted 可先保持无坐标 window 空间，后续真实动作再携带 physical patch。只读 helper 必须复用当前租约，取消和迟到测量不能产生新输入或迟到坐标。回归分别覆盖排队期间窗口移动、定位期间几何变化和慢测量取消，核对每笔一次测量与最新物理点。
2. **目标与内容区证明**：首版适配器没有核验精确 profile 路径，仅从端口取 browser PID；witness 只核对 PID、文档 visible 与 loader，候选 hwnd/renderer 未参与绑定，Browser.getWindowForTarget 无返回仍可放行。这不足以证明对应同一表面。task-67 由 pointer-writer 只读调查正式 API 与排他门禁，先提交可落地证明链或具体缺环，不提前写实现。未知仍只能无坐标审计；全部返回 null 不能代替 A16/Q5 的真实可见网页正例。
3. **隔离世界身份**：首版对缺 uniqueContextId 的世界回退 contextId，违反跨导航及进程复用的失败闭合合同。task-68 必须以正式 CDP 上下文事件和当前文档关联唯一上下文，再用 Runtime.evaluate.uniqueContextId；无法证明、不支持、旧 context 或导航变更均拒绝物理映射，不能依赖 Page.createIsolatedWorld 返回协议未承诺的字段。
4. **取消独立复审**：task-64 已完成静态复审，确认 UP/KEYUP 未获应答时必须 Uncertain 持租；同时发现取消未显式毒化、无调用链输入旁路、桌面切换误清网页阻断三处缺口。task-71 由原作者合并修复，task-72 独立只读复审。返回取消不等于底层命令已停止，不能以静态注释或微任务次序推断代替证明。
5. **精确 profile 查询**：不采纳仅以端口锚代替 profile 证明。task-69 由 input-architect 在既有持久 helper 内补最小只读事实查询，对本次 CDP browser PID 候选精确解析完整 --user-data-dir，返回匹配 PID 与完整性/未知状态，不输出原始命令行。不得复用 edge.killBrowser 的模糊匹配，不改清理功能、不启动或结束浏览器、不激活窗口、不切换桌面模式；命令行不可读、冲突、截断或能力缺失必须保守拒绝。same-surface 仍由 task-67 方案收口，不因精确 PID 校验而自动成立。

上述返修仍由子代理写实现，lead 只负责方案、静态整合与最终运行验证。2026-11-27 用户重载工具后，已开始真实类型检查与定向回归，结果见第24节；正式 build、全量测试、隔离多 Agent 真机及 Git/push 仍待完成。

## 23. 无身份网页调用与退出安全收口（2026-11-27）

- CLI autoInit、自测、例行操作与 scratch 的实际输入继续保留，但没有可信 Agent 身份不等于可以绕过仲裁。使用已有 legacy actor 走整笔 runAction、取消及不确定状态处理，不伪造 trusted caller，也不让 legacy 进入可信指针/子 Agent 操作框。
- Computer、默认 Browser 及各 Page 明确绑定同一个所属仲裁器；无 ALS 的停止和超时也必须毒化正确实例，不能依赖 promise continuation 的注册顺序。真实可信调用仍保留原 caller、requestId、lifetime 与 signal；不同实例不串审计或取消。
- 关闭或重新开启桌面控制只能证明桌面 helper 的状态，不能清除网页侧或未知来源的 poison，也不能在网页输入未收尾时丢掉共享租约。正常无 poison 的模式切换应保持可用；未知状态保守阻断，不宣称切换模式已经恢复。
- 最终实例退出须有单独的安全资源清理路径。生产 broker 的 abandon 会立即 finish 并给下一位发租，不能用于未知 held 的退出；未知持租应只断开自己的连接，让 broker 按既有 orphan 分支失败闭合。空闲连接应正常关闭，迟到收尾不得复活已退出实例或误释放别人的租约。保留现有显式确认后 reset 的合同，不以文字原因猜测安全性。
- task-71 写安全修复与生产入口回归；task-72 只读独立复审。task-69 的精确 profile 查询源码已交付，49 项解析 fixture 尚未编译或执行；task-70 等 task-69 与 task-71 后串行接线，避免同写 computer.ts。全部源码交付仍不是 A7–A16 通过。
- task-67 调查仍未证明 CDP target 与原生内容区为同一表面，生产 witness 保持失败闭合。用户 C16 只允许在 Agent 独立 profile 的隔离测试浏览器试验窗口位移并恢复，不得移动用户其他窗口、不得据此启用生产自动校准；试验尚未执行，A16/Q5 仍需真实可见网页正例。

## 24. 工具恢复后的正式验证记录（2026-11-27）

- 环境只读检查已实际运行：PowerShell 5.1、Node 24.21.0、npm 11.19.0，当前分支 cyble；此前执行器隔离已由用户重载解除。
- 首轮 npm run typecheck：3条错误，分别为 pointerState 的可选坐标收窄2条、仲裁测试空数组收窄1条。由原作者修复，修复后须重新运行，不以源码修改代替通过。
- 展示层六文件首批回归：69项中67通过、2失败。多鼠标运行时的 dispose/reload epoch 断言过期已修，重跑该文件35/35通过；插件入口因仲裁器的 TypeScript 参数属性不支持 strip-only 而未能加载，交由原作者改为可擦除语法。面板竞态、失败草稿与旧根迟到销毁回归已实测，完整六文件仍须重跑。
- 原生离线七文件首批回归：10个测试入口中6通过、4失败。实际编译通过并打印 POINTER_RENDER_OK 15、POINTER_ANIMATION_OK 31、POINTER_LIFECYCLE_OK 20、COMPANION_PARSE_OK 50；F1/F2绘制与确定性动画回归通过，不等于真实操控帧率通过。
- 其余4个失败指向 profile/坐标/内容区 PowerShell 测试夹具及源码分支截取断言，task-78仅在测试域修复，坐标与profile查询尚不能记为通过。
- task-76准备真实隔离Desktop启动方案；task-77仅编写C16隔离窗口位移试验。生产 same-surface 仍未证明，A7-A16、Q3/Q4/Q5、正式构建、全量测试、真实多Agent及Git/push均未据此宣布完成。

## 25. 第二轮整合实测与剩余门禁（2026-11-27 16:44）

- 第一轮修复后的 typecheck 和 build 均已实际 exit 0；原生 profile/动作坐标/内容区三个文件实际 6/6 通过。此为当时快照，不等于后续返修自动通过类型检查或构建。
- 十四文件整合批次实际 232 项、207 通过、25 失败、0 跳过、exit 1。原生网关子进程在用例内部等待未结束的旧生命周期而挂起；lead 核实唯一测试子进程后结束它以收取诊断，不能称为“全部测试结束后的连接泄漏”。该批不能算正常资源收尾或通过。task-82 只在原生网关与对应测试修复，禁止生产改用 inproc、unref 或强退掩盖。
- 随后的六文件批次实际 105 项、94 通过、11 失败。十项网页行为由 task-83 返修，剩余滚条几何夹具由 task-81 对齐两路 viewport 读数；不能泛改预期值或放松生产门禁掩盖失败。
- 最新独立 CLI/几何复测实际 69 项、69 通过、0 失败、0 跳过、正常 exit 0。覆盖 CLI 幂等等待、清理 hook 异常不跳过 stop，以及负坐标、客户区归属、滚条尺寸等几何拒绝/正例；UTF-8 原始日志保留于 artifacts/cyble-validation-20261127/cli-geometry-03.tap。只证明这两个测试文件。
- task-70 改由 input-architect 接手生产精确 profile 接线，和 task-83 的 page/browser 六文件写域分开；生产 witness 仍失败闭合，不把命令行 profile 声明匹配写成 same-surface。task-77 仍仅隔离 profile 的窗口位移试验，须独立清理预算、有界恢复、关闭前重验身份及迟到动作拒绝。
- 当前快照仍须重新 typecheck、build、全部 npm test；其后才可做隔离 Desktop 两个直接子 Agent 加一个孙 Agent、十 Agent 工具真实操控与逐帧证据。A7–A16、Q3/Q4/Q5、最终 diff 审阅与阶段 commit/push 均未在此宣布完成。

## 26. 冻结快照构建与第二轮返修证据（2026-11-27 17:10）

- task-70、77、79、81、82、83 的交付已冻结。lead 独立执行 npm run typecheck 后 npm run build，正常 exit 0；此结果属于该冻结快照，后续修改仍须重跑。
- 网关最新单文件复测正常退出：52 项、52 通过、0 失败、0 取消、0 跳过。原始日志为 artifacts/cyble-validation-20261127/native82-02.tap。它修复了可信 caller 拒绝日志文案断言与旧生命周期 stop 永不完成的无界等待，但 FakeComputer 的新 profile 断言不是 R11 的真实 broker 安全证明。
- 隔离窗口位移探针与离线测试的 node --check 均实际通过；离线回归实际 16 项、15 通过、1 失败（surface-probe-01.tap）。唯一失败是 runCleanup 的 totalMs=0 被逻辑或替换成默认 60000ms，属于预算边界实现缺陷，不放松测试预期；真实位移尚未运行。
- task-70 生产接线静态复核发现 proveProfile 对注入的 PID 列表先过滤坏项，再让 helper 证明幸存集合。默认 CDP 上游已整表拒绝坏记录，当前未证明生产可触发，但这一注入边界不满足“任一坏 PID 整笔拒绝”；须补拒绝回归且保留合法去重。
- task-86 独立只读复核认为 bounded(disposeState(existing)) 本身没有放松现存 broker 的互斥：held 排队、断连 orphan 阻断、已确认 release 后放行。但尚无跨生命周期真实 broker 回归；旧排队动作在 stop 较晚阶段才撤销，以及 broker 持租崩溃后重新启动的空状态，均须独立核实，不把条件性静态结论当成完整 R11 验收。
- 安装版 0.2.2-rc.5 的源码与 README 已核对：desktop 保留给 Electron，普通 CLI 不能代启动；Electron 单实例锁与 userData、DSH_HOME 分离，官方未文档化隔离 Desktop 启动入口。使用通用 --user-data-dir 加隔离 DSH_HOME/EVOCU_DATA_DIR 的候选路线仍须确认，不改主 profile 或借 Web virtual 替代 Desktop。
- 用户已同意归档的固定失败探针已移为 artifacts/cyble-validation-20261127/legacy-native-gateway-probe.fixture.txt，124 字节，前后 SHA256 均为 5662744586206B031574FC2482D60C91DCEA5C66D05AF853F96EB1073EC5DE0D；没有缩小 npm test 的发现范围。
- 完整离线回归 full-01.tap 已启动，禁用真实 Edge/桌面输入 opt-in；本节记录时仍在运行，不能宣布全量通过、A7–A16 完成或可提交。

## 27. 全量首跑中止、PID 复测与跨重启安全返修（2026-11-27 17:29）

- full-01 不是全量通过或完整失败统计：四份纯 Fake 桌面测试文件在共享测试 broker 的条件下未结束，lead 已取消并收取该 managed job，保留原始日志作为未完成诊断快照。task-89 静态确认了 Uncertain 导致的 held/orphan 传播与 Retirement mock spawn 拦截 broker 的耦合；四文件改为显式本地隔离并等待 lead 复测，没有改生产默认 transport 或缩小 npm test 发现范围。另三份同类 Fake 测试由 task-95 补隔离。
- task-90 已把 proveProfile 改为先全项校验有限正整数 PID，再合法去重，再按去重集合最多 8 个判断。坏项混杂或非列表、空集合、9 个不同 PID 整笔拒绝；合法重复（含原始 9 项同一 PID）仍可通过，不新增原始长度限制。lead 独立正式回归 [pid-profile-04.tap](<../../artifacts/cyble-validation-20261127/pid-profile-04.tap#L237-L244>) 为 39 项、39 通过、0 失败、0 取消、0 跳过，8300.4749ms。回归使用离线 mock，不是实浏览器 physical 定位证明。
- task-88/92 纯静态确认 broker 持租崩溃后，内存 active 丢失会让新 broker 过早 grant，确属 R11 缺口。task-91 实现每次 grant 前以 wx 独占创建持久 marker 的 fence：首租与排队转授同样覆盖，I/O 不确定拒绝，只有合法交还后才能移除，不基于 PID/超时自动清除。marker 应使用稳定 per-user state 目录，不使用每 Agent profile 的目录或可自动清理的临时目录。此处设计和待实现项不是运行验收。
- 旧版常驻 broker 不会因源码改变而自动更新；不能给管道加版本后缀逃开旧 broker，因为新旧两套输入仍可能同时存活却失去共同互斥。生产激活须先确认旧输入已静默，再受控停止/重载；本轮没有擅自终止生产 broker。隔离新管道测试只能证明新版，不证明旧生产进程已被修复。
- task-93 在 Computer.stop 的首个 await 前拒绝新动作并同步撤销旧排队 scope，保留已有 poison 原因，同时不给未确认松开的输入提前 dispose/abandon。task-94 新增真实 native gateway 与真实 BROKER_SOURCE 的跨 lifetime held/release/orphan 回归；测试中的 Host/Computer/input body 仍是受控替身，不替代真实 DSH 身份与真机验收。
- task-77 已交付显式零预算保留、成功退出同时依赖 cleanup.ok/browserClosed/restore，以及 driver.stop attempted/settled 区分。lead 正在独立语法与离线复测；尚未运行隔离浏览器位移，未因有 CDP socket 就放松关闭前的完整 WS URL、PID 和精确 profile 再核实。
- 最新源码仍需全部冻结后重跑 typecheck、build 与完整 npm test。F1/F2 仍仅有既有离线图形/动画记录；A7–A16、Q3/Q4/Q5、隔离 Desktop 路线及真机、最终 diff 和阶段 commit/push 仍未验收。

## 28. 跨 lifetime 通过、严格恢复与当前 profile 验收边界（2026-11-27 18:30）

- 用户后续 C17 已将本轮真实 Desktop 验收改为直接使用当前 DSH profile，不再启动独立 Desktop；仅替换 DSH 环境要求。窗口级 FIFO、未确认收尾不放行、各 Agent 独立浏览器 profile、真实两直接子加一孙及留证要求不变。不得因这项环境决定把 Web virtual 或 Fake Host 当成真实 Desktop 通过。
- 网页七文件离线整合正常 exit 0：143 项、143 通过、0 失败、0 取消、0 跳过（browser-integration-05.tap，8639.5372ms）。Fake 桌面四文件正常 exit 0：35 项、35 通过、0 失败、0 取消、0 跳过（desktop-fake-isolation-02.tap，5815.347ms）。两者都不是应用实际输入或网页物理坐标验收。
- 原生网关与真实 BROKER_SOURCE 的第四轮组合正常 exit 0：3 项、3 通过、0 失败、0 取消、0 跳过（native-gateway-broker-04.tap，3989.9905ms）。覆盖按事件分组的 Host 夹具自检、新 lifetime 在旧 stop 挂起时仍排队至旧租约 release，以及旧 holder 断线后持久 fence 拒绝新输入。Host、Computer 与输入体仍是受控替身；不能代替真实 DSH 多 Agent 身份/真机验收。该专用管道匹配 Node 残留数实测为 0。
- 首次 C16 浏览器的独立恢复已确认：完整 WS URL、浏览器 PID 与精确 profile 在 close 前再次核实，Browser.close 一次后连续两次 HTTP 无响应、TCP 拒绝与 PID 不存在；CDP、driver、arbiter 均收尾，recovery-report.json 的 errors 为空，5048ms。旧 probe 与专用 broker 已取消并收取，profile 保留未删除。这是关闭证据，不是窗口位移或同一表面证明。
- 第二次 C16（browser-surface-probe-2026-11-27T10-15-03/report.json）在 content-window-rect 门禁拒绝，6153ms，尚未做任何 bounds 写入；其后严格关闭已确认，cleanup.ok 为 true。原报告把无需恢复显示为 NOT-CONFIRMED 的消费层错误与原始隐藏窗口零面积解析正在返修，不能据此声称窗口移动后未恢复，更不能声称位移实验成功。新版两文件须重新语法检查与离线回归后再试。
- 正式 bundle 已补第三入口 evolution-multi-pointer；默认会话模式仍关闭，默认传输仍 MCP，writer 的同进程事件链不等于跨 MCP 子进程共享。当前 profile 已有相同 id 的保存条目，但不是 live 挂载或可信输入链证据。当前 Desktop 只读查看设置；全量通过和旧输入静默前不启用 native opt-in。
- A16/Q5 仍缺 target/frame 到原生 renderer 的可信同一表面桥。readViewportWitness 仍失败闭合；独立 profile、UIA 标签、相同尺寸、窗口位移因果或 DOM nonce 都不够。私有 CDP Overlay 仅待隔离可行性方案和实测：官方协议 highlightRect 明示 DPR 缺陷 crbug437807128，DOM.RGBA 的 RGB 为整数 0–255，alpha 为数值 0–1。协议来源为 https://cdn.jsdelivr.net/gh/ChromeDevTools/devtools-protocol@master/json/browser_protocol.json ，不是本机行为通过证明。
- 本节记录时新的 typecheck、build、正式包入口回归正在后台执行；全量 npm test 尚未重跑。F1/F2 仍只沿用已记录的离线绘制/动画证据；A7–A16、Q3/Q4/Q5、真实 10 Agent 工具操控与逐帧证据、最终 diff 审阅和阶段 commit/push 均未在此宣布完成。

## 29. 完整回归通过与第三次 C16 因果位移结果（2026-11-27 19:34）

- full-02 的唯一失败是测试把 writer.snapshot() 返回的数组再次当作 store；只由子代理将测试调用修正为 first(writer.store)，未修改生产接口或放松断言。随后正常退出的 [指针专项](<../../artifacts/cyble-validation-20261127/pointer-writer-07.tap>) 为 33/33 通过；[full-03](<../../artifacts/cyble-validation-20261127/full-03.tap>) 为 671 项、669 通过、0 失败、0 取消、2 跳过，71272.5555ms。两项跳过是 Edge 真机交互与微信窗口截图；不得称这两项已测。此前同一生产快照的 typecheck 与 build 均通过，本次返修只变测试。
- 本轮全量输出再次包含 POINTER_RENDER_OK 15、POINTER_ANIMATION_OK 31、POINTER_LIFECYCLE_OK 20。F1/F2 的绘制、方向补间和生命周期保持离线回归通过；这些不是当前 DSH 安装入口、真实 Agent 输入或实际显示 60fps 的证明。
- 第三次 C16 的 [原始报告](<../../artifacts/browser-surface-probe-2026-11-27T11-26-38/report.json>) 与 [启动及收尾记录](<../../artifacts/cyble-validation-20261127/c16-launch-03.md>) 已收取，主作业正常 exit 0。精确独立 profile 完整分类为一个 matched PID 16372、无 unmatched/unknown；CDP windowId=443534783 与原生 HWND=3804188 的两次位移分别为 (211,-97)、(-137,83)，window/client 变化一致、宽高不变、同 profile 其余枚举窗口未变化，每轴两次因子均为 1，DPI 保持 96。只得到 windowIdHwndCausalOnly，不把该 profile 内的枚举结论外推到所有用户窗口。
- 恢复回读确认原 normal bounds=(10,10,1265,1372)，restore.ok=true、stateRestored=true、confidence=confirmed；close 前重新核实完整 WS/PID/exact profile。Browser.close 后连续两次 HTTP 无响应、TCP 拒绝且原 PID 已退出，cleanup.ok=true、browserClosed=true。专用 broker 实际 wire 中 8 acquire / 8 granted / 8 release，随后 socket gone；确认静默后仅停止并收取本次专用 broker 作业，保留 profile，未使用模糊路径 kill 或删除 profile。
- 可信 viewport 读数仍不可用，alignment=unavailable，sameSurface=experiment-scoped-not-proven，pointerOutput=none，productionGeometryChanged=false。因此 C16 位移试验成功不等于 A16/Q5 通过，仍不得向生产网页物理指针桥输出坐标；私有 Overlay 可行性仍先做只读方案审查。
- 独立安全终审未找到新增 R11 fail-open 授予路径，但指出 browser.stop 的有界宽限与 arbiter.dispose 可能造成晚确认后仍保留持久 fence 的可用性边界。已单独分派只读复核；尚未复现或改变行为，不自动清 marker、不以 PID/超时解锁、不让 dispose 发 abandon、不重置 poison，也不擅自新增人工恢复功能。
- 默认口径区分：裸 CLI 的 desktop 默认 off；安装 bundle 的既有 desktopMode 配置是 background；多鼠标模式仍默认关闭，传输仍默认 MCP。C18 保持由用户手动操作 DSH 界面，root 不切前台或代发界面输入。当前正式入口 live、真实两直接子加一孙、A7–A16/Q3–Q5 真机及逐帧验收、最终 diff 审阅与阶段 commit/push 仍未完成。

## 30. 零生产改动的 Overlay 可行性探针批准边界（2026-11-27 19:53）

- task-100 已交回只读设计；lead 另分派 task-106，由 input-architect 编写全部实现，作者只写不跑，冻结后由 lead 独立检查与试验。预定写域仅[新探针](<../../scripts/browser-overlay-probe.mjs>)、[离线像素读取脚本](<../../scripts/browser-overlay-pixels.ps1>)及[新离线测试](<../../tests/browserOverlayProbe.test.mjs>)；不得修改生产代码、冻结的 C16 探针与其测试，不新加依赖。
- 采用第四条像素路线，而非自写 PNG 解码器或新增生产 pixelDigest：现有 native shot 已把 PNG 保存到文件，探针专用 PowerShell 仅以 System.Drawing 离线读取本次目录里的图像并返回短 JSON；不包含任何窗口操作、输入或桌面捕获 PInvoke。所有原生测量与截图仍通过正式 driver；不能以离线读图进程替代 driver 或旁路启动浏览器。
- 每次新实例须重做完整 PID 分区、精确 profile、唯一 renderer 及 windowId/HWND 两次因果，不能复用旧报告作本次身份。只测自有 data: 页，不改变用户窗口、tab 或焦点，不执行输入，不发 physical 指针，不开启生产校准。Phase A 仅接受经本次页面/CDP/图像正控一致性核实的 DPR=1，不能用 Windows DPI96 代替 DPR；不满足就报 inconclusive。
- 正控与可逆顺序固定为：双路空页基线 B0 → 加已知纯色 div 的双路正控 → 移除 div 并重新抓 B1，确认 B1=B0 → 三轮 Overlay 高亮/隐藏，每轮双路抓图并验证隐藏回 B1。截图上限修正为 18 次；native client-only PNG 的原点是 renderer 屏幕 client 原点减顶层窗口屏幕 client 原点，再加 CSS 偏移，不能把屏幕绝对坐标当 PNG 像素坐标。必须未缩放且不画点击标记。
- 预设矩形内变化至少 90%、矩形外至多 0.5%、位置容差 ±2px，记录实际像素数与变化边界；不得事后调整阈值或反推坐标掩盖 geometry-mismatch。DOM hash 只证明本次 API 没改 DOM，不证明不可伪造或同一 renderer 表面。identity 与 overlayCapture 分开报告；native-only/both/neither/geometry-mismatch/inconclusive 均如实保留。native-only 也不是 A16/Q5 通过。
- 主体 90 秒包括捕获与离线分析；独立清理总量 60 秒，Overlay.hide/disable 的卫生也必须在同一个截止时间内（总量至多 2 秒，既有阶段预算至多 58 秒），不能在外再叠加两次 5 秒。仍逐阶段尝试 restore → reverify → close → stop，关闭前精确 WS/PID/profile 重核、连续两次严格 closed；不得模糊 kill、删 profile 或超时后晚写 bounds。新像素成功判据不能借用只判断 C16 因果的 isProbeSuccess；清理未确认永远不能返回成功。
- 本节是实施设计批准，不是实验或真机通过。task-105 仍先做公开停止入口与真实 broker 的可信竞态复现；不能为静态怀疑修改生产，也不能以不符合真实 CDP.close 的替身制造红测。当前 profile 的 native 入口、两直接子加一孙、真实输入、逐帧视觉验收与阶段 commit/push 仍未完成。

## 31. 新探针首轮独立复核与阶段推送目标（2026-11-27 20:34）

- 用户 C19 已明确通过验证的 cyble 阶段提交推送到 fork（github.com/thefreedoomdoor/evolution-computer-use-win），不推送 origin。当前仍未 stage、commit 或 push，也不进行 npm 发布；必须先通过 R6 的类型与全量回归门禁。
- lead 独立运行 [Overlay 离线回归](<../../artifacts/cyble-validation-20261127/overlay-106-offline-1795782750126.tap>)，26 项、26 通过、0 失败、0 取消、0 跳过，21401.3897ms，进程 exit 0。只覆盖纯函数与临时 PNG 的真实离线解码，不启动浏览器、不取窗口或发输入；作者自测不替代本轮独立证据。真实 native/surface 双路捕获、三轮 hide 恢复和 A16/Q5 仍未验证。
- lead 独立运行 [停止配对首轮](<../../artifacts/cyble-validation-20261127/shutdown-105-pre-fix-1795782479127.tap>)，2 项、1 通过、1 失败。R2 未确认松键继续保锁通过；R1 在测试第 388 行的取消错误 predicate 处失败，还未走到 marker 或 next-agent 断言。因此本轮不能称晚结算持久 fence 已可信复现，也不据此修改生产。
- 同轮 npm run typecheck exit 2：tests/desktopArbiterShutdown.test.ts(294,5) TS2322，proceduresDir 被传成 false，但正式 ComputerUseOptions 仅接受字符串。messages 本来允许 false，不是该类型错误。task-111 仅批准修测试夹具路径类型和补首失败错误链诊断，保持全部时序、取消期望与安全断言；生产冻结，lead 接冻结后重跑。
- task-109 独立只读终审 Overlay 探针的自有资源身份、晚写防护和同一份清理截止时间；task-110 核实正规宿主 GUI 的 native 配置路径，必须区分网关 Config 与设置页 Config，不默认手写 profile。C18 仍为用户手动 DSH 界面、lead 只读指导。
- 上述 artifacts 路径均为保留在本机的忽略产物，不随提交或 npm 包发布；历史 full-03 的 669/0/2 属前一冻结快照，不覆盖本轮新增测试。当前类型、全量、真实多 Agent 输入/指针/审计与网页物理坐标门槛均未在本节宣称通过。

## 32. 停止契约可信红与最小边界返修（2026-11-27 20:58）

- task-111 修正测试 proceduresDir 路径后，lead 独立 npm run typecheck exit 0。第二轮[错误链诊断](<../../artifacts/cyble-validation-20261127/shutdown-111-pre-fix-1795783359675.tap>)仍为 1 通过/1 失败：外层是普通 Error（浏览器已停止），cause 同名普通 Error，当时审计只有 queued/granted、无鼠标和 helper。这符合正式队列先返回 stop 的语义，不应错误要求外层立刻为 CancelledError。
- task-112 仅修测试前置：严格核对真实 queue stop 的错误链，再有界等待内部 ActionEvent.cancelled，仍保留零输入/零 helper、marker 消失和后继 Agent 取租断言；未修改生产或 150ms 控制点。lead 独立[可信前置回归](<../../artifacts/cyble-validation-20261127/shutdown-112-pre-fix-1795784131811.tap>)为 2 项、1 通过/1 失败、0 取消/0 跳过，3178.6917ms，R1 确实在测试第 496 行 marker 未归还处失败；R2 未确认松键保锁通过。同步 typecheck exit 0。
- 以上是正式 Computer/page/geometry 控制流加真实 BROKER_SOURCE 的受控测量契约复现，不是本机真实浏览器曾踩到该时序的观察。因此只批准 task-115 的最小 D1：Arbiter 新增只观测、有界的 settled 等待，计数跨实际取租前至 finally release 尝试后；Computer.stop 在原有 browser/desktop stop 之后、dispose 之前等待有限预算。预算到期仍退休保 fence；不清 marker、不取消 retired 守卫、不重置 poison、不新增恢复入口，不扩到 D2/D3。真实 release 投递/ACK 尚未由 settled 本身证明，原配对 marker/后继取租回归与 R2 必须重跑。
- task-113 仅返修三份 Overlay 探针文件：共享主体/清理绝对截止时间，修三步 700ms 卫生却截断到 2000ms 的预算缺口；原始已发 setBounds 未结算前屏障拒绝冲突 restore，无法确认就报告 unknown/非0；PNG Bitmap 解码前增加明确尺寸和解码像素硬上限；Node 对比较器区域原点与 manifest 约定作等值校验。DPR=1、随机独立 pipe、原始 bounds 恢复、18 图和预设像素阈值均不放宽。已发 CDP 不可撤销，不夸称物理上绝无晚到。
- task-110 的正规配置路径已由 lead 实读宿主接口核实：ConfigEditor.edit 带文件锁、fresh config、override 拒绝、失败回滚与 HMR 互斥；ctx.get 可选读取服务，不需要把 configEditor 加为整个设置页硬依赖。task-114 仅补指定 plugin 三文件和两测试，通过 guarded /transport 与精确网关行 slot 提供 MCP/native 选择；GET 无写、POST expected 防陈旧、保留其余 config，默认仍 MCP，服务缺失只禁用该控件。没有自动调用 editor/edit、修改真实 profile、安装或重启。
- lead 的[打包 dry-run 清单](<../../artifacts/cyble-validation-20261127/pack-dry-run-1795782984225.json>)正常 exit 0：evolution-computer-use-win 0.4.3、140 文件、size=577865B、unpackedSize=1858272B；12 个核查的入口/核心模块全在清单，artifacts/reports/字面错误目录与浏览器数据库/PROJECT-CARDS 等禁入项为 0。命令使用 --dry-run --ignore-scripts，未构建、未产生发布或安装成功证明。
- task-113/114/115 全部由子代理实现且只写不跑；lead 负责冻结后的独立复核、类型/构建/全量与真机测试。C18 仍为用户手动 DSH 界面，当前 native live、两直接子加一孙、A7–A16/Q3–Q5 实操与逐帧、最终 diff/commit/push 均未在本节宣布完成。

## 33. 冻结后专项实测与继续门禁（2026-11-27 21:38）

- lead 独立[结算与停止配对回归](<../../artifacts/cyble-validation-20261127/settlement-115-1795785477909.tap>)共 10 项、10 通过、0 失败/取消/跳过，1901.618ms；8 个结算单元用例与真实 BROKER_SOURCE 的 R1/R2 配对均通过。R1 无输入取消后归还 marker 并允许后继取租（333.2607ms），R2 未知松键继续保锁（667.5396ms）。同步 npm run typecheck exit 0。这证明受控契约修复，不改称真实浏览器现场竞态已观测；settled 本身仍不证明 broker ACK。
- withGlobalLease 的 release 异常保护与 runAction 不对称属于潜在契约风险：当前 LocalGate/BrokerGate.release 都始终 resolve，结构上的漏扣路径当前不可达，不据此增注入点或修改协议。未来任何 Gate.release 允许拒绝时，必须重审 pending 退出和 finally 错误覆盖原始结果。
- task-114 首次客户端夹具把宿主单参数 load({id,factory}) 写成两参数，导致文件未装载；task-118 修夹具后 31 项中 29 通过、2 失败，准确失败是按小写 mcp 查找可见文字为 MCP 的按钮。task-120 仅修两处测试查找，未动生产、未改小写配置值或行为断言；lead 独立[传输专项最终回归](<../../artifacts/cyble-validation-20261127/transport-120-offline-1795786553128.tap>)共 31 项、31 通过、0 失败/取消/跳过，163.0022ms。它是接口/客户端状态的离线验证，不证明当前 profile 已配置 native。
- lead 独立[屏障旧代码回归](<../../artifacts/cyble-validation-20261127/overlay-117-pre-fix-1795786103308.tap.utf8.txt>)的两条用例均在 Missing expected rejection 处失败：先进入屏障等待，再关闭阶段或耗尽预算，原写结算后仍会发恢复写。task-119 仅在 await 后、发送前补复查，并把清理的 budgetAccountingMs/hardEndAt/barrier/windowWrites 原始事实序列化；既有断言、64M 像素硬上限与 18 图三轮均不放宽。新 34 项离线回归正在独立运行，本节不预先宣布通过。
- 主体 90 秒尚未落实到全部等待，不能只把固定 timeout 换成剩余时间而误伤共用闭包的清理恢复；body 与 cleanup 必须分离预算域，发命令前先取预算，已发原 promise 继续记账，超时不等于物理撤销或 helper 已退出。尚未批准这一段源码变更或真实 Overlay 实验。清理仍用独立 60 秒绝对截止时间。
- 原始两份新日志受 PowerShell 默认重定向编码影响，保留原件并另存 UTF-8 副本读取；之后显式使用 TAP 与 UTF-8。最新类型/构建与冻结后全量、真实 native 入口、两子一孙、A7–A16/Q3–Q5 的真实输入和逐帧、stage/commit/push 仍未完成；历史 full-03 不覆盖本轮快照。本节引用的 artifacts 均只在本机保留，不随仓库或 npm 包提交。

## 34. 独立专项全绿与探针预算域批准（2026-11-27）

- lead 已独立收取 [task-119 离线专项](<../../artifacts/cyble-validation-20261127/overlay-119-offline-1795786621338.tap>)：34 项、34 通过、0 失败/取消/跳过，25276.8126ms；两条原先 Missing expected rejection 的屏障回归和两条报告字段回归均通过。同一轮[类型检查](<../../artifacts/cyble-validation-20261127/typecheck-frozen-1795786684893.log>)与[本地构建](<../../artifacts/cyble-validation-20261127/build-frozen-1795786684893.log>)均 exit 0；git diff --check exit 0、暂存区仍为空。这些不替代后续冻结全量或真机验收。
- 批准 task-122 仅改两份探针/测试：90 秒 body 与 60 秒 cleanup 显式分域，先检查剩余预算再调用投递 thunk，原始 promise 的在飞状态跨等待超时保留；恢复前广义主体屏障拒绝未知，后续严格身份重核、关闭与 helper stop 仍继续。共用 readBounds/helper/fetch 不能被过期 body 域阻断清理；阶段预算与 cleanup 绝对余量取最小，不额外叠加时间。已发命令不能物理撤销，不把账面 150 秒宣称为精确墙钟上限。
- 启动采用 A+B：剩余不足原完整 20 秒则不投递；投递前记录本次 binary/profile/command/attempt，超时无 port 就 launch-unknown、保留独立 profile 并报告非0，不猜测已关闭。禁止路径模糊 killBrowser、删 profile、清 marker 或生产几何校准。64M 解码硬上限、18 图三轮、DPR1、原阈值与 pointerOutput=none 均不放宽。作者仍只写不跑；冻结后由 lead 独立测试和真实隔离试验。

## 35. 最终只读审查边界（2026-11-27）

- task-124 只读终审完成；lead 复核 readViewportWitness、geometry.measure、page.place 与 browserGeometry：生产网页 witness 在读取视口后仍恒返回 ok:false，resolver 因此返回 null，页面继续真实 CDP 输入但不主张物理坐标。A16/Q5 仍未完成，C16 因果或 Overlay 可行性结果不得直接把该 witness 改成 true。
- 未来允许 witness 成功前，必须覆盖并解决两项测量隔离门禁：page.place 的 3 秒 timeout 只结束等待、不取消原始只读测量；browserGeometry 的共享 reading 不得被下一笔测量覆盖后由上一笔迟到 witness 消费。当前 witness 恒 false，尚无可达的错误坐标输出；这些是静态风险，不冒称真机复现，也不据此在本轮额外改生产。缓存 layout 的再次 await 不是测量后重新读取。
- lead 复核原生 prove：调用上下文 agent 必须与注册对象相同，仍在活跃 registry，根对象未变且 signal 有效；caller 由宿主上下文注入而非模型参数。MCP 兼容通道不提供可信 caller，不能凭工具前缀、文件中的 trusted 字段或一次配置保存宣布身份验收通过，仍需两直接子加一孙的 host actor/request/lease/应用响应链。取证时由根统一启用一次模式；子/孙不各自改 task/epoch。
- 原生 helper 加载器按源哈希及 DLL 哈希校验；源不匹配时回退当前源码编译。这是加载路径静态检查，不是新真机成功记录。旧红色调试块特征检索无匹配；runtime 冷启动明确不恢复 enabled=true，保留默认关闭。
- 提交候选仍是显式清单，不包含真实浏览器资料或本机原始证据；文档已说明本机证据链接的非交付属性。C18 保持用户手动界面，尚不要求重启或切换传输；不按 mtime 判断目录归属、不删浏览器 profile、不清未知 marker。

## 36. 双预算探针首轮红灯与窄返修（2026-11-27）

- lead 独立收取 [task-122 离线专项](<../../artifacts/cyble-validation-20261127/overlay-122-offline-1795788704021.tap#L224-L260>)：39 项、38 通过、1 失败、0 取消/跳过，34350.5925ms。唯一实际红灯为“晚到的连接必须被关掉，不能就这样丢掉”，false !== true；回调发出 onLate(entry, ok, value)，调用方却把第一个参数当成连接。[同轮类型检查](<../../artifacts/cyble-validation-20261127/typecheck-122-1795788704021.log>) exit 0；没有据此绕过专项红灯。
- root 另从冻结源码核对到主路径接线遗漏：pageTargets/pageLayout 未纳入命令账本，窗口写入先投递后计算余量；广义主体账本未结算时只记录日志而未真正拒绝恢复；部分 cleanup 阶段余量为 0 时会被默认 cap 重新放行。这些静态发现与唯一已执行失败分开记录，不冒称已在真实浏览器复现。
- task-125 仍只允许原作者修改 [Overlay 探针](<../../scripts/browser-overlay-probe.mjs>) 与 [离线测试](<../../tests/browserOverlayProbe.test.mjs>)，只写不跑；全部原 39 项断言保留。实际投递必须先检查正确域与阶段预算，0/closed 零投递；晚到成功连接关闭、拒绝不误作连接；任一主体原始 promise 未结算则不恢复 bounds，后续身份重核/关闭/helper stop 仍尝试。主路径复用的小 helper 需要行为回归，不用源码扫描冒充实际接线通过。
- 64M、18 图三轮、DPR1、既定阈值、90 秒主体加独立 60 秒清理、无路径 kill/不删 profile/不清 marker、未知结果非0等边界均不放宽；生产代码与冻结 C16 探针不动。冻结后由 lead 独立重跑专项，再做最新类型/全量/构建与包边界验证；在门禁通过前不启动真实浏览器，不 stage/commit/push。
- task-126 同时只读核查仓库中 host actor/request/lease/应用响应的实际留证路径；指针状态文件或无前缀工具名不独立构成可信身份证据。C18 当前 DSH 界面仍由用户手动，A7–A16/Q3–Q5 尚未完成。

## 37. task-125 独立专项、类型与包边界（2026-11-27）

- lead 独立收取 [task-125 专项](<../../artifacts/cyble-validation-20261127/overlay-125-offline-1795790891522.tap#L261-L268>)：43 项全部通过、0 失败/取消/跳过，25641.1796ms。晚到成功连接关闭、拒绝不当连接、阶段零余量零投递及双屏障拒绝未知恢复均有离线行为覆盖；该结果不是实屏或真实输入验收。
- 同轮[类型检查](<../../artifacts/cyble-validation-20261127/typecheck-125-1795790997986.log>)与[构建](<../../artifacts/cyble-validation-20261127/build-125-1795790997986.log>)均 exit 0。[本地 npm pack dry-run](<../../artifacts/cyble-validation-20261127/pack-125-1795791171002.json>)在已构建产物上使用 ignore-scripts，140 文件、必需入口无缺失、本地产物及浏览器资料禁入项为0；未发布 npm，暂存区为空。
- root 主路径复核发现 waitReady 在 boundedSleep 已实际等待后又 sleep 同长时间；task-127 只在同两份文件内去除重复等待并补真实 waitReady 行为回归，只写不跑，其余实现冻结。最新全量仍须在此小修冻结后重跑；旧全量和本轮 43 项不覆盖尚未交付的小修。
- task-126 确认现有磁盘快照不留完整 requestId/leaseId 历史。root 进一步核实 runtime 已有 subscribe(action) 与带这两个字段的规范化事件；因此“要完整留证就必须改生产持久化”的判断过强，task-128 正在只读核实复用该接口的仅验收观察器方案，尚未实现或安装。没有把文件 trusted 字段、最后一行快照或工具名当成实际身份通过。
- 本节为当时快照；后续 task-127 及实际试验结果以 §38 为准，不再将“未启动”当成当前状态。当前 profile 界面仍只由用户手动操作；A7–A16/Q3–Q5、两子一孙、十Agent逐帧、stage/commit/push 仍未完成。

## 38. task-127 回归、实际 CLI 启动红灯与取消复现（2026-11-27）

- lead 独立收取 [task-127 离线专项](<../../artifacts/cyble-validation-20261127/overlay-127-offline-1795791615262.tap#L284-L292>)：47 项全部通过、0 失败/取消/跳过，30452.0268ms；两份 mjs 语法检查 exit 0。这只覆盖纯函数与临时 PNG 的离线分析，原测试不执行 CLI main，不能推出实际主路径可运行。
- 按[单独启动记录](<../../artifacts/cyble-validation-20261127/overlay-1795791342038-launch.md>)进行了已授权、无输入的隔离 Overlay 实验；其运行前置与 R6 的提交前最新全量门禁分开记录，没有使用旧全量冒充最新快照。专用 broker 先核 Node homedir、pipe 和真实 BROKER_SOURCE sha1，随后启动 probe。实际[报告](<../../artifacts/browser-overlay-probe-2026-11-27T15-12-53/report.json>)为 exit 4 / inconclusive：Cannot access 'ledger' before initialization；helperCalls=0、launched=null、shots=0、identity/native/surface 均未产生、productionGeometryChanged=false、pointerOutput=none。冻结源码显示 try 块内截图 ledger 遮蔽外层 dispatch ledger，第一次 helper 调用前即触发 TDZ，未到浏览器启动。
- 原报告 cleanup.ok=false/browserClosed=false 保持原样，不改判成功；原始在飞命令数与窗口写入数均为0。仅本次专用 broker 已停止并收取 killed 结果，wire 只有监听；这不是目标应用或 Overlay 像素通过的证据。task-132 只授权同两探针文件最小改名与实际 CLI 源码的无资源 smoke，保留原47例、main不导出、全部预算/像素/严格收尾边界。真实重试须在冻结后由 lead 先独立验证。
- [task-129 旧码回归](<../../artifacts/cyble-validation-20261127/drag-129-pre-fix-1795793114107.tap#L14-L124>)由 lead 独立运行：6 项、4 通过、2 失败、0 取消/跳过，1862.5365ms。原样提取真实 Desk.Drag 放入无 PInvoke 消息桩；hold 内取消时实际先在 (200,150) 按下，却在 (440,350) 松手；中途取消也未在最后投递点释放。task-133 只授权后台 Drag 局部与对应测试，up 改最后实际投递点，ActX2/Y2 报对应屏幕点；正常轨迹、左右键、child 路由、原取消标志/协议与仲裁收尾不改。消息桩不证明真实应用是否发生 drop；修后尚待独立重跑。
- [task-130 观察器回归](<../../artifacts/cyble-validation-20261127/action-evidence-130-1795793114107.tap#L171-L178>)为28项全部通过、0失败/取消/跳过，248.4157ms；只有假总线、临时目录与挂载生命周期行为，不是正式加载或同实例实测。现 kit 无配置槽位，不能指导用户点击不存在的配置表单；选择由独立验收 kit 自带最小 GUI 配置面，正式产品客户端/路由不为留证扩张，先核官方接口再委派实现。它不改多鼠标模式、不发布动作，bus token 不等 broker 持久确认，应用响应另取证。
- 最新全量、修后类型/构建/包边界、实际 Overlay 像素、当前 profile 正规加载、两子一孙可信身份、十真实 Agent 操控与逐帧60fps仍待；C18保持用户手动界面，不手写 profile、不清未知 marker。未 stage/commit/push，远端仍只允许 fork。

## 39. 最小仲裁诊断路径（2026-11-28）

- 用户已选择最小诊断继续验收，并确认当前没有其他电脑操作；原选择及首错、不同宿主 generation 的只读证据见[当前 profile 验收记录](<../../artifacts/cyble-validation-20261128/native-launch-1795796755383.md>)。这不是清锁、重置 unknown、终止 broker 或自动重试的授权。
- 只在[既有仲裁器](<../../src/desktop/arbiter.ts>)补 `source/phase/reason` 与原错误的可见后缀，保留原句前缀；客户端等待授予失败、先前持租失联、本次被旧 poison 拒绝必须分开。新版 broker 仅在既有 `lost` 消息附确定原因码，旧 broker 缺字段标为 `unknown`，socket close 无 broker 原因时标为未提供，不用 marker 或 PID 猜原因。原因码表示观察到的拒绝分支，不能证明 marker 为何存在或输入已收尾。
- 生产实现归 input-architect（task-139）；[broker 回归](<../../tests/desktopArbiterBroker.test.ts>)、[shutdown 回归](<../../tests/desktopArbiterShutdown.test.ts>)与必要现有 fixture 归 gateway-architect（task-140）；lead 只做架构、文档、整合与独立测试，不写实现。不给新服务、协议 op、观察器、日志系统、恢复入口、class 或 queue；FIFO、授予、取消、release/abandon、poison 置位、dispose 与持久 marker 安全语义不变。
- lead 静态复核发现 held 与 waiters 共存时，等待请求的失败可能覆盖已知持租失联的诊断来源；已退回原作者窄修，并要求真实独占测试 pipe 覆盖此组合与同进程持租 dispose。此时尚未运行本轮门禁，不能把静态发现或原先 792/794 的结果当作本轮通过。
- 两位作者全部冻结后由 lead 统一构建、专项、类型与全量检查；之后仅在当前 DSH profile 按安全边界继续验收，界面仍由用户操作。A7–A16、Q3–Q5 和可信真实输入仍待，未 stage/commit/push，远端仍只允许 fork。
- 13:22 更新：两位作者已冻结，lead 已完成文件层静态核对，含测试 marker 清理的进程退出前置；9 个新增回归尚未运行。用户 Reload 后前台快检恢复，但后台类型检查在启动前 ENOENT、未生成日志；任务结果已收取且无运行中 job。当前停在执行器门禁，不构建、不重试真机、不提交推送，也不以其他执行器旁路；精确错误与后续门禁见[验收记录](<../../artifacts/cyble-validation-20261128/native-launch-1795796755383.md#L40>)。
- 13:30 更新（历史快照）：用户完整重开并 Reload 后，最终前台 diff 格式检查仍 exit 0；唯一后台类型检查再次 killed before exit，结果已收取且日志未生成。当时没有本轮类型/测试通过证据，后续定位与恢复结果以下条为准。
- 14:43 更新：经用户选择只读定位，已证明后台失败由 lead 手写反斜杠字符串丢失分隔符造成相对 cwd；改用 working_directory().cwd 原值后，同一执行器恢复，并非已证实的插件兼容性问题。生产仍由子代理冻结；task-142仅适配 settlement 精确错误断言，task-143仅补既有 Snapshot 测试桩。lead 独立[类型检查](<../../artifacts/cyble-validation-20261128/diagnostic-142-143-typecheck-1795847811936.log>) exit 0、[五文件仲裁专项](<../../artifacts/cyble-validation-20261128/diagnostic-142-143-arbiter-1795847811936.tap#L301-L308>)49/49通过、[构建](<../../artifacts/cyble-validation-20261128/diagnostic-139-143-1795847925095-build.log>) exit 0、[完整测试](<../../artifacts/cyble-validation-20261128/diagnostic-139-143-1795847925095-full.tap#L4849-L4856>)803项中801通过、0失败、2项真机跳过；离线指针绘制15、动画31、生命周期20通过。所有 job 已收取。默认 marker/unknown 未清理，当前 profile 未重试真实输入，A7–A16/Q3–Q5和可信身份验收仍待，尚未 stage/commit/push。

## 40. 阶段提交终审与最新门禁（2026-11-28）

- task-145 / task-146 两份只读终审已收齐；没有执行输入、修改配置或清除未知状态。审查范围内未发现新的输入放行破口，但静态阅读不是实机验收。可信 caller 仅覆盖 native 路线，MCP 仍为 legacy；首版只有全局 FIFO，未实现已隔离跨窗口的执行端并行；生产网页 witness 仍返回未证明同一表面，page_* 无物理点时只能记审计，A16/Q5 不满足。
- 多鼠标开关只控制显示任务及 epoch；关闭显示不等于停止已派发输入，紧急停止仍走既有 DSH 停止路径。硬杀 helper 不能证明按键已松开，unknown/poison 与持久 marker 继续阻断，未新增恢复、解锁或自动重放入口。
- [最新提交前全量](<../../artifacts/cyble-validation-20261128/stage-final-1795849741754-full.tap#L1644-L1669>)为803项中800通过、1失败、2项真机跳过，66911.4438ms；同轮类型检查 exit 0。唯一失败为 computerCdp.test.ts 的断线场景复用30ms请求超时，实际先触发 Page.navigate 无回应，不把此前801通过覆盖成最新绿灯。task-147只修测试时序，原短超时和精确断线断言不放宽。
- 终审另核对到：无坐标新事件沿用上一笔审计坐标，及 depth=0 却非 root 身份仍可进入主思考分支。task-148仅在既有 runtime 与回归内纠正这两处展示状态，不改输入链、仲裁、F1/F2，也不猜测物理坐标或身份。修后由 lead 重新独立门禁。
- 已构建产物的 [npm pack dry-run](<../../artifacts/cyble-validation-20261128/stage-pack-1795849488041.json>) exit 0，140文件，12个关键入口齐全，本机证据禁入项为0；未发布 npm。提交仍使用显式文件清单，排除本机验收截图/日志、浏览器资料及项目卡；最新门禁未绿前不提交推送，远端仍只允许 fork/cyble。

## 41. 冻结后的阶段验证（2026-11-28 15:26）

- task-147将30ms无回应与独立连接断线分开验证，断线场景先等服务端收到请求；[独立十轮](<../../artifacts/cyble-validation-20261128/cdp-147-repeat-1795850330223.tap>)每轮3/3通过，不放宽精确错误断言。task-148拒绝深度0却非root的矛盾事件，且仅认本事件物理坐标，未知坐标置null，保留0与负值；仅修展示状态，不新增输入能力。
- lead独立[相关专项](<../../artifacts/cyble-validation-20261128/stage-147-148-1795850667160-focused.tap#L591-L598>)98/98通过；[类型检查](<../../artifacts/cyble-validation-20261128/stage-147-148-1795850667160-typecheck.log>)与[构建](<../../artifacts/cyble-validation-20261128/stage-147-148-1795850667160-build.log>)均exit 0；[完整测试](<../../artifacts/cyble-validation-20261128/stage-147-148-1795850667160-full.tap#L4867-L4874>)806项中804通过、0失败/取消、2项真机跳过，60989.803ms。F1/F2离线绘制15、动画31、生命周期20通过；103个源码文件在验证前后SHA256完全一致，git diff --check通过。此轮取代§40红灯作为最新门禁，原始失败证据保留。
- [构建后pack干跑](<../../artifacts/cyble-validation-20261128/stage-147-148-1795850667160-pack.json>)exit 0，140文件、597380B、展开1923648B，12个关键入口齐全，本机禁入项0；不发布npm。按显式清单提交103个源码/测试文件及4个设计文档，排除项目卡、本地截图、日志、验收记录和浏览器配置；仅允许推送fork/cyble，不force push。
- 本节冻结时尚未stage/commit/push，后续以实际Git结果为准。这是实现与离线验证的阶段交付，不是G9完成：当前DSH进程早于最新构建，不能假定已加载新ESM；未重试真实desktop/page输入，未清默认marker、reset或杀broker。当前profile的2子1孙、A7–A16、Q3–Q5仍未验收，网页同表面见证/物理指针闭环仍缺失。

## 42. 暂存检查与孤儿租约留证同步（2026-11-28 15:48）

- 首次完整暂存检查发现4个新增测试文件尾部空行；task-149只删除这些末尾空行，lead逐行复核，107个清单文件的暂存区空白检查通过，未夹带项目卡或本地验收数据。
- 此后[完整门禁](<../../artifacts/cyble-validation-20261128/stage-149-1795851496152-full.tap#L2643-L2664>)806项中803通过、1失败、2项真机跳过，28190.622ms。唯一失败是disposed-held回归在客户端已收到orphan拒绝后，独立stdout留证尚未到达便断言lost条数；本轮取代§41绿灯成为当时最新状态，提交推送保持暂停。
- task-150仅修[既有回归](<../../tests/desktopArbiterBroker.test.ts#L925-L979>)：从第二笔真实acquire取得socket与request id，使用现有有界Tail.next等待该socket的out/lost；lost报文不带id，不能伪造。继续精确断言orphan、lost恰1、grant恰1、该socket/request从未获grant、work未执行及无abandon。没有新增sleep、放宽错误、修改fixture/生产/仲裁语义。
- 本节记录于修正冻结、独立复验尚未完成时；后续必须连续10轮broker专项，再以107文件SHA256、类型、构建、完整测试和pack边界为门禁，通过后仅按显式清单阶段提交至fork/cyble，提交结果以Git为准。未重试真实desktop/page输入，也未清默认marker/unknown；A7–A16与Q3–Q5仍未验收。

## 43. 子 Agent 接管时序的最小修复边界（2026-11-28 18:30）

- 用户已选择“实施最小修复，再继续真实验收”；仅允许现有 native 网关与对应回归的最小修改，lead 只负责架构、文档与独立验证，子 Agent 实现。此选择不授权清默认 marker、reset unknown、杀 broker、改 profile 或新增服务。
- 当前宿主 0.2.2-rc.5 的真实顺序为 agents.create 内 serial agent/created → create 返回 → manager.resident.set → 非等待 subagent/start；旧网关在 created 中调用 rootOf，delegated Agent 的正式归属尚未建立，失败后没有再次接管。该源码链已双人独立核对，当前实例仍缺日志关联，不能称实机根因已证或 P1 通过。
- 进一步核对发现，宿主先 tools.resolve 再 agent/pre-step，因此 pre-step 不是首轮 schema 的准备屏障；created 内等待 subagent/start 又会与 create 返回互相阻塞。这两条路线均不采用。
- 候选最小契约：created 完成 ComputerUse 与 agent-scoped definitions 的注册；未绑定状态不构造冒名 trusted caller、不发布 actor、不执行。实际调用以精确 exec.agent、live registry 和同步 rootOf 证明正式根后，一次性绑定 root/caller；之后根变化仍拒绝，不从 header 推根，不定时重试，不新增队列或事件。只有实现与回归完成并通过独立门禁后才能称落地。
- 保留 F1/F2 绘制与补间、F3 FIFO/unknown/marker 与错误诊断、F7 身份及物理点守卫。离线门禁为 typecheck、build、native 相关专项及全量；当前 DSH 重载由用户手动，真实 2 子 1 孙、A7–A16、Q3–Q5 仍待。

## 44. Lazy 身份绑定修复的独立门禁（2026-11-28 19:20）

- task-155 仅修改[native 网关](<../../src/native-tools.ts#L784-L847>)：created 时先创建并注册 agent-scoped 工具；delegated root 尚未由同步 `rootOf` 解析时保持 identity=null，不冒认 caller、不发布 actor、不执行；首次通过精确 `exec.agent`、live registry、同步 `rootOf`、signal/halted 后一次性绑定 root/caller 并发布，绑定后根变化仍以 `TOOL_ROOT_CHANGED` 拒绝。
- task-156 仅修改[native 回归](<../../tests/nativeTools.test.ts#L1648-L1876>)，覆盖未绑定拒绝、首次并发绑定一次、root 变化、2 子 1 孙身份、工厂晚回、拒绝 runtime、overlay 晚加载与取消/停下；此前一次测试夹具误传 AbortController，已改为 `.signal` 后独立复跑。
- 独立门禁：[最终 typecheck](<../../artifacts/cyble-validation-20261128/lazy-155-156-final-typecheck.log>) exit 0；[native 专项](<../../artifacts/cyble-validation-20261128/lazy-155-156-rerun-1795864553250.tap#L61-L68>) 60/60 通过；[build](<../../artifacts/cyble-validation-20261128/lazy-155-156-build-1795864657284.log>) exit 0；[全量](<../../artifacts/cyble-validation-20261128/lazy-155-156-full-1795864747203.tap#L843-L850>) 814 项、812 通过、0 失败/取消、2 跳过，49691.5195ms；跳过仍为 Edge/微信 live 项。git diff --check 通过。
- 以上均为离线/假宿主或既有测试环境证据，不是当前 DSH 真机输入；未清默认 marker、未 reset/杀 broker，当前 profile 的 2 子 1 孙、A7–A16、Q3–Q5 仍待用户手动重开后验收。

## 45. 真实 move 首次触发横幅独立编译阻断（2026-11-28 20:55）

- 用户手动放开孙 Agent 深度后，当前 profile 已创建两名直接子与一名孙 Agent，正式桌面工具均 READY、各自 open+shot 返回空白记事本；这不等于可信输入/指针联动通过。
- 唯一后续 move 在同一 run_code 的 open 成功后返回 C# 编译错误：Sign 的 `Desk.Aborting = true;` 无法解析；没有移动成功或后截图证据，整轮停测并关闭 multi_mouse。详见[当前 profile 报告](<../../artifacts/cyble-validation-20261128/live-2c1g-20261128-1951/lead-report.md#L19-L27>)。
- 静态边界为两个独立 Add-Type 编译单元。task-160 仅改 win32 助手：保留 volatile Aborting 与 Stopped 热路径，由 Desk.MarkAborting 同步写标记，Sign 用 CLR Action 由 PowerShell 在 signLoaded 之前显式绑定；不使用跨 UI 线程脚本块，不以异步 Emit 替代本地停止。
- task-161 独立补生产编译块与真实 CLR 绑定/同步取消的离线行为回归。lead 只做架构、文档、diff 审核及独立运行；不清 marker/reset unknown/杀 broker/改 profile/新增服务。F1/F2/F3/F7/F8 保留。
- 本节初稿为 20:55 的实施中状态；最终离线门禁见下一节。2 子 1 孙输入、A7–A16/Q3–Q5 仍未验收。

## 46. Sign 独立编译与同步取消修复的最终门禁（2026-11-28 Asia/Shanghai）

- task-160 生产补丁仅在 [win32 助手](<../../src/desktop/win32.ps1#L35-L41>) 增加 Desk.MarkAborting、Sign.Abort，并在 Sign 编译后以纯 CLR Delegate.CreateDelegate 绑定；Halt 在视觉工作前同步置位 volatile 停止标志，不以异步消息或 PowerShell 脚本块替代。不改 FIFO、unknown 阻断、marker 或 profile。
- task-161 的 [离线夹具](<../../tests/fixtures/desktop-sign-compile.ps1>) 按生产顺序独立编译真实 Desk/Sign C#，验证委托目标与 CLR 线程调用、Halt 的同步停止及 ResetAct。首两轮夹具分别遗漏 PowerShell 的 MethodInvocationException 包装和本地化栈前缀；只精确修正这两处，保留 NullReferenceException 类型、Sign 视觉方法帧、Aborting=true、active=false 和 CLR 线程断言。额外根因检查一度用了非测试指定的外层 shell，Dictionary 引用错误不代表生产失败；显式 Windows PowerShell 5.1 证实编译通过。
- 独立 [横幅专项](<../../artifacts/cyble-validation-20261128/sign-160-161-locale-1795872553180-special.tap#L10-L18>) 6/6 通过、0 失败/跳过；[最终 typecheck](<../../artifacts/cyble-validation-20261128/sign-160-161-locale-1795872553180-typecheck.log>) exit 0；[build](<../../artifacts/cyble-validation-20261128/sign-160-161-1795872688623-build.log>) exit 0。
- [最终全量](<../../artifacts/cyble-validation-20261128/sign-160-161-1795872688623-full.tap#L844-L851>) 815 项、813 通过、0 失败/取消、2 跳过，50760.9453ms。跳过为 Edge/微信 live 测试；绘制 POINTER_RENDER_OK 15、动画 POINTER_ANIMATION_OK 31、生命周期 POINTER_LIFECYCLE_OK 20 通过。F3 的 orphan/marker/unknown 阻断、F7 的矛盾身份拒绝与无点坐标、F8 的 lazy 身份绑定相关回归在同轮通过；这不是当前宿主真机验收。
- lead 只审查、文档和独立测试，实现全部由上述子 Agent 编写。阶段提交仅含生产助手、专项测试、离线夹具和本方案；本地项目卡/验收目录不夹带。真实桌面尚未恢复输入，multi_mouse 已关闭，默认 marker/unknown 未清理；下一步须确保当前宿主加载修复，再继续原 2 子 1 孙及 A7–A16/Q3–Q5 验收。

## 47. 覆盖层既有启动链的最小可观察性修正（2026-11-28 Asia/Shanghai）

- 用户选择‘修正既有错误回传并补挂载回归（推荐）’。本轮只调整[现有多指针入口](<../../probes/desktop-multi-pointer/index.mjs>)的apply/effect启动与必要回滚，及[挂载回归](<../../tests/desktopMultiPointer.test.mjs>)；不新增service、observer、probe或日志系统，不改profile、输入仲裁、marker、native身份或renderer。
- task-164由input-architect写生产、task-165由gateway-architect写测试，写域不重叠；lead只负责契约、文档、diff与统一离线门禁。两作者不运行命令/测试或电脑输入，先交契约再编辑。
- 已证的静态缺口是detached启动Promise失败被本地catch吞，apply未返回该链，因而active清单不证明writer/helper就绪；当前实例实际失败分支仍未知。本轮先使现有初始化失败可见，不能提前称覆盖层或真机验收已修复。
- 保留F1/F2造型与200ms动画、F3 FIFO/unknown/marker、F7身份/物理点、F8 lazy caller及F9同步取消；覆盖built-only失败不启动、成功挂载与卸载、初始化中卸载不复活、部分失败回滚及单写者。待文件冻结后由lead运行typecheck、专项、build、全量；当前profile重载仍由用户手动。
- lead已批准的具体形态：apply同步通过ctx.effect登记幂等teardown，再直接返回原动态导入/校验/mount启动Promise；失败走同一回滚并拒绝，卸载后晚到结果不复活。拒绝新增config.modules/config.spawn生产测试注入口；回归只在测试侧隔离依赖、执行从生产文件读取的启动正文。
- 本轮保留既有helper spawn/重启及首flush、订阅等best-effort行为；这不构成helper健康或覆盖层ready保证。必要部分失败回滚必须身份守卫且不能因提前清理而删除未创建、非本实例所有的目录。

## 48. 启动链可观察性修正：最终离线门禁（2026-11-29 Asia/Shanghai）

- task-164 冻结生产改动：`apply` 同步注册幂等 teardown，并返回原启动 Promise；built 模块导入/导出、runtime 或必要 mount 失败会回滚并向宿主拒绝，卸载后晚到结果不再挂载。helper 启动/重启及首 flush、订阅仍保留既有 best-effort，不将其描述为 ready。
- task-165 在隔离临时目录中读取并执行生产入口正文，只替换 `spawn` 与 `tmpdir` 导入到假模块；14 个启动/卸载用例覆盖 disabled、import/export/runtime/writer/mount 失败、单写者、清理、卸载竞态及状态目录保留。
- 最终 [`npm run typecheck`](<../../artifacts/cyble-validation-20261129/startup-164-165-rerun-1795920502361-typecheck.log>) exit 0；五文件专项 [`160/160`](<../../artifacts/cyble-validation-20261129/startup-164-165-rerun-1795920502361-targeted.tap#L967-L974>)；`npm run build` exit 0；[全量](<../../artifacts/cyble-validation-20261129/startup-164-165-final-1795920547652-full.tap#L5005-L5012>) 829 项、827 pass、0 fail/cancel、2 skip，45,659.3627 ms。跳过项为 Edge 与微信实屏测试。全量同时报告 `POINTER_RENDER_OK 15`、`POINTER_ANIMATION_OK 31`、`POINTER_LIFECYCLE_OK 20`。
- 验证进程未设置 `ECU_EDGE_TEST`、`ECU_DESKTOP_TEST`、`EVOLUTION_CU_BROKER_PIPE`、`EVOLUTION_CU_ARBITER`；未执行桌面/网页输入，未证明当前宿主 writer/helper 或真实指针可见。真实 2 子 1 孙、A7–A16、Q3–Q5 仍未验收；须由用户按既有 C18 手动重开当前 DSH 后再继续。

## 49. 真实启动错误：Cordis 上下文所有权兼容（2026-11-29 Asia/Shanghai）

- 用户在重开后提供 host/startup fatal：`cannot get property "pointerWriter" without inject`，栈指向 [fc04bd9 原入口第182行](<https://github.com/thefreedoomdoor/evolution-computer-use-win/blob/fc04bd9466509374e72f33cc856f4865a3411813/probes/desktop-multi-pointer/index.mjs#L182>)。这确认本次宿主的首个挂载失败点，不倒推其它宿主代际，也不证明所有覆盖层问题均已定位。
- 已安装 Cordis 的上下文代理对未声明属性读取报 `without inject`、赋值报 `without provide`；入口不应以 `ctx.pointerWriter` 存放私有状态。上一轮挂载夹具使用普通对象，未覆盖这一宿主约束；离线绿不构成真实挂载通过。
- 用户选择“实施这处最小修正并补受限上下文回归（推荐）”。task-166 仅修[既有入口](<../../probes/desktop-multi-pointer/index.mjs>)，删除非法上下文存取，复用原 runtime/module 单写者守卫和 attachPointerWriter，并在重复挂载告警中使用核心 logger；task-167 仅修[挂载测试](<../../tests/desktopMultiPointer.test.mjs>)，受限上下文拒绝并记录非法 get/set，检查成功、重复挂载、失败与卸载全路径无越界访问。
- lead 仅契约、文档、审查和统一门禁；两作者不执行命令、测试或桌面/网页输入。不新增服务/inject/observer/probe/日志系统，不修改 profile/arbiter/marker/native/renderer；保留 F10 错误回传和卸载安全、F3/F7/F8/F9 行为。本节记录实施准备时状态；最终门禁见下一节，未恢复真实输入。

## 50. Cordis 上下文兼容修正：最终离线门禁（2026-11-29 Asia/Shanghai）

- task-166 冻结[生产入口](<../../probes/desktop-multi-pointer/index.mjs#L179-L295>)：完全移除 `ctx.pointerWriter` 的读取、赋值与清理，仅保留原 `runtime[WRITER_OWNER]`、`moduleWriter` 及身份守卫清理；两条重复挂载告警改用已安装 Cordis 支持的核心 `ctx.logger.warn`。启动 Promise 回传、失败回滚、目录删除边界及晚结果不复活不变。
- task-167 的[受限上下文夹具](<../../tests/desktopMultiPointer.test.mjs#L778-L846>)执行生产正文，仅替换原有 spawn/tmpdir 两个依赖；未知 get/set 按真实报错记录并拒绝，正常生命周期在卸载后断言零非法访问，故 safeCall 吞错也不能掩盖。保留原 14 个 lifecycle 用例，补[代理负例](<../../tests/desktopMultiPointer.test.mjs#L981-L1041>)和[moduleWriter 守卫](<../../tests/desktopMultiPointer.test.mjs#L1227-L1253>)；不将该夹具称为真实 Cordis 宿主启动测试。
- lead 独立 [`npm run typecheck`](<../../artifacts/cyble-validation-20261129/cordis-166-167-1795922819844-typecheck.log>) exit 0；[五文件专项](<../../artifacts/cyble-validation-20261129/cordis-166-167-1795922819844-targeted.tap#L167-L174>) 162/162、0 fail/cancel/skip，1502.7873 ms。[build](<../../artifacts/cyble-validation-20261129/cordis-166-167-final-1795922938553-build.log>) exit 0；[全量](<../../artifacts/cyble-validation-20261129/cordis-166-167-final-1795922938553-full.tap#L860-L867>) 831 项、829 pass、0 fail/cancel、2 skip，29415.7444 ms。日志沿用 .tap 扩展名，本轮实际为 Node spec reporter，统计以日志原文为准。
- 跳过仍为 Edge 实机与微信实屏；同轮输出 `POINTER_ANIMATION_OK 31`、`POINTER_LIFECYCLE_OK 20`、`POINTER_RENDER_OK 15`。F3/F7/F8/F9 相关回归包含在全量，未变更其实现或削弱断言。
- 四个 live/override 环境变量未设置，未启动真实 helper 或发桌面/网页输入，未修改 profile、清 marker/reset unknown/杀 broker。离线门禁不证明当前 DSH 重开成功、writer/helper 健康、应用响应或指针可见性；真实 2 子 1 孙、A7–A16、Q3–Q5 仍待用户按 C18 手动重开后继续。

## 51. 用户三项整改：测试收尾、主思考可见和1200ms（2026-11-29 Asia/Shanghai）

- 用户已选择“修正三项，并清理本轮测试窗口”，补间明确为1200ms，并说明主思考框是在电脑操作仍进行时消失。brief rev90 新增 A17/A18/A19，Q6/Q7/Q8 已记录；不替代或降低 G9/A7–A16/Q3–Q5。当前真实多Agent、实屏布局及60fps仍未完成。
- 测试收尾只关本轮确认新开的窗口，用户已有窗口、未保存内容或归属不明先停。2026-11-29T11:03:35.9765983Z 只读进程快照中 Notepad、Calculator、charmap 合计0；没有执行关闭，不将零残留说成由lead清理。下一次真实测试登记新窗口身份并在finally进行安全收尾，不用批量kill。
- task-176 input-architect 最终实际写域收窄为[activity](<../../plugin/lib/activity.mjs>)，不改runtime/overlay桥：子Agent desktop/page_*在途要保留唯一主思考框，不引入子思考；结束后30秒无电脑操作仍收起，普通工具/文本不能续命或反复复活。active multi且可信rootOf匹配时，首次子操作也可建立空根框，只用真实root session/phase，root无turn可未知，绝不把child.turn/text冒作主对话；同root跨turn不丢在途计数，显式off/换epoch即时隐藏且旧finally不复活。当前静态缺口不是当次实屏根因的证明。
- task-177 pointer-writer 仅修[writer](<../../src/desktop/pointerState.ts>)、[既有renderer](<../../scripts/windows-takeover.cs>)、[挂载入口](<../../probes/desktop-multi-pointer/index.mjs>)：派出、所有真实move/drag及正常归并1200ms，正常结束不截断在途动画；显式off/紧急停止即时。不得以16ms重复重开1200ms导致永不到达，也不能仅改默认值而保留progress采样差缩短时长。
- task-178 gateway-architect 仅写必要既有tests/fixtures；主思考生产与黑盒回归已获准开工，动画按v2加lead八项最终收紧也已批准实施。复用真实writer/Animator和假时钟，覆盖首次只有child动作无root流、在途跨30秒、两子重叠、同root跨turn不丢在途、最后完成后空闲收起、非电脑工具不续、旧finally不复活，以及1200ms中途/截止/完工/归并/重定向/旧epoch/off/unload。
- lead只架构、文档、审查和独立门禁；所有实现由子Agent编写。保留F1造型、F2单调deadline/忙帧合并/持久DIB、F3 unknown/FIFO/marker、F7/F8可信身份、F9紧急停止、F10挂载所有权。19:37 lead对冻结activity v1实际运行18项黑盒：16通过、2失败，复现旧finally误减新owner在途计数、普通新回合重置空闲起点；已交原作者窄修，严格根身份守卫不冒称历史根因。完整typecheck/build/full尚未运行，不复用上一阶段绿作为新证据；通过后仅推fork。
- 动画最终契约已批准：每个当前1200ms段保持原截止、终点和行进方向，期间仅覆盖一个latest真实目标，latest回当前终点也必须覆盖旧pending；段末如仍不同再走完整1200ms。正常归并等renderer实际末段结束，再新采真实cursor并归并1200ms；取cursor失败只终止该可视Motion并保退役水位，不用旧点冒充当前鼠标。
- writer文档新增顶层revision，空clear也递增并flush；库默认releaseSettleMs为0保兼容，正式入口统一默认1200ms（不被progress/evt.motionMs缩短），release行留3960ms。自然sweep缺行由renderer保留ghost并按正常release收尾，空表只hide不清身份水位；revision变更、文件消失或明确off/卸载才hard-clear。Settled不参与可见/动画活跃判断，新lifetime不得复活旧key。
- 短工具首次读到release时，按行内可信真实末目标与renderer当时真实cursor先派出再归并；Sync可接同key两请求，但渲染可视列表同key只画一次。所有实现仍在既有writer/入口/Animator中，不增服务、队列、observer或ack。
- 下一次真机GO必须包含同一测试回合的安全收尾：先登记本轮新窗口身份和前后应用响应，再用正式desktop工具关闭该测试窗口；遇归属变化、未保存提示、unknown或无法确认目标即停止并报告，不批量kill、不关闭用户旧窗口、不以脚本路径代替真实工具动画。
- 主框最终冻结为SHA256 `63C8AE852D61511B61E538ACF981B742BBB042138400848DB4AFB53A0E2F0C83`，严格核对root对象id与session.id后才读取其phase；旧普通child finally捕获固定holder，普通新turn沿用电脑最后完成的空闲起点。lead独立[主框绿测](<../../artifacts/cyble-validation-20261129/thought-176-178-green-1795952518337.tap#L25-L32>)20/20通过、0失败/取消/跳过，438.4729ms；不外推为A18真机通过。
- 原生动画前置[绘制检查](<../../artifacts/cyble-validation-20261129/animation-177-render-preflight-1795952755558.tap#L5-L15>)实际exit1，Add-Type将未赋值的Motion.PathStartMs警告视为编译错误，像素断言尚未执行；只授权原作者删除无引用字段的编译窄修，不降低编译器或断言。静态另发现release-first复制opacity0、最终透明帧可能被早退略过、自然缺行ghost缺退役水位，交gateway用生产算法补红测后再窄修。完整类型、构建、全量与真机仍未通过。
- 动画红测更新：编译窄修后离线绘制15通过；正式动画/lifecycle双runner为0/2，独立固定Windows PowerShell逐方法诊断46/55（9失败）。release-first透明与终帧遗漏已实测，真正“未见release的自然缺行”须补红测；静止方向/真实Path能力不删除，旧立即retarget与立即删除内部预期仅按已批准完整段/退役契约精确改测。
- 20:14 lead独立[三边界红测](<../../artifacts/cyble-validation-20261129/animation-177-178-three-boundaries-1795954391790.json>)0/3通过，实际确认release-first透明、末帧缺信号，以及从未见release的自然缺行ghost完成后旧spawn重新可见；因此已给原作者一次统一窄修GO并让独立测试作者并行更新契约冲突的旧预期、保shortest-arc/Path原断言。生产和测试冻后再进行整轮门禁，禁止把这次失败或先前绘制通过写成1200ms真机通过。

## 52. 2026-11-29 最终离线门禁与跨快照生命期防线

- 本轮主框最终20/20通过；首轮typecheck exit 0。十文件专项实际196项、195通过、1失败；原生逐方法独立诊断60项、58通过、2失败（OpenForms=0），不是实屏或60fps验收。证据：[首轮专项](<../../artifacts/cyble-validation-20261129/display-176-178-1795955940683-targeted.tap#L209-L216>)、[逐方法诊断](<../../artifacts/cyble-validation-20261129/animation-177-178-final-methods-1795956280548.json>)。
- 两处失败均已核对为测试预期/前置错误：当前段0→135°/200ms的t150值为101.25°，不是135°；首次无HasFrom目标按既有规则直接出现，必须先建立真实运动再断言Clear即时隐藏。原作者只修测试，未降低容差、清空断言或后续落点/方向要求。
- 随后复测job `pwsh-abd93b1432174dca`在Assert-Frozen拒绝测试文件哈希，npm用例尚未执行，也未生成专项日志；实际字节指纹复核生产未变，不将启动前守卫失败记作新功能测试失败。
- 独立只读task179确认revision变化/文件缺失硬清空与自然ghost连接；另指出当前快照最高life不等于持久水位。高life行自然移除后，第一次迟到的低life有条件被store接受，并在native倒替尚未完成的高life ghost。仍属待回归复现，不称历史实屏根因；task178只补store与真实Animator两个假时钟case，task177先保持生产冻结，实际红后才极窄修复。
- 保留正常1200ms派出/移动/归并、single-latest有界段、显式off/stop即时清空、输入FIFO/unknown与可信身份边界；无新队列/服务/观察器。全量、构建、当前profile三项复测与本轮新窗实际关闭仍待完成。
- 21:05更新：lead独立[跨快照红测](<../../artifacts/cyble-validation-20261129/lifetime-177-178-red-1795957234496.tap#L56-L77>)实际53项、51通过、2失败，0取消/跳过，3142.3858ms。store在高life行已sweep为空后接受首次低life1；原生按顺序走到最后第40个方法时，低life替换尚未归并的高life ghost。由此两层缺口均已复现，不再只是静态假说，但仍不称历史实屏消失根因。
- 原作者只获准窄修writer和现有Animator：每个agentId保存最高已接受的有限数字life，替换或建行前拒旧，真正接受后才记；store按既有clear边界保留、native明确Clear重置，自然sweep均保留。无水位淘汰、无无坐标ingest抬水位、不改Supersedes/帧消费/输入时序。水位随曾接受agentId数量增长，不是按帧增长；globalThis lifetime槽只保证同realm单调，跨realm及真实宿主HMR边界未在本轮验收。测试、主框与挂载入口继续冻结，修后再独立重跑。

## 53. 三项整改最终离线门禁与阶段交付（2026-11-29）

- 最终[typecheck](<../../artifacts/cyble-validation-20261129/display-176-178-final-1795957825818-typecheck.log>) exit 0；十文件[专项](<../../artifacts/cyble-validation-20261129/display-176-178-final-1795957825818-targeted.tap#L211-L218>)197项全部通过、0失败/取消/跳过，2411.5928ms。原生动画40、生命周期21、绘制15均通过；主框20项也在专项和全量中通过。
- 安全核实可再生构建目录后串行[build](<../../artifacts/cyble-validation-20261129/display-176-178-final-1795958009705-build.log>) exit 0，再跑[全量](<../../artifacts/cyble-validation-20261129/display-176-178-final-1795958009705-full.tap#L876-L883>)847项：845通过、0失败/取消、2项实屏跳过，30928.9683ms。生产与测试运行前后十份字节指纹一致，所有后台结果已收取。
- lead已完整终审四生产与六测试的最终差异，task-176/177/178/179交付与独立只读报告均已收齐；所有实现由子Agent编写。F1造型/绘制、F2单调截止/真实Path/忙帧/持久DIB、F3仲裁unknown/FIFO/marker、F7/F8可信身份、F9紧急停止、F10挂载所有权相关回归随全量通过，不外推为真机操作或60fps证据。
- 本轮离线实现：电脑/page在途计数保留唯一根思考框、最后操作结束后30秒收起且普通流不续命；正式视觉派出/移动/归并默认1200ms，当前段固定截止并仅合并一个latest目标，正常结束等待末段后采新cursor归并，显式off/stop即时清除。release-first、最终擦除与跨快照生命期两层防线已走过红绿回归。
- A17安全关闭本轮新窗、A18主框实屏、A19真实工具1200ms仍待用户手动重开后的复测；完整G9/A7–A16/Q3–Q5及严格像素60fps仍未通过。本轮未新开或关闭任何测试应用，先前零进程快照不声称由lead清理。阶段提交只包含本轮11份已审tracked文件，只推用户指定fork，不含本地项目卡、验收附件或用户数据。

## 54. native 传输下主思考浮窗未启动（2026-11-30 Asia/Shanghai）

- 当前真实 DSH profile 配置为 `toolTransport: native`。只读定位确认 [插件入口](<../../src/plugin.ts#L110-L130>) 的 native 分支安装网关后直接 return，未调用 `startThoughtOverlay`；该启动器此前只存在于 [CLI/MCP 路径](<../../src/cli.ts#L181>) 和 [overlay 实现](<../../src/desktop/overlay.ts#L189>)。因此 `activity.json` 持续更新但没有任何进程读取它并启动 `scripts/windows-takeover.ps1`，右上角主思考框完全不出现。
- 本轮只修启动链，不改思考框视觉、activity 统计、multi-mouse runtime 或 overlay helper。task-181 仅改 `src/plugin.ts`：native 分支按设置插件的 `defaultDataDir()` 规则（`EVOCU_DATA_DIR` 或 `~/.evolution-computer-use`）解析 `activity.json`，默认启动，`overlayEnabled:false` 不启动，并把 `overlay.stop()` 与 `gateway.dispose()` 放入同一 `ctx.effect` 卸载链。task-182 仅改 `tests/nativeTools.test.ts`：旧 native transport 用例显式关闭浮窗，新增受控回归验证默认启动会生成 `overlay.lock`、dispose 后释放且不弹真实浮窗。
- 该修复只解释“主思考框为何完全不存在”，不证明 A18 实屏通过，也不改变 A17 新窗安全关闭、A19 真实 1200ms、完整 G9/A7–A16/Q3–Q5 的验收状态。实现与测试均由子 Agent 编写，lead 只做契约、文档和独立门禁。
- 2026-11-30 本地门禁：`npm run typecheck`、`npm run build` 均 exit 0；[nativeTools.test.ts](<../../tests/nativeTools.test.ts>) 61/61 通过；全量 848 项 846 通过、0 失败、2 个既有实屏 live 用例跳过。日志见 `artifacts/cyble-validation-20261130/overlay-181-182-typecheck.log`、`overlay-181-182-native.tap`、`overlay-181-182-full.tap`。以上仍不等同于 A18 实屏或完整 G9 验收。
- 阶段提交 `8b8c3005178360632cac5da269acdebf29c1c0b5`（`fix(plugin): start thought overlay in native transport`）已只推 fork 的 `cyble` 分支，`LOCAL_HEAD=REMOTE_HEAD`、tracked 工作区干净。下一步仅由用户手动完整重开 DSH 以加载新 `lib`，再由 lead 只读复测 A18 主框实屏。

## 55. native 裸工具名不匹配导致 activity 不 active（2026-11-30 Asia/Shanghai）

- 用户完整重开当前 DSH 后（GUI `http://127.0.0.1:13930`，宿主 PID 1788），native 浮窗启动链已实际生效：宿主子进程同时运行 `scripts/multi-pointer.ps1` 与 `scripts/windows-takeover.ps1 -CancelEvent ...`。但 live-bind-a 一次真实 open Notepad 加 6 次 move 全部成功期间，[activity.json](<C:/Users/freezingcold/.evolution-computer-use/activity.json>) 始终 `active:false`，[PID 988 窗口采样](<../../artifacts/cyble-validation-20261130/three-fixes-2026-11-30T0400/a18-window-samples.log>) 的 1097 条记录里可见顶层窗口数始终为 0。
- 只读定位到工具运行时 [pipeline.js](<D:/harness-desktop/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-tools/lib/pipeline.js#L293-L310>)：`createExecution(exec)` 使用 `exec.name`，即注册时的调用名。native 网关在 [native-tools.ts](<../../src/native-tools.ts#L880-L882>) 注册的是裸名 `desktop`/`desktop_mode`/`page_*`，不是 MCP 前缀名；而 [activity.mjs](<../../plugin/lib/activity.mjs#L29>) 的 `DESKTOP_TOOL`、`shortName`、`actionLabel` 与 `isPage` 只识别 `mcp__...` 或包名前缀，因此真实的 native 电脑操作不会写入 `activity.json`，主思考框没有活动可显示。
- 另一个独立事实：[multi-mouse-mode.json](<C:/Users/freezingcold/.evolution-computer-use/multi-mouse-mode.json>) 中当前根的多鼠标开关为 `enabled:false`，所以该轮 pointer-state 为空首先是多鼠标模式未开启，不是活动写入或指针链故障；两者不能混为一谈。
- 最小修复由 task-183（仅 `plugin/lib/activity.mjs`）与 task-184（仅 `tests/activityMultiThought.test.mjs`）负责：精确匹配裸名，不放宽到任意名称或后缀，保留原前缀路径、FIFO/身份/marker/多鼠标安全；测试必须覆盖裸 `desktop`、裸 `page_click` 及无关裸名反例。
- 2026-11-30 本地门禁（lead 独立执行）：`node --check plugin/lib/activity.mjs` 通过；`npm run typecheck`、`npm run build` 均 exit 0；[activityMultiThought.test.mjs](<../../tests/activityMultiThought.test.mjs>) 23/23 通过；[全量](<../../artifacts/cyble-validation-20261130/activity-183-184-full.tap#L25-L27>) 851 项 849 通过、0 失败、0 取消、2 个既有实屏 live 用例跳过，新增三条裸名用例通过。日志：`artifacts/cyble-validation-20261130/activity-183-184-typecheck.log`、`activity-183-184-targeted.tap`、`activity-183-184-build.log`、`activity-183-184-full.tap`。
- 阶段提交 `858b48ebfde0f88b7fb07f9c111ea564f484dff9`（`fix(plugin): match bare native tool names in activity`）已只推 fork 的 `cyble` 分支，`LOCAL_HEAD=REMOTE_HEAD`、tracked 工作区干净。下一步由用户手动完整重开 DSH 加载新 `lib`，再由 lead 只读复测 A18 主框实屏；A18 实屏仍未验收。

## 56. 子 Agent 根解析缺失导致 activity 不 active（2026-11-30 Asia/Shanghai）

- 用户再次完整重开（GUI `http://127.0.0.1:10949`，宿主 PID 2856）后，live-bind-a 的一次真实 open Notepad、6 次 move、状态读取和 close 全部成功，且 [pointer-state-2856.json](<C:/Users/freezingcold/.evolution-computer-use/pointer-state-2856.json>) 与 [companion-live.json](<C:/Users/freezingcold/.evolution-computer-use/companion-live.json>) 都有该子 Agent 的指针和投影；但 1875 条窗口采样中 `activity.active` 始终为 false，PID 4328 也没有可见顶层窗口。同一宿主上 lead 直接执行 open/move/close 时，activity 立即 active，采样看到右上主思考框 `2180,70,360,240`、左侧审计框 `1754,70,420,340` 和横幅；说明启动链和窗口渲染可用，缺口仅在子 Agent 事件没有解析到根会话。
- [activity.mjs](<../../plugin/lib/activity.mjs>) 原 `rootIdOf`/`rootAgentOf` 在 `ctx.subagents.rootOf` 不可用或抛错时退回 `session.id`，直接子 Agent 于是得到 child session id，与 multi-mouse 选中的 root session 不一致；[官方 subagent 实现](<D:/harness-desktop/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-subagent/lib/index.js#L541-L553>) 的 `headerAncestors` 是用 `agent.session.header.origin === 'subagent'` 和 `parentSession` 沿父会话向上遍历。
- task-185（input-architect）仅改 `plugin/lib/activity.mjs`：优先使用 `ctx.subagents.rootOf(agent)`；失败时只沿 `header.origin === 'subagent'` 的 `parentSession` 链最多 8 层用 `ctx.agents.get` 找父，父无 id 就不伪造 root；普通根保留 session 回退。task-186（gateway-architect）仅改 `tests/activityMultiThought.test.mjs`，从 23 例增到 25 例，覆盖 rootOf 缺失和抛 `UNAUTHORIZED` 两种直接子 Agent 路径，并断言 activity 使用 root-1、indicator 为 true、不泄露 child thinking。
- 2026-11-30 lead 独立门禁：`npm run typecheck`、`npm run build` 均 exit 0；`tests/activityMultiThought.test.mjs` 25/25 通过；全量 853 项 851 通过、0 失败、0 取消、2 个既有实屏 live 用例跳过。日志：`artifacts/cyble-validation-20261130/rootresolve-185-186-typecheck.log`、`rootresolve-185-186-targeted-2.tap`、`rootresolve-185-186-build.log`、`rootresolve-185-186-full.tap`。该修复仍不等同于 A18 实屏验收；需要用户再次完整重开 DSH 后复测。

## 57. runtime action 订阅补上子 Agent 活动唤醒（2026-11-30 Asia/Shanghai）

- 用户在 GUI `http://127.0.0.1:9116`（宿主 PID 9736）重开后，live-bind-a 做了一次真实 open Notepad、6 次 move、状态读取和 close，全部成功并生成 [pointer-state-9736.json](<C:/Users/freezingcold/.evolution-computer-use/pointer-state-9736.json>)；但 1919 条窗口采样里 `activity.active` 始终为 false，PID 33032 无可见顶层窗口。同一宿主 lead 直接 open/move/close 时 activity 变 active，采样可见右上主框 `2180,70,360,240`、左侧审计框 `1754,70,420,340` 与横幅。
- 这说明启动链和窗口渲染可用，缺口在子 Agent 动作没有进入 activity。多鼠标 runtime 已通过 `publishAction` 收到该子动作并写入指针文件，但 [activity.mjs](<../../plugin/lib/activity.mjs>) 此前只订阅 runtime 的 `mode`，没有订阅 `action`；因此即使 `tools/execute` 的子事件没有到达全局监听，活动也没有第二条可信来源。
- task-187（input-architect，仅 `plugin/lib/activity.mjs`）新增 `childOps` 与 `RUNTIME_DONE_PHASES`：订阅 runtime `action`，只接受 selected+enabled root、`depth > 0`、`agentId !== rootId`、带 `requestId` 的子动作；非终止 phase 只在同一 `requestId` 首次出现时 `ensureRootHolder` 后 `beginRootOp(holder, false)`，终止 phase 才配对 `endRootOp` 并删除记录。只唤醒 root holder，不写 child 文本、不把 child 当 root，不改 FIFO/unknown/marker/身份安全；卸载时同时退订 mode/action 并清 `childOps`，不 dispose 共享 runtime。
- task-188（gateway-architect，仅 `tests/activityMultiThought.test.mjs`）把回归从 25 例增到 28 例：dispose 用例改为断言两个监听都退订且共享 runtime 不被 dispose；新增子动作首次唤醒 root 框且不泄露 `CHILD-SECRET`、同一 request 多 phase 只计一次且 DONE 后仍按 30 秒规则收起、depth 0 / 自指 root / 非选中 root / 空 requestId / 空对象等反例永不唤醒。全部为 fake runtime 与 fake clock，无真实输入。
- 2026-11-30 lead 独立门禁：`npm run typecheck` exit 0；活动专项 28/28 通过；`npm run build` exit 0；全量 856 项 854 通过、0 失败、0 取消、2 个既有实屏 live 用例跳过。日志：`artifacts/cyble-validation-20261130/action-187-188-typecheck.log`、`action-187-188-targeted.tap`、`action-187-188-build.log`、`action-187-188-full.tap`、`action-187-188-full-tap.tap`。
- 明确限制：runtime action 事件不带 desktop/page 类型，本路径统一以 desktop holder 唤醒，因此子 Agent 的 page_* 动作若只走 runtime action，可能把 desktop indicator 打开；已有 page 路径的 `tools/execute` 语义未改，Q5 的网页指针/审计闭环仍需单独验收。A18 主框实屏、A17 新窗清理、A19 真实 1200ms、完整 G9/A7–A16/Q3–Q5 仍未通过。实现全部由子 Agent 编写，lead 只做契约、文档和独立门禁。

## 58. A8 跨 Agent 抢占启动窗口与按 PID 归属修复（2026-11-30 Asia/Shanghai）

- 首轮同应用并发实测失败：live-bind-a/b/c 各自打开默认标题「无标题 - Notepad」，A close 在 12:46:21.165–21.910Z 报成功但自己的 PID 572 仍在；B 的 move #3 在同一秒 12:46:21.709Z 报「窗口变了：关掉了『无标题 - Notepad』…0.8 秒内」，B close 在 12:47:46.695Z 后，C 的 move #2 于 12:47:48.656Z 又报同类关闭。三个 Agent 实际互相关闭同标题窗口，A8 不成立；这不是 arbiter 的逐字符交错。
- 根因在窗口收养：D:/evolution-computer-use/src/desktop/desktop.ts:239-246 的 waitFresh(before) 只排除启动前已存在 hwnd，随后把「任意新出现且未最小化」的窗口按面积最大者收养；:253-259 launchPath 在 await call('launch') 后才调用它。另一 Agent 在 before 之后创建的新窗会被先完成 launch 的 Agent 抢走并 close。D:/evolution-computer-use/src/desktop/win32.ps1:1724-1731 与 :1758 的 launch/openfile 执行 Start-Process 后只 return @{}，没有把启动 PID 交给 TS，因此无法按归属过滤。
- 已批准的修复契约：win32.ps1 的 launch(path/appId) 与 openfile 用 -PassThru 返回 pid；新增只读 op tree，一次 Win32_Process 快照返回根及全部后代（最多 8 层、128 个、去重，根始终包含，查询失败只回根）；desktop.ts 只接受本次启动进程树产生的新窗口，无 pid 时安全失败，known.exe 与 openDocument 同样传 pid，appId 无 pid 不猜窗口。FIFO、unknown、marker、可信身份与 close(current().hwnd) 语义不变。
- task-193（input-architect，写域 src/desktop/win32.ps1、src/desktop/desktop.ts）与 task-194（gateway-architect，写域 tests/desktop.test.ts）已建并分派，要求先 claim 再实现；测试覆盖更大陌生新窗不夺主、子进程 pid 被树接受、无 pid 零 shot/close、只有陌生窗时超时失败。两作者不运行命令、测试、桌面输入或提交，lead 负责独立 typecheck/build/专项/全量门禁。
- 本轮修复前证据只证明 A8 失败；修复后仍需在同应用并发下复测，并继续 A7/A11/A12/A13/A16 与 Q3–Q5。A9/A10/A14 由用户目视成立，A15 开关实测成立，不能据此推出 A8 通过。
- 2026-11-30 离线门禁：npm run typecheck exit 0；tests/desktop.test.ts 26 tests/26 pass/0 fail/0 skip（865.5821ms）；npm run build exit 0；npm test 全量 862 tests/860 pass/0 fail/0 cancel/2 skip（52254.4541ms），两条 skip 为既有 Edge/微信实屏 live。日志见 D:/evolution-computer-use/artifacts/cyble-validation-20261130/a8-193-194-typecheck.log、a8-193-194-desktop.tap、a8-193-194-build.log、a8-193-194-full.tap。该门禁只证明按启动进程树收养/失败关闭的离线行为，同应用并发真机复测仍未进行，A8 不能据此标为通过。

## 59. 三项界面整改：Q7 审计隐藏、Q8 速度可调、Q9 归并即消失（2026-11-30 Asia/Shanghai）

- 用户要求原文：多鼠标模式不需要主对话审计、只需多鼠标审计；鼠标速度在 1200ms 基础上再快 10% 并给用户可调设置；归并回真实鼠标时全程可见、与真实光标重叠后立即消失，不要调透明度。对应项目需求 Q7/Q8/Q9。实现仍全部由子 Agent 编写，lead 只做契约、文档与独立门禁；A8 的离线门禁已通过但同应用并发真机复测尚未进行。
- Q7 契约落在 [windows-takeover.cs](<../../scripts/windows-takeover.cs#L784-L810>) 的 `Controller.SyncAudit`：新增只读判定 `AuditOverlayWanted(settings)`，settings 缺失返回 true；`companionOverlayEnabled === true`（多鼠标/子 Agent 审计开启）返回 false，使主对话审计不创建并关闭；companion 关闭后恢复 `auditOverlayEnabled` 原行为。主思考框与横幅不受影响，结束仍按既有无电脑操作超时收起。
- Q8 契约：外观 schema 新增 `pointer.speed`，默认 1.1，范围 0.5–2.0，插件端与 `src/appearance.ts` 两侧同构解析/夹取；探针默认时长 `Math.round(1200 / speed)`，默认 1.1 得 1091ms，显式 `config.motionMs/defaultMotionMs` 仍优先。探针每次视觉 action 读取 `EVOCU_APPEARANCE_FILE` 或 `EVOCU_DATA_DIR || ~/.evolution-computer-use` 下的 `appearance.json`，读不到/坏 JSON 回落 1.1，不做进程级缓存，保证设置改完下一次动作生效；writer 的 `defaultMotionMs/releaseMs` 用默认 speed 的 1091，`releaseSettleMs` 固定 2640 保证最慢 0.5x 也能走完。设置页在多鼠标页新增“指针速度”控件（0.5–2.0、步长 0.1、默认 1.1），走既有 appearance 合并与保存队列。
- Q9 契约：`src/desktop/pointerState.ts` 的 release 不再预置 `opacity=0`，改为 1，并优先沿用最近一次真实动作的 `motionMs`，否则回退 `releaseMs`；`releaseAt` 按该时长加 margin 与 releaseSettleMs 计算。渲染器 release 期间保持 `Opacity=1`、不启动透明度补间，归并 travel 到达真实位置的那一帧立即 `Opacity=0/Settled`，再由既有 RowPresent/sweep 删除，防旧行复活。普通派出/移动、FIFO、unknown、marker、身份与显式 off/stop 语义不变。
- 任务分工：task-195（input-architect，写域仅 `scripts/windows-takeover.cs`）、task-196（pointer-writer，写域仅 `plugin/lib/settings.js`、`src/appearance.ts`、`probes/desktop-multi-pointer/index.mjs`、`src/desktop/pointerState.ts`）、task-197（gateway-architect，写域仅 `plugin/lib/client.js`）已建并分派；task-198 为后续回归，写域限于现有测试与 fixture，依赖前三者完成后才启动。作者均禁止运行命令、测试或电脑输入，lead 负责独立 typecheck/build/专项/全量并逐条核对 Q7/Q8/Q9；未跑通前不标为通过，也不据此声称 A7–A16/Q3–Q5 或完整 G9 已验收。

- 2026-11-30 生产冻结（作者报告 + lead 静态核对）：[src/appearance.ts](<../../src/appearance.ts#L53-L56>) 新增 `PointerAppearance`，:125 默认 `pointer:{speed:1.1}`，:265-268 `pointer()` 用 `num(raw.speed, base.speed, 0.5, 2)`，:279 接入 `parseAppearance`；[plugin/lib/settings.js](<../../plugin/lib/settings.js#L86>) 同构（:86 默认、:238-242 夹取、:253 接入）。两端默认值/范围一致，保存仍走既有 appearance 合并。
- [probes/desktop-multi-pointer/index.mjs](<../../probes/desktop-multi-pointer/index.mjs#L137-L180>) 冻结语义：`POINTER_BASE_MOTION_MS=1200`、`DEFAULT_POINTER_SPEED=1.1`、`pointerSpeedFromAppearance`（裸 number 或 `{pointer:{speed}}`，非有限数回落 1.1 并夹 0.5–2）、`motionMsForSpeed`（1.1→1091、1.0→1200、0.5→2400、2.0→600）、`appearanceFilePath`/`readPointerSpeed` 每次 action 现读不缓存；显式 `config.motionMs/defaultMotionMs` 优先且不读文件。writer 构造 `defaultMotionMs=releaseMs=1091`、`releaseSettleMs=2640`。
- [src/desktop/pointerState.ts](<../../src/desktop/pointerState.ts#L446-L466>) 的 `release()`：`opacity=1`、`motionMs` 优先沿用 `live.motionMs` 有限正数否则 `releaseMs`、`cursorAnchor="release"`、`seq+1`、清 path/heading、`sampleMs=max(now,lastSampleMs)`、`releaseAt=sampleMs+motionMs+120+2640`。sweep/retire/epoch/身份语义未动。
- task-197 只改 [plugin/lib/client.js](<../../plugin/lib/client.js#L1814-L1855>)（113,731 B、2,646 行、SHA256 `CDF6186A9CE655B6043F50A1CFDB21DF39F0B7B1BFBB401548AB8C0131A13169`）：`SliderField` 增可选 `disabled`（:969），指针速度常量与 `pointerSpeedOf`/`pointerMotionText`/`PointerSpeedField`（:1814-1855），`MultiMousePanel` 在 :1859 起接收 `speed/disabled/onSpeed` 并在顶部渲染速度行，:2242-2250 由 `AppearanceSettings` 传 `pointerSpeedOf(appearance)` 与 `onSpeed=>patchSection('pointer',{speed})`。作者只做 `transpileModule` 诊断，未跑 typecheck/build/浏览器。
- 测试侧必须随语义更新：旧断言 1200/1200、event motion 1200、release `opacity===0` 与 `releaseAt=1200+1200+120+2640` 均对应旧实现，由 task-198 改为 1091、`opacity===1`、`releaseAt=sampleMs+1091+120+2640`，并以临时 `EVOCU_APPEARANCE_FILE` 注入 speed 覆盖 1.0/2.0/0.5/非法与“每次 action 重读”。C# fixture 还需覆盖 Q7 审计抑制与 Q9“到达帧立即消失、无中间不透明度”。
- 截至本记录，Q7/Q8/Q9 仅完成实现落盘与静态核对：lead 尚未运行 typecheck/build/专项/全量，用户也尚未目视确认“归并到达即消失”“多鼠标模式下无主对话审计”“速度设置生效”。
- 2026-12-01 回归与最终门禁（lead 独立实际运行）：[tests/appearance.test.ts](<../../tests/appearance.test.ts>) 8→11 例、[tests/desktopMultiPointer.test.mjs](<../../tests/desktopMultiPointer.test.mjs>) 52→55 例、[tests/desktopPointerAnimation.test.ts](<../../tests/desktopPointerAnimation.test.ts>) 期望 `POINTER_ANIMATION_OK 41`、[tests/fixtures/pointer-animation.cs](<../../tests/fixtures/pointer-animation.cs>) 41 个 case（新增 `ReleaseMergeStaysOpaqueUntilArrival`、`AuditOverlayWantedFollowsCompanion`）、[tests/fixtures/pointer-lifecycle.cs](<../../tests/fixtures/pointer-lifecycle.cs>) 用例改名 `ReleaseStaysOpaqueThenExpires` 并改为 Q9 语义。首轮全量只剩两处失败：client.js 的 `available:false` 早退仍渲染速度控件（多出 1 个 input），以及生命周期 fixture 仍断言归并半途透明度渐隐。
- 两处窄修由子 Agent 完成：task-199 只改 [plugin/lib/client.js](<../../plugin/lib/client.js>)（2,651 行、114,008 B、SHA256 `F5E413445429BEBC7EF5E40C3D0428ED3B1480026A87A22707A023907A9A9E7C`），速度控件改为经可空 `header` 槽渲染，`!state` 与 `available===false` 两个早退不渲染任何输入；task-200 只改 [tests/fixtures/pointer-lifecycle.cs](<../../tests/fixtures/pointer-lifecycle.cs>)（466 行、30,980 B、SHA256 `C8F374737BB41FAD59BBFEB5FDFDF3C3E10217E1F294841C0B0C43E4AFB775B2`，cases=21）。`tests/desktopPointerLifecycle.test.ts` 仍期望 `POINTER_LIFECYCLE_OK 21`。
- Q9 落地时发现生产顺序缺陷并已修复：`MultiPointerAnimator.Advance` 原先在到达帧先 `HeadingActive=false` 再走通用 heading 补间，导致归并落点角度冻结在中点（实测 157.5°，应为 225°），尖端落地那刻不指向真实光标。task-195 rev5 在 [windows-takeover.cs](<../../scripts/windows-takeover.cs#L3510-L3520>) 的到达分支先 `motion.Heading = motion.HeadingTo; motion.HeadingActive = false;` 再隐藏，:3516 的原 `HeadingActive = false` 成为无害冗余；通用 heading/tail、透明度、`DefaultReleaseMs`、RowPresent/sweep 与 FIFO/unknown/marker/身份均未改。task-200 rev6 把已删除的 heading 尾巴断言改为 Q9 语义：到达帧即不可见、`Advance(540)` 后 heading 仍为 225°（无尾巴复活），途中 0.5<heading<224.5 与落点 225 的断言未放宽。
- 最终门禁（lead 实跑，串行 job）：`npm run typecheck` exit 0；五个专项 tests/appearance.test.ts + tests/desktopMultiPointer.test.mjs + tests/desktopPointerAnimation.test.ts + tests/desktopPointerLifecycle.test.ts + tests/multiMousePanelRefresh.test.mjs **78 tests / 78 pass / 0 fail**，含 `POINTER_ANIMATION_OK 41` 与 `POINTER_LIFECYCLE_OK 21`；`npm run build` exit 0；`npm test` 全量 **868 tests / 866 pass / 0 fail / 0 cancel / 2 skip**（30,983.1202ms，两条 skip 为既有 Edge/微信实屏 live）。日志见 D:/evolution-computer-use/artifacts/cyble-validation-20261201/q789-final-typecheck.log、q789-final-targeted.tap、q789-final-build.log、q789-final-full.tap。
- 门禁只证明离线行为：Q7 审计抑制、Q8 1091ms 与速度设置、Q9 到达即消失都还需要用户完整退出重开后由新助手进程实屏目视；本轮 DSH 宿主仍是旧脚本。A8 同应用并发真机复测、A7/A11/A12/A13/A16 与 Q3–Q5 仍未进行。

## 60. 第三次遗留阻断：孤儿 broker + 陈旧标记受控恢复与自动接管（2026-12-01 Asia/Shanghai）

- 用户完整重开到 GUI http://127.0.0.1:6818（宿主 PID 6900）后，首个真实子 Agent 的 desktop open 立即失败，原文「输入仲裁服务断开了，这一步的结果不明。（source=broker-lost; phase=waiting-grant; reason=marker-create-failed）」，未建窗口、无补动作。这是同类阻断第三次复发（前两次为 .phase2b-backup-3/-4）。
- 只读证据链：活动标记 evolution-cu-arbiter-lease-2caad7ea2955e5b184c111c09f135750b3bdcec5.marker 为 139 B、写于 2026-11-30T15:27:27.7693599Z、SHA256 0261EB0C…181A，内容 pid=5988，而该进程早已不存在；默认管道仍存在，其服务端为孤儿 broker PID 27684（DeepSeek Harness.exe、父进程 12680 已退出、命令行 3716 字符、SHA256 BAEAB010…B8C8 与本项 BROKER_SOURCE 一致），该 broker 首笔授予即自我 fenced，permanently 拒绝；本代 broker 又因管道被占无法监听。
- 用户授权（卡 cyble-stale-broker-third-20261201 答 route=fix-and-recover、concurrent=none）：一次性受控恢复 + 子代理实现自动接管。受控恢复实测：gate 全部条件通过后，把该单一标记原样复制为 .phase2b-backup-5（139 B、同 SHA256），用固定进程句柄核对名称/路径/父进程后停止 27684（waitExited=true、procAliveAfter=false），移除活动标记（sourceMarkerExists=false），默认管道消失（pipeExistsAfter=false）。未批量杀进程、未删备份、未改 profile 或产品代码。
- 根因有两处，均在 broker 内：① 宿主退出后 broker 不退出，继续占着默认管道，且一旦 fenced 就永不重新评估，导致下一代宿主只能连到这个永不授予的僵尸；② 标记只记录 holder pid、从不校验其存活，holder 死后标记永久挡住所有授予，只能人工处理。
- 已派 task-202（input-architect，写域仅 src/desktop/arbiter.ts 的 BROKER_SOURCE）实现：ownerGone 只认 ESRCH；quarantineStale 需标记可解析、pipe 精确相等、pid 已死、年龄 ≥ STALE_MS（env EVOLUTION_CU_ARBITER_STALE_MS，默认 10000）才把标记原子改名为 *.stale-* 保留证据并重试一次；grant 在“已死但未满宽限期”时不得 failClosed，改为回队等待宽限期满；宿主消失（ppid 已死，EPERM 视为活着）且无 active 无 waiter 时 server.close 后退出（间隔 env EVOLUTION_CU_ARBITER_HOST_MS，默认 2000）。协议字段、所有既有 lost reason、FIFO、poison/orphan/marker-remove 语义与 marker 内容结构一律不变。
- 已派 task-203（gateway-architect，写域仅 tests/desktopArbiterBroker.test.ts，必要时 fixtures/arbiter-broker-server.mjs 仅透传 env）：反转“killed broker 留下标记就永不授予”的旧不变量为“持有者已死且过宽限期后隔离旧标记并正常授予”，新增未满宽限期等待、损坏/异管道/活 pid 三类仍 fail-closed、假宿主退出后 broker 自退且管道消失等用例；活持有者仍必须拒绝。
- 安全口径变化（须记录）：本次为了不再需要人工恢复，自动接管放宽了 R11 中“等人工确认”的部分——只在持有者进程已死（ESRCH）且标记超过 10 秒宽限期时接管，未确认的旧未知输入仍以 *.stale-* 文件留证；同一时刻仍只可能有一个 holder（marker 互斥未变），不同 Agent 不会并发写入。若用户不同意这条取舍，可按 task-202 的实现回退为“只自动隔离、不放行”。
- 尚未做：typecheck/build/专项/全量门禁、提交与推 fork、用户重开后的 Q7/Q8/Q9 实屏目视、A8 同应用并发复测、A7/A11/A12/A13/A16 与 Q3–Q5。

### 60.1 生产实现冻结（task-202 rev6，只改 src/desktop/arbiter.ts）
- 全部改动在 BROKER_SOURCE 字符串内，外层 TypeScript 协议与 spawn 逻辑未动：
  - :439 `msFromEnv(name, fallback)`；:440 STALE_MS 默认 10000（EVOLUTION_CU_ARBITER_STALE_MS）；:441 HOST_MS 默认 2000（EVOLUTION_CU_ARBITER_HOST_MS）；:442 HOST_PID = process.ppid。
  - :448 `ownerGone(pid)` 只有在 process.kill(pid,0) 抛 ESRCH 时才判死；EPERM 或其它错误一律当作“仍活着”，pid<2 或等于自身也不算死。
  - :449 `readMarkerEntry` 要求 pipe 严格全等、at 为有限正数；:450 `markerState` 返回 null（读不出）/ 0（可接管）/ 剩余毫秒，age 为负时返回整段 STALE_MS（时钟回拨不立即接管）。
  - :452 `quarantineStale` 先在 remaining===0 时才进入，再读一次并比对 id/at/pid，三点都一致才 rename 成 `<marker>.stale-<at>-<8位hex>`；任何不一致返回 false（别人刚写了新标记就不动它）。
  - :453 `retryGrant` 单定时器，延迟 Math.max(1, Math.min(1000, 剩余毫秒))，到期重新走 grant。
  - :460-466 grant 三分支：读不出 → failClosed("marker-create-failed") 并把 lost 原文发回；未满宽限 → 同一个 next unshift 回队首后等待；已到期 → quarantineStale() 成功且 takeMarker 成功才 granted，否则同上 fail-closed。FIFO 顺序、marker 互斥、fail-closed 文案均未变。
- 关键缺陷（lead 静态审查发现，作者未自报）：原 :494 宿主自退条件是 `if (active || wait.length > 0) return;`，而 :468-475 持租 socket 断开只把 `active.orphan` 置 true、不把 active 清空，于是孤儿 broker 永远不会退出，继续占用默认 pipe：新 broker listen 失败 exit(1)，客户端连到旧 broker 只收到 orphan lost——阻断原样存在，只是文案变了。
- 修正（task-202 rev6 只改这一行）：:494 改为 `if (wait.length > 0 || !(active === null || active.orphan === true)) return;`，即宿主已退出、队列为空、且没有正常持有者（空或 orphan）时才 server.close() + exit(0)。orphan 不 unlink marker、不给新 acquire 放行——证据留在 marker 里，由下一代 broker 按“pid 已死 + 超过宽限期”接管。宿主仍存活时绝不退出，正常持租时绝不退出。
- 尚未验证：未运行 typecheck/构建/仲裁专项/全量，未提交，未在真实宿主复测接管。

### 60.2 回归、测试隔离与最终门禁（2026-12-01）
- 回归（task-203，只改 tests/desktopArbiterBroker.test.ts 与 tests/fixtures/arbiter-broker-client.mjs）：反转“死持有者留下的 marker 永不授予”为“pid 已死且超过 STALE_MS 后隔离为 *.stale-* 并授予”；新增未满宽限期只等待不报错、损坏/异管道/活 pid 三类仍 fail-closed 且 marker 字节不变、假宿主退出后 broker 自退、宿主持租被 kill 后新 broker 接管等用例。夹具补 reason 透传（server 报文才带得回客户端）。
- 测试卫生缺陷与修正：原用例对“开发机默认 pipe 的真实 marker”做 before/after 快照断言，但活宿主会正常创建并释放租约（实测 r2 absent→present、r3 present→absent，方向相反），该断言不可判定且会误报。改为文件级结构性隔离：测试文件在定义用例前 mkdtemp 一个 home，并设 USERPROFILE/HOME 指向它（broker 继承进程环境按 home 派生 marker），测试结束 after 清理；watchMarkerHygiene 只保留本 bench 自己 pipe 的 *.stale-* 清理断言；新增守卫用例断言 homedir()===isolatedHome 且 markerFor(uniquePipe()) 落在隔离 home 下。生产与其它断言未改。
- 最终门禁（串行 job pwsh-91f703dccbfd4219）：TYPECHECK=0、TARGETED=0、BUILD=0、FULL=0；仲裁专项 56/56 通过（9,329.009ms）；全量 875 项 873 通过、0 失败、0 取消、2 个既有实屏 live（Edge/微信）跳过（53,467.0071ms）。日志 D:/evolution-computer-use/artifacts/cyble-validation-20261201/stale-202-203-r4-{typecheck.log,targeted.tap,build.log,full.tap,summary.log}。
- 提交 `ef1be8acc1756dbd3ca7e4c5988ec1ca05b4be8e`（fix(desktop): take over stale arbiter leases after holder death，4 文件 402+/13-）已推 fork cyble，本地/远端 HEAD 一致。
- 尚未做：用户重开后的真实接管复测、Q7/Q8/Q9 实屏目视、A8 同应用并发复测、A7/A11–A13/A16 与 Q3–Q5。

## 61. A16 网页指针闭环：尺寸一致证明（size-proof，2026-12-01）

- 问题定位：A16 的真实网页点击已生效（page_open→page_read→page_click 后页面 #log 变为 CLICKED），但审计行无物理坐标、pointer-state 为空。逐层只读实测后确认 profile 层（helper browserProfile 返回 8 个 pid 全 matched、complete=true）与 content 层（units=physical-screen-pixels、dpi=96、唯一可见 renderer hwnd 带 clientRect）都能给出合格答案；唯一断点是 [cdp.ts](<../../src/browser/cdp.ts>) 的 readViewportWitness 无条件返回 ok:false 占位，注释自述"还不能证明它与原生内容区是同一表面"。因此这不是坐标算法缺失，而是一个刻意的 fail-closed 占位。
- 用户选择（m49471 卡 a16-witness-route-20261201）：route=size-proof，用"唯一可见 renderer 控件尺寸 == 标签页视口 CSS 尺寸 × devicePixelRatio"认定同一表面，再按控件原点换算屏幕坐标；明确接受这是尺寸推定而非密码学级身份证明，必须写清适用边界与拒绝条件。未选 full-proof，也未退化为 audit-only。
- 设计（写进 task-226 规格，尚未实现验收）：
  - [cdp.ts](<../../src/browser/cdp.ts>) 隔离世界表达式增加 window.devicePixelRatio 读数，并纳入 realmIntact 的原生 getter 与 hasOwn 否定检查；readWitnessValue 要求它有限、>0、<=8，否则整次读数作废（宁可 unknown 也不给可疑比例）。
  - CssViewportReading 与 WitnessViewport 增加 devicePixelRatio 字段，readViewportWitness 删掉占位拒绝，改为透出 readTabViewport 的 ok:true 与 evidence，注释改写为尺寸一致推定的边界说明。
  - [geometry.ts](<../../src/browser/geometry.ts>) 的 measure 在 viewportCss 之后、measureScale 之前插入判定：|renderer.clientRect.width − viewport.width × dpr| ≤ RECT_SLACK + dpr 才继续，高度同理，不成立返回 null；evidence 增加一行记录 renderer 物理尺寸、viewport CSS 尺寸、dpr、期望物理尺寸与容差。
  - 不改 viewportCss / measureScale / toPhysical / pickCandidate 的语义与任何既有拒绝分支；尺寸判定只能放在 geometry.ts，因为 [computer.ts](<../../src/computer.ts>) 的 witness 适配只传 {targetId,pid,layout}，拿不到 content 矩形。
- 分工：task-226 input-architect 写生产（src/browser/cdp.ts、src/browser/geometry.ts），task-227 gateway-architect 写回归（tests/browserGeometry.test.ts、tests/browserGeometryIntegration.test.ts）；两作者不运行任何命令，写域不重叠，lead 负责统一门禁与真机复测。
- 实现落点（已逐行复核）：[cdp.ts](<../../src/browser/cdp.ts>) 的 WITNESS_EXPRESSION 把 devicePixelRatio 纳入 realmIntact 的原生 getter 与 hasOwn 否定检查，readWitnessValue 对它与其余四数一起 finite 校验并额外拒绝 ≤0 或 >MAX_DEVICE_PIXEL_RATIO(8)；CssViewportReading 增字段、viewport 组装与 evidence 带出该值；readViewportWitness 占位拒绝删除，函数体只剩 return readTabViewport(...)，注释改为尺寸推定的边界说明。[geometry.ts](<../../src/browser/geometry.ts>) 的 WitnessViewport 增同名字段，measure 在 viewportCss 之后、measureScale 之前按 |renderer.clientRect − viewport × dpr| ≤ RECT_SLACK + dpr 判定，双轴任一不符即 null，evidence 增一行记录 renderer 物理尺寸 / CSS viewport / dpr / 期望 / 容差。viewportCss、measureScale、toPhysical、pickCandidate 与全部既有拒绝分支一字未动。
- 回归：单测新增 dpr 缺失/0/负/NaN/Infinity/9 全 null、宽度超容差拒绝、dpr 与像素尺寸不符拒绝、差恰等于 RECT_SLACK+dpr 仍成功、RECT_SLACK===1 守卫；集成新增尺寸不符退回无位置（spaces 只 ['window']、placed []、点击仍真实）、非法 dpr 整次作废、witness 交出 dpr 并写进 evidence、witness 与 tab viewport 拒绝理由逐字相同，并把三条旧用例按语义变化改写为 ['window','physical'] 且断言 to 深等 {x:142,y:164}。
- 中间失败与根因（教训）：首轮 typecheck exit 2 是单测夹具 viewportOf 缺 dpr 默认值（TS2322 number|undefined 不可赋给 number）；首轮专项 9 败是集成假 CDP 的隔离世界读数没返回 devicePixelRatio，导致 readWitnessValue 恒 null；补 dpr 后剩 3 败是语义变化（尺寸证明生效后本就有物理坐标）。三处都不是生产缺陷，均以原文诊断发给测试作者修正。
- 最终门禁：typecheck exit 0；专项 98/98 通过；npm run build exit 0；全量 886 项 884 通过、0 失败、0 取消、2 个既有实屏 live 跳过（62,759.457ms）。日志 D:/evolution-computer-use/artifacts/cyble-validation-20261201/a16/{typecheck-a16c.log,geometry-special5.tap,build-a16.log,full-a16b.tap}。
- 提交 `856d01ed4490e13dc79d37133d6f7cbffc81b5c7`（feat(browser): prove the tab viewport is the surface the widget shows，5 文件 241+/21−）已推 fork cyble，本地与远端 HEAD 一致。
- 尚未做：真实子 Agent 网页 page_click 驱动虚拟指针与子审计的真机复测（宿主加载 lib/，必须先构建再由用户完整重开 DSH）；dpr≠1、跨屏、真机 pinch 与跨屏 DPI 场景未验证。

## 62. 交接（2026-12-02）：DSH 自动开关与 A16 复测待办

- 交接文档 [HANDOFF-cyble-2026-12-02.md](<../HANDOFF-cyble-2026-12-02.md>)：记录 DSH 进程结构（launcher 无参 → host `--expose-internals` → arbiter broker / subagent / Electron 子进程）、GUI 端口判别式（`GET /p/http://example.com` 返回 200 的是预览代理，另一个端口是 GUI）、启动/关闭 PowerShell 片段、"构建后必须完整退出 DSH 再重开"的规则、A16 真机复测步骤与三条通过判据，以及 Q3 需要的 `DSH_MULTI_POINTER_CAPTURE` / `DSH_MULTI_POINTER_FRAME_TRACE` 透传缺口。
- 环境实测（2026-12-02 13:23）：launcher PID 6140（13:16:49）、host PID 5192（13:16:50）、arbiter broker PID 15188（13:17:22）；宿主监听 127.0.0.1:6426（GUI，`GET /` → 401）与 127.0.0.1:47477（预览代理，`/p/http://example.com` → 200 text/html）。
- 门禁复跑：TYPECHECK=0、FULL=0；全量 886 tests / 884 pass / 0 fail / 0 cancelled / 2 skipped / 52,878.1487ms（artifacts/cyble-validation-20261201/a16/handoff-typecheck.log、handoff-full.tap）。
- 尚未做：A16 真机复测（宿主启动晚于 lib 构建，已加载 856d01e 的 size-proof，可直接测）、Q3/Q4/Q5。未清 marker、未 reset、未杀 broker。
