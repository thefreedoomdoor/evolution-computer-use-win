# 能力矩阵（L0–L3）

本文件定义电脑操作能力的四个等级、每一级的边界，以及某个应用走不通时按什么原因降级。口径与 README/PROJECT.md 一致。**这张矩阵说的是「优先按什么顺序试、失败了往哪里走」，不是对成功的保证：不保证任意软件在后台模式下能成功。**

## 1. 等级定义（按对用户桌面的侵入性，从低到高）

| 级别 | 名称 | 能做什么（入口） | 边界 | 需要用户同意 |
| --- | --- | --- | --- | --- |
| L0 | 专用与只读 | `page_*`（内置 Chromium headless shell，CDP，独立 profile）操作网页；desktop 的 `windows`、`shot`、`uia op=list` 只读观察窗口、截图、读控件树 | 不向用户桌面投任何输入，不改前台窗口/焦点/鼠标/剪贴板；只读观察不改应用状态 | 无 |
| L1 | 后台输入 | `desktop_mode=background`：窗口消息（PostMessage）投 `click`/`type`/`press`/`scroll`/`drag`/`move`/`open`/`close`，按窗口截图 | 只对接受窗口消息的普通窗口有效；管理员权限程序、只认真实输入的 UI 工具包打不通；**不保证成功** | 无 |
| L2 | 控件树 + 子会话 | 可访问程序用 UIA 控件树（`uia op=list` 后 `invoke`/`setValue`/`select`/`toggle`/`expand`/`collapse`/`scrollIntoView`）；`desktop_mode=session` 在独立 Windows 子会话里用真实输入（不占主桌面键鼠） | UIA 没有控件就无效；子会话看不到主桌面已开的窗口，需要本机环境就绪与管理员授权；**不保证成功** | session 首次要先问用户，再 `desktop_mode(mode: 'session', confirm: true)`（会走管理员授权） |
| L3 | 前台授权 | `desktop_mode(mode: 'foreground', confirm: true)` → 整个屏幕的真实鼠标键盘；每个前台输入动作都过 L3 授权 | 占用用户主桌面，会改变前台窗口/焦点/鼠标/剪贴板；只有 L0–L2 都完不成且确实需要真实前台输入才走；安全桌面永远拒绝 | 进入前用户明确同意 + 管理员授权；L3 请求提示音 + 非抢焦点通知，15 秒超时默认拒绝（会话授权期内同一 target+action 沿用） |

`desktop_mode=off` 是关闭桌面控制（`page_*` 不受影响），不属于能力等级。等级的归属看「做什么、碰不碰用户桌面」，不等于 `desktop_mode` 的四个枚举；例如 UIA 动作仍在 background 模式下发生，但算 L2 的能力。

## 2. 每一级的说明

### L0 专用与只读

- `page_*` 用内置 Chromium 无头 shell，不进用户桌面、不借用户的登录态；网页任务先走这里，不要对浏览器窗口 `uia list`（uia 只看得到浏览器外壳，列不到网页）。
- `desktop` 的只读观察：窗口列表、`shot` 截图、`uia op=list`。`uia op=list` 走独立 STA 线程（10 秒超时），超时文案是「结果不确定，先 desktop shot 看一眼」，不会报成功。
- 边界：对用户桌面，L0 不做点击/输入/状态修改；`page_*` 的网页交互只在自己的独立 profile 里。

### L1 后台输入

- 通过 `PostMessage` 把输入投给目标窗口：**不移动真实光标、不激活窗口、不改用户焦点、不改剪贴板**。用户用着电脑也能用。
- 能成立的前提（缺一不可）：窗口有消息循环且接受模拟消息；与 helper 同一完整性级别（非管理员）；窗口存在且可见；控件/坐标可用。
- 不成立时不要硬试：报明确错误，按第 5 节降级。

### L2 控件树 + 子会话

- **UIA 控件树**：`uia op=list` 拿可访问控件与 ref，再按 ref 调 `invoke`/`setValue`/`select`/`toggle`/`expand`/`collapse`/`scrollIntoView`。适合能读无障碍文本的普通程序；不抢焦点。失效 ref 要重新 `uia list`；用户关掉窗口算成功（窗口绑定解除），`click`/`type`/`shot` 遇窗口消失仍报错。
- **子会话容器（session）**：在独立的 Windows 子会话桌面上用真实输入，不占主桌面键鼠；能操作管理员权限程序，适合游戏、Chromium/Electron、Qt、Java、WebView2。环境先要就绪（设置页的 `needs-repair` / `needs-restart` / `blocked` 要修）；看不到主桌面已开的窗口——适合新开/无状态任务。
- 子会话用真实输入，但要用户同意（`confirm: true`）并走管理员授权；环境未就绪时不能假装可用。

### L3 前台授权

- 整个屏幕、真实鼠标键盘；会改变前台窗口/焦点/鼠标/剪贴板（执行后由 L3 恢复现场）。
- **只有 L0–L2 都完成不了且确实必须真实前台输入时才走**：进入要先问用户同意再 `desktop_mode(mode: 'foreground', confirm: true)`；随后每个 L3 动作都过 L3 闸门（提示音 + 非抢焦点通知，15 秒超时默认拒绝，绑定 target/action/count/duration 与 once/session；会话授权期内同一 target+action 沿用）。详情见 `l3-authorization.md`。
- 安全桌面（锁屏、登录界面、UAC、Windows Security）一律 `L3_SECURE_DESKTOP` 拒绝。

## 3. 推荐尝试顺序（能力阶梯）

1. 网页任务：`page_*`（L0）。不要先动桌面浏览器窗口。
2. 先 `inspect_window`（只读、便宜）：它给出窗口类型（browser / game / accessible / no-tree）和该走哪条路的建议；`uia op=list` 能读文字就先用文字。
3. 后台可读 → UIA 控件树（L2）→ 再不行后台窗口消息/窗口截图（L1）。
4. 管理员窗口、只认真实输入、或新开无状态任务 → 请用户同意 `session`（L2）。
5. 上面都不行、且任务依赖主桌面已开的窗口或必须真实前台输入 → 请用户同意 `foreground`（L3）。
6. 每降一级都要向用户说明原因（哪个错误码/哪一种边界），不能悄悄换路，更不能假装成功。

## 4. 后台成功边界（必须明说）

- 后台模式的承诺只有「不抢焦点、不动用户鼠标键盘、不改剪贴板」；**它不承诺成功**。
- 后台能成功，依赖目标窗口愿意接收窗口消息、UIA 树可读、不在管理员权限下、没有保护。任何一条不成立都可能失败，而失败是正常结果。
- 不能给用户写「任意软件后台都能操作」。正确说法：「后台优先；不保证任意软件后台成功；失败按能力矩阵降级并说明原因」。
- 不确定时用 `desktop shot` 核对结果；拿不到窗口、控件、坐标、截图就报明确错误——不返回伪造的 0,0，不写「已输入」。
- 常见失败不当作 bug，而是降级信号。

## 5. 按应用降级原因

| 原因（怎么识别） | 发生了什么 | 首先怎么做 | 再不行 |
| --- | --- | --- | --- |
| `ELEVATED`：管理员权限程序 | 后台 helper 不是管理员，截不到、也点不了它 | 先请用户同意 `session`（不占主桌面） | 任务依赖主桌面已开窗口或子会话不可用时，才请用户同意 `foreground` |
| `REAL_INPUT_ONLY`：只认真实输入的 UI 工具包 | PostMessage 被静默丢弃。窗口类：Java/AWT/Swing（`SunAwt*`、`java*`）、Tk、Chromium/Electron/Edge（`Chrome_WidgetWin_*`）、WebView2/Wails（`WailsWebviewWindow`）、Qt（`Qt*QWindow`）、JavaFX（`GlassWndClass`） | 先试 `uia`；仍不行 → 请用户同意 `session` | 需要主桌面已开窗口 → 请用户同意 `foreground` |
| 浏览器内核窗口（`Chrome_WidgetWin_*`、浏览器 exe） | 后台消息动不了，UIA 只列得到浏览器外壳（标签、菜单），列不到网页内容 | 网页任务改用自己的 `page_*`（L0）或 `desktop open(url=...)` 走专用浏览器 | 只有要操作用户**已打开的**那扇页面才请用户同意 `foreground`；新开无状态网页任务 page_* 不行时优先 `session` |
| UIA 无控件 / 自绘界面 / 游戏（`GAME_CLASSES`：unitywndclass、unrealwindow、SDL_app、GLFW、valve001、godot 等） | 控件树空或无有效控件 | 用 `shot` 截图按像素（L1）；或请用户同意 `session` | 仍需真实前台 → 请用户同意 `foreground` |
| 子会话环境未就绪（`needs-repair` / `needs-restart` / `blocked`） | 起不来独立子会话 | 设置页按诊断修复/重启（可能 UAC） | 不能把子会话说成可用；必要时按 L3 规则请用户同意 |
| 安全桌面：锁屏、登录、UAC、Windows Security | 禁止任何前台输入 | `L3_SECURE_DESKTOP` 直接拒绝，不做 | 等用户自己处理 |
| 窗口已关闭 / 消失 / 最小化 / 无句柄 | 目标不在或不可用 | 报明确错误，重新 `windows` 找窗口 | 不要继续按旧 hwnd |
| 文档没有默认程序 | 系统没有该文件关联 | 用 `scripts/document-viewer.ps1` 内置查看器打开并记为 **warning**（不算失败） | — |
| 内置 Chromium 缺失/损坏 | `BROWSER_RUNTIME_*` 错误码 + hint | 按 hint 跑 `node scripts/fetch-chromium.mjs --verify` / 重新拉取 | 只有显式 `EVOCU_BROWSER_ALLOW_SYSTEM=1` 才允许系统 Edge/Chrome fallback；默认不换 |
| 动作超时 / 结果不确定 | 队列超时或 UIA 10 秒超时 | 先 `desktop shot` 看结果再决定 | 不重复到发出去为止；不得报成功 |

### 按应用类型速查

| 应用 | 首试 | 说明 |
| --- | --- | --- |
| 普通 Win32 程序/对话框/记事本 | L1 窗口消息；可读控件的先 UIA | 同权限、标准控件通常能成功 |
| 管理员权限程序、部分游戏 | L1 会被 `ELEVATED` 拒绝 → L2 `session` | 不占主桌面 |
| Chromium/Electron/Qt/Java/WebView2 | L1 的 `REAL_INPUT_ONLY` 命中 → UIA 或 `session` | 网页任务先用 `page_*` |
| UWP/Store 应用 | `inspect_window` + UIA | 没有 exe 的条目按 appId 管理 |
| 锁屏/登录/UAC | 无 | L3 也直接拒绝 |

### 按应用策略（`app-policies.json`）

- 可以为单个程序设 `mode: 'foreground' | 'background' | 'session'` 与可选的 `perception: 'uia' | 'screen' | 'browser'`；匹配 `exe:` / `app:` / `title:`，首条命中。
- 按应用设 foreground 是用户的单程序策略；仍要过 `startForeground()` 的 L3 请求和每个 L3 闸门，不能绕过。
- 改策略不会追溯已有操作；已保存操作按它记录时的运行位置重放。

## 6. 结论（写用户文档时的固定口径）

- 有 L0–L3 四级：L0 专用与只读 → L1 后台输入 → L2 控件树 + 子会话 → L3 前台授权。
- **不得宣称任意软件后台成功**；后台能成功有边界，失败按 `ELEVATED` / `REAL_INPUT_ONLY` / UIA 无控件 / 子会话未就绪等原因逐级降级并说明。
- 前台 L3 是最后手段，必须用户同意，提示音 + 非抢焦点通知，15 秒超时默认拒绝，执行后恢复现场。
- 以上是设计口径，不是实测结论；本文不引用任何验收数据。
