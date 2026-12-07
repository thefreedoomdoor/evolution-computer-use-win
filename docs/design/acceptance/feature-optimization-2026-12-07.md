# 功能优化验收 — 2026-12-07（Tier 1–3）

分支 `main`，工作区 `D:/evolution-computer-use`。按「第一梯队 → 第二梯队 → 第三梯队」逐项完成 13 项功能优化，每项三件套测试（正向 / 边界 / 拒绝），每个梯队跑 `npm run build` + `npm test`。

## 1. 门禁（最终）

| 门禁 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0，`lib/` 重建（gitignore，不入库） |
| `npm test`（全量） | **318 tests / 316 pass / 0 fail / 2 skipped** |

基线 241/239/0/2 → 新增 **77** 个测试（10 个新测试文件 + 扩充既有文件）。两个 skip 仍是「非 Windows」用例。

## 2. 逐项改动

### 第一梯队

| # | 项 | 改动文件 | 测试 |
| --- | --- | --- | --- |
| 1 | 剪贴板读写 + 粘贴 | `src/desktop/win32.ps1`（P/Invoke + `ClipGet/ClipSet/Paste`，`clipget/clipset/paste` op）、`src/desktop/desktop.ts`（`clipboard`/`paste` action，`CLIPBOARD_BUSY` 归一化）、`src/desktop/turns.ts`（`INPUTS.paste`）、`src/tools.ts`（说明） | `tests/desktopClipboard.test.ts` 12 例 |
| 2 | 同源 iframe 递归 | `src/browser/pageLib.ts`（`roots()` 进同源 frame；`viewportOffset`/`hitTest`/`reaches` 跨 frame 坐标与命中；`visibleText`/`focus`/`has` 帧感知；VERSION→2） | `tests/computerIframe.test.ts` 4 例 |
| 3 | JS 弹窗处理 | `src/browser/page.ts`（订阅 `Page.javascriptDialogOpening`，alert/beforeunload 接受、confirm/prompt 取消，`takeDialogs()`）、`src/tools.ts`（`dialogNote` 追加到动作结果） | `tests/computerDialog.test.ts` 8 例 |
| 4 | 新标签页接管 | `src/browser/browser.ts`（`tabs()`/`switchTab()`，adopt 时优先非 about:blank）、`src/tools.ts`（`page_tabs`/`page_switch`） | `tests/computerTabs.test.ts` 9 例 |
| 5 | UIA getText / wait | `src/desktop/win32.ps1`（`UiaReadText` Value/Text/Name、`UiaWaitFor`、`getText`/`wait` op、wait 放宽 STA 超时）、`src/desktop/desktop.ts`（`UIA_OPS`、getText/wait 分支）、`src/tools.ts`（说明） | `tests/desktopUiaInput.test.ts` 新增 7 例；真机夹具 +3 检查 |

### 第二梯队

| # | 项 | 改动文件 | 测试 |
| --- | --- | --- | --- |
| 6 | brief() 按需/增量 | `src/browser/page.ts`（`location()` 轻量读取；`brief()` 按 URL 缓存）、`src/tools.ts`（`where` 用 `location()`） | `tests/computerBrief.test.ts` 4 例 |
| 7 | UIA 失效 ref 重定位 | `src/desktop/win32.ps1`（`UiaIdent` 身份缓存、`UiaFindByIdentity`、`UiaResolveOrRelocate`：路径失效或指向别的控件时按 automationId/name 重找；从未列过的 ref 仍报失效） | 真机夹具新增检查（树位移后旧 ref 仍命中「同步」）；`tests/desktopUia.test.ts` 21 检查 |
| 8 | 中文口语应用名 | `src/apps/library.ts`（`stripVerb` 剥动词前缀；`resolveFuzzy` 相邻字对 Dice 相似度兜底；`resolveExact` 拆出） | `tests/appsFuzzy.test.ts` 8 例 |
| 9 | 无 exe 的 UWP 条目过期 | `src/apps/scan.ts`（L1 成功时按 StartApps 结果 + 14 天 TTL 复核 appId-only 条目；L1 失败不删） | `tests/appsExpiry.test.ts` 5 例 |
| 10 | 操作失败诊断 + 持久化 | `src/procedures/run.ts`（`stepWanted`/`nearestControl`/`failureWithHint`；`Failure.wanted`）、`src/procedures/library.ts`（`.runs.json` 持久化，上限 500）、`src/tools.ts`（用 `failureWithHint`） | `tests/procedureDiagnosis.test.ts` 8 例 |

### 第三梯队

| # | 项 | 改动文件 | 测试 |
| --- | --- | --- | --- |
| — | 截图差异校验 | `src/desktop/desktop.ts`（`after()` 置 `expectChange`，`shot()` 比对上一张 sha1，未变时追加「和上一步一模一样…」提示，仍算成功） | `tests/desktopDiff.test.ts` 5 例 |
| — | 审计日志轮转 | `src/audit.ts`（`pruneTotal`：日文件总大小上限，删最旧、不动今天）、`src/appearance.ts`（`maxLogMB` 默认 200）、`plugin/lib/settings.js` + `client.js`（暴露设置项） | `tests/audit.test.ts` 新增 3 例 |
| — | zh/en locale 对齐 | 两文件本已同构；新增守卫测试防漂移 | `tests/locale.test.ts` 4 例 |

## 3. 真机验证

### 3.1 桌面 / UIA（真实 WinForms 窗口 + 真实 helper）

`tests/fixtures/desktop-uia.ps1` 通过真实 helper 子进程驱动一个真实 WinForms 窗口，**21 项检查全过**（`DESKTOP_UIA_OK 21`），含新增：
- getText 读回 setValue 写入的「新文本」，`how=value`；
- wait 命中存在的控件、对不存在 ref 超时返回 `reached=false`；
- 树位移（删除前一个控件使 raw 索引整体前移）后，旧 ref 仍按身份命中「同步」，不误中位移进来的兄弟控件。

### 3.2 剪贴板（真实系统剪贴板）

经真实 helper 往返：`clipget` 读到用户当前剪贴板（`清理 pointer-state`）→ `clipset` 写 `ECU_TEST_123` → 读回一致 → 写回原值 → 读回一致。**已恢复用户原剪贴板内容。**

### 3.3 浏览器（真实 Edge，headless，一次性临时 profile）

自起本地 HTTP 服务 + 真实 Edge（`--headless=new`，临时 `--user-data-dir`，跑完 `killBrowser` 清理），用真实 `createBrowser`/`createPage` 驱动：

```
PASS  iframe: inner control is listed
PASS  iframe: inner text is read
PASS  iframe: clicking the inner control does not throw
PASS  dialog: confirm() dismissed within a second (no 15s hang)  — 17ms
PASS  dialog: the confirm is reported as a confirm  — [{"type":"confirm","message":"确定删除？","accepted":false}]
PASS  tabs: a popup target is listed  — 2 tabs
PASS  tabs: switching to the popup reads its content
PASS  brief: same URL is stable
PASS  brief: a new URL re-reads
9/9 checks passed
```

## 4. 未做 / 降级说明

- **跨源 iframe**：只做了同源（`contentDocument` 可达者）。跨源 frame 需 `Page.getFrameTree` + 每帧 execution context，属更大改动，本次未做；跨源 frame 会被安全跳过（不崩、不误报）。
- **UWP 过期用 TTL**：StartApps 结果本身可能瞬时缺项，故加 14 天 TTL 兜底；`maxLogMB` 默认 200MB、`0` 可关。
- **截图差异校验是提示不是判定**：屏幕不变可能是点偏、也可能只是慢刷新或无害点击；因此只追加提示，不判失败、不伪造成功。
- **设置页仍只有中文**（99 处硬编码 label，无 i18n 层，属既有设计）；locale 对齐只覆盖 `plugin/locale/*.json` 的 `meta`。
