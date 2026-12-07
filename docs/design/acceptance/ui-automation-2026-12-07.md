# UI Automation（A20–A24）验收记录 — 2026-12-07

分支 `feat/ui-automation`（基线 `main` 0e5841e），工作区 D:/evolution-computer-use。
主代理只做架构/文档/独立测试，生产与测试代码由子代理编写（C12）。

## 1. 交付内容

| 层 | 文件 | 要点 |
| --- | --- | --- |
| helper | `src/desktop/win32.ps1` | 新增 `op=uia`：`list` 走 RawViewWalker 返回 `{hwnd,name,count,truncated,elements:[{ref,role,name,automationId,className,enabled,offscreen,patterns,x,y,width,height}]}`，ref 为 raw 子索引路径（如 `3/0/2`）；默认 120、上限 300、深度 12；操作 `invoke/setValue/select/toggle/expand/collapse/scrollIntoView` 映射 Invoke/Value/SelectionItem/Toggle/ExpandCollapse/ScrollItem Pattern，独立 STA 线程 10 秒超时 |
| helper | `src/desktop/win32.ps1:1519-1531` | 错误出口归一化：`MethodInvocationException` 逐层下钻（最多 8 层），模型只看到干净错误句，不再看到「使用“5”个参数调用“Uia”时发生异常」包装 |
| 工具层 | `src/desktop/desktop.ts` | `UIA_OPS`、`uiaListText`、`run.uia`（list 首行「窗口「<title>」的界面元素 N 个（全部/只列前 N 个）」，每行 `<ref> <role> "<name>" id=… [patterns] @x,y wxh`；操作成功报「已对「name」（role）执行 op。」，控件消失补「（操作后这个控件消失了）」并仍算成功），复用 `after()` 出截图 |
| 工具层 | `src/desktop/desktop.ts:402` | `REAL_INPUT_ONLY` 拒绝文案改为「先试 uia：desktop action=uia op=list 看它的控件和编号，再按 ref 用 invoke/setValue 等操作；uia 也不行，再请用户同意切到前台模式」，不自动回退 |
| 工具层 | `src/tools.ts`、`src/desktop/turns.ts` | 工具说明新增 uia 参数（op/ref/value/max）；`INPUTS.uia = '界面调用'`，横幅与审计按界面调用记账 |

## 2. 门禁（主代理实跑）

| 门禁 | 结果 | 日志 |
| --- | --- | --- |
| typecheck | exit 0 | `artifacts/uia-tc-1796630266962.log` |
| build | exit 0 | `artifacts/uia-build-1796630266962.log` |
| 专项 `tests/desktopUia.test.ts tests/desktopUiaInput.test.ts` | 15/15 pass，0 fail，8188.4ms（真实窗口用例 8073.97ms，17 条检查） | `artifacts/uia-tests9-1796630236068.tap` |
| 全量 `npm test` | 237 tests / 235 pass / 0 fail / 2 skipped / 8785.0ms | `artifacts/uia-full-1796630287637.tap` |

专项前八轮失败与修复均在夹具内：`AddArgument($sync)` 缺失导致窗口 ready 永假（180s ETIMEDOUT）、PS 5.1 无 `StandardInputEncoding`、未拆 `{id,data}` 回复、stdin 非 UTF-8 导致中文乱码、select 观测方式错（WinForms 的 SelectionItemPattern.Select 不触发托管 SelectedIndexChanged）、`Write-Output` 的 NOTE 污染失败原因、夹具内 `exit` 关键字被宿主改写（`exit 42` → 2）。最后一类改用 `[Console]::Out.Flush(); [Environment]::Exit(n)`。

## 3. 真机只读探测（主代理）

- 记事本：UIA 树 Window → Pane，编辑器 ref=`0/0/0`，Document / RichEditD2DPT，patterns=Value,Text；菜单项支持 Invoke,ExpandCollapse；状态栏 Text 提供「行 1，列 1」「0 个字符」。
- 资源管理器：`uia list` 返回 40 个元素（TreeItem 21 / Button 4 / Pane 4 …），truncated=true。
- Edge：整窗 325 节点，只有 23 个外壳 Button，0 Document、0 Hyperlink —— Chromium 网页内容默认不进 UIA 树，网页继续用 `page_*`（CDP）。因此 Edge 只作外壳验收，不作网页内容验收。

## 4. 限制

- UIA 只覆盖实现了 UI Automation provider 的控件；自绘界面、Chromium 网页内容、Java/Qt 等可能只有外壳。
- 操作 10 秒超时时不报成功（结果不确定，提示先 desktop shot 看一眼）。
- 需要窗口已打开并用 `desktop open` 绑定；`uia` 不抢前台、不改用户焦点。
- A23（真机：记事本与 Edge 上由真实子 Agent 完成 uia list + 调用，留前后证据）在本文档写成时尚未执行，需要宿主加载本轮构建（当前宿主 13:13:28 启动，早于 15:57:51 的 build）。
