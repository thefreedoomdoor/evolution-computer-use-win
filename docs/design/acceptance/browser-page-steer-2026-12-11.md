# 浏览器网页任务引导 page_* 验收 — 2026-12-11

分支 `feat/faster-reaction`。来自 `audit-2026-12-11.jsonl` 的复盘：一次中国大学 MOOC 测验里，agent 在 Chromium 后台点击被拒后，按旧提示去对**用户自己的 Edge** 做 `uia list`（17:46:51 +17.0s、17:47:16 +9.8s，120→296 个控件），而**网页内容根本不在 UIA 树里**，白费约 27s，最后才改用专用浏览器 `page_*`。本次把该提示改成直接引导 `page_*`。

## 1. 改动（只改 `src/`）

- `src/desktop/desktop.ts` `refuseRealInputOnly`：对 `Chromium/Electron/Edge` 单独给“网页走 page_*”的文案——
  明确：后台消息动不了它；**UIA 只看得到浏览器外壳（标签、菜单），列不出网页内容，不要对它 uia list**；网页任务改用 **agent 自己的专用浏览器（CDP）**：`desktop action=open 带 url` 或直接 `page_open`，再用 `page_read/page_click/page_type/page_eval` 操作，登录让用户在那个专用浏览器里扫码；**只有确实要操作用户「已经打开的」这扇 Edge 页面时才谈前台**；不要改用命令行、不要自行切前台。
  其它“只认真实输入”的框架（Java/AWT、Tk、Qt、WebView2、JavaFX）**保留原 uia 指引**。
- `src/tools.ts` `DESKTOP_NOTE`：结尾补一句“浏览器里的网页内容用 page_* 打开该网址操作，别对浏览器窗口 uia list（只看得到外壳）；只有动用户已开的那个页面才谈前台”。

## 2. 门禁（实跑）
| 门禁 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm test`（全量） | **344 tests / 342 pass / 0 fail / 2 skipped** |
| `git diff --check` | 无输出 |

基线 340/338/0/2 → 新增 4 例（`tests/desktopBrowserSteer.test.ts`），故 344/342/0/2。未新增任何抢焦点 API。

## 3. 三件套测试（`tests/desktopBrowserSteer.test.ts`，精确字符串）
- **正向**：`Chrome_WidgetWin_1` 上的 `click` → 错误消息**逐字等于** 新的浏览器文案；且**没有**发出 `click`（不在后台向浏览器投递输入）。
- **边界**：`SunAwtFrame`（Java）上的 `click` → 仍**逐字等于** 原 uia 指引文案（别的框架不受影响）；浏览器文案里进一步断言含 `page_open`、含「不要对它 uia list」、含「只有确实要操作用户「已经打开的」这扇 Edge 页面时」。
- **拒绝路径**：`paste` 在 Chromium 上同样得到浏览器文案，且**没有**发出 `paste`（所有输入动作一律先拒、绝不投递）。
- 另更新既有断言：`desktop.test.ts` 的分类表对 Chromium 改判为新文案，`desktopClipboard`/`desktopUiaInput` 的 Chromium 拒绝断言改到新文案。

## 4. 真机依据
- 分类与“先拒后不投递”的真机行为**之前已实证**：`audit-2026-12-11.jsonl` 17:46:34 记录，真实 Edge 窗口（class `Chrome_WidgetWin_1`）的 `desktop/click` 被拒、未发点击。本次只改这条拒绝的**文案**（把「先试 uia」改成「网页走 page_*、别对浏览器 uia」），不改变“拒绝且不投递”的行为，故不新增真机输入行为。
- 预期收益：像这次测验的场景，可直接省掉那约 27s 对浏览器外壳的 `uia list`，一步切到 `page_*`。