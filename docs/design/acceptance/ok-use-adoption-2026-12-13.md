# 借鉴 ok-use 的 M0–M4 改造 验收 — 2026-12-13

分支 `feat/faster-reaction`。参考同类仓库 `ok-oldking/ok-use` 的"文字优先 + 一次调用多步 + 后台安全"思路，落地 M0–M4（M5 通用脚本暂缓）。只改 `src/`、`scripts/` 与测试。

## 改了什么

- **M0 `inspect_window`（`src/desktop/inspect.ts` + 工具）**：只读分类器。用现有 `windows/class/uia list` 判断窗口是 `accessible / no-tree / game / browser`，给出该走哪条路（uia 文字 / 截图 / 自己的 CDP 浏览器），并给示例控件。后台/前台两种模式都接上（`desktop.ts`/`screen.ts` 的 `inspect` 动作）。
- **M1 `batch`（`src/desktop/batch.ts` + 工具）**：一次调用按顺序跑多步 `click/drag/move/type/press/scroll/uia/paste/wait`，前面各步 `quiet`（不附图），最后一步附一张校验图。只允许输入类动作（禁 `open/close/finish/record/stop/review/shot/zoom/...`），≤25 步，禁嵌套；任一步失败按"已完成 N/M 步"如实报错，不伪造。`DESKTOP_NOTE` 增加 batch 引导。
- **M2 UIA 后台安全 + 文字默认**：
  - `uia invoke` 对**经典控件**（Button/CheckBox/RadioButton，且有原生 HWND）改用 **`BM_CLICK` 同步发给控件自己的窗口**；对**有原生 HWND 的非经典控件**改用 **MSAA `accDoDefaultAction`**（`AccessibleObjectFromWindow` + `IAccessible`）；都对不上才回退 `InvokePattern`。真机验证经典按钮路径**不会把目标窗口顶到前台**。
  - 新增**抢焦点红线守卫**：`uia invoke` 后若前台窗口变成目标窗口（说明被激活），立即返回红线错误（不补回、不谎报）。**真机发现**：WinForms 上 `InvokePattern.Invoke()` 确实会抢前台——这条守卫是必要的。**`select/toggle/expand/collapse` 无后台安全替代**：照常执行，但若把窗口顶到前台，会在结果文字里**如实提醒**（不硬拦，避免打死能力）。
  - **STA 隔离 + 熔断**：`uiaIdentities` 的所有读写加 `uiaGate` 锁（超时后被丢弃的 STA 线程可能仍在走它，锁避免竞态）；每个 UIA 调用仍跑在独立 STA 线程，超时即丢弃、下次新起（隔离）；**连续 2 次超时 → 该窗口冷却 30 秒**，冷却期直接拒绝并提示改用截图。
  - `DESKTOP_NOTE` 首句改为"能读无障碍文字就先读文字，截图只在没控件/看视觉时用"。
  - 说明：`LegacyIAccessiblePattern` 在本机 .NET Framework 的 UIAutomationClient 中**不存在**，故用 `BM_CLICK` 等价替代。
- **M3 ref 动作 + 文字读回（`desktop.ts`）**：`uia setValue/invoke/select/toggle/expand/collapse` 后自动 `getText` 读回并写进结果（读不到就不写）；**uia 默认只回文字、不附图**，要看画面给 `shot:true`。窗口关闭仍会解绑并如实说明（文字模式下用一次轻量存活检查保留该语义）。
- **M4 策略感知（`policies.ts` + `inspect_window` + 设置页）**：`AppPolicy` 新增可选 `perception: 'uia'|'screen'|'browser'`；`parsePolicies` 兼容旧文件、非法值丢弃；新增 `policyPerception()`；`inspect_window` 会把匹配到的策略作为一行建议附加。**DSH 设置页**的「按应用」编辑器新增「感知方式」选择（自动 / 无障碍文字 / 截图 / 网页 CDP）；`plugin/lib/settings.js` 的 `/policies` 校验与归一化同步支持（合法值保留、非法值报错）。

## 测试（实跑）

- 新增：`tests/desktopBatch.test.ts`（6）、`tests/desktopInspect.test.ts`（6）、`tests/desktopUiaText.test.ts`（3）、`tests/policiesPerception.test.ts`（3）。
- 同步旧契约断言：`tests/desktopUiaInput.test.ts` 中"uia 动作默认附图"改为"默认文字、`shot:true` 才附图"，并保留"窗口关闭解绑"语义。
- 全量：**380 tests / 378 pass / 0 fail / 2 skipped**（基线 362；+18）。一条既有计时类 `desktopRecording` 用例在全量中偶发（单跑两次均 7/7 通过），与本改动无关。

## 真机验证

- `tests/desktopUia.test.ts`（真实 WinForms 窗口 + 真实 helper）**通过**：`BM_CLICK` 按下按钮生效、目标窗口**不被顶到前台**、红线守卫未误伤。
- `win32.ps1` 的 C# 块用 Windows PowerShell 5.1 单独编译：**COMPILE OK**。

## 门禁

| 门禁 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm test`（全量） | 380 / 378 / 0 / 2 skipped |
| `npm run build` | exit 0 |
| `git diff --check` | 无输出 |
| 真实 UIA 集成测试 | pass |

## 未做 / 后续

- **单持久 STA worker（复用线程）** 未采用：helper 单线程处理请求，per-call STA + 超时丢弃已满足隔离；持久 worker 的"中毒状态"更难判定，风险更高。已用加锁 + 熔断覆盖并发与卡死。
- `scrollIntoView` 维持后台可用（集成测试的既有契约要求）。
- 非经典控件若既无 HWND 也无 MSAA，仍回退 `InvokePattern`；此时若抢前台会被红线守卫报错。
