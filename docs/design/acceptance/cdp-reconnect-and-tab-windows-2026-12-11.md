# CDP 自动重连 + page_tabs 窗口映射 验收 — 2026-12-11

分支 `feat/faster-reaction`。任务 1（断线重连 + 幂等重试）、任务 2（标签↔窗口映射）。只改 `src/`。

## 任务 1：CDP 断线自动重连 + 幂等重试

### 改动
- `src/browser/browser.ts`
  - 抽出 `connectMain(preferredId?)`：重连时**优先回到同一个 target id**（同一标签页）；否则挑非 about:blank / 第一个 / 新建。
  - `run(work, retryOnDisconnect=false)`：捕获「浏览器连接已断开」时——
    - 若调用方声明可重试（读/幂等），先用 `running(profileDir)` 判断浏览器是否还在：
      - 在 → `dropMain()` + `connectMain(usedId)` 后**重试一次**；
      - 不在 → 不重连、不偷偷重启，抛明确错误：`浏览器已经关掉了，这一步没有做成（之前的调试连接也断了）：先用 page_open 重新打开，再看当前页面。`
    - 不可重试（有副作用）/ 已 abort / 不是断线 → 原样抛出。
- `src/tools.ts`：`run(work, retry)` 第二参数；**只读/幂等**的 `page_read`、`page_shot`、`page_wait`、`page_eval` 传 `true`；`page_open`、`page_click`、`page_type`、`page_press`、`page_scroll`（及其内部 `where` 读数）保持不重试（避免重复点击/输入/已发出的动作）。

### 测试（`tests/computerReconnect.test.ts`，4 例，精确字符串）
- **正向**：首连的 socket 掉线 → 重连并**在同一标签**（`ws://x/a` 两次）重试一次，`page.evaluate` 最终拿到 2。
- **边界**：健康连接 `connects === 1`，不重连。
- **拒绝路径**：有副作用的 `page.click` 断线时 `connects === 1`（不重放），错误逐字等于 `浏览器连接已断开`。
- **拒绝路径（浏览器真的没了）**：`running` 首 9222、重连时 0 → 不重连（`connects === 1`），错误逐字等于上面那句“浏览器已经关掉了…”。

## 任务 2：`page_tabs` 显示「标签 ↔ 窗口」映射

### 改动
- `src/browser/cdp.ts`
  - `browserSocketUrl(port)`：取 `/json/version` 的浏览器级 ws 地址。
  - `windowIdsForTargets(port, ids, connect)`：用**一条**浏览器级连接，对每个 target 发 `Browser.getWindowForTarget`，返回 `Map<targetId, windowId>`；整条失败或单个失败都**尽力而为**（缺的就留空，不打断标签列表）。
- `src/browser/browser.ts`：`deps.windowIds?` 可注入；`tabs()` 每个标签带 `windowId?`（取不到就不带，保持可用）。
- `src/tools.ts`：`arrangeTabs(tabs)`——同一窗口的标签归一组（窗口按首次出现排序），无 windowId 的归到**最后**的「未分组窗口」；`page_tabs` 按组展示、组内仍用**全局 1..N 序号**；`page_switch` 用**同一** `arrangeTabs` 顺序解析序号（保证「看到的号」和「切过去的号」一致）；**全部没有 windowId** 时降级为扁平列表 + 一句说明。

展示样例（同一窗口 11 的 a、c 在前，窗口 22 的 b 在后）：
```
窗口 1（windowId=11）：
  1. 【当前】首页 · https://a/
  2. 文档 · https://c/
窗口 2（windowId=22）：
  3. 登录 · https://b/
```
降级（拿不到任何 windowId）：
```
1. 【当前】首页 · https://a/
2. 登录 · https://b/
（浏览器没给窗口分组，按标签顺序列出；page_switch 用上面的序号）
```

### 测试（`tests/computerTabs.test.ts` 新增 5 例 + 改 1 例，精确字符串）
- 多窗口分组文案（逐字）；`page_switch index=2` 在分组顺序下切到「文档」（分组顺序 a,c,b）。
- 单窗口成一组；部分缺 windowId → 归到「未分组窗口」最后。
- `tabs()` 带上注入的 windowId（a=141，b 缺 → undefined）；window 查询抛错时 `tabs()` 仍可用（best-effort，全部 undefined）。
- 既有扁平用例更新为带降级说明。

## 门禁（实跑）
| 门禁 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm test`（全量） | **353 tests / 351 pass / 0 fail / 2 skipped** |
| `git diff --check` | 无输出 |

基线 344/342/0/2 → 新增 9 例（reconnect 4 + tabs 分组 5），故 353/351/0/2。未新增任何抢焦点 API。

## 真机验证
- **任务 2（真实 Edge，headless，临时 profile）**：新开 3 个标签，`browser.tabs()` 三个都拿到 `windowId=1798465846`，且属于同一窗口：
  ```
  tabs: [{"id":"746BE8","windowId":1798465846},…8BC037…, …8808CE…]
  all have a windowId: true
  all in the same window: true
  VERDICT: PASS
  ```
  说明 `Browser.getWindowForTarget` 经浏览器级 ws 在真实 Edge 上可用，不是“总是降级”。
- **任务 1**：真实“socket 偶发掉线”不好人为制造，故以确定性单测覆盖；上面那次真实操作也顺带证明正常 CDP 路径无回归。