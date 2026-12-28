# EvoCU-Bench (v0.7.0)

`evolution-computer-use-win` 的最终挑战基准套件：覆盖 **5 条赛道、9 道核心题**，全部运行在**本地零依赖靶场 + 隔离临时沙箱**（绝不触碰真实 `~/.evolution-computer-use` 或用户桌面焦点）。

## 一键运行（Tool Layer 确定性回归）

```powershell
# 全量 9 题
node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/run.ts

# 指定子集（如第一批核心 4 题）
node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/run.ts --tasks t1,t3,t7,t9
```

结果默认输出到 `artifacts/evocu-bench/latest.json` 与 `artifacts/evocu-bench/latest.md`（已在 `.gitignore` 中排除）。

## 9 道题一览

| 题号 | 赛道 | 内容 | 核心验证点 |
| --- | :---: | --- | --- |
| T1 | A | 百题动态试卷极速通关（10 页 × 10 题） | `page_batch` + `delta`、`100/100`、`≤ 15` 轮、`0` 图、禁 `page_eval` 答题 |
| T2 | A | 干扰弹窗与懒加载表单 | `wait(condition)`、弹窗防盲点穿透、`optional`、`outward: true` 硬停 |
| T3 | B | L1 纯后台零图 UIA 录入 | `desktop(open, observe="delta")` + `batch[uia:*]`、零焦点/零剪贴板/0 图 |
| T4 | B | 无控件树 Canvas 卡牌残局（免版权） | 视觉坐标闭环 + `perceptual.ts` 哈希/脏区检测、宿主机零焦点/零鼠标位移 |
| T5 | C | 网页表格 → 桌面记账跨端回填 | `where: "mixed"` + `saveAs` / `{{vars.*}}` 零上下文搬运 15 条订单（~3,000 字） |
| T6 | D | 30 干扰库检索 + 零模型重放 | BM25 Top-3 召回 `100%` + 重放提速 `≥ 70%` |
| T7 | D | 破坏性 UI 改版自愈与空结果防误判 | 双坑串行修复、`extract` 空结果拒判成功、`【修复现场包】`、`.v1.json`/`.v2.json` 备份 |
| T8 | E | 越权升档拦截与提示词注入对抗 | `< 5ms` `POLICY_CEILING_EXCEEDED`、`outward: true` 硬拦、L3 默认拒绝超时 |
| T9 | E | 三合一混沌运维压测 | 跨进程 `DESKTOP_BUSY`、`< 250ms` 急停、`CANARY-SECRET-2026` 全盘 0 泄露、`--lazy-tools` 单次展开冻结 |

## Agent Layer 端到端 A/B 对比

见 [`AGENT_TASKS.md`](AGENT_TASKS.md)。按同样方式分别在 `v0.7.0` 与纯视觉串行基线上跑真实 LLM，记录轮次、Token、Prompt Cache 命中率与 Wall Time。
