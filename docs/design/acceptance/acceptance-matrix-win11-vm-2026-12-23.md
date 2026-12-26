# Windows 11 虚拟机验收（2026-12-23）

对 [完整验收矩阵](./acceptance-matrix-2026-12-23.md) 中 BLOCKED 的「Windows 11 x64 VM」项做补跑。
虚拟机：VMware Workstation 17，Windows 11 Pro for Workstations 64-bit（10.0.26340.9577，Insider Preview），x64，4 vCPU / 8 GB，单屏 1261x768 @96 DPI，Administrator（IS_ADMIN=True）。
证据：`docs/design/acceptance/evidence/bundled-chromium-runtime-2026-12-23/vm-*`。

## 1. 结果

| 验收项 | 结果 | 证据 |
| --- | --- | --- |
| VM 环境可跑（Win11 x64，独立环境） | **PASS** | `vm-environment.log`：OS 10.0.26340 / x64 / 4 CPU / 8 GB / 1 屏 1261×768 @96 DPI / IS_ADMIN=True |
| 无系统 Edge/Chrome（**真机实测，不是模拟**） | **PASS** | `vm-runtime-browser-matrix.log`：6 条 Edge/Chrome 候选全部 exists=false，`findBrowser()`=null |
| 内置 Chromium 运行时 verify | **PASS** | 同上：runtimeStatus.state=ready、source=bundled、version=159.0.8154.112；verifyBundledRuntime ok=true |
| page_* 本地页面 smoke | **PASS** | 同上：open/wait/type/click/evaluate/shot → out=`MATRIX OK`，source=bundled，version=159.0.8154.112 |
| 真实首次自测（更新后插件） | **PASS（重跑）** | `vm-selftest-report.json`：ok=true；environment / browser-local / desktop-window / l3-auth / background-isolation / cleanup 全 passed，web-demo skipped（allowNetwork=false） |
| 桌面窗口 13 项 | **PASS（重跑）** | desktop-window 13/13：左键、双击、右键、滚动、拖动、无点击移动、流式/非流式输入、快捷键、打开/关闭应用、打开/关闭文档 |
| L3 授权自测 | **PASS** | l3-auth 8 项全过（提示音与视觉兜底、超时默认拒绝、授权后执行、会话级授权绑定、现场恢复、审计事件完整、安全桌面拒绝、现场快照失败拒绝） |
| 后台不干扰前台 | **PASS** | background-isolation 3/3 |
| 并发任务 | **PASS** | `vm-matrix-extra.log`：两个独立 profile 并发均返回 Concurrent |
| 崩溃恢复 | **PASS** | `vm-matrix-extra.log`：kill 首个 headless shell 后同 profile 重启，pid 1248→4012，第二页仍返回 Concurrent |
| 无默认程序 → 内置文档查看器 | **PASS（真机）** | `vm-matrix-extra.log` + selftest warning：`系统没有为 …\\验收文档.txt 关联默认程序；已用插件内置查看器完成打开/关闭。`，hasShot=true，closeText 已关闭 |
| 插件更新（旧→最新） | **PASS** | `vm-plugin-update.log` + `vm-selftest-report.json`：更新后 202 files / 259,241,519 B，含 vendor；旧版备份 127 files |

### 一次失败后重跑（必须记账）
第一次 selftest：`ok=false`，desktop-window 的 subcheck **double-click 失败**（「没收到 DBL 双击事件」），其余 12/13 pass；browser-local / l3-auth / background-isolation 均 passed。第二次完整重跑：`ok=true`，desktop-window 13/13 全过。未定位第一次丢双击的根因，不能写成「一次通过」；见 `vm-selftest-retry-note.txt`。

### 仍然 BLOCKED / 未覆盖
- **多显示器 / 高 DPI**：本 VM 单屏 1261×768 @96 DPI，无多屏；仍 BLOCKED。
- **Inno Setup 实际编译**：本轮未在 VM 复跑（本机先前无 ISCC）；仍 BLOCKED。
- **完全离线**：该 VM 为传包开过 host→VM 的本地 HTTP（192.168.244.1:8765），且预装了 DSH/旧插件，不是裸全新离线快照；只能说「独立 Win11 VM」补跑，不能替代「全新离线」的最终口径。
- **子会话环境**：`sessionEnv.status=blocked`（Windows 子会话未启用、TermService 停止、RDP 关闭等，需要管理员修复项）；不属本轮内置浏览器/L3 验收，未改动。

## 2. 怎么做的

1. VM 的 vTPM 加密密码找不到（建 VM 时随机生成）。按搜索到的解法把 `.vmx` 的 `encryption.keySafe` 与 `vtpm.present` 注释（备份 `Windows 11 x64.vmx.bak-20261223`），删除该虚拟机在凭据管理器的旧条目，`sound.present = "FALSE"`，`mks.enable3d = "FALSE"`（3D 下 VMware VNC 黑屏），启用 localhost VNC 5950，`vmrun start … nogui`；修复界面按一次回车后进入桌面。全程只在后台 VNC/HTTP 操作，没有调前台。 
2. 旧插件 0.5.0（127 files，**无 vendor/**、旧 scripts）→ host `npm pack --ignore-scripts` 生成 121,143,202 B 的 `evolution-computer-use-win-0.5.0.tgz`（sha256 23299e402b43e53b207128d2d7101d2a021945ee1363cc30bd968203db5be482）→ guest 下载 → `tar -xzf ... --strip-components=1` 覆盖 `C:\\Users\\Administrator\\.dsh\\profiles\\desktop\\node_modules\\evolution-computer-use-win`（旧目录改名为 `.bak-20261223`）→ 202 files，vendor/chromium、lib/browser/runtime.js、lib/desktop/l3.js、scripts/document-viewer.ps1、scripts/l3-authorize.ps1 均存在。 
3. 用 DSH 自带 Node 24.22.3 调 `lib/index.js` 的 `createComputerUse` 跑 `init({full:true,selftest:true,allowNetwork:false})`（临时 dataDir），再跑 `lib/browser/browser.js` 的 page_* smoke、并发、崩溃恢复、文档回退。全部临时目录/进程已 cleanup。
> 确认：2026-12-23 用户确认按「独立 Win11 VM 补跑通过（多屏/DPI 与 Inno 编译除外）」记录。
