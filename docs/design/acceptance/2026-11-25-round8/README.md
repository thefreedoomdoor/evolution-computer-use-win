# 第 8 轮严格多 Agent 身份 P1 — 验收归档

- 日期：2026-11-25
- 结果：**pass**（5/5 检查通过）
- 环境：真实隔离 DSH Desktop 0.2.2-rc.5，DSH_HOME 与 --user-data-dir 均位于临时 kit，未使用主 profile / 正式安装路径 / 生产路由
- 实例：childPid 7556，backendPid 22636，唯一回环监听 127.0.0.1:4837；启动 12:30:18Z，注册 12:30:22Z，报告 12:30:21.995Z–12:30:30.979Z
- 清理：用户确认后由 `stop.ps1` 停止，状态 stopped，停止时间 12:35:33Z；端口 4837 与两个进程均已释放。原始临时 kit 在归档完成后删除。

## 归档内容

| 文件 | 内容 |
| --- | --- |
| `accept-report.json` | 第二轮严格验收报告，status=pass，含 5/5 checks 与根/子/孙 Agent ID |
| `identity.jsonl` | 4 条原生探针身份证据（callerOrdinal 2/3/4/5，rootOrdinal 1，所有 rootId 相同） |
| `round1-accept-report.json` | 首轮失败报告，唯一未过项 nested-grandchild-verified（maxDepth=1） |
| `round1-identity.jsonl` | 首轮 3 个直接子的身份证据 |
| `launch-record.json` | 启动/注册/验收/停止记录，含唯一注册回执与 acceptanceChecks |
| `logs/*.log` | 两轮启动日志（日志证据已清理）；所有 `token=` 值已替换为 `token=<redacted>` |
| `scripts/` | 本次使用的 launch.ps1 / stop.ps1 / verify.ps1 / cordis-smoke.cjs 副本 |
| `SHA256SUMS.txt` | 本目录文件的 SHA256 清单 |

## 身份结果

- 根：`f9c0468e-f4ea-4dc4-a967-5b630076b63a`，origin=null、delegationDepth=0、parentSession=null、live=true。
- 直接子：`agent-alpha` `d8a9f5c0-233b-49a7-a2b5-7a69c94b9458`、`agent-beta` `d789885b-e15f-4ec0-8918-d1e2dca42aaa`、`agent-gamma` `7751c4c1-93ce-42f4-b53c-4c3424a87d5f`，均 depth=1、origin=subagent、verdict=verified、rootIsCaller=false。
- 嵌套孙：`agent-delta` `70e70db8-2bd0-4610-8e4c-7fb39cb4632c`，delegationDepth=2、parentSession=agent-gamma、verdict=verified。
- 检查项：root-is-top-level、two-direct-children（实为 3 个直接子）、direct-children-verified、nested-grandchild-verified、all-calls-share-root 全部通过。

## 边界

本归档只证明原生工具在真实根/子/孙 Agent 调用路径可见，且 `exec.agent` 已通过 `agents.get(id) === caller` 与实时 `subagents.rootOf(caller)` 核对。不证明生产桌面工具逐请求绑定 caller、窗口级输入仲裁、指针常驻与回收、审批/取消/结果投影；这些仍未验收。
