<!-- deep-ptc:project-cards v1 next=R1,F3,Q1 -->
# Project cards

> Maintained by Deep PTC in DeepSeek Harness: edit in a Deep PTC conversation, view 特点卡片 / Project cards.
> User-approved settings guide this project. Features and requirements are records that can be checked and corrected.

## Implemented features / 已实现功能
<!-- card id=features kind=features rev=1 updated=2026-12-07T08:01:13.867Z -->

- **F1** F1 桌面工具已支持 UI Automation：helper op=uia（list 精简元素树 + invoke/setValue/select/toggle/expand/collapse/scrollIntoView，10 秒超时、失效 ref 明确报错），desktop action=uia 接入工具说明/横幅/审计，REAL_INPUT_ONLY 文案改为先试 uia；typecheck/build 0，专项 15/15，全量 237/235/0/2。
- **F2** F2 UIA 错误出口归一化：MethodInvocationException 逐层下钻，模型不再看到 PowerShell 参数包装文案；专项 check 14 覆盖。
