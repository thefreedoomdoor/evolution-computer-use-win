<!-- deep-ptc:project-cards v1 next=R1,F10,Q1,T2 -->
# Project cards

> Maintained by Deep PTC in DeepSeek Harness: edit in a Deep PTC conversation, view 特点卡片 / Project cards.
> User-approved settings guide this project. Features and requirements are records that can be checked and corrected.

## Implemented features / 已实现功能
<!-- card id=features kind=features rev=7 updated=2026-12-07T09:33:28.352Z -->

- **F1** F1 桌面工具已支持 UI Automation：helper op=uia（list 精简元素树 + invoke/setValue/select/toggle/expand/collapse/scrollIntoView，10 秒超时、失效 ref 明确报错），desktop action=uia 接入工具说明/横幅/审计，REAL_INPUT_ONLY 文案改为先试 uia；typecheck/build 0，专项 15/15，全量 237/235/0/2。
- **F2** F2 UIA 错误出口归一化：MethodInvocationException 逐层下钻，模型不再看到 PowerShell 参数包装文案；专项 check 14 覆盖。
- **F3** F3 A23 真机验收（真实子 Agent，后台模式）：记事本 uia list 得 Document "文本编辑器" 0/0，uia setValue 写入 27 字符（标题变 *、状态栏 27 个字符、编辑区零 click/type）；失效 ref 报「找不到编号为 999/999 的控件」；Edge(Chromium) uia list 120 个截断、max:5 生效、无 Document；uia invoke 成功关闭记事本关闭按钮+不保存对话框与 Edge 窗口。
- **F4** F4 已知缺陷（未修）：invoke 让窗口关闭后，工具在取截图阶段报「窗口不见了（关掉了…）：先 desktop open 它」并把这次操作判为失败，实际已成功；建议按「控件消失仍算成功」处理，返回成功并注明窗口已关闭。
- **F5** F5 F4 已修：desktop.ts 新增 WindowGone（visible() 改抛它，文案不变），仅 uia 非 list 分支捕获它并返回「已对「…」执行 …（操作后这个窗口关掉了，窗口绑定已解除。）」不带截图；click/type/shot 等仍在窗口消失时报错。回归 4 例（关窗算成功、click 仍失败、setValue 仍截图、uia list 无容忍）。门禁 typecheck 0、专项 19/19、build 0、全量 241/239/0/2。
- **F6** F6 F5 真机确认（用户重开 DSH、GUI 6833 后）：后台新开空白记事本 → uia list 取 1/0/0/0/0/1 Button "关闭标签页" [Invoke] → invoke 返回「已对「关闭标签页」（Button）执行 invoke。（操作后这个窗口关掉了，窗口绑定已解除。）」，图片数 0、无报错；随后 desktop open 窗口列表已无该记事本。
- **F7** F7 cyble 分支（多 Agent 虚拟鼠标/多指针）按用户说明定位为测试功能，已停止更新，不再作为验收项推进；A16（网页 page_* 驱动虚拟指针与子 Agent 审计）随之作废，代码留在 fork/cyble 7d4b9cc（size-proof 在 856d01e），未合入 main。
- **F8** F8 UIA 已合入 main：merge a19911b（含 ad55279 项目卡、fdb8d55 真机确认），合并后门禁 typecheck 0 / build 0 / 全量 241 tests · 239 pass · 0 fail · 2 skipped · 12155.53ms；fork/main 已更新到 a19911b。cyble 分支保持冻结。
- **F9** F9 工作区已重塑：删除未跟踪 artifacts/（53 文件 316KB）、tools/ 里 9 个零引用 Python 草稿与 .tmp-commit-msg.txt；验收文档引用的 4 个门禁日志和 A23 报告/截图（3 张 PNG sha256 相同，只留 1 帧）迁入 docs/design/acceptance/evidence/2026-12-07-uia 并纳入 git；.gitignore 新增 artifacts/、去掉 tools/；新增根 AGENTS.md（红线、四条命令、目录地图、抽取式 PowerScript/C# 夹具说明、安全不变量、已知坑）。门禁 typecheck 0 / build 0 / 全量 241 tests·239 pass·0 fail·2 skip；提交 a144a2b、b27a3cd 已推 fork/main。


## Completed tasks / 已完成任务
<!-- card id=tasks kind=tasks rev=1 updated=2026-12-07T09:11:26.225Z -->

- **T1** [dropped] 为 cyble 分支制定详细技术实现方案，并由子代理实现多 Agent 通过真实鼠标操作完成任务，允许真并行或伪并行。 — 用户认定 cyble（多 Agent 虚拟指针）已停止更新、属测试功能：A16 与 G9 余项作废。其间 UIA 目标已完成并验收：A20–A24 全部通过，代码已推 fork/feat/ui-automation（fdb8d55）。 (12/07)
