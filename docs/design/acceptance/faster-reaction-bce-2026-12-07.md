# 加速 B/C/E 验收 — 2026-12-07

分支 `feat/faster-reaction`（接 A+D 之后）。B 砍固定等待/往返、C 预热、E 少图/少步。只改 `src/`。

## 1. 改动

### B. 砍固定等待与往返（`src/desktop/desktop.ts`）
| 项 | 改动 |
| --- | --- |
| 动作后 settle | `SETTLE_MS` 400→**200ms**（导出便于校验）；`after()` 仍先短暂等待再截图，只是更快。 |
| 开窗/寻窗轮询 | `APPEAR` 轮询 `min(500,…)`→`min(150,…)`；`waitFresh` 400→`POLL_MS(150)`；后台浏览器选窗 `pause(400)`→`POLL_MS`（次数 12→16，总等待相近但更灵敏）。 |
| 纯 url 等待 | `pause(1500)`→`URL_WAIT_MS=800`。 |

（未合并 `picture()` 里那次 `windows` 往返：它同时用于 `visible()` 的窗口存活校验与 `changes()`，删掉会改变错误语义，故保留。）

### C. 预热（`src/computer.ts`）
- 打开桌面控制（`setDesktop(true)`）时，对**真实**助手立即发一次轻量 `call('windows')`：PowerShell 启动 + `Add-Type` 编译在这里付掉，不再拖到首个动作。测试注入的 `desktopDriver` 不预热，避免打乱其调用记录。

### E. 少图/少步（`src/desktop/desktop.ts`、`src/tools.ts`）
- 新增 `quiet` 参数：动作带 `quiet:true` 时，**跳过动作后的 settle + 截图**，只回一句「已…」。适合连点/连输这类确定动作，最后 `desktop shot` 确认一次——把 N 帧截图压成 1 帧。
- 工具 schema 增 `quiet: {type:boolean}`；`DESKTOP_NOTE` 增加「连点/连输可加 quiet:true 跳过逐步截图」的提示。

## 2. 门禁（实跑）
| 门禁 | 结果 |
| --- | --- |
| `npm run typecheck` | exit 0 |
| `npm run build` | exit 0 |
| `npm test`（全量） | **340 tests / 338 pass / 0 fail / 2 skipped** |
| `git diff --check` | 无输出 |

在 338 基础上新增 2 例（quiet 跳图、settle=200），故 340/338/0/2。未新增任何抢焦点 API。

## 3. 测试
- `tests/desktop.test.ts`：
  - 「quiet 跳过逐步截图」——`click quiet:true` 返回 `已点击。`、无 image、shot 数不变；随后普通 `click` 仍带图、shot+1；`click` 动作本身照常执行。
  - 「settle 保持较短」——`SETTLE_MS === 200`。
- 既有 desktop/desktopDiff/desktopZoom/policyRoute/desktopMode 等全过（确认 quiet 默认 false 不影响旧行为、预热不影响注入驱动）。

## 4. 真机验证（真实 `win32.ps1` + 真实记事本）
```
open (cold) took 3794ms                       ← 冷启动（含 Add-Type 编译）
quiet click -> text="已点击。" image=none      ← E：quiet 不发图
normal click -> image=present                 ← E：普通动作仍带图
finish -> 任务结束，已关闭本任务新开的 1 个窗口。
VERDICT: PASS
```
预热效果（新驱动，先 warm 再首动作）：
```
warm (windows) took 2507ms                    ← 编译在“开启桌面控制”时付掉
first open AFTER warm: 2274ms (cold ~3794ms)  ← 首个动作少付约 1.5s 的编译
VERDICT: PASS
```

## 5. 预期收益 / 边界
- 每步 settle 少 200ms；开窗/寻窗轮询更灵敏；纯 url 少等 700ms。
- 首个动作少约 1.5s（编译提前到开启桌面控制时，与用户/Agent 的准备重叠）。
- quiet 让“连点 N 下”的截图从 N 帧降到 1 帧，显著省 token 与时间；代价是中途不自动看图，需 agent 自己决定何时确认。
- 仍只加速“每步”与冷启动；模型自身思考时间不受插件控制。
