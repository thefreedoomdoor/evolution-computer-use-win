# 多子 Agent 桌面并发实测报告（2026-11-25）

任务：G2/A2 —— 实际派出至少两个子 Agent，在同一真实桌面会话中各自操作，记录时间线、目标窗口、输入坐标与结果，判断是真正同时操作还是串行化/冲突。用户原话（m46116）：“开始测试，多子智能体，测试是否能同时操作”。

## 环境与方式
- 真实 DSH Desktop：主进程 10800，GUI http://127.0.0.1:6958，Windows 本机会话。按要求直接使用真实桌面（m43338），不启动隔离 profile，不改主 profile、正式安装路径或生产路由。
- 根会话没有直接暴露 `desktop` 工具（mcp_manager_list 仅 agentbox / calc / magpie-artifacts / minimax，无 desktop 服务）。因此用本仓库自己的 stdio MCP 服务分别启动两个独立客户端：
  `C:\Users\freezingcold\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe D:\evolution-computer-use\lib\cli.js serve --desktop background --data <每个 Agent 独立目录> --no-inbox --no-messages --no-overlay --skip-selftest`
  环境变量 `EVOLUTION_CU_NO_AUTO_INIT=1`；serverInfo 0.4.3；desktop_mode=background（只向目标窗口投递输入，不动真实鼠标、不抢焦点）。
- 两个真实子 Agent：desk-agent-1（agent-a）与 desk-agent-2（agent-b），由 subagent 同时派出，各自运行独立 worker 并只读自己的 JSONL。
- 所有时间均为本机本地时间（UTC+8）。

## 测试一：两个子 Agent 各自窗口（不同窗口并行）
| 项目 | agent-a | agent-b |
|---|---|---|
| worker-start | 22:05:16.364 | 22:05:17.398（晚 1.034s） |
| desktop open | 22:05:19.586（窗口：记事本） | 22:05:20.678（窗口：无标题 - Notepad） |
| type 1 | 20.288–20.940（652ms） | 21.379–22.032（653ms） |
| type 2 | 21.741–22.355（614ms） | 22.835–23.436（601ms） |
| type 3 | 23.156–23.756（600ms） | 24.239–24.841（602ms） |
| type 4 | 24.557–25.173（616ms） | 25.643–26.270（627ms） |
| type 5 | 25.973–26.587（614ms） | 27.071–27.686（615ms） |
| 最终窗口标题 | `*[agent-a step 1 @ 140520.288][agent - Notepad` | `*[agent-b step 1 @ 140521.379][agent - Notepad` |

- **4 段输入实际重叠**：21.741–22.032（291ms）、23.156–23.436（280ms）、24.557–24.841（284ms）、25.973–26.270（297ms），合计 1152ms。两端输入调用在时间上确实并行。
- 两个独立记事本窗口同时存在，各自只含自己的 5 行文本：agent-a 窗口 155 字符；agent-b 最终日志标题与截图均为自己的 5 行。无对方文本串入。
- 结论：**不同窗口可以真正同时操作，且彼此隔离**，符合 R9 对“不同窗口证实隔离后才并行”的方向。
- 输入类型：本次全部是键盘文本注入（desktop type），没有鼠标事件，因此没有 x/y 鼠标坐标可记录；鼠标点击并发未测。

## 测试二：补充——两个独立服务选中同一窗口（同窗口冲突）
- 两个独立服务都在 22:08:56.2 选择“notepad”，日志显示它们看到并避开了另一个记事本窗口，最终都附着到同一个 `*[agent-b step 1 ...]` 窗口。
- 两者几乎同时调用 type：shared-a 22:08:57.223–57.950（727ms），shared-b 22:08:57.226–57.958（732ms），各写入 300 个 A / 300 个 B。
- UI Automation 直接读出的共享窗口文本（777 字符，节选）：`[sshhaarreedd--ba]]  BABABABABABAABABABABAB...`
- 精确统计：A 恰好 300 个、B 恰好 300 个，共 **599 个 A/B 连续段**，首段为 B1,A1,B1,A1…，即绝大多数相邻字符都在 A/B 之间切换。
- 结论：**同一窗口的并发输入没有窗口级串行化，发生逐字符交错**。这是冲突，违反 R9“同一窗口按到达顺序串行”和 R11“不得退化为全局无锁交错输入”。当前实现是每个 Agent 独立进程，跨进程没有共享的 hwnd 级锁/仲裁器；要满足 R9/R11，需要增加按窗口 hwnd 的全局仲裁（同一窗口排队，拿到锁才注入整段输入），或把桌面输入收敛到单一服务进程统一排队。

## 焦点与安全
- 测试结束时的前台窗口是 `Slay the Spire 2`（pid 2684），不是测试记事本；后台模式没有把记事本抢到前台。

## 证据文件
- `agent-a.jsonl` / `agent-b.jsonl`：两个子 Agent 的完整时间线与每段输入耗时、返回文本。
- `agent-a-final.png` / `agent-b-final.png`：各自窗口最终截图（各 5 行自己的文本）。
- `shared-a.jsonl` / `shared-b.jsonl` / `shared-a-final.png` / `shared-b-final.png`：同窗口测试日志与截图。
- `uia-same-window.txt`：UI Automation 读出的共享窗口文本与前台窗口信息。
- `overlap.json`：测试一输入区间的机器可读重叠分析。

![agent-a 最终窗口](agent-a-final.png)

![agent-b 最终窗口](agent-b-final.png)

![同窗口交错截图](shared-a-final.png)

## 未验证 / 限制
- 未测鼠标点击的并发坐标；本轮输入全部是键盘文本。
- 未测混合 DPI、多显示器、负坐标的实际点击映射。
- 未测嵌套孙 Agent 的并发（另属 R13 的 P1 验收范围）。
- 同窗口串行化目前**不成立**，这是本轮最重要的风险发现；在修复并加测试前，不应把“多 Agent 可安全并发操作”作为已交付结论。
