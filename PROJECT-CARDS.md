<!-- deep-ptc:project-cards v1 next=R1,F5,Q1 -->
# Project cards

> Maintained by Deep PTC in DeepSeek Harness: edit in a Deep PTC conversation, view 特点卡片 / Project cards.
> User-approved settings guide this project. Features and requirements are records that can be checked and corrected.

## Implemented features / 已实现功能
<!-- card id=features kind=features rev=2 updated=2026-12-07T08:50:10.707Z -->

- **F1** F1 桌面工具已支持 UI Automation：helper op=uia（list 精简元素树 + invoke/setValue/select/toggle/expand/collapse/scrollIntoView，10 秒超时、失效 ref 明确报错），desktop action=uia 接入工具说明/横幅/审计，REAL_INPUT_ONLY 文案改为先试 uia；typecheck/build 0，专项 15/15，全量 237/235/0/2。
- **F2** F2 UIA 错误出口归一化：MethodInvocationException 逐层下钻，模型不再看到 PowerShell 参数包装文案；专项 check 14 覆盖。
- **F3** F3 A23 真机验收（真实子 Agent，后台模式）：记事本 uia list 得 Document "文本编辑器" 0/0，uia setValue 写入 27 字符（标题变 *、状态栏 27 个字符、编辑区零 click/type）；失效 ref 报「找不到编号为 999/999 的控件」；Edge(Chromium) uia list 120 个截断、max:5 生效、无 Document；uia invoke 成功关闭记事本关闭按钮+不保存对话框与 Edge 窗口。
- **F4** F4 已知缺陷（未修）：invoke 让窗口关闭后，工具在取截图阶段报「窗口不见了（关掉了…）：先 desktop open 它」并把这次操作判为失败，实际已成功；建议按「控件消失仍算成功」处理，返回成功并注明窗口已关闭。
