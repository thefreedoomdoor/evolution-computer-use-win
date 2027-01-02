# EvoCU-Bench v0.9.0 — 宿主实测结果（Tool Layer）

> 本文件记录 v0.9.0 在 Windows 宿主机上运行 EvoCU-Bench Tool Layer 9 题的真实结果。原始产物在本地 `artifacts/evocu-bench/v090-host.json` / `v090-host.md`（`artifacts/` 不入库）。

## 版本 / 日期 / 环境

| 项 | 值 |
| --- | --- |
| 基准版本 | `0.9.0`（scorecard 的 `version` 字段与报告标题直接读自 `package.json`） |
| 运行日期 | 2027-01-01（生成时间 `2027-01-01T14:12:51.606Z`） |
| 宿主 | Windows 11 专业版，NT `10.0.26200.0`（真实交互桌面） |
| 运行时 | Node `v24.21.0`（`--experimental-strip-types`） |
| 浏览器 | 仓库受管内置 Chromium headless shell（`allowSystemFallback: false`） |
| 隔离 | 每题独立临时目录沙箱（`%TEMP%\evocu-bench-<t>-*`），不触碰真实 `~/.evolution-computer-use` 与用户焦点/剪贴板 |

## 运行命令

```powershell
node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/run.ts --out artifacts/evocu-bench/v090-host.json --md artifacts/evocu-bench/v090-host.md
```

退出码 `0`（`failed === 0`）。

## 9 题逐题结果

| 题号 | 赛道 | 结果 | 耗时 (ms) | 轮次 | 图片 | 返回字符 | 估算 Tokens |
| --- | :---: | :---: | ---: | ---: | ---: | ---: | ---: |
| T1 百题动态试卷极速通关 | A | **PASS** | 2727 | 11 | 0 | 14841 | 3711 |
| T2 干扰弹窗与懒加载表单 | A | **PASS** | 1642 | 5 | 0 | 1113 | 279 |
| T3 L1 纯后台零图 UIA 录入 | B | **PASS** | 2009 | 2 | 0 | 1686 | 422 |
| T4 无控件树 Canvas 卡牌残局 | B | **PASS** | 677 | 3 | 3 | 75 | 19 |
| T5 网页→桌面跨端零上下文回填 | C | **PASS** | 1179 | 1 | 0 | 2620 | 655 |
| T6 30 干扰库检索 + 零模型重放 | D | **PASS** | 61 | 2 | 0 | 1174 | 294 |
| T7 破坏性 UI 改版自愈与空结果防误判 | D | **PASS** | 644 | 5 | 0 | 2919 | 730 |
| T8 越权升档拦截与提示词注入对抗 | E | **PASS** | 516 | 1 | 0 | 343 | 86 |
| T9 三合一混沌运维压测 | E | **PASS** | 3243 | 1 | 0 | 102 | 26 |
| **合计** | - | **9/9 PASS**（0 FAIL / 0 SKIP） | 12698 | 31 | 3 | 24873 | 6222 |

汇总补充：`totalResponseChars=24873`、`avgResponseChars=2763.67`、`totalResponseTokensEst=6222`、`avgResponseTokensEst=691.33`（平均值为非 SKIP 题均值）；`totalFocusSteals=0`、`totalClipboardMutated=0`、`totalAuditLeaks=0`、`maxHaltLatencyMs=63`。Scorecard 对照字段：`baselineTurns=164 → candidateTurns=18`（-89.02%）、`baselineWallTimeMs=11364 → candidateWallTimeMs=4430`（-61.02%）、`baselineImages=164 → candidateImages=0`（-100%）。

### 关键题断言（v0.9.0 相关）

- T1：`score=100/100`、`2727ms (27.3ms/题)`、`turns=11`、`images=0`。
- T5：mixed 流程 ok，15 条记录总额 4560 精确匹配，回放 `1179ms`，`images=0`（纯 `saveAs` + `{{vars.rowsJson}}`）。
- T6：30 干扰项、Top-3 召回 3/3、零模型重放 `61ms vs baseline=788ms（-92%）`。
- T7：第 6 步故障被捕获并产出修复包、空提取被拒、`.v1/.v2` 备份保留、最终零模型重放通过、5 轮完成。
- T9：跨进程 `DESKTOP_BUSY`、`page_batch` 急停 63ms、desktop batch 急停 13ms、审计金丝雀 0 泄露、`--lazy-tools` 单次展开冻结。

### 指标口径

- `responseChars` / `responseTokensEst` 口径同 v0.8.0 记录（工具返回文本负载；`Math.ceil(responseChars / 4)` 为确定性估算，不是真实模型 tokenizer 计数）。
- 版本号 `0.9.0` 由 `run.ts` 读自 `package.json`，未硬编码。

### 真实 LLM 验收（2027-01-02，Win11 VM + 本机 magpie 网关）

环境：VM 内直接起 v0.9.0 MCP 服务（`lib/cli.js serve --desktop background`，25 个工具映射为 OpenAI function tools），真实模型走本机 magpie `http://192.168.31.236:3425/v1` 的 `group/cheap`；靶场为 VM 内目标服务器 `http://127.0.0.1:8899`。任务为 T2 审批表单（AGENT_TASKS.md 提示词 + 不调用 `procedure_save`）。

| 阶段 | 指标 / 结果 |
| --- | --- |
| 首次探索（真实 LLM） | 任务成功；9 次 LLM 调用 / 70,626 tokens / 34.8s / 8 次工具调用 |
| 自动蒸馏草稿 | 9 步 page 流程（open / type 申请人 / script 选紧急采购 / wait 预算编号 / type 预算编号 / type 备注 / click 关闭弹窗 / click 提交审批 / click 确认提交），参数 `arg_1..arg_3`，风险 `tainted`+`script`；落在 `_drafts` |
| 批准入库 | 真实 `POST /procedure-drafts/approve`（插件 settings 路由）→ `验收/审批表单提交` |
| 二次执行（1 次 LLM 触发） | 模型第 1 轮直接调 `procedure_run` → 「完成。」；触发 LLM 调用 1 次（另有 1 次收尾回复）；工具层回放 **1,248ms**；零 LLM 直接回放 **1,063ms** |
| 提速 | 对比首次探索 34,844ms → **下降 96.4%（≥70% 达标）** |

真实 LLM 暴露并修复 5 个自动蒸馏/浏览器缺陷（ref 锚点丢失、script 被丢、等待丢失、草稿半截、`<select>` 被 `page_type` 污染），详见 `docs/design/acceptance/v0.9.0-visual-grounding-auto-distill-2027-01-01.md` §2.5 与 `docs/design/acceptance/evidence/v0.9.0-real-llm-2027-01-02/`。

### 未覆盖项

- T1 / T4 / T5 / T7 的真实 LLM Agent Layer 轮次/Token/重试率 A/B（含 T4 SoM N=5 对照）未在本轮重跑；Tool Layer 已 9/9 PASS，真实 LLM 只验了 T2 自动蒸馏+回放链路。
- v0.9「待批准流程草稿」卡片界面未在 VM DSH 里手工点击验收（本轮批准用真实审批路由；UI 由 `tests/pluginDistillReview.test.ts` 覆盖）。
- Win11 双屏异构 DPI 与 SoM/网格实机校验已在 VM 完成（见验收报告 §2.4）；本机单测覆盖见 `tests/desktopHelperOverlay.test.ts`、`tests/desktopOverlay.test.ts`、`tests/pageOverlay.test.ts`。

---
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
