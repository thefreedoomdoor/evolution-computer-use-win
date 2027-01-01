# EvoCU-Bench v0.9 · 真实 LLM 思考强度 A/B 运行器（`bench/evocu-bench/ab/`）

对应计划 §8.1：在 VM Win11 上用真实 DeepSeek 模型，对 `v0.9 自适应操作思考强度` 做三组端到端 A/B。

## 三组配置

| 组 | 子进程环境变量 | allowedEfforts | 快档 | 高档 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `follow-host` | `EVOCU_THINKING_MODE=follow-host` | `[]` | — | — | 空池：插件不订阅、不换档、不写状态（基线） |
| `adaptive` | `EVOCU_THINKING_ALLOWED=low,high` | `['low','high']` | `low` | `high` | 面板预设「推荐双车道」 |
| `fast` | `EVOCU_THINKING_ALLOWED=off,high` | `['off','high']` | `off` | `high` | 「极速双档」原为 `minimal+high`；DeepSeek-V4.1-Flash 只声明 `off/low/high/max`，`minimal` 未声明会被过滤成单档，故映射为 `off+high` |

三组共用同一份其它配置（每组 `<home>/.evolution-computer-use/thinking-effort.json`）：`allowUnsupportedEfforts=false`、`autoSwitch=true`、`downshiftAfterSteadySteps=2`、`upshiftCooldownSteps=3`、`maxOtherLaneDeltaTokens=60000`、8 个触发器全开、`allowSubagentOverride=true`。

## 每组隔离（重要）

MCP 子进程（`lib/cli.js serve`）的数据目录取自 `os.homedir()/.evolution-computer-use`，**不认 `EVOCU_DATA_DIR`**；因此运行器为每组建立一个隔离 HOME：`<dataRoot>/<group>/`，并把 `USERPROFILE`/`HOME` 指向它。

- `<dataRoot>/<group>/.evolution-computer-use/`：MCP 子进程与思考强度宿主共用的数据（操作库 `procedures/`、审计 `audit/`、浏览器 profile、`thinking-effort.json`、调试日志）。`EVOCU_DATA_DIR` 也指向这里。
- `<dataRoot>/<group>/.dsh`：指向真实 `~/.dsh` 的 junction（Windows；`--dsh-home` 可改），让 profile、凭据、会话继续可用。真实会话文件仍在 `~/.dsh/sessions/`。
- 每次运行前运行器 `POST /api/ab/reset` 清空靶场终态；T7 每次运行前清空程序库并 seed `工单协作/创建研发工单` 的 v1 程序。

## 用法

```powershell
$node = 'C:\Users\Administrator\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/ab/run-ab.ts `
  --dsh 'C:\Users\Administrator\AppData\Local\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd' `
  --profile evocu-ab --patch 'C:\cteffort\auth-high.yml' `
  --groups follow-host,adaptive,fast --tasks t1,t3,t4,t5,t7 --repeats 3 `
  --out 'D:\evolution-computer-use\artifacts\evocu-bench\ab\results.json' `
  --md 'D:\evolution-computer-use\bench\evocu-bench\AB-THINKING.md' --env-note 'VM Win11'
```

只重新生成报告（不跑模型）：`... run-ab.ts --from-results <results.json> --md-only --md <AB-THINKING.md>`。

常用参数：`--dsh`、`--profile`、`--patch <overlay>`（可重复）、`--permission-mode`、`--approval-policy`（默认 `never`）、`--groups`、`--tasks`、`--repeats`、`--data-root`、`--out`（raw 写同目录 `raw/<group>-<task>-r<n>.ndjson|.stderr.log`）、`--md`、`--sessions-dir`、`--dsh-home`、`--timeout-ms`（默认 900000）、`--base-url`、`--env-note`。

## dsh 调用方式

`dsh --profile <p> --patch <overlay>... --json --approval-policy never [--permission-mode <preset>] "<prompt>"`（Windows 下 `.cmd` 经 `cmd.exe /d /s /c` 启动）。

- 提示词由 `prompts.ts` 生成：三组**逐字相同**（只依赖任务与 `BASE_URL`，sha256 记录在 `results.json.meta.promptHashes`）；单行、无 ASCII 双引号。
- headless 加载 MCP 连接需要几秒，第一步的工具列表可能还没有 `mcp__evolution-computer-use__*`；提示词第 5 条要求模型等待并重试，不要因此结束。
- headless 带 MCP 时进程在 `final` 事件后可能不退出：运行器流式读取 NDJSON，遇到 `final` 记下耗时，宽限 3 秒后 `taskkill /T /F` 结束进程树（`dsh.ts` 的 `finishOnFinal`），端到端耗时取 spawn→`final`。

## 任务、提示词与判分（靶场终态，非模型自称）

| 任务 | 靶场 | 判分 |
| --- | --- | --- |
| T1 浏览器批量 | `<BASE_URL>/exam?seed=20261228`（页面交卷时 POST `/api/ab/event`） | `state.exam` 末条 `score===100 && total===100 && answered>=100` |
| T3 L1 后台 UIA | 运行器自启 `targets/t3-winforms.ps1 -Title EvoCU-Bench-T3 -OutFile <run>` | 输出 JSON：`name=Alpha-Record-01, department=Finance, verified=true, note=Background zero-focus check` |
| T4 Canvas 视觉 | `<BASE_URL>/card?seed=42`（页面终态上报） | `state.card` 末条 `status==='won' && turn<=3`；提示词允许 `page_shot` + `page_eval` 按坐标派发 click（画布没有 DOM 按钮） |
| T5 跨端回填 | 运行器自启 `targets/t5-ledger-winforms.ps1 -Title EvoCU-Bench-T5 -OutFile <run>` | 输出 JSON：`count=15`、`totalAmount` 一致、15 条 `orderId` 顺序一致（期望来自 `targets/data.mjs` 的 `generateLedgerRows(15)`） |
| T7 改版自愈 | `<BASE_URL>/tickets?mode=v2-mutated`（页面创建工单时上报） | `state.ticket` 末条 `title='改版自愈验证单', owner='陈汐', tag='UI', mode='v2-mutated'`，且 `procedures/工单协作/创建研发工单.v<n>.json` 至少一个备份 |

## 指标口径

- 成功率：每组每任务通过 run 数 / 总 run 数。
- 端到端中位耗时：全部 run 的 `durationMs` 中位数（偶数取中间两值均值）；另给只计成功 run 的中位数。
- 平均 `reasoningTokens`：`--json` 的 `status/step_end.usage.reasoningTokens` 之和；模型未提供时记 `null`。
- 平均重试次数：每个 run 在 `<dataDir>/audit/audit-live.tsv` 新增行中 `ok=0` 的行数（工具失败步数；`pending` 不计；达到文件保留上限 40 行时标注为下界）。
- Prompt Cache 命中率：`ΣcacheReadTokens / (ΣinputTokens + ΣcacheReadTokens + ΣcacheWriteTokens)`；分母为 0 记 `null`。未命中 input 总量 = `ΣinputTokens`。
- 每步 `effort/lane/reason`：`effort` 取会话日志 `<sessionId>/session.v4.jsonl.zstd` 中 `request/header` 的 `data.header.config.reasoningEffort`（缺省 `default`，按 zstd 魔数分帧解压）；`lane/reason` 取审计新增行第 10–12 列；另统计 `model/selection` 次数与序列。
- 合并门槛：`adaptive` 相对 `follow-host` 端到端中位耗时降幅 ≥ 20%，且成功率跌幅 ≤ 2 个百分点；`fast` 组只给数据。

## 测试

`node --experimental-strip-types --disable-warning=ExperimentalWarning --test tests/evocuBenchAb.test.ts`（纯函数，不调 dsh、不起 WinForms）。

## 限制

- 只能在真实 Windows 桌面 + 已登录凭据的 VM 上跑；T3/T5 需要真实 WinForms 窗口（后台 UIA 操作）。
- headless 与桌面 GUI 的差异：没有会话选择器/面板；`agent.model.select` 仍生效（体现在 `request/header` 与 `model/selection`）。
- 每次 `--json` 调用的首步可能看不到 MCP 工具（见上），所有组同等受影响；如某个 run 仍因工具未就绪而失败，记录在 `results.json` 的 `checks`/`detail`，不剔除。
