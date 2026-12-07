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
| typecheck | exit 0 | `docs/design/acceptance/evidence/2026-12-07-uia/uia-tc-1796630266962.log` |
| build | exit 0 | `docs/design/acceptance/evidence/2026-12-07-uia/uia-build-1796630266962.log` |
| 专项 `tests/desktopUia.test.ts tests/desktopUiaInput.test.ts` | 15/15 pass，0 fail，8188.4ms（真实窗口用例 8073.97ms，17 条检查） | `docs/design/acceptance/evidence/2026-12-07-uia/uia-tests9-1796630236068.tap` |
| 全量 `npm test` | 237 tests / 235 pass / 0 fail / 2 skipped / 8785.0ms | `docs/design/acceptance/evidence/2026-12-07-uia/uia-full-1796630287637.tap` |

专项前八轮失败与修复均在夹具内：`AddArgument($sync)` 缺失导致窗口 ready 永假（180s ETIMEDOUT）、PS 5.1 无 `StandardInputEncoding`、未拆 `{id,data}` 回复、stdin 非 UTF-8 导致中文乱码、select 观测方式错（WinForms 的 SelectionItemPattern.Select 不触发托管 SelectedIndexChanged）、`Write-Output` 的 NOTE 污染失败原因、夹具内 `exit` 关键字被宿主改写（`exit 42` → 2）。最后一类改用 `[Console]::Out.Flush(); [Environment]::Exit(n)`。

## 3. 真机只读探测（主代理）

- 记事本：UIA 树 Window → Pane，编辑器 ref=`0/0/0`，Document / RichEditD2DPT，patterns=Value,Text；菜单项支持 Invoke,ExpandCollapse；状态栏 Text 提供「行 1，列 1」「0 个字符」。
- 资源管理器：`uia list` 返回 40 个元素（TreeItem 21 / Button 4 / Pane 4 …），truncated=true。
- Edge：整窗 325 节点，只有 23 个外壳 Button，0 Document、0 Hyperlink —— Chromium 网页内容默认不进 UIA 树，网页继续用 `page_*`（CDP）。因此 Edge 只作外壳验收，不作网页内容验收。

## 4. 限制

- UIA 只覆盖实现了 UI Automation provider 的控件；自绘界面、Chromium 网页内容、Java/Qt 等可能只有外壳。
- 操作 10 秒超时时不报成功（结果不确定，提示先 desktop shot 看一眼）。
- 需要窗口已打开并用 `desktop open` 绑定；`uia` 不抢前台、不改用户焦点。
- A23（真机：记事本与 Edge 上由真实子 Agent 完成 uia list + 调用，留前后证据）在本文档 §1–§4 写成时尚未执行；宿主 15:57:51 构建完成后用户完整重开（GUI 3722），A23 已执行完毕，证据见 §5。
## 5. A23 真机验收（真实子 Agent，2026-12-07 16:3x）

宿主 DSH 重启后（GUI 3722）用 **两个真实子 Agent** 在后台模式跑真实窗口；报告在 `docs/design/acceptance/evidence/2026-12-07-uia/`（`agent-notepad.md`、`_raw.json`、`agent-cleanup.md`，截图 `notepad-step4.png`）。

### 5.1 记事本：uia list + setValue + 失效 ref

```
窗口「无标题 - Notepad」的界面元素 53 个（全部）
0/0 Document "文本编辑器" id= [Value] @292,361 1377x698
```

`desktop({action:"uia", op:"setValue", ref:"0/0", value:"UIA 真机验收 2026-12-07 记事本写入成功"})` 返回：

```
已对「文本编辑器」（Document）执行 setValue。notepad 的截图附在结果里（1280×748）。…
```

写入后再次 list：

```
窗口「*UIA 真机验收 2026-12-07 记事本写入成功 - Notepad」的界面元素 52 个（全部）
1/0/0/0/0 TabItem "UIA 真机验收 2026-12-07 记事本写入成功. 已修改。" id= [SelectionItem ScrollItem] @336,296 246x32
3/0/1 Text "27 个字符" id=ContentTextBlock [ScrollItem] @397,1067 53x16
```

字符数 0 → 27，正文由 UIA setValue 写入，**全程没有向编辑区 click/type**；真实鼠标未移动、焦点未改变（截图 sha256 `14dff297301196a31ea580810d374b82fcbf3e48a121daea78a19d3f04f99acb`）。

失效引用报错原文（没有重试）：

```
没做成：找不到编号为 999/999 的控件，界面可能变了，请重新 uia list
```

### 5.2 Edge / Chromium：uia list 可到达外壳，网页内容不暴露

真实子 Agent 在插件自己 profile 的 Edge 窗口（`Example Domain - 个人 - Microsoft​ Edge`）上：

```
窗口「Example Domain - 个人 - Microsoft​ Edge」的界面元素 120 个（只列了前 120 个）
1/0/0/2/3 Button "关闭" id=view_7 [Invoke ScrollItem] @1219,1 46x39
```

`max:5` 截断生效：

```
窗口「Example Domain - 个人 - Microsoft​ Edge」的界面元素 5 个（只列了前 5 个）
```

role 分布只出现 Pane / Button / Text / ToolBar / Edit 等外壳控件，**没有 Document，也没有网页正文节点** —— 与 §3 的只读探测一致：Chromium 网页内容默认不进 UIA 树，网页仍应走 `page_*`。

### 5.3 uia invoke 真机可用（并且关掉了测试窗口）

第三个真实子 Agent 全程只用 uia：

- 记事本：`uia list` 得 `4/3 Button "关闭"` → `uia invoke ref:"4/3"` 弹出保存对话框 → 对话框 `uia list` → invoke「不保存」→ 窗口消失。
- Edge：`uia invoke` 其「关闭」按钮 → 窗口消失。
- 关闭后 `desktop open` 列表均不再出现这两个窗口；用户自己的 Edge（bilibili/Kaggle 窗口）全程未被操作。

### 5.4 真机暴露的一个小缺陷（未修，待决定）

invoke 让窗口关掉之后，工具在取截图阶段报错并整体判为失败，例如：

```
窗口不见了（关掉了…）：先 desktop open 它
```

动作其实已经成功（窗口列表核对两次都消失）。模型看到这种"失败"容易误判并重试。建议改成与「控件消失仍算成功」一致：窗口在动作后关闭时，返回成功并注明「（操作后这个窗口关掉了）」。

## 6. 限制（更新）

- 记事本「关闭」这类窗口外壳按钮，UIA 可以命中；但 `click` 的坐标是**客户区预览像素**，点不到标题栏，这是两种坐标系，不是缺陷。
- 子 Agent 报告 loader 对 `desktop_mode`/`desktop` 返回 `unavailable`（实际调用仍成功），属工具目录与 SDK 直连并存时的显示差异，不影响调用。
## 7. §5.4 的缺陷已修复（2026-12-07 17:0x）

生产（`src/desktop/desktop.ts`，由 input-architect 写）：

- 新增可判别错误 `export class WindowGone extends Error`（`:17-26`，`name='WindowGone'`）；`visible()` 在清掉 `window`/`view` 后改抛它（`:166`），**错误文案一字未改**。
- `run.uia` 的非 list 分支（`:462-471`）改成：先 `await after(text)`；只捕获 `instanceof WindowGone`，返回 `已对「<name>」（<role>）执行 <op>。<控件消失片段>（操作后这个窗口关掉了，窗口绑定已解除。）`，不带图片；其它错误原样抛出。
- 其它动作（click / type / press / scroll / shot / move / drag / open / close）与 `uia list` 行为一字未改：窗口消失仍然报错。

回归（`tests/desktopUiaInput.test.ts`，14 → 18 个用例，由 gateway-architect 写）：

1. uia invoke 关掉窗口 → 文本逐字相等、`result.image === undefined`、没有新增截图（按 `opened()` 之后取基线的写法）、随后动作报「还没有打开窗口」。
2. 对照：窗口消失后 `click` 仍抛出 `微信 的窗口不见了（关掉了、最小化了或收进了托盘）：先 desktop open 它`，且 click 只投了一次。
3. uia setValue 且窗口仍在 → 仍然多一张截图，文本仍带「截图附在结果里」。
4. `uia list` 没有自己的窗口消失容忍：helper 的「窗口已经不在了」仍包装成「没做成：…」。

门禁（lead 独立执行）：typecheck 0；专项 `tests/desktopUiaInput.test.ts` + `tests/desktopUia.test.ts` = **19 tests / 19 pass / 0 fail**（9,841.8 ms）；`npm run build` 0；全量 `npm test` = **241 tests / 239 pass / 0 fail / 2 skipped**（10,848.7 ms）。
### 7.1 真机确认（用户重开 DSH 后，GUI 6833）

后台模式新开空白「无标题 - Notepad」，\`uia list\` 取到标签页关闭按钮 \`1/0/0/0/0/1 Button "关闭标签页" [Invoke]\`，随后：

\`\`\`
desktop({action:"uia", op:"invoke", ref:"1/0/0/0/0/1"})
→ 已对「关闭标签页」（Button）执行 invoke。（操作后这个窗口关掉了，窗口绑定已解除。）
\`\`\`

结果里 **图片数量 0**，没有出现「窗口不见了」错误；紧接着 \`desktop open\`（不带 app）的窗口列表已无该记事本（只剩 Edge、DSH、magpie、QQ）。修复在真机成立。
