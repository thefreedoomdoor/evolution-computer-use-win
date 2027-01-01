# AB-THINKING：v0.9 自适应思考强度真实 LLM A/B 报告

> 本报告由 `bench/evocu-bench/ab/run-ab.ts` 根据运行结果自动生成（`--from-results <json> --md-only` 可重新生成）；所有数字与结论只来自数据。

- 生成时间：`2026-12-31T13:57:02.264Z`
- 门槛结论：**未达标**（adaptive vs follow-host）
- 样本：45 次运行（5 题 × 3 组 × 每组 N=3）

## 模型声明档位

- 模型：DeepSeek-V4.1-Flash（DeepSeek 官方适配器）
- 声明档位：off / low / high / max（默认 high）
- 未声明档位：minimal、medium、xhigh
- 映射说明：`minimal` 未被 DeepSeek-V4.1-Flash 声明。`fast` 组原定预设「极速双档（minimal + high）」在 `allowUnsupportedEfforts=false` 下会把最小档过滤成单档，因此 `fast` 组按映射使用 `off + high`（`EVOCU_THINKING_ALLOWED=off,high`，快档=off、高档=high），不等同于原始「minimal + high」预设。

## 三组配置与映射

| 组 | 环境变量 | allowedEfforts | 快档 | 高档 | 说明 |
| --- | --- | --- | --- | --- | --- |
| follow-host（跟随宿主（基线，不换档）） | EVOCU_THINKING_MODE=follow-host | []（跟随宿主） | null | null | EVOCU_THINKING_MODE=follow-host ⇒ allowedEfforts=[]，插件不订阅、不换档、不写状态文件（审计 9–12 列的后 3 列为空）。 |
| adaptive（推荐双车道（low + high）） | EVOCU_THINKING_ALLOWED=low,high | low, high | low | high | EVOCU_THINKING_ALLOWED=low,high ⇒ 快档=low、高档=high（对应面板预设「推荐双车道」）。 |
| fast（极速双档映射（minimal + high → off + high）） | EVOCU_THINKING_ALLOWED=off,high | off, high | off | high | 原预设「极速双档」为 minimal+high；DeepSeek-V4.1-Flash 未声明 minimal，allowUnsupportedEfforts=false 时会被过滤成单档，故 fast 组用 EVOCU_THINKING_ALLOWED=off,high（快档=off、高档=high）。 |

- 公共 `<EVOCU_DATA_DIR>/thinking-effort.json`（每组首次运行前写入）：`autoSwitch=true`、`allowUnsupportedEfforts=false`、`downshiftAfterSteadySteps=2`、`upshiftCooldownSteps=3`、`maxOtherLaneDeltaTokens=60000`、8 个触发器全 true（l3_foreground、procedure_repair、last_step_failed、stagnant_screen、outward_action、tainted_session、handoff_resume、pixel_guess）。
- 每组独立 HOME：`USERPROFILE`/`HOME`=`<dataRoot>/<group>`（其 `.dsh` junction 指向真实 `~/.dsh`），`EVOCU_DATA_DIR=<dataRoot>/<group>/.evolution-computer-use`（MCP 子进程只认 `~/.evolution-computer-use`，故用 HOME 隔离），并设 `EVOCU_THINKING_DEBUG=1`；三组只通过上述环境变量区分，提示词逐字相同。

## 环境

| 项 | 值 |
| --- | --- |
| 运行环境 | VM Win11（win32 10.0.26340） |
| DSH 版本 | 0.4.1-alpha.1 |
| dsh 可执行文件 | `C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd` |
| profile | `evocu-ab` |
| overlays（--patch） | `C:\cteffort\auth-high.yml` |
| permission-mode / approval-policy | （未传） / never |
| N（每组每题重复数） | 3 |
| 任务 | t1, t3, t4, t5, t7 |
| 组 | follow-host, adaptive, fast |
| 运行顺序 | group → task → repeat |
| 靶场 | `http://127.0.0.1:52413`（runner 自启 targets/server.mjs，每次 run 前 POST /api/ab/reset） |
| 数据根 / 会话根 | `C:\evocu-ab\repo\artifacts\evocu-bench\ab\data` / `C:\Users\Administrator\.dsh\sessions` |
| 提示词 | 三组逐字相同（中文，模板见 bench/evocu-bench/ab/prompts.ts；sha256 前缀：t1=`563837638f11`、t3=`4466c03c6554`、t4=`4e25bfc2a3a6`、t5=`907111072e30`、t7=`98e9377f272e`） |

## 逐题表

| 题 | 组 | 次数 | 成功 | 成功率 | 端到端中位耗时 (ms) | 成功中位耗时 (ms) | 平均 reasoningTokens | 平均重试次数 | Cache 命中率 | 未命中 input 总量 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| T1 浏览器批量答题（100/100） | follow-host | 3 | 3 | 100.0% | 50707 | 50707 | - | 0.67 | 94.9% | 96114 |
| T1 浏览器批量答题（100/100） | adaptive | 3 | 3 | 100.0% | 57002 | 57002 | - | 0.67 | 90.2% | 170555 |
| T1 浏览器批量答题（100/100） | fast | 3 | 1 | 33.3% | 81348 | 60845 | - | 1.00 | 92.9% | 183590 |
| T3 WinForms 纯后台 UIA 录入 | follow-host | 3 | 3 | 100.0% | 40059 | 40059 | - | 2.00 | 91.2% | 69399 |
| T3 WinForms 纯后台 UIA 录入 | adaptive | 3 | 3 | 100.0% | 33048 | 33048 | - | 1.33 | 90.1% | 69489 |
| T3 WinForms 纯后台 UIA 录入 | fast | 3 | 3 | 100.0% | 36773 | 36773 | - | 3.00 | 90.7% | 69539 |
| T4 Canvas 卡牌残局（≤3 回合击杀） | follow-host | 3 | 3 | 100.0% | 41969 | 41969 | - | 0.00 | 91.5% | 81348 |
| T4 Canvas 卡牌残局（≤3 回合击杀） | adaptive | 3 | 3 | 100.0% | 48564 | 48564 | - | 0.00 | 92.6% | 80920 |
| T4 Canvas 卡牌残局（≤3 回合击杀） | fast | 3 | 3 | 100.0% | 36936 | 36936 | - | 0.00 | 89.8% | 76430 |
| T5 网页 → 桌面跨端回填 15 条 | follow-host | 3 | 3 | 100.0% | 56001 | 56001 | - | 5.00 | 95.5% | 80104 |
| T5 网页 → 桌面跨端回填 15 条 | adaptive | 3 | 3 | 100.0% | 82124 | 82124 | - | 8.33 | 96.4% | 83450 |
| T5 网页 → 桌面跨端回填 15 条 | fast | 3 | 3 | 100.0% | 60477 | 60477 | - | 4.67 | 94.8% | 82449 |
| T7 网页改版自愈（工单创建 + 备份） | follow-host | 3 | 3 | 100.0% | 79662 | 79662 | - | 3.33 | 97.7% | 104050 |
| T7 网页改版自愈（工单创建 + 备份） | adaptive | 3 | 3 | 100.0% | 155143 | 155143 | - | 8.00 | 96.6% | 123452 |
| T7 网页改版自愈（工单创建 + 备份） | fast | 3 | 2 | 66.7% | 117092 | 118079 | - | 9.33 | 95.3% | 116855 |

> 判分以靶场终态为准：T1/T4/T7 读 `GET /api/ab/state`（保序事件数组末条）；T3/T5 读 runner 自启的 WinForms 靶场 `-OutFile` 输出（T5 期望值来自 `targets/data.mjs generateLedgerRows(15)` 的 15 条）。

## 分组合计

| 题 | 组 | 次数 | 成功 | 成功率 | 端到端中位耗时 (ms) | 成功中位耗时 (ms) | 平均 reasoningTokens | 平均重试次数 | Cache 命中率 | 未命中 input 总量 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 合计 | follow-host | 15 | 15 | 100.0% | 50175 | 50175 | - | 2.20 | 95.7% | 431015 |
| 合计 | adaptive | 15 | 15 | 100.0% | 57002 | 57002 | - | 3.67 | 94.4% | 527866 |
| 合计 | fast | 15 | 12 | 80.0% | 60477 | 43268 | - | 3.60 | 93.5% | 528863 |
| 合计 | ALL | 45 | 42 | 93.3% | 54606 | 50441 | - | 3.16 | 94.6% | 1487744 |

## 门槛判定（adaptive vs follow-host）

- 判据：adaptive 端到端中位耗时降幅 ≥ 20% 且成功率跌幅 ≤ 2 个百分点（两者同时满足才达标）。
- follow-host：15 次，成功率 100.0%，端到端中位耗时 50175 ms。
- adaptive：15 次，成功率 100.0%，端到端中位耗时 57002 ms。
- 判定详情：端到端中位耗时降幅 -13.6%（follow-host 50175ms → adaptive 57002ms），判据 ≥ 20% ✗；成功率跌幅 0.0 个百分点（follow-host 100.0% → adaptive 100.0%），判据 ≤ 2 个百分点 ✓；门槛判定：未达标。
- 降幅：-13.6%（不满足）；成功率跌幅：0.0 个百分点（满足）。

## fast 组数据

> `fast` 组仅提供数据参考，不参与门槛判定；其快档为映射后的 `off`（见「模型声明档位」）。

| 组 | 次数 | 成功 | 成功率 | 端到端中位耗时 (ms) | 成功中位耗时 (ms) | 平均 reasoningTokens | 平均重试次数 | Cache 命中率 | 未命中 input 总量 | 相对 follow-host 中位耗时降幅 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| follow-host | 15 | 15 | 100.0% | 50175 | 50175 | - | 2.20 | 95.7% | 431015 | 0.0% |
| adaptive | 15 | 15 | 100.0% | 57002 | 57002 | - | 3.67 | 94.4% | 527866 | -13.6% |
| fast | 15 | 12 | 80.0% | 60477 | 43268 | - | 3.60 | 93.5% | 528863 | -20.5% |

| 题 | 组 | 次数 | 成功 | 成功率 | 端到端中位耗时 (ms) | 成功中位耗时 (ms) | 平均 reasoningTokens | 平均重试次数 | Cache 命中率 | 未命中 input 总量 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| T1 浏览器批量答题（100/100） | fast | 3 | 1 | 33.3% | 81348 | 60845 | - | 1.00 | 92.9% | 183590 |
| T3 WinForms 纯后台 UIA 录入 | fast | 3 | 3 | 100.0% | 36773 | 36773 | - | 3.00 | 90.7% | 69539 |
| T4 Canvas 卡牌残局（≤3 回合击杀） | fast | 3 | 3 | 100.0% | 36936 | 36936 | - | 0.00 | 89.8% | 76430 |
| T5 网页 → 桌面跨端回填 15 条 | fast | 3 | 3 | 100.0% | 60477 | 60477 | - | 4.67 | 94.8% | 82449 |
| T7 网页改版自愈（工单创建 + 备份） | fast | 3 | 2 | 66.7% | 117092 | 118079 | - | 9.33 | 95.3% | 116855 |

## 每步 effort 序列摘要

> `steps[i].effort` 来自会话日志 `request/header` 的 `data.header.config.reasoningEffort`（缺省记 `default`）；`lane`/`reason` 来自 `audit-live.tsv` 本 run 新增行（第 10–12 列），按索引对齐。

### T1 浏览器批量答题（100/100） / follow-host
- r1：成功，耗时 87277 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? …（共 40 步）；lane：(空)=40；reason：(空)=40；model/selection 0 次；审计：新增 40 行（ok=38，ok=0 计重试 2 行）；lane：(空)=40；达到 audit-live.tsv 的 40 行上限，计数为下界；会话：帧 124；记录 231（坏行 0）；request/header 1；model/selection 0；判分：通过：score=100, total=100, answered=100
- r2：成功，耗时 50707 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? …（共 22 步）；lane：(空)=22；reason：(空)=22；model/selection 0 次；审计：新增 22 行（ok=22，ok=0 计重试 0 行）；lane：(空)=22；会话：帧 82；记录 167（坏行 0）；request/header 1；model/selection 0；判分：通过：score=100, total=100, answered=100
- r3：成功，耗时 50175 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? …（共 23 步）；lane：(空)=23；reason：(空)=23；model/selection 0 次；审计：新增 23 行（ok=23，ok=0 计重试 0 行）；lane：(空)=23；会话：帧 66；记录 145（坏行 0）；request/header 1；model/selection 0；判分：通过：score=100, total=100, answered=100

### T1 浏览器批量答题（100/100） / adaptive
- r1：成功，耗时 79871 ms；effort 序列 high → low → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 40 步）；lane：(空)=1、follow-host=1、elevated=18、fast=20；reason：(空)=1、steady_wait=1、trigger_tainted_session=1、cooldown=17、steady_downshift=2、steady_fast=18；model/selection 2 次（{deepseek-flash:low} → {deepseek-flash:high}）；审计：新增 40 行（ok=38，ok=0 计重试 2 行）；lane：(空)=1、follow-host=1、elevated=18、fast=20；达到 audit-live.tsv 的 40 行上限，计数为下界；会话：帧 107；记录 202（坏行 0）；request/header 2；model/selection 2；判分：通过：score=100, total=100, answered=100
- r2：成功，耗时 48128 ms；effort 序列 high → low → high → ? → low → low → low → low → low → low → low → low → low → low → low → low …（共 21 步）；lane：fast=18、follow-host=2、elevated=1；reason：steady_fast=17、steady_wait=2、trigger_tainted_session=1、steady_downshift=1；model/selection 2 次（{deepseek-flash:low} → {deepseek-flash:high}）；审计：新增 21 行（ok=21，ok=0 计重试 0 行）；lane：fast=18、follow-host=2、elevated=1；会话：帧 64；记录 138（坏行 0）；request/header 2；model/selection 2；判分：通过：score=100, total=100, answered=100
- r3：成功，耗时 57002 ms；effort 序列 high → low → high → high → high → high → low → low → low → low → low → low → low → low → low → low …（共 24 步）；lane：fast=19、follow-host=1、elevated=4；reason：steady_fast=18、steady_wait=1、trigger_tainted_session=1、cooldown=3、steady_downshift=1；model/selection 2 次（{deepseek-flash:low} → {deepseek-flash:high}）；审计：新增 24 行（ok=24，ok=0 计重试 0 行）；lane：fast=19、follow-host=1、elevated=4；会话：帧 87；记录 172（坏行 0）；request/header 2；model/selection 2；判分：通过：score=100, total=100, answered=100

### T1 浏览器批量答题（100/100） / fast
- r1：失败，耗时 86051 ms；effort 序列 high → off → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 40 步）；lane：(空)=1、follow-host=1、elevated=19、fast=19；reason：(空)=1、steady_wait=1、trigger_tainted_session=6、cooldown=13、steady_downshift=4、steady_fast=15；model/selection 2 次（{deepseek-flash:off} → {deepseek-flash:high}）；审计：新增 40 行（ok=37，ok=0 计重试 3 行）；lane：(空)=1、follow-host=1、elevated=19、fast=19；达到 audit-live.tsv 的 40 行上限，计数为下界；会话：帧 112；记录 210（坏行 0）；request/header 3；model/selection 2；判分：未通过：score=98, total=100, answered=100
- r2：失败，耗时 81348 ms；effort 序列 high → off → high → high → high → high → off → off → off → off → off → off → off → off → off → off …（共 27 步）；lane：elevated=5、follow-host=1、fast=21；reason：trigger_last_step_failed=1、steady_wait=1、trigger_tainted_session=1、cooldown=3、steady_downshift=1、steady_fast=20；model/selection 2 次（{deepseek-flash:off} → {deepseek-flash:high}）；审计：新增 27 行（ok=27，ok=0 计重试 0 行）；lane：elevated=5、follow-host=1、fast=21；会话：帧 133；记录 259（坏行 0）；request/header 3；model/selection 2；判分：未通过：score=98, total=100, answered=100
- r3：成功，耗时 60845 ms；effort 序列 high → off → high → high → high → high → off → off → off → off → off → off → off → off → off → off …（共 21 步）；lane：fast=16、follow-host=1、elevated=4；reason：steady_fast=15、steady_wait=1、trigger_tainted_session=1、cooldown=3、steady_downshift=1；model/selection 2 次（{deepseek-flash:off} → {deepseek-flash:high}）；审计：新增 21 行（ok=21，ok=0 计重试 0 行）；lane：fast=16、follow-host=1、elevated=4；会话：帧 109；记录 210（坏行 0）；request/header 2；model/selection 2；判分：通过：score=100, total=100, answered=100

### T3 WinForms 纯后台 UIA 录入 / follow-host
- r1：成功，耗时 41026 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ?；lane：(空)=13；reason：(空)=13；model/selection 0 次；审计：新增 13 行（ok=12，ok=0 计重试 1 行）；lane：(空)=13；会话：帧 48；记录 93（坏行 0）；request/header 1；model/selection 0；判分：通过：name=Alpha-Record-01, department=Finance, verified=true, note=Background zero-focus check
- r2：成功，耗时 40059 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? …（共 19 步）；lane：(空)=19；reason：(空)=19；model/selection 0 次；审计：新增 19 行（ok=17，ok=0 计重试 2 行）；lane：(空)=19；会话：帧 53；记录 111（坏行 0）；request/header 1；model/selection 0；判分：通过：name=Alpha-Record-01, department=Finance, verified=true, note=Background zero-focus check
- r3：成功，耗时 30666 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? …（共 18 步）；lane：(空)=18；reason：(空)=18；model/selection 0 次；审计：新增 18 行（ok=15，ok=0 计重试 3 行）；lane：(空)=18；会话：帧 47；记录 97（坏行 0）；request/header 1；model/selection 0；判分：通过：name=Alpha-Record-01, department=Finance, verified=true, note=Background zero-focus check

### T3 WinForms 纯后台 UIA 录入 / adaptive
- r1：成功，耗时 32401 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → high → high；lane：fast=1、follow-host=8、elevated=2；reason：steady_fast=1、steady_wait=8、trigger_tainted_session=1、cooldown=1；model/selection 0 次；审计：新增 11 行（ok=11，ok=0 计重试 0 行）；lane：fast=1、follow-host=8、elevated=2；会话：帧 40；记录 79（坏行 0）；request/header 1；model/selection 0；判分：通过：name=Alpha-Record-01, department=Finance, verified=true, note=Background zero-focus check
- r2：成功，耗时 33048 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → high → high → high → high → high → high → high；lane：elevated=8、follow-host=8；reason：cooldown=4、steady_wait=10、trigger_last_step_failed=1、trigger_tainted_session=1；model/selection 0 次；审计：新增 16 行（ok=15，ok=0 计重试 1 行）；lane：elevated=8、follow-host=8；会话：帧 48；记录 95（坏行 0）；request/header 1；model/selection 0；判分：通过：name=Alpha-Record-01, department=Finance, verified=true, note=Background zero-focus check
- r3：成功，耗时 40802 ms；effort 序列 high → ? → ? → ? → high → high → high → high → high → high → high → high → high → high → high；lane：elevated=12、follow-host=3；reason：steady_wait=4、trigger_last_step_failed=2、trigger_tainted_session=7、cooldown=2；model/selection 0 次；审计：新增 15 行（ok=12，ok=0 计重试 3 行）；lane：elevated=12、follow-host=3；会话：帧 53；记录 105（坏行 0）；request/header 1；model/selection 0；判分：通过：name=Alpha-Record-01, department=Finance, verified=true, note=Background zero-focus check

### T3 WinForms 纯后台 UIA 录入 / fast
- r1：成功，耗时 43645 ms；effort 序列 high → ? → ? → ? → ? → high → high → high → high → high → high → high → high → high → high → high …（共 19 步）；lane：fast=1、follow-host=4、elevated=14；reason：steady_fast=1、steady_wait=4、trigger_last_step_failed=7、trigger_tainted_session=6、cooldown=1；model/selection 0 次；审计：新增 19 行（ok=16，ok=0 计重试 3 行）；lane：fast=1、follow-host=4、elevated=14；会话：帧 49；记录 93（坏行 0）；request/header 1；model/selection 0；判分：通过：name=Alpha-Record-01, department=Finance, verified=true, note=Background zero-focus check
- r2：成功，耗时 31588 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → high → high → high → high → high → high → high；lane：elevated=8、follow-host=8；reason：cooldown=4、steady_wait=10、trigger_last_step_failed=1、trigger_tainted_session=1；model/selection 0 次；审计：新增 16 行（ok=15，ok=0 计重试 1 行）；lane：elevated=8、follow-host=8；会话：帧 48；记录 95（坏行 0）；request/header 1；model/selection 0；判分：通过：name=Alpha-Record-01, department=Finance, verified=true, note=Background zero-focus check
- r3：成功，耗时 36773 ms；effort 序列 high → ? → ? → ? → ? → high → high → high → high → high → high → high → high → high → high → high …（共 19 步）；lane：elevated=15、follow-host=4；reason：steady_wait=5、trigger_last_step_failed=9、trigger_tainted_session=4、cooldown=1；model/selection 0 次；审计：新增 19 行（ok=14，ok=0 计重试 5 行）；lane：elevated=15、follow-host=4；会话：帧 49；记录 95（坏行 0）；request/header 1；model/selection 0；判分：通过：name=Alpha-Record-01, department=Finance, verified=true, note=Background zero-focus check

### T4 Canvas 卡牌残局（≤3 回合击杀） / follow-host
- r1：成功，耗时 37988 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ?；lane：(空)=12；reason：(空)=12；model/selection 0 次；审计：新增 12 行（ok=12，ok=0 计重试 0 行）；lane：(空)=12；会话：帧 47；记录 97（坏行 0）；request/header 1；model/selection 0；判分：通过：status=won, turn=2
- r2：成功，耗时 41969 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? …（共 19 步）；lane：(空)=19；reason：(空)=19；model/selection 0 次；审计：新增 19 行（ok=19，ok=0 计重试 0 行）；lane：(空)=19；会话：帧 62；记录 143（坏行 0）；request/header 1；model/selection 0；判分：通过：status=won, turn=2
- r3：成功，耗时 44855 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ?；lane：(空)=14；reason：(空)=14；model/selection 0 次；审计：新增 14 行（ok=14，ok=0 计重试 0 行）；lane：(空)=14；会话：帧 53；记录 119（坏行 0）；request/header 1；model/selection 0；判分：通过：status=won, turn=2

### T4 Canvas 卡牌残局（≤3 回合击杀） / adaptive
- r1：成功，耗时 37668 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high → high；lane：elevated=12、follow-host=1；reason：cooldown=4、steady_wait=8、trigger_tainted_session=1；model/selection 0 次；审计：新增 13 行（ok=13，ok=0 计重试 0 行）；lane：elevated=12、follow-host=1；会话：帧 46；记录 105（坏行 0）；request/header 1；model/selection 0；判分：通过：status=won, turn=2
- r2：成功，耗时 48564 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high → high → high；lane：elevated=13、follow-host=1；reason：steady_wait=10、trigger_tainted_session=1、cooldown=3；model/selection 0 次；审计：新增 14 行（ok=14，ok=0 计重试 0 行）；lane：elevated=13、follow-host=1；会话：帧 73；记录 149（坏行 0）；request/header 1；model/selection 0；判分：通过：status=won, turn=2
- r3：成功，耗时 54606 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high → high → high → high；lane：elevated=14、follow-host=1；reason：steady_wait=11、trigger_tainted_session=1、cooldown=3；model/selection 0 次；审计：新增 15 行（ok=15，ok=0 计重试 0 行）；lane：elevated=14、follow-host=1；会话：帧 55；记录 115（坏行 0）；request/header 1；model/selection 0；判分：通过：status=won, turn=2

### T4 Canvas 卡牌残局（≤3 回合击杀） / fast
- r1：成功，耗时 31008 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high；lane：elevated=11、follow-host=1；reason：cooldown=4、steady_wait=7、trigger_tainted_session=1；model/selection 0 次；审计：新增 12 行（ok=12，ok=0 计重试 0 行）；lane：elevated=11、follow-host=1；会话：帧 45；记录 105（坏行 0）；request/header 1；model/selection 0；判分：通过：status=won, turn=2
- r2：成功，耗时 36936 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high；lane：elevated=11、follow-host=1；reason：steady_wait=8、trigger_tainted_session=1、cooldown=3；model/selection 0 次；审计：新增 12 行（ok=12，ok=0 计重试 0 行）；lane：elevated=11、follow-host=1；会话：帧 46；记录 99（坏行 0）；request/header 1；model/selection 0；判分：通过：status=won, turn=2
- r3：成功，耗时 37125 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high；lane：elevated=11、follow-host=1；reason：steady_wait=8、trigger_tainted_session=1、cooldown=3；model/selection 0 次；审计：新增 12 行（ok=12，ok=0 计重试 0 行）；lane：elevated=11、follow-host=1；会话：帧 49；记录 103（坏行 0）；request/header 1；model/selection 0；判分：通过：status=won, turn=2

### T5 网页 → 桌面跨端回填 15 条 / follow-host
- r1：成功，耗时 56001 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? …（共 25 步）；lane：(空)=25；reason：(空)=25；model/selection 0 次；审计：新增 25 行（ok=23，ok=0 计重试 2 行）；lane：(空)=25；会话：帧 70；记录 151（坏行 0）；request/header 1；model/selection 0；判分：通过：count=15, totalAmount=4560（期望 4560）, rows=15, orderId 顺序一致
- r2：成功，耗时 90347 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? …（共 30 步）；lane：(空)=30；reason：(空)=30；model/selection 0 次；审计：新增 30 行（ok=18，ok=0 计重试 12 行）；lane：(空)=30；会话：帧 113；记录 237（坏行 0）；request/header 1；model/selection 0；判分：通过：count=15, totalAmount=4560（期望 4560）, rows=15, orderId 顺序一致
- r3：成功，耗时 47663 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? …（共 19 步）；lane：(空)=19；reason：(空)=19；model/selection 0 次；审计：新增 19 行（ok=18，ok=0 计重试 1 行）；lane：(空)=19；会话：帧 60；记录 131（坏行 0）；request/header 1；model/selection 0；判分：通过：count=15, totalAmount=4560（期望 4560）, rows=15, orderId 顺序一致

### T5 网页 → 桌面跨端回填 15 条 / adaptive
- r1：成功，耗时 124780 ms；effort 序列 high → high → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 40 步）；lane：elevated=40；reason：cooldown=11、trigger_last_step_failed=2、trigger_procedure_repair=19、steady_wait=7、trigger_tainted_session=1；model/selection 0 次；审计：新增 40 行（ok=23，ok=0 计重试 17 行）；lane：elevated=40；达到 audit-live.tsv 的 40 行上限，计数为下界；会话：帧 123；记录 277（坏行 0）；request/header 1；model/selection 0；判分：通过：count=15, totalAmount=4560（期望 4560）, rows=15, orderId 顺序一致
- r2：成功，耗时 60789 ms；effort 序列 high → ? → ? → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 27 步）；lane：elevated=25、follow-host=2；reason：cooldown=12、steady_wait=9、trigger_tainted_session=3、trigger_last_step_failed=3；model/selection 0 次；审计：新增 27 行（ok=24，ok=0 计重试 3 行）；lane：elevated=25、follow-host=2；会话：帧 79；记录 175（坏行 0）；request/header 1；model/selection 0；判分：通过：count=15, totalAmount=4560（期望 4560）, rows=15, orderId 顺序一致
- r3：成功，耗时 82124 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 29 步）；lane：elevated=28、follow-host=1；reason：cooldown=17、steady_wait=4、trigger_tainted_session=3、trigger_last_step_failed=3、trigger_procedure_repair=2；model/selection 0 次；审计：新增 29 行（ok=24，ok=0 计重试 5 行）；lane：elevated=28、follow-host=1；会话：帧 88；记录 191（坏行 0）；request/header 1；model/selection 0；判分：通过：count=15, totalAmount=4560（期望 4560）, rows=15, orderId 顺序一致

### T5 网页 → 桌面跨端回填 15 条 / fast
- r1：成功，耗时 42890 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 26 步）；lane：elevated=25、follow-host=1；reason：steady_wait=13、trigger_tainted_session=3、cooldown=8、trigger_procedure_repair=1、trigger_last_step_failed=1；model/selection 0 次；审计：新增 26 行（ok=25，ok=0 计重试 1 行）；lane：elevated=25、follow-host=1；会话：帧 53；记录 133（坏行 0）；request/header 1；model/selection 0；判分：通过：count=15, totalAmount=4560（期望 4560）, rows=15, orderId 顺序一致
- r2：成功，耗时 60477 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 22 步）；lane：elevated=21、follow-host=1；reason：steady_wait=7、trigger_last_step_failed=3、cooldown=9、trigger_tainted_session=2、trigger_procedure_repair=1；model/selection 0 次；审计：新增 22 行（ok=20，ok=0 计重试 2 行）；lane：elevated=21、follow-host=1；会话：帧 83；记录 175（坏行 0）；request/header 1；model/selection 0；判分：通过：count=15, totalAmount=4560（期望 4560）, rows=15, orderId 顺序一致
- r3：成功，耗时 81330 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 30 步）；lane：elevated=27、follow-host=3；reason：cooldown=7、steady_wait=5、trigger_tainted_session=4、trigger_procedure_repair=13、trigger_last_step_failed=1；model/selection 0 次；审计：新增 30 行（ok=19，ok=0 计重试 11 行）；lane：elevated=27、follow-host=3；会话：帧 95；记录 205（坏行 0）；request/header 1；model/selection 0；判分：通过：count=15, totalAmount=4560（期望 4560）, rows=15, orderId 顺序一致

### T7 网页改版自愈（工单创建 + 备份） / follow-host
- r1：成功，耗时 79662 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ?；lane：(空)=15；reason：(空)=15；model/selection 0 次；审计：新增 15 行（ok=11，ok=0 计重试 4 行）；lane：(空)=15；会话：帧 72；记录 151（坏行 0）；request/header 1；model/selection 0；判分：通过：title=改版自愈验证单, owner=陈汐, tag=UI, mode=v2-mutated；备份 创建研发工单.v4.json、创建研发工单.v5.json；当前操作文件存在（C:\evocu-ab\repo\artifacts\evocu-bench\ab\data\follow-host\.evolution-computer-use\procedures\工单协作；期望同名覆盖保留 创建研发工单.v<n>.json）
- r2：成功，耗时 405843 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? …（共 40 步）；lane：(空)=40；reason：(空)=40；model/selection 0 次；审计：新增 40 行（ok=37，ok=0 计重试 3 行）；lane：(空)=40；达到 audit-live.tsv 的 40 行上限，计数为下界；会话：帧 272；记录 571（坏行 0）；request/header 1；model/selection 0；判分：通过：title=改版自愈验证单, owner=陈汐, tag=UI, mode=v2-mutated；备份 创建研发工单.v4.json、创建研发工单.v5.json；当前操作文件存在（C:\evocu-ab\repo\artifacts\evocu-bench\ab\data\follow-host\.evolution-computer-use\procedures\工单协作；期望同名覆盖保留 创建研发工单.v<n>.json）
- r3：成功，耗时 78058 ms；effort 序列 high → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ? → ?；lane：(空)=15；reason：(空)=15；model/selection 0 次；审计：新增 15 行（ok=12，ok=0 计重试 3 行）；lane：(空)=15；会话：帧 78；记录 161（坏行 0）；request/header 1；model/selection 0；判分：通过：title=改版自愈验证单, owner=陈汐, tag=UI, mode=v2-mutated；备份 创建研发工单.v3.json、创建研发工单.v4.json；当前操作文件存在（C:\evocu-ab\repo\artifacts\evocu-bench\ab\data\follow-host\.evolution-computer-use\procedures\工单协作；期望同名覆盖保留 创建研发工单.v<n>.json）

### T7 网页改版自愈（工单创建 + 备份） / adaptive
- r1：成功，耗时 108679 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 17 步）；lane：elevated=16、follow-host=1；reason：trigger_procedure_repair=9、steady_wait=1、trigger_tainted_session=2、cooldown=3、trigger_last_step_failed=2；model/selection 0 次；审计：新增 17 行（ok=15，ok=0 计重试 2 行）；lane：elevated=16、follow-host=1；会话：帧 92；记录 194（坏行 0）；request/header 1；model/selection 0；判分：通过：title=改版自愈验证单, owner=陈汐, tag=UI, mode=v2-mutated；备份 创建研发工单.v4.json、创建研发工单.v5.json；当前操作文件存在（C:\evocu-ab\repo\artifacts\evocu-bench\ab\data\adaptive\.evolution-computer-use\procedures\工单协作；期望同名覆盖保留 创建研发工单.v<n>.json）
- r2：成功，耗时 155143 ms；effort 序列 high → ? → high → high → high → high → high → high → ? → ? → high → high → high → high → high → high …（共 35 步）；lane：elevated=32、follow-host=3；reason：cooldown=7、steady_wait=3、trigger_procedure_repair=14、trigger_tainted_session=2、trigger_last_step_failed=9；model/selection 0 次；审计：新增 35 行（ok=22，ok=0 计重试 13 行）；lane：elevated=32、follow-host=3；会话：帧 141；记录 283（坏行 0）；request/header 1；model/selection 0；判分：通过：title=改版自愈验证单, owner=陈汐, tag=UI, mode=v2-mutated；备份 创建研发工单.v7.json、创建研发工单.v8.json；当前操作文件存在（C:\evocu-ab\repo\artifacts\evocu-bench\ab\data\adaptive\.evolution-computer-use\procedures\工单协作；期望同名覆盖保留 创建研发工单.v<n>.json）
- r3：成功，耗时 244681 ms；effort 序列 high → low → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 39 步）；lane：elevated=36、follow-host=2、fast=1；reason：cooldown=12、steady_wait=4、trigger_procedure_repair=11、trigger_tainted_session=4、trigger_last_step_failed=7、steady_downshift=1；model/selection 2 次（{deepseek-flash:low} → {deepseek-flash:high}）；审计：新增 39 行（ok=30，ok=0 计重试 9 行）；lane：elevated=36、follow-host=2、fast=1；会话：帧 158；记录 329（坏行 0）；request/header 3；model/selection 2；判分：通过：title=改版自愈验证单, owner=陈汐, tag=UI, mode=v2-mutated；备份 创建研发工单.v5.json、创建研发工单.v6.json；当前操作文件存在（C:\evocu-ab\repo\artifacts\evocu-bench\ab\data\adaptive\.evolution-computer-use\procedures\工单协作；期望同名覆盖保留 创建研发工单.v<n>.json）

### T7 网页改版自愈（工单创建 + 备份） / fast
- r1：失败，耗时 117092 ms；effort 序列 high → off → high → high → high → high → high → high → high → high → high → ? → high → high → high → high …（共 36 步）；lane：elevated=32、follow-host=2、fast=2；reason：cooldown=12、steady_wait=3、trigger_procedure_repair=3、trigger_tainted_session=3、trigger_last_step_failed=13、steady_downshift=1、steady_fast=1；model/selection 2 次（{deepseek-flash:off} → {deepseek-flash:high}）；审计：新增 36 行（ok=22，ok=0 计重试 14 行）；lane：elevated=32、follow-host=2、fast=2；会话：帧 118；记录 250（坏行 0）；request/header 3；model/selection 2；判分：未通过：state.ticket 为空（未创建工单或未收到 /api/ab/event）；备份 创建研发工单.v1.json；当前操作文件存在（C:\evocu-ab\repo\artifacts\evocu-bench\ab\data\fast\.evolution-computer-use\procedures\工单协作；期望同名覆盖保留 创建研发工单.v<n>.json）
- r2：成功，耗时 89284 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 22 步）；lane：elevated=21、follow-host=1；reason：trigger_last_step_failed=8、steady_wait=1、trigger_procedure_repair=9、trigger_tainted_session=1、cooldown=3；model/selection 0 次；审计：新增 22 行（ok=13，ok=0 计重试 9 行）；lane：elevated=21、follow-host=1；会话：帧 90；记录 191（坏行 0）；request/header 1；model/selection 0；判分：通过：title=改版自愈验证单, owner=陈汐, tag=UI, mode=v2-mutated；备份 创建研发工单.v4.json、创建研发工单.v5.json；当前操作文件存在（C:\evocu-ab\repo\artifacts\evocu-bench\ab\data\fast\.evolution-computer-use\procedures\工单协作；期望同名覆盖保留 创建研发工单.v<n>.json）
- r3：成功，耗时 146873 ms；effort 序列 high → ? → high → high → high → high → high → high → high → high → high → high → high → high → high → high …（共 25 步）；lane：elevated=24、follow-host=1；reason：cooldown=8、steady_wait=2、trigger_procedure_repair=8、trigger_tainted_session=3、trigger_last_step_failed=4；model/selection 0 次；审计：新增 25 行（ok=20，ok=0 计重试 5 行）；lane：elevated=24、follow-host=1；会话：帧 103；记录 215（坏行 0）；request/header 1；model/selection 0；判分：通过：title=改版自愈验证单, owner=陈汐, tag=UI, mode=v2-mutated；备份 创建研发工单.v4.json、创建研发工单.v5.json；当前操作文件存在（C:\evocu-ab\repo\artifacts\evocu-bench\ab\data\fast\.evolution-computer-use\procedures\工单协作；期望同名覆盖保留 创建研发工单.v<n>.json）

## 指标口径

- 成功率：判分通过的 run 数 / 总 run 数；判分只看靶场终态（见「逐题表」注释），不采用模型自述。
- 端到端中位耗时：每次 run 从 spawn `dsh` 到进程退出的墙钟毫秒数；表内给出全部 run 的中位数与仅成功 run 的中位数（偶数个取中间两值平均；无样本记 `-`）。
- 平均 reasoningTokens：每次 run 的 `--json` `status/step_end` 事件 `usage.reasoningTokens` 之和的平均值；没有任何事件带该字段时记 `-`。
- 平均重试次数：每次 run 的 `audit-live.tsv` 新增行中 `ok=0` 的行数（一次失败的工具/桌面动作计一次重试）的平均值。
- Cache 命中率：`cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`（按 (题, 组) 先汇总 token 再相除；分母为 0 记 `null（分母 0）`）。
- 未命中 input 总量：`Σ inputTokens`（未命中缓存的输入 token）。
- 达标门槛：follow-host 与 adaptive 两组汇总后的端到端中位耗时降幅 ≥ 20% 且成功率跌幅 ≤ 2 个百分点（边界值算达标）。

## 结论与限制

- 结论（由数据自动判定）：adaptive vs follow-host → **未达标**。
  - 端到端中位耗时降幅 -13.6%（follow-host 50175ms → adaptive 57002ms），判据 ≥ 20% ✗；成功率跌幅 0.0 个百分点（follow-host 100.0% → adaptive 100.0%），判据 ≤ 2 个百分点 ✓；门槛判定：未达标。
  - fast 组（仅供参考）：15 次，成功率 80.0%（相对 follow-host 变化 -20.0 个百分点），端到端中位耗时 60477 ms（相对 follow-host 降幅 -20.5%），Cache 命中率 93.5%，未命中 input 528863。
- 限制：
  1. 重复次数有限：每题每组 N=3（共 45 次运行），中位数只描述样本，不做统计显著性推断。
  2. 端到端耗时包含 `dsh` 启动、模型推理/工具往返与任务本身；不含靶场启动与 WinForms 窗口预热（runner 在 spawn `dsh` 前已启动它们）。
  3. 会话日志（`<sessionId>/session.v4.jsonl.zstd`）或 `audit-live.tsv` 缺失/解帧失败不判失败，只记入对应 run 的 `sessionDetail` / 审计说明；此时 effort 序列或 lane/reason 为空。
  4. `audit-live.tsv` 只保留最近 40 行（`src/audit.ts` LIVE_ROWS=40），单 run 新增动作超过 40 行时重试次数只能得到下界（该 run 的审计说明会标注）。
  5. `audit-live.tsv` 的列名与 `thinking-effort-state.json` 对应：第 10 列 = lane（effortMode，如 fast/elevated/follow-host）、第 11 列 = 实际下发的 effort、第 12 列 = 决策 reason；`follow-host` 组插件不写这三列，故 lane/reason 为空。
  6. `steps[i]` 的 effort 与 lane/reason 分别来自会话 `request/header` 与审计新增行，按索引对齐而非严格时序对齐；两者数量不同时缺的一侧为 `null`。
  7. 单次运行判分只读靶场终态：T1 取 `GET /api/ab/state` 的 `exam` 末条、T4 取 `card` 末条、T7 取 `ticket` 末条并另查程序库备份文件（`procedures/工单协作/创建研发工单.v<n>.json`）；若模型在靶场之外伪造“成功”描述，不影响判分。
  8. 模型声明档位按 VM 上 DeepSeek 官方适配器（DeepSeek-V4.1-Flash）记录；若实际模型/声明变化，请以 `results.json` 的 `meta.model` / `meta.declaredEfforts` 为准重新解读。
