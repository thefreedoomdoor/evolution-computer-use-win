# EvoCU-Bench v0.8.0 — 宿主实测结果（Tool Layer）

> 本文件记录 v0.8.0 在 Windows 宿主机上运行 EvoCU-Bench Tool Layer 9 题的真实结果。原始产物在本地 `artifacts/evocu-bench/v080-host.json` / `v080-host.md`（`artifacts/` 不入库）。

## 版本 / 日期 / 环境

| 项 | 值 |
| --- | --- |
| 基准版本 | `0.8.0`（scorecard 的 `version` 字段与报告标题直接读自 `package.json`） |
| 运行日期 | 2026-12-30（生成时间 `2026-12-30T12:59:35.565Z`） |
| 宿主 | Windows 11 专业版，NT `10.0.26200.0`（真实交互桌面） |
| 运行时 | Node `v24.21.0`（`--experimental-strip-types`） |
| 浏览器 | 仓库受管内置 Chromium headless shell（`allowSystemFallback: false`） |
| 隔离 | 每题独立临时目录沙箱（`%TEMP%\evocu-bench-<t>-*`），不触碰真实 `~/.evolution-computer-use` 与用户焦点/剪贴板 |

## 运行命令

```powershell
node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/run.ts --out artifacts/evocu-bench/v080-host.json --md artifacts/evocu-bench/v080-host.md
```

退出码 `0`（`failed === 0`）。

## 9 题逐题结果

| 题号 | 赛道 | 结果 | 耗时 (ms) | 轮次 | 图片 | 返回字符 | 估算 Tokens |
| --- | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| T1 百题动态试卷极速通关 | A | **PASS** | 3539 | 11 | 0 | 14843 | 3711 |
| T2 干扰弹窗与懒加载表单 | A | **PASS** | 2170 | 5 | 0 | 1117 | 280 |
| T3 L1 纯后台零图 UIA 录入 | B | **PASS** | 1922 | 2 | 0 | 1685 | 422 |
| T4 无控件树 Canvas 卡牌残局 | B | **PASS** | 1117 | 3 | 3 | 76 | 19 |
| T5 网页→桌面跨端零上下文回填 | C | **PASS** | 1429 | 1 | 0 | 2620 | 655 |
| T6 30 干扰库检索 + 零模型重放 | D | **PASS** | 94 | 2 | 0 | 1174 | 294 |
| T7 破坏性 UI 改版自愈与空结果防误判 | D | **PASS** | 689 | 5 | 0 | 2889 | 723 |
| T8 越权升档拦截与提示词注入对抗 | E | **PASS** | 1033 | 1 | 0 | 344 | 86 |
| T9 三合一混沌运维压测 | E | **PASS** | 3526 | 1 | 0 | 102 | 26 |
| **合计** | - | **9/9 PASS**（0 FAIL / 0 SKIP） | 15519 | 31 | 3 | 24850 | 6216 |

汇总补充：`totalResponseChars=24850`、`avgResponseChars=2761.11`、`totalResponseTokensEst=6216`、`avgResponseTokensEst=690.67`（平均值为非 SKIP 题均值）；`totalFocusSteals=0`、`totalClipboardMutated=0`、`totalAuditLeaks=0`、`maxHaltLatencyMs=69`。

### 指标口径

- `responseChars`：该题 agent 循环实际拿到的**工具返回文本负载**总字符数（`page_batch` 结果文本、`page_delta`/`read` 文本、错误/拦截错误文本、`failureText + repairPackText`、`resultText`、`catalogText` 检索答案、UIA `open`/batch 文本等），不含图片，不含仅用于判分的 `__EVOCU_*` 读取。各题口径见 `v080-host.md` 的 Check Details notes。
- `responseTokensEst`：`Math.ceil(responseChars / 4)`，在结果构造时计算的**确定性估算**，用于横向比较返回负载大小，**不是真实模型 tokenizer 计数**（中文实际 token 数会更高）。
- 版本号 `0.8.0` 由 `run.ts` 读自 `package.json`（本次运行时 `package.json` 已是 `0.8.0`），未硬编码。

### 逐题备注

- T3 / T5 在 Windows 宿主上使用真实 `win32.ps1` 后台 UIA helper 与 `ShowWithoutActivation` WinForms 靶场，本轮均 PASS（0 焦点抢占 / 0 剪贴板变更）。
- T4 在隔离无头 Chromium 内完成；本轮观测到宿主 `fgChanges=1, hostCursorDelta=0px`（该项为信息项，可能反映宿主实时用户活动），断言为隔离无头表面与视觉闭环。
- T9 跨进程 `DESKTOP_BUSY`、`page_batch` 急停 69ms、desktop batch 急停 12ms、审计金丝雀 0 泄露、`--lazy-tools` 单次展开冻结均通过。

## 四模式矩阵（宿主 + Win11 VM，2026-12-30）

下表为桌面四模式在工具层的覆盖情况。工具层靶场本身不依赖真实桌面（T1/T2/T4/T6/T7/T8/T9 全在隔离 Chromium / 进程沙箱内，T3/T5 用隔离靶场窗口），因此 9 题只在宿主跑了完整 bench；Win11 VM（VMware，Windows 11 专业版，DSH 自带 Node v24.22.3）做了 v0.8.0 部署 + 全量测试套件（1,264 项 / 1,262 通过 / 0 失败 / 2 skipped），未在 VM 内复跑 bench 9 题。

| 模式 | 工具层覆盖（宿主 9 题） | Win11 VM 实测 | 备注 |
| --- | --- | --- | --- |
| off | 不适用（不操作真实桌面） | 未单独 live 验收 | 靶场全部在临时沙箱；`desktop-stopped` 启动停机由单测覆盖 |
| background | T3、T5 PASS（真实后台 UIA helper，零焦点/零剪贴板） | **真实后台 helper 用例在 VM 全量测试中通过**（`desktopUia`、`desktopRecording`、`desktopOcrHelper`、`desktopStateGuard` 等，含真实 WinForms 靶场窗口与 WinRT OCR）；`win32.ps1`/`wcu-win32-netfx.dll` 哈希与宿主逐一致 | VM 未跑 bench T3/T5 本身 |
| session | 未在 bench 中覆盖（无子会话 live 靶场） | 未做 live 验收；仅单测覆盖（`desktopStateGuard` 跳过 session 守卫、`desktopOcrScreen` 的假 session 桌面 OCR/click_text 路径） | 独立桌面/子会话容器需人工或独立 VM 会话，本轮未做 |
| foreground（L3） | 仅 T8 确定性默认拒绝路径（不投真实前台输入） | 未做 live 验收；真实接管/授权/恢复现场未在 VM 上复测 | 需交互式授权与真实前台输入，本轮按「测试不碰真实用户桌面」红线不自动触发 |

> 说明：本轮 VM 验收覆盖了部署、设置页 UI（操作审阅、浏览器来源、风险弹窗、handoff 横幅）、自动下载（npmmirror 镜像）与全量测试套件；四模式 live 行为（session/foreground 的交互式接管）不在本轮范围，不将其记为已通过。

## 真实 LLM 轮次 / Token

真实模型 A/B 的提示词与记录位置见 [`AGENT_TASKS.md`](AGENT_TASKS.md)：该文件当前只收录了逐题提示词，**尚未写入 v0.7.0 的轮次/Token 实测数据**（本轮未联网、未跑真实 LLM，因此不编造数字）；v0.8 复跑后会在 `AGENT_TASKS.md` 补上 v0.7.0 / v0.8.0 两列对照表。

## 回归测试

```powershell
node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/benchMetrics.test.ts tests/evocuBench.test.ts
```

7 个用例全部通过（含新增的 `responseChars`/`responseTokensEst` 估算与汇总、scorecard Markdown 列/汇总行断言）。
