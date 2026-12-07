# UIA 真机验收清理报告 (task-234)

时间：2026-12-07 16:4x（Asia/Shanghai）
执行者：uia-agent-cleanup
模式：desktop background；仅用 UI Automation（uia list / uia invoke），未使用 click、按键、CDP、page_*、shell、MCP 旁路，未打开任何新窗口。

## 0. 工具准备

deep_ptc_tools({action:"search",query:"desktop"}) →
```
layer: unattributed, total: 3
- mcp__evolution-computer-use__desktop
- mcp__evolution-computer-use__desktop_mode
- mcp__evolution-computer-use__procedure_save
```

load ["mcp__evolution-computer-use__desktop_mode"] → loaded（含 parameters: mode/confirm/reason）

desktop_mode({mode:"background"}) 返回原文：
```
已切换到后台模式：只向目标窗口投递输入，不动用户的鼠标、不抢焦点。
```

load ["mcp__evolution-computer-use__desktop"] → loaded

## 1. 列窗口

desktop({action:"open"}) 返回原文：
```
开着的窗口：比特币一天暴跌12%，31万人爆仓，中本聪跑路？凶手真是AI破解加密体系吗？_哔哩哔哩_bilibili 和另外 3 个页面 - 个人 - Microsoft​ Edge、Example Domain - 个人 - Microsoft​ Edge、*UIA 真机验收 2026-12-07 记事本写入成功 - Notepad、QQ、DSH电脑操作插件功能扩展 — DeepSeek Harness、data - 文件资源管理器、magpie。收在托盘里的、没开的，写它的名字也能打开。
```
（注意：用户 Edge 的 bilibili 窗口为「..._哔哩哔哩_bilibili 和另外 3 个页面」；Microsoft 与 Edge 之间有零宽字符。）

## 2. 窗口一：记事本

### 2.1 绑定（完整标题）
desktop({action:"open", app:"*UIA 真机验收 2026-12-07 记事本写入成功 - Notepad"}) 返回原文：
```
*UIA 真机验收 2026-12-07 记事本写入成功 - Notepad 的截图附在结果里（1280×748）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。
这是用户电脑上当前窗口的截图。
```
（成功绑定，附截图；窗口内文为「UIA 真机验收 2026-12-07 记事本写入成功」。）

### 2.2 uia list（找「关闭」Button）
desktop({action:"uia", op:"list"}) 返回原文（节选，共 52 个元素）：
```
窗口「*UIA 真机验收 2026-12-07 记事本写入成功 - Notepad」的界面元素 52 个（全部）
0/0 Document "文本编辑器" id= [Value] @292,361 1377x698
1/0/0/0/0 TabItem "UIA 真机验收 2026-12-07 记事本写入成功. 已修改。"
2/0/0 MenuBar "" id=MenuBar ...
4/3 Button "关闭" [Invoke ScrollItem] ...
```
→ 关闭按钮 ref = `4/3`

### 2.3 触发保存对话框
desktop({action:"uia", op:"invoke", ref:"4/3"}) 返回原文：
```
已对「关闭」（Button）执行 invoke。*UIA 真机验收 2026-12-07 记事本写入成功 - Notepad 的截图附在结果里（1280×748）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。
这是用户电脑上当前窗口的截图。
```
截图显示保存对话框：标题「记事本」，正文「是否要将更改保存到 UIA 真机验收 2026-12-07 记事本写入成功.txt?」，按钮 保存 / 不保存 / 取消。

### 2.4 对话框 uia list（找「不保存」Button）
desktop({action:"uia", op:"list"}) 返回原文（节选，共 63 个元素）：
```
0/0/1 Window "记事本"
0/0/1/0/1 Text "是否要将更改保存到 UIA 真机验收 2026-12-07 记事本写入成功.txt?"
0/0/1/1 Button "保存" id=PrimaryButton [Invoke ScrollItem] @773,726 133x32
0/0/1/2 Button "不保存" id=SecondaryButton [Invoke ScrollItem] @914,726 133x32
0/0/1/3 Button "取消" id=CloseButton [Invoke ScrollItem] @1055,726 133x32
```
→ 不保存按钮 ref = `0/0/1/2`

### 2.5 点击「不保存」
desktop({action:"uia", op:"invoke", ref:"0/0/1/2"}) 返回原文（报错，逐字记录）：
```
*UIA 真机验收 2026-12-07 记事本写入成功 - Notepad 的窗口不见了（关掉了、最小化了或收进了托盘）：先 desktop open 它
```
说明：该报错出现在 invoke 执行后的截图/取窗阶段——对话框随「不保存」关闭、记事本随之退出，导致目标窗口已不存在。按要求未改用 click/按键等其它手段重试。

### 2.6 确认记事本已关闭
desktop({action:"open"}) 返回原文：
```
开着的窗口：Find Open Datasets and Machine Learning Projects | Kaggle 和另外 3 个页面 - 个人 - Microsoft​ Edge、Example Domain - 个人 - Microsoft​ Edge、QQ、DSH电脑操作插件功能扩展 — DeepSeek Harness、data - 文件资源管理器、magpie。收在托盘里的、没开的，写它的名字也能打开。
```
→ 「*UIA 真机验收 2026-12-07 ... - Notepad」已不在列表，记事本窗口关闭成功。

## 3. 窗口二：Example Domain（Edge，独立 profile）

### 3.1 绑定
desktop({action:"open", app:"Example Domain - 个人 - Microsoft​ Edge"}) 返回原文（报错，逐字记录）：
```
找不到叫「Example Domain - 个人 - Microsoft​ Edge」的程序：开着的窗口、托盘图标和开始菜单里都没有。不带 app 调 desktop open 看看开着哪些
```
（原因判断：窗口标题里 Microsoft 与 Edge 之间含零宽字符，完整标题字符串未能匹配。）

改用标题前缀绑定 desktop({action:"open", app:"Example Domain"}) 返回原文：
```
Example Domain 的截图附在结果里（1250×1017）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。
这是用户电脑上的当前窗口截图。
```
（成功绑定；截图显示单标签「Example Domain」，地址 https://example.com，无其它标签。）

### 3.2 uia list max:40（找「关闭」Button）
desktop({action:"uia", op:"list", max:40}) 返回原文（节选）：
```
窗口「Example Domain - 个人 - Microsoft​ Edge」的界面元素 40 个（只列了前 40 个）
1/0/0/2/0 Button "最小化" id=view_2 [Invoke ScrollItem] @1127,1 46x39
1/0/0/2/1 Button "最大化" id=view_3 [Invoke ScrollItem] @1173,1 46x39
1/0/0/2/2 Button "还原" id=view_4 [Invoke ScrollItem] @0,0 0x0
1/0/0/2/3 Button "关闭" id=view_7 [Invoke ScrollItem] @1219,1 46x39
```
→ 关闭按钮 ref = `1/0/0/2/3`

### 3.3 点击「关闭」
desktop({action:"uia", op:"invoke", ref:"1/0/0/2/3"}) 返回原文（报错，逐字记录）：
```
Example Domain 的窗口不见了（关掉了、最小化了或收进了托盘）：先 desktop open 它
```
说明：同 2.5，invoke 生效后窗口已关闭，取截图阶段才发现窗口不存在。未改用其它手段重试。

### 3.4 确认 Example Domain 已关闭
desktop({action:"open"}) 返回原文：
```
开着的窗口：图吧 - Everything、Find Open Datasets and Machine Learning Projects | Kaggle 和另外 3 个页面 - 个人 - Microsoft​ Edge、QQ、DSH电脑操作插件功能扩展 — DeepSeek Harness、magpie。收在托盘里的、没开的，写它的名字也能打开。
```
→ 「Example Domain」已不在列表，窗口关闭成功；用户 Edge（含 bilibili/4 个页面）仍在，未被操作。

## 4. 结论
- 记事本「*UIA 真机验收 2026-12-07 记事本写入成功 - Notepad」：已通过 uia invoke 关闭按钮 + 不保存对话框关闭，最终不在窗口列表。✅
- 「Example Domain - 个人 - Microsoft​ Edge」：已通过 uia invoke 关闭按钮关闭，最终不在窗口列表。✅
- 两次 invoke 均在动作生效后返回「窗口不见了」类报错，属取截图阶段的副作用报错，非操作失败；两次窗口列表核对均确认窗口消失。
- uia invoke 在真机可用（记事本「关闭」「不保存」、Edge「关闭」三处均触发预期效果）。
- 未打开新窗口，未操作其它窗口（用户 Edge 保持原状）。
