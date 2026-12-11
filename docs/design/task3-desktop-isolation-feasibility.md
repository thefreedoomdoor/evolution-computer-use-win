# Windows 多桌面隔离 + 审计浮窗缩略图 — 可行性评估（2026-12-11）

结论先行。**目标**：让 agent 在“不可见/不打扰用户”的桌面里操作（避免窗口挡住用户），并在用户可见桌面上的审计浮窗里实时显示该目标窗口的缩略图。

## 0. 结论（Go / No-Go）

| 设想 | 结论 | 理由（一句话） |
| --- | --- | --- |
| 在“任务视图虚拟桌面”里隐藏操作 | **No-Go** | Win10/11 没有受支持的“创建/切换虚拟桌面并让窗口仍可渲染”的公开 API。 |
| 用 `CreateDesktop`/`SwitchDesktop`（窗口站桌面）隔离 | **No-Go** | 非活动桌面不是输入桌面、不被 DWM 合成；要么收不到输入/截不到图，要么切走用户可见桌面。 |
| 网页任务“真正不可见”运行 | **Go（轻量，src-only）** | 专用浏览器可 `--headless=new`，无窗口、用户看不见，CDP 截图照常。 |
| 审计浮窗显示目标窗口缩略图 | **Go（需改 helper/脚本，先说明）** | DWM 实时缩略（`DwmRegisterThumbnail`）近零成本；退路低帧 PrintWindow。 |
| 隔离桌面 + 其缩略图（原设想整体） | **No-Go** | 前两条不成立，缩略图也就没有“那个不可见桌面”可显示。 |

## 1. 关键技术事实（Windows API 层）

- **任务视图虚拟桌面**：没有受支持的公开 API 去**创建/切换**虚拟桌面。`IVirtualDesktopManager`（COM，公开）只能 `IsWindowOnCurrentVirtualDesktop` / `GetWindowDesktopId` / `MoveWindowToDesktop`，**不能创建也不能切换**。切换/创建要靠未文档化的 `IVirtualDesktopManagerInternal`，随 Windows build 变、常崩溃。→ 不能作为“隐藏给用户”的受支持机制。
- **窗口站桌面（`CreateDesktop` / `SwitchDesktop`）**：桌面对象可以有多个，但**只有一个“输入桌面”**接收真实输入；`SwitchDesktop` 切换的是**用户看到并输入的那块桌面**（会打断用户，等同接管）。非活动桌面**不被 DWM 合成**：`PrintWindow` 多为黑屏/空白，`DXGI Desktop Duplication` 只镜像**活动输出**。→ “不可见 + 可截图 + 可接受输入”三者无法同时成立。
- **虚拟桌面里被 cloaked 的窗口**：仍在同一窗口站/桌面对象上，`PostMessage` 也许能进队列，但窗口被 DWM cloaked → `PrintWindow` 基本空、无法可靠截图；因此“后台偷偷操作并看到结果”不成立。
- **缩略图**：`DwmRegisterThumbnail(overlayHwnd, targetHwnd)` + `DwmUpdateThumbnailProperties` 可把**目标窗口**实时缩略进你的浮窗；GPU 合成、成本近零。但它对 cloaked（其它虚拟桌面）、最小化、以及**无窗口的 headless 浏览器**无效。

## 2. 与现有代码的衔接

- **helper**：`src/desktop/win32.ps1` 目前只用 `DwmGetWindowAttribute(...,14 cloaked)` 判 cloaked、`PrintWindow(PW_CLIENTONLY|RENDERFULLCONTENT)` 取窗口图；**没有** `CreateDesktop/SwitchDesktop`、DXGI、`DwmRegisterThumbnail`。后台模式走 `PostMessage` + `PrintWindow`，已实现“不抢焦点”。（`grep` 确认）
- **浮窗/前台接管与绘制**：`scripts/windows-takeover.ps1` + `scripts/windows-takeover.cs`（含预编译 `scripts/native/wcu-takeover-netfx.dll`）。`.cs` 里目前只用 `DwmFlush()` 刷自己的重绘，**没有**注册缩略。
- **浮窗内容管线**：插件 `plugin/lib/activity.mjs` 把活动写 `~/.evolution-computer-use/activity.json` → `src/desktop/overlay.ts` 每秒读 → 交给浮窗助手绘制，**只传文本/进度，不传图像**。
- **审计**：`src/audit.ts` + `src/appearance.ts` 管截图落盘与保留策略；“实时缩略”与它们是两条路（缩略走浮窗，不落盘）。

## 3. 主要风险

- **不可见桌面上输入是否生效**：不可靠（非输入桌面收不到真实输入；cloaked 窗口不可见/难截图）。
- **抢焦点**：`SwitchDesktop` 会切走用户当前桌面 = 打断；本项目后台模式红线禁止自行切。
- **缩略图来源**：DWM 缩略对 cloaked/最小化/headless 无效；低帧 `PrintWindow` 有 CPU 成本、且只对可见窗口有效。
- **权限/多会话**：跨桌面、跨会话受限；服务会话（Session 0）不支持。

## 4. 若做，最小原型方案（仅描述；涉及 helper/脚本，**动手前先征得同意**）

**原型 A（网页隐形，src-only，Go）**
- `src/browser/edge.ts` 的 `launchArgs` 增加可选 `--headless=new`（一个开关，默认关）；`browser.ts`/`page.ts` 不变。
- 验证：`page_open → page_read → page_click` 在 headless 下照常；`Page.captureScreenshot` 仍能出图；**用户桌面上无窗口**。
- 边界：headless 下 `bringToFront`/`show`（给用户扫码登录用）无意义——需要登录时仍得临时用可见窗口；可作为“已登录后再 headless”的折中。

**原型 B（审计浮窗缩略图，需改 `scripts/windows-takeover.cs`，Go-有条件）**
- 在浮窗宿主里加一个“缩略”模式：给定 `targetHwnd` + 浮窗上的矩形，`DwmRegisterThumbnail(overlayHwnd, targetHwnd)` + `DwmUpdateThumbnailProperties` 画实时小图；`overlay.ts`/`activity.json` 把当前绑定的 hwnd 与开关传下去。
- 验证：`desktop open` + 一次动作，审计浮窗里出现该窗口的实时缩略；关窗/换窗时注销重注册。
- 退路：DWM 不可用时，低帧（1–2 fps）`PrintWindow` 小图推给浮窗。
- 注意：与原型 A 不叠加——headless 浏览器没有窗口可缩略；缩略只对“可见/未最小化”的目标窗口有意义。

## 5. 更轻的替代（不改桌面模型）

- **网页任务**：直接用原型 A（headless 专用浏览器），这是最接近“不可见且可操作可截图”的现实路径。
- **桌面程序**：维持现有后台模型（`PostMessage + PrintWindow`，不抢焦点）；用**审计浮窗缩略**让用户“看得见 agent 在做什么”，而不追求“把窗口藏起来”。
- 若只想“别挡住用户”：把目标窗口移到副屏/角落、或临时最小化遮挡窗口——但这些会改用户布局，**不推荐自动做**。

## 6. 建议

- 采 **原型 A（headless 网页）** 作为“隐形操作”的落地（src-only，风险低，先做评估可先跑一次 headless 冒烟）。
- **原型 B（DWM 缩略）** 作为“让用户看得见”的落地，但需改 `scripts/windows-takeover.cs`，按约定**先说明再动**。
- **放弃**“在不可见桌面上运行任意桌面程序并缩略”的整体设想（No-Go）。