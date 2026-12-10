# 加速（A 少发/发小图 + D 提示词瘦身）验收 — 2026-12-07

分支 `feat/faster-reaction`（基于 `06dd2d0`）。目标：让模型每步读得更少、回得更快。只改 `src/`。

## 1. 改动

### A. 少发/发小图（`src/desktop/desktop.ts`）

| 改动 | 说明 |
| --- | --- |
| 整图降档 | `IMAGE_EDGE` 1280→**1024**（整窗截图长边）；新增 `ZOOM_EDGE=1280`，`picture()` 对**整图**用 `IMAGE_EDGE`、对**放大裁剪**用 `ZOOM_EDGE`——整图更小省视觉 token，放大仍清晰。`view.scale=clientWidth/width` 仍精确，`click/type` 坐标不受影响。 |
| 画面没变不再附图 | 动作后 `shot()` 若 sha1 与上一步完全相同（已有检测），**返回文字不返回图**（「画面和上一步操作前一模一样，没再附图…要看就 desktop shot」）。省掉一整帧视觉 token。显式 `desktop shot` 与 `open` 首图始终带图。 |
| 读状态优先文字 | 工具说明明确：读界面优先 `uia op=list`（纯文字、无图，更省）。 |

### D. 提示词瘦身（`src/tools.ts`）

- `DESKTOP_NOTE` **1516 → 1269** 字符（约 −16%），每次模型调用都少这些 token：
  精简了 open/click/drag/press/record/review/uia/clipboard/paste 的冗长解释，把结尾重复的「后台输入说明」合并；新增一行「省时间：读状态优先 uia op=list；画面没变不再附图」。
- 保留所有动作名与关键红线语句（uia 先试、别自行切前台、别改用命令行），以及测试断言的精确片段。

## 2. 门禁（实跑）

| 门禁 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm test`（全量） | **338 tests / 336 pass / 0 fail / 2 skipped** |
| `git diff --check` | 无输出 |

基线 337/335/0/2 → 新增 1 例（`desktopZoom` 的 edge 断言），并把 `desktopDiff` 的用例改到新行为（同 337 不变），故 338/336/0/2。未新增任何 `SetForegroundWindow`/`SetFocus`/`AttachThreadInput`/`SendInput`。

## 3. 测试

- `tests/desktopDiff.test.ts`（改写）：画面不变的动作**不再附图**（`clicked.image === undefined`），仍报成功并给提示；画面变化则附新图；显式 `shot` 始终带图；`reset` 后重新看整图再比较。
- `tests/desktopZoom.test.ts`（+1）：整窗 `shot` 传 `edge=IMAGE_EDGE(1024)`，放大裁剪传 `edge=ZOOM_EDGE(1280)`。
- 其余 desktop 家族（desktop/desktopUiaInput/desktopClipboard/desktopSign/policyRoute 等）全过（84/84），确认坐标、UIA、剪贴板、任务窗清理不受影响。

## 4. 真机验证（真实 `win32.ps1` + 真实记事本）

```
full shot 1024×599; long edge ≤1024? true      ← 整图降档生效（原来 1280×748）
full shot image present: true
zoom: 第 1 级放大（整图 1024×599）… 这张局部图 1280×959   ← 放大仍用 1280，保持清晰
zoom image present: true
finish -> 任务结束，已关闭本任务新开的 1 个窗口。
VERDICT: PASS
```

（记事本光标闪烁会不断改像素，所以现场 `move` 未命中“画面没变”分支；该分支由 `desktopDiff` 单测确定性覆盖。）

## 5. 预期收益与边界

- 整图视觉 token ≈ (1024/1280)² ≈ 0.64，约省 **36%** 图像 token/步；画面不变的动作直接省掉整帧。
- 提示词每次调用少约 247 字符。
- 代价：整图细节略降，但 `zoom` 仍 1280 且可多级；坐标映射精确，不影响点击。
- 仍是「每步」加速；模型自身思考时间不受插件控制。
