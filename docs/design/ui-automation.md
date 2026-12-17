# UI Automation 能力设计契约

分支 feat/ui-automation（从 main 0e5841e 起）。目标：后台模式下由 Agent 自行选择用 UI Automation 读界面、调控件，还是用消息注入、或请用户切前台。工具不替 Agent 自动选择，也不因 UIA 失败自动抢前台。

## 1. 范围

- 只做后台模式（desktop 工具）。前台模式继续用真实鼠标键盘，不加 UIA。
- 只操作当前绑定窗口（hwnd 已由 open/切换得到）的 UIA 子树，不碰桌面根、不跨进程注入、不激活窗口、不移动真实光标。
- 不做：自动识别应用并选方法、UIA 与 PostMessage 自动回退、UIA 事件订阅、把 UIA 接到 cyble 多指针层。

## 2. Helper 协议（src/desktop/win32.ps1）

新增 op = uia，请求与其它命令一致：{"id":n,"op":"uia","args":{...}}。

### 2.1 list

    { "hwnd": <number>, "op": "list", "max": <可选，默认 120，上限 300> }

返回：

    { "uia": { "hwnd": 1, "name": "窗口标题", "count": 37, "truncated": false, "elements": [ ... ] } }

元素字段：

    ref          字符串，从窗口根开始的 raw 子节点索引路径，如 "3/0/2"
    role         ControlType 去掉 ControlType. 前缀（Button、Edit、CheckBox、ListItem、TreeItem、MenuItem、Hyperlink、TabItem、Document、Text、ComboBox、Window…）
    name         UIA Name，可能为空
    automationId AutomationId，可能为空
    className    ClassName，可能为空
    enabled      bool
    offscreen    bool
    patterns     支持的受支持 Pattern 名数组，取值只有 Invoke、Value、Toggle、SelectionItem、ExpandCollapse、ScrollItem
    x,y,width,height  屏幕物理像素矩形（BoundingRectangle，供人核对；不用于点击）

枚举规则：

- 用 RawViewWalker 从窗口元素（AutomationElement.FromHandle(hwnd)）深度优先前序遍历，ref 就是每层在 RawViewWalker 里的子索引。
- 只收录“有意义”的元素：name 非空，或至少支持一个受支持 Pattern；跳过空 name 且不可操作的 Pane、Custom、Group 等纯容器。
- 深度上限 12，数量上限 max；被截断时 truncated = true。
- list 只读，不展开、不滚动、不点击；不做缓存，每次重新遍历。
- 遍历本身也要在 10 秒超时线程里跑，超时返回错误而不是挂住。

### 2.2 操作

    { "hwnd": <number>, "op": "invoke" | "setValue" | "select" | "toggle" | "expand" | "collapse" | "scrollIntoView", "ref": "3/0/2", "value": "可选，仅 setValue" }

映射：

    invoke          InvokePattern.Invoke()
    setValue        ValuePattern.SetValue(value)，value 必须是字符串
    select          SelectionItemPattern.Select()
    toggle          CheckBox/Button 且有窗口句柄时发 BM_CLICK；否则 TogglePattern.Toggle()
    expand          ExpandCollapsePattern.Expand()
    collapse        ExpandCollapsePattern.Collapse()
    scrollIntoView  ScrollItemPattern.ScrollIntoView()

流程：

1. 用 ref 逐级 RawViewWalker 解析；任一步不存在或越界，报「找不到编号为 <ref> 的控件，界面可能变了，请重新 uia list」。
2. 检查元素支持该 Pattern；不支持时报「控件「<name>」不支持 <op>，它支持：…」。
3. 在独立 STA 线程执行 Pattern 调用，主线程最多等 10 秒。超时报「UIA 操作 10 秒没有返回，可能弹出了对话框；这一步结果不确定，先 desktop shot 看一眼」，不报成功。
4. 成功后尽力重读该元素（name/role/enabled/patterns）；元素已消失（例如按钮关掉了对话框）返回 gone: true，仍算成功。
5. 返回：

    { "uia": { "op": "invoke", "ref": "3/0/2", "name": "确定", "role": "Button", "patterns": ["Invoke"], "gone": false } }

### 2.3 错误

全部走现有的 {"id":n,"error":"中文原因"}。文案要能直接告诉 Agent 下一步：重新 list、换 op、或说明该控件不可操作。不允许“返回成功但什么都没做”。

## 3. 桌面工具（src/desktop/desktop.ts、src/tools.ts、src/desktop/turns.ts）

### 3.1 入参

DesktopInput 增加：

    op?: string      list/invoke/setValue/select/toggle/expand/collapse/scrollIntoView
    ref?: string     2.1 返回的编号
    value?: string   仅 setValue
    max?: number     list 的数量上限

### 3.2 action = uia

- 必须先 open 过窗口；没有当前窗口时报现有「还没有打开窗口」。
- op 缺省视为 list？不：op 必填，缺省报「uia 要给 op：list、invoke…」。
- list：调用 helper，格式化成多行文本，每行：

    <ref> <role> "<name>" id=<automationId> [patterns] @x,y wxh

  首行：「窗口「<title>」的界面元素 <count> 个（truncated ? 只列了前 <count> 个 : 全部）」。空树时明确说「这个窗口没有可列出的界面元素；可以试 desktop shot 或换用坐标点击」。
- 其它 op：要求 ref 为非空字符串；setValue 要求 value 为字符串（允许空串）。调用后返回「已对「<name>」（<role>）执行 <op>。」；gone 时补「（操作后这个控件消失了）」。结果仍带一张新截图（复用现有 after/shot 流程）。
- uia 不调用 refuseRealInputOnly（它就是给这些程序用的）。
- turns.ts 的 INPUTS 增加 uia: '界面调用'，让它走“Agent 正在操作”的横幅与审计；list 也会短暂出现，可接受。

### 3.3 工具说明

DESKTOP_NOTE 增加 uia 的说明：先 list，再按 ref 调用；setValue 带 value；这是给不认后台消息的程序（Java/Tk/Electron/WebView2/Qt）用的另一条路，由 Agent 按应用自己选；工具不会自动切换，也不会因此抢前台。

REAL_INPUT_ONLY 的拒绝文案改为：先试 uia；仍不行再请用户同意切前台或把该应用设为“只能前台”。不自动回退。

## 4. 测试

### 4.1 端到端夹具 tests/fixtures/desktop-uia.ps1

- 用 WinForms 建一个真实窗口，含：Button「UIA 测试按钮」、CheckBox「UIA 勾选」、TextBox「UIA 输入框」、ListBox 两项、TreeView 一个可展开节点、一个「同步」按钮把 勾选状态/输入框内容/列表选择 写进窗口标题，供断言。
- 用真实 helper 子进程（powershell -File src/desktop/win32.ps1）通过 stdin/stdout 发 uia 请求；窗口由夹具进程创建并报告 hwnd。
- 覆盖：list 能列出上述元素且 role/name 正确；invoke 同步按钮改变窗口标题；setValue 写入后再 invoke 同步按钮，标题含新值；toggle 后标题显示勾选翻转；select 后标题显示选中项；expand 不报错且节点展开；scrollIntoView 对可见元素不报错；失效 ref 报精确错误。
- 结束时关闭窗口、结束 helper；不残留进程。Windows-only，非 Windows 直接 skip。

### 4.2 桌面层 tests/desktopUiaInput.test.ts

用 fake driver 覆盖：参数校验（缺 op、未知 op、setValue 缺 value、ref 空）、list 文本格式、错误前缀「没做成：」、after 截图、INPUTS 含 uia、DESKTOP_NOTE 含 uia 关键字。

### 4.3 门禁

typecheck、上述专项、npm run build、npm test 全量。

## 5. 真机验收

1. 记事本：uia list 找到 Edit，setValue 写入一段文字，截图与标题确认。
2. 计算器或资源管理器：uia list 找到按钮/列表项，invoke 后界面状态改变（WinUI/UWP 控件）。
3. Edge：实测只暴露浏览器外壳（标签、地址栏按钮），网页内容不进入 UIA 树；网页操作继续用 page_*，不作为 UIA 验收项。
4. 记录 hwnd、ref、操作前后截图/文本；写进 `docs/design/acceptance/` 的验收报告（证据文件放在其 `evidence/` 子目录并纳入 git，`artifacts/` 是本地临时目录、不入库）。

## 6. 交付

- 文档：本文件 + docs/design/cyble-multi-mouse-implementation-plan.md 不需要改（那是 cyble）。
- 项目卡：features 增加一条（实现 + 门禁 + 真机证据）。
- 提交并推 fork 的 feat/ui-automation，验收通过后合并回 main（实际：merge a19911b，之后 fork/main 已更新）；cyble 相关设计文档不动。

## 7. 已知风险

- Chromium/Electron 的 UIA 树可能很大且延迟出现；list 的深度/数量上限与 10 秒超时必须生效。
- UIA 调用可能被模态框阻塞；超时只保证工具不挂住，不保证操作没发生。
- Java 需要 Access Bridge 才有 UIA 树，没有时 list 为空，应如实说明而不是假装没这个窗口。
- Chromium/Edge/Electron 的网页内容默认不暴露给 UIA（2026-12-07 实测 Edge 整窗 325 个节点，只有 23 个外壳按钮、0 个 Document/Hyperlink）；网页用 page_*，UIA 面向 Win32/WinUI/UWP 桌面控件。
