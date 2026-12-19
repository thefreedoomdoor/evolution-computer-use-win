# 第 9 轮：真实活动 Desktop 多指针覆层

日期：2026-11-25 21:42–21:45（Asia/Shanghai）

## 结论

真实活动 DSH Desktop 中，三个直接子 Agent 在存活期间各自显示一枚**矢量鼠标箭头**（不是旧版彩色文字标签），带光晕、名称和颜色。点击穿透、不激活，覆层不移动真实鼠标。子 Agent 依次结束后，指针数量从 3 减到 0 并隐藏。

## 环境

- DSH Desktop 主进程 PID 10800，GUI http://127.0.0.1:6958
- profile：`C:\Users\freezingcold\.dsh\profiles\desktop\cordis.patch.yml`
- 活动插件：`D:\evolution-computer-use\probes\desktop-multi-pointer\index.mjs`
- 状态目录：`C:\Users\freezingcold\AppData\Local\Temp\dsh-multi-pointer-10800`

## 证据

- `real-dsh-three-cursors.png`：2560×1440 全屏截图，三枚矢量指针和 Agent 4/5/6 标签叠在实际桌面上。截图 helper 临时以 `DSH_MULTI_POINTER_CAPTURE=1` 启动，使 CopyFromScreen 能捕获分层窗口；生产 helper 保持截图排除。
- （日志证据 `helper.log` 已清理）原记录：helper PID 16348 记录 `refresh items=3 visuals=3 allowCapture=False`、`presented 3 visuals visible=True`，随后 `items=2 → 1 → 0`。

## 实现要点

`scripts/multi-pointer.ps1` 不再创建 WinForms 文字 Label，而是编译 `scripts/windows-takeover.cs` 并调用 `[DshTakeover.MultiPointerOverlay]::Run`。后者用 `PointerFrame.DrawVisuals` 在整块 `SystemInformation.VirtualScreen` 上绘制箭头/光晕/标签，通过 `UpdateLayeredWindow` 呈现；窗口扩展样式含分层、点击穿透、工具窗、不激活。

## 验证

- `npm run typecheck`：退出 0
- `npm test`：245 项，243 通过，0 失败，2 跳过（live Edge/微信 opt-in）
- `npm test -- tests/desktopMultiPointer.test.mjs`：5/5
- `npm test -- tests/desktopPointerRender.test.ts`：`POINTER_RENDER_OK 14`

## 限制

未验证每个指针随各自桌面动作更新坐标、多 Agent 输入路由、窗口级仲裁、真实鼠标回收、混合 DPI/多显示器/负坐标实屏，以及嵌套孙 Agent 的覆层表现。
