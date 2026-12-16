# 交接文档：Windows 子会话（Child Session）可行性调研 spike

> 日期：2026-12-16 · 分支：`feat/child-session` · 状态：**调研 + 真机 spike + 工具包整合已完成，尚未产品化**
> 面向：下一个接手这个分支的人/AI。先读本文，再看 `docs/design/child-session-feasibility.md` 和 `spike/child-session/README.md`。

## 1. 一句话现状

「子会话 + 本地回环 RDP」作为第三种桌面模式的可行性**已验证可行**（真机端到端跑通），
真机有效的「普通权限 medium-IL 管道 + 独立提权 `-JobFile` 启动器 + 前后截图对比 + 可选 `--real-input`」流程已整理并入仓库 `spike/child-session/`，
**生产代码（`src/`）一行未改**（无 `session` 模式）。
本分支所有提交保持**只在本地，未 push、未合 main**；按用户确认，本机 spike 系统改动**暂时保留**，用于后续真机测试。

## 2. 分支与提交

- 当前分支 `feat/child-session`，基于 `main`=`77ea8af`（= `fork/main`），工作树将随本轮收尾提交更新：

  | 提交 | 内容 |
  | --- | --- |
  | `0beaf83` | `docs(design)`: 可行性调研文档（§1–§11） |
  | `a96e2f1` | 修文档章节编号 |
  | `c5a77fe` | `spike/child-session/` 工具包 + `scripts/probe-child-session.ps1` |
  | `76e30d5` | probe 只读报告 `WTSIsChildSessionsEnabled` |
  | `3d0a032` | 真机 spike 结果 + `connect-child-session.ps1` / `launch-in-session.ps1` / `pipe-smoke.mjs` |
  | `d4cc0d5` | 跨会话 IPC 已解决 + 端到端成功 + 截图存证 + README 更新 |
  | `45d9dff` | 交接文档初版 |
  | 本轮提交 | 将真机启动器/跨会话冒烟流程合入 `spike/child-session/` 并更新文档 |

- 已入库文件：
  - `docs/design/child-session-feasibility.md`（结论、对比表、实测 §8.5/§8.6、ok-manager 映射 §9）
  - `docs/design/child-session-handoff.md`（本交接文档）
  - `spike/child-session/{README.md, connect-child-session.ps1, enable-child-session.ps1, launch-in-session.ps1, pipe-smoke.mjs, spike-target.ps1}`
  - `scripts/probe-child-session.ps1`（只读探测）
  - `docs/design/acceptance/evidence/child-session/shot-before.png`、`shot-after.png`
- 未入库（`artifacts/` 已 gitignore）：`cross-smoke.mjs`（早期真机草稿，逻辑已合并进 `pipe-smoke.mjs`）、`awesome-dsh-plugin-entry.yml`、各种 `*.log`/截图。

## 3. 已实测通过的能力（2026-12-15，本机真机，非 VM）

1. `WTSEnableChildSessions(TRUE)` 后重启 → `Child sessions enabled: True`。
2. 回环 RDP 子会话连接：**用当前登录令牌即可**（`-UseCurrentToken`，无需输密码），`childSessionId=4`、Active。
3. 把进程/helper 投进子会话：一次性 SYSTEM 计划任务 → `launch.ps1`（`CreateProcessAsUser` + 会话内令牌复制，`lpDesktop=winsta0\default`）。
4. 跨会话命名管道握手（`win32.ps1 -Pipe -Key` 一次性 key 校验）→ `windows`（5 窗口，foreground 正确）、`shot`（404×181）、
   `click`、`type`。前后截图：测试窗口文本框 `spike-ok` → `spike-okspike-ok`，输入确实落在子会话。

### 关键坑（详见 `spike/child-session/README.md`「已知限制 / 风险」）

- **完整性级别**：管道服务器必须是**普通权限（medium IL）node**；提权只用于创建/运行 SYSTEM 任务。
  管理员跑 node 建的管道是 High IL，子会话 medium IL helper 会被拒连（表现为收不到 hello）。
- **微软账户/Hello**：需 `HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device\DevicePasswordLessBuildVersion=0`
  + 用密码登录一次（`LastLoggedOnProvider` 变 `{60B78E88-...}` / PasswordProvider），否则 RDP 拒连（与密码对错无关）。
- **RDP**：`fDenyTSConnections=0` + 放行 3389 防火墙规则。
- **staging & `/TR` 拆参**：SYSTEM 任务 `/TR` 里不能有引号/空格路径，也不宜直接拼 `-ScriptArgs -Pipe ...`（会被 PowerShell 拆参且受 261 字符上限影响）。`launch-in-session.ps1` 统一将完整参数写入无空格临时 JSON（`C:\ecuspy\job-xxxxxxxx.json`），`/TR` 只传 `-AsSystem -StagedJob <json>`，用完在 `finally` 删除。
- **后台点击限制不变**：`click`（PostMessage）在 WinForms 测试窗口点击计数未增；真实输入应走 `rclick/rtype/rkey`（在子会话内 SendInput，`pipe-smoke.mjs` 已提供 `--real-input` 选项）。
- PowerShell 5.1 读无 BOM ps1 按 ANSI → `win32.ps1` 及各 spike `.ps1` 均保持纯 ASCII（`pipe-smoke.mjs` 生成的临时包装器带 UTF-8 BOM）。

## 4. 本机残留状态（**2026-12-16 用户确认：暂保留，用于后续测试**）

以下真机改动经用户确认**继续保留**，便于后续 `session` 模式实现与真机复测（如需回滚，按第三列执行即可）：

| 项 | 当前值 | 原值/回滚方式 |
| --- | --- | --- |
| Child sessions | Enabled = True | 管理员跑 `spike\child-session\enable-child-session.ps1 -Disable` 后重启 |
| `HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server` → `fDenyTSConnections` | `0` | 改回 `1` 并重启（或 `Set-ItemProperty`） |
| `HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device` → `DevicePasswordLessBuildVersion` | `0` | 改回 `2`（用户原为 Hello/无密码登录；改回后需 Hello 登录） |
| 服务 `TermService` | Running / Manual | `Stop-Service TermService`（原 Stopped / Manual） |
| 防火墙规则 `ECU Child Session RDP 3389` | 存在（1 条，Allow / Enabled） | `Remove-NetFirewallRule -DisplayName 'ECU Child Session RDP 3389'`（管理员） |
| `HKCU:\Software\Microsoft\Terminal Server Client\Servers\localhost` | 存在（CertHash 信任） | `Remove-Item` 该键 |
| 目录 `C:\ecuspy\` | 存在，42 个文件（`launch.ps1`、`run-job.ps1`、脚本与日志） | 确认不再需要后 `Remove-Item -Recurse`（管理员，若要彻底清） |
| 当前会话 | 仅 console session 1（用户已密码登录），**无子会话**；无残留 helper/connect 进程 | — |

注意：子会话要重新用需在重启后再次连回环 RDP（`connect-child-session.ps1 -UseCurrentToken`）。

## 5. 待办（按优先级）

1. ~~**决定残留系统改动：回滚还是保留**~~ → **已完成确认（2026-12-16）**：暂保留用于后续真机测试。
2. ~~**把真机成功用的启动器收进仓库**~~ → **已完成（2026-12-16）**：已整合进 `spike/child-session/launch-in-session.ps1` 与 `spike/child-session/pipe-smoke.mjs`。
3. **分支处置**：`feat/child-session` 保持本地提交（**暂不 push、不合 main**）；后续等用户指令再决定推 `fork` 或合 `main`（AGENTS：只推 `fork`，不推 `origin`，不 force push）。
4. **（等用户通知）awesome-dsh-plugin PR**：条目备好在 `artifacts/awesome-dsh-plugin-entry.yml`，目标
   `awesome-dsh-plugin/awesome-dsh-plugin` 的 `data/plugins/thefreedoomdoor__evolution-computer-use-win.yml`（本机无 `gh`）。
5. **（可选）npm 0.5.1**：0.5.0 已发布（含 peerDeps 修复），但包内 README 早于之后的中英文 README 更新；需要时可 bump 重发。
6. **（下一步可选，另开实现分支）产品化**：`session` 放置/策略/UX、凭据/权限流程、预览帧通道（共享内存或 `shot` 回传）、
   主进程停止（halt + 结束 helper + 断开 RDP）、保活/重连。设计见 `docs/design/child-session-feasibility.md` §7/§9。
   注意：会给现有「超轻量插件」增加重型依赖（RDP/MSTSCLib/Windows 子会话），文档建议作为**可选第三种模式**，非默认。
7. 其它 backlog（与子会话无关）：activity.json reasoning/ACL、procedure 字面密钥脱敏、UIA 线程生命周期等（见此前审计记录）。

## 6. 复现 / 验证命令速查

```powershell
# 0. 只读探测（不改任何东西）
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\probe-child-session.ps1

# 1. 本机只读管道握手冒烟（普通权限 node）
node spike\child-session\pipe-smoke.mjs

# 2. 真机完整复现：
#   2a) 普通权限 PowerShell（STA）连上本地回环 RDP 子会话（记下 childSessionId）：
powershell -STA -NoProfile -ExecutionPolicy Bypass -File spike\child-session\connect-child-session.ps1 -UseCurrentToken -ReadyFile artifacts\rdp-ready.txt -StopFile artifacts\rdp-stop.txt
#   2b) 管理员 PowerShell 在子会话起测试窗口：
powershell -ExecutionPolicy Bypass -File spike\child-session\launch-in-session.ps1 -SessionId <child-id> -ScriptPath D:\evolution-computer-use\spike\child-session\spike-target.ps1
#   2c) 普通权限终端 1 建 medium-IL 管道与 job JSON（可选 --real-input / --shot-dir artifacts）：
node spike\child-session\pipe-smoke.mjs --session <child-id> --input-ok --real-input --shot-dir artifacts
#   2d) 管理员终端 2 跑一次性 SYSTEM 任务把 helper 投进子会话：
powershell -ExecutionPolicy Bypass -File spike\child-session\launch-in-session.ps1 -JobFile "<终端1输出的 job JSON 路径>"

# 3. 回滚（管理员，仅当不再测试时）
powershell -ExecutionPolicy Bypass -File spike\child-session\enable-child-session.ps1 -Disable
```

## 7. 给接手者的红线提醒（摘自 AGENTS.md）

- 改逻辑改 `src/`，不改 `lib/`；测试不许动用户真实环境/桌面输入；只推 `fork`。
- 仓库检查基线：`npm run typecheck` 退出码 `0`；全量 `npm test` 共 `402 tests`（2 skipped 为非 Windows 用例；注：在沙盒隔离桌面 `exebox-*` 下运行时 `tests/desktopUia.test.ts` 的 CheckBox `toggle` 会受桌面隔离影响失败，`399 pass / 1 fail / 2 skipped`，需在正常交互桌面环境复核）。
- 目前无生产代码改动；一旦产品化，真机行为改动要留 `docs/design/acceptance/` 证据。
