# DSH agent 前后对比基准（M0–M4）

同一台机、同一固定任务、同一提示词，在 **改前** 与 **改后** 各用 DSH agent 跑一次，记录关键指标并出对比图。
任务与提示词见 [`TASK_PROMPT.md`](TASK_PROMPT.md)，两轮必须**逐字相同**。

> **ECU Demo 用绝对路径启动**：DSH 工作区不是本仓库根目录（可能是 `D:\test`），提示词里用的是
> `D:\evolution-computer-use\demo\desktop-demo.ps1`（demo/ 被 .gitignore 忽略，切换版本时不消失）。
> 每轮开跑前先点「重置」，保证 点击=0、文本为空，两轮起点一致。

- 改前：commit `6200a6b`（M0–M4 之前）
- 改后：commit `eb7eadf`（M0–M4 + 审计实时缩略之后）

## 跑一轮的步骤

1. 切到目标版本并重建，然后**完整重开 DSH**（不是刷新页面）：
   ```bash
   git stash -u 2>/dev/null || true        # 确保工作树干净
   git checkout 6200a6b                     # 改前；改后则 git checkout eb7eadf
   npm run build
   ```
   完整关闭并重开 DSH（让它加载新 `lib/`；helper 的 C# 从 `src/` 直接读）。
2. 在 DSH 里把「桌面模式」设为 **后台**。
3. 把 `TASK_PROMPT.md` 的提示词**原样**发给 DSH，计时从发送开始到它报告结束（秒表或 DSH 显示的用时）。
4. 按提示词要求的格式回报；对照下面的字段填进 `result.<版本>.json`。
5. 两轮都跑完后回到工作分支并重建：
   ```bash
   git checkout feat/faster-reaction
   npm run build
   ```
6. 出图：
   ```bash
   node bench/dsh-agent/render.mjs
   # 生成 bench/dsh-agent/compare.svg
   ```
   需要 PNG（便于贴图）时，用 Edge 无头把 SVG 截成图：
   ```bash
   "/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe" --headless=new --disable-gpu \
     --screenshot="D:\\evolution-computer-use\\bench\\dsh-agent\\compare.png" --window-size=920,460 \
     "file:///D:/evolution-computer-use/bench/dsh-agent/compare.svg"
   ```

## 本仓库已跑出的结果（2026-12-13）

| 版本 | 完成 | 耗时 | 步数 | 附图步数 | 错误/重试 |
| --- | --- | --- | --- | --- | --- |
| 改前 `6200a6b` | ✓ | 521s | 7 | 8 | 4 |
| 改后 `eb7eadf` | ✓ | 507s | 7 | **4** | 6 |

结论：两轮都完成；最确定的收益是**附图从 8 降到 4（−50%）**（uia 从每步截图改为文字）；墙钟时间单次几乎持平（都被一次约 2 分钟的 `uia select` 拖长），错误数受环境偶发影响，在单次样本噪声内。图见 `compare.svg` / `compare.png`。

> 说明：改前 / 改后切换会动工作树，跑完务必切回 `feat/faster-reaction` 并 `npm run build`；本基准不改产品逻辑，只记录。
> 受模型能力与余额影响，两轮结果有随机性；为公平，两轮用同一模型、同一会话设置、同一提示词。

## 要填的字段（`result.before.json` / `result.after.json`）

| 字段 | 含义 |
| --- | --- |
| `completion` | `"pass"` / `"fail"`：输入框两行文字、勾选=on、列表选中项目三、点击=1 是否都对 |
| `seconds` | 从发提示词到 DSH 报告结束的墙上时间（秒） |
| `steps` | 一共几步 desktop 动作（含重试） |
| `screenshots` | 有几步的结果**附带了截图**（perception 成本代理） |
| `errors` | 失败 / 无效 / 重试的次数 |
| `notes` | 一两句现场情况（可选） |

## 完成判据

输入框内容为两行 `对比测试` / `第二行`；「勾选试试」为选中；「ECU 列表」选中「项目三」；计数 `点击=1`；最后 `uia getText` 读回与输入一致。任一不满足即 `fail`。
