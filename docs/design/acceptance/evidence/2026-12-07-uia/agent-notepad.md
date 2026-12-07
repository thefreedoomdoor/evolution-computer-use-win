# A23 记事本 UIA 真机验收报告

- 时间：2026-12-07（Asia/Shanghai）
- 环境：真实 Windows 桌面，desktop 工具后台模式（`desktop_mode({mode:"background"})`）；UIA 动作不移动真实鼠标、不抢焦点。
- 工具加载顺序：按任务要求先 `deep_ptc_tools search "desktop"` → `load ["desktop_mode"]` → 调 `desktop_mode({mode:"background"})` → `load ["desktop"]` → 再调 `desktop`。注：loader 对 `desktop_mode`/`desktop` 返回 `unavailable`（deferred 失败），但这两个工具在宿主 SDK 中已直接可用，实际调用均成功。
- 结论：UIA `setValue` 写入真实记事本成功（0 → 27 个字符）；失效 ref 报错清晰；**关闭窗口未成功**（两次像素点击标题栏关闭按钮均无反应），窗口按 lead 指示原样保留。全程未用 click/type 向记事本编辑区输入，写入完全由 UIA `setValue` 完成。

## 1) uia list（第 2 步）原文

首行原文：
```
窗口「无标题 - Notepad」的界面元素 53 个（全部）
```

编辑器（role=Document / 含 RichEdit 语义）那一行原文（含 ref `0/0`）：
```
0/0 Document "文本编辑器" id= [Value] @292,361 1377x698
```
（编辑器是列表的第一条元素行，它的上一行即上面的首行标题行，原文同上。）

## 2) uia setValue（第 3 步）返回原文

调用：`desktop({action:"uia", op:"setValue", ref:"0/0", value:"UIA 真机验收 2026-12-07 记事本写入成功"})`

返回原文：
```
已对「文本编辑器」（Document）执行 setValue。notepad 的截图附在结果里（1280×748）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。
```

## 3) setValue 之后再 list 的变化（第 4 步）

- 标题/窗口名变化（首行原文）：
```
窗口「*UIA 真机验收 2026-12-07 记事本写入成功 - Notepad」的界面元素 52 个（全部）
```
  （写入前是 `窗口「无标题 - Notepad」…`，写入后变为带 `*` 的已修改标题。）

- 标签页状态变化（TabItem 原文，出现「已修改」）：
```
1/0/0/0/0 TabItem "UIA 真机验收 2026-12-07 记事本写入成功. 已修改。" id= [SelectionItem ScrollItem] @336,296 246x32
```

- 状态栏字符数变化（写入前 `0 个字符` → 写入后 `27 个字符`）：
```
3/0/1 Text "27 个字符" id=ContentTextBlock [ScrollItem] @397,1067 53x16
```

- 截图（第 4 步 shot）：
  - 文件：`artifacts/uia-a23/notepad-step4.png`
  - sha256：`14dff297301196a31ea580810d374b82fcbf3e48a121daea78a19d3f04f99acb`
  - 内容：记事本标题栏显示 `*UIA 真机验收 2026-12-07 记事本写入成功`，正文为 `UIA 真机验收 2026-12-07 记事本写入成功`，状态栏显示 `行 1, 列 1` / `27 个字符`。

## 4) 失效 ref（999/999）报错原文（第 5 步）

调用：`desktop({action:"uia", op:"invoke", ref:"999/999"})`

报错原文（工具以异常返回，按要求不重试）：
```
没做成：找不到编号为 999/999 的控件，界面可能变了，请重新 uia list
```

## 5) 关闭尝试的每一步与最终状态（第 6 步）

关闭目标：点击标题栏关闭按钮 → 保存对话框选「不保存」→ `open` 确认窗口消失。

- 尝试 A：`desktop({action:"click", x:1259, y:18})`（✕ 在预览右上角）
  - 返回原文：
    ```
    已点击。图上的红圈是刚才点到的地方，没点中就看偏了多少，改了再点。notepad 的截图附在结果里（1280×748）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。
    ```
  - 截图 hash：`bda03328eafa93fc28c36358e0a522f88be38e8ee184b93a35b190afb13fc76f`（红圈落在右上角 ✕ 区域）
  - 结果：`uia list` 仍是记事本主窗口（标题 `*UIA 真机验收…`），**未出现保存对话框**，窗口仍在。

- 尝试 B：`desktop({action:"click", x:1260, y:8})`（把点击居中到 ✕）
  - 返回原文：同 A，`已点击。图上的红圈是刚才点到的地方……`
  - 截图 hash：`f5bd9af58b9ce03ff7ce731007fe12fd030a64d4eec42e6e759df4ed70c8279f`
  - 结果：同样**未出现保存对话框**，窗口仍在。

- 坐标空间核实：尝试用 UIA 物理坐标 `click(1646,302)`（UIA 里「关闭」按钮 `4/3 … @1623,287 47x30` 的中心）被工具直接拒绝，报错原文：
  ```
  x、y 要在截图里面（1280×748）
  ```
  说明 click 的坐标空间是**窗口截图预览像素（1280×748）**，不是屏幕物理像素——这与上面按预览像素点击一致。

- 参考（预研）：本环境的记事本保存对话框结构为 `弹出窗口` 内三按钮 `保存(PrimaryButton)` / `不保存(SecondaryButton)` / `取消(CloseButton)`；因主窗口关闭未触发，故本次未走到保存对话框。

- **最终状态：记事本窗口仍然开着**（标题 `*UIA 真机验收 2026-12-07 记事本写入成功 - Notepad`，内容 27 个字符，已修改、未保存），无保存对话框。按 lead 指示**保留窗口不再尝试第三种关闭办法**，交由 lead 收尾。

## 6) 关于输入方式的说明

- 全程**没有**用 click/type 向记事本编辑区输入任何字符；正文完全由 UIA `setValue` 写入（`0 个字符 → 27 个字符` 为证）。
- 仅有的 click 是尝试点击标题栏关闭按钮（以及一次用于探测坐标空间的 `文件` 菜单点击），均不在编辑区，且未在编辑区产生任何字符。
- UIA 的 list/setValue/invoke 均不移动真实鼠标、不抢焦点。

## 附：证据文件
- `artifacts/uia-a23/notepad-step4.png`（写入成功后截图，sha256 14dff297…）
- `artifacts/uia-a23/close-attempt.png`、`artifacts/uia-a23/current.png`（关闭尝试/当前状态截图）
