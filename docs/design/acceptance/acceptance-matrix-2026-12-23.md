# 完整验收矩阵（2026-12-23，第二轮补跑）

> 追加（同日）：已在用户提供的 Windows 11 虚拟机补跑，结果与 caveat 见 [acceptance-matrix-win11-vm-2026-12-23.md](./acceptance-matrix-win11-vm-2026-12-23.md)。


对象：evolution-computer-use-win 内置 Chromium 运行时 + L3 授权架构升级。
主机：Windows 11 专业版 x64 (10.0.26200)，Node v24.21.0，普通非提权用户（Medium integrity），单屏 2560×1440 @96 DPI。
证据目录：`docs/design/acceptance/evidence/bundled-chromium-runtime-2026-12-23/`。

## 1. 矩阵结果

| 验收项 | 结果 | 运行方式与证据 |
| --- | --- | --- |
| 全量自动化测试 | **PASS** | `npm test` → 984 tests / 982 pass / 0 fail / 2 skipped；`full-tests.log` |
| 定向契约/安全测试 | **PASS** | 80/80；`targeted-tests.log` |
| typecheck / build | **PASS** | exit 0；`typecheck.log`、`build.log` |
| 内置 Chromium page_* 本地页面 | **PASS** | `matrix-base.log`：open/wait/type/click/eval/shot，`#out = MATRIX OK`，source=bundled，159.0.8154.112 |
| 无 Edge/Chrome（模拟） | **PASS（模拟）** | `matrix-no-system-lookup.log`：系统候选路径全指向 `C:\__no_system_browser__`，`findBrowser()`=null；`matrix-no-system-browser.log` 仍用 source=bundled 完成全部 page_*（本机真实系统浏览器未卸载，属环境模拟） |
| 无默认程序文档打开/关闭 | **PASS（模拟）** | `matrix-document-viewer-fallback.log`：强制 assoc 空 → 插件内置查看器打开 → warning 原文 → close 成功，文件为中文路径；`hasShot=true` |
| 低权限/普通用户 | **PASS** | `matrix-environment.log`：elevated=False、Medium integrity；同一用户下全量测试与真实 selftest 通过 |
| 中文路径 | **PASS** | `matrix-chinese-path.log`：profile 位于 `…\中文路径\浏览器配置`；page_* 返回 MATRIX OK |
| 代理/无网络 | **PASS** | `matrix-proxy-offline.log`：`EVOCU_BROWSER_PROXY=http://127.0.0.1:9` 死代理下 127.0.0.1 本地页面仍通过（bypass list 生效）；selftest allowNetwork=false |
| 并发任务 | **PASS** | `matrix-concurrency.log`：两个独立 profile 的浏览器并发跑本地页，均返回 Concurrent |
| 崩溃恢复 | **PASS** | `matrix-crash-recovery.log`：kill 首个 chrome-headless-shell 进程树后，同 profile 自动重启新 PID（30208→37572）并完成下一页 |
| 卸载无残留（合成数据目录） | **PASS** | `matrix-uninstall-cleanup.log`：-Apply 后 browser、browser-cache、chromium-cache、evocu-l3、ecusl-test 删除；procedures/audit 保留；exit 0 |
| L3 非抢焦点通知/超时 | **PASS** | `l3-prompt-timeout.log`：真实脚本 500ms → `L3_AUTH_TIMEOUT`；`l3-auth` 自测 8/8；`l3-smoke.log` |
| 后台不干扰前台 | **PASS** | 真实 selftest `background-isolation` 3/3（env 快照前后一致 + 浮层 0x11 静态检查）；`real-selftest-report.json` |
| 真实首次自测 13 项矩阵 | **PASS** | `real-selftest.log`：desktop-window 13/13，browser-local passed，warnings 0 |
| 安装脚本生成 | **PASS（仅生成）** | `matrix-installer-generate.log`：`build-installer.ps1 -GenerateOnly` 生成 `evolution-computer-use-win-0.5.0.iss` (2120 B) |
| 安装包实际编译 | **BLOCKED** | `matrix-installer-no-iscc.log`：机器无 Inno Setup，exit 2 并给出 winget/下载指引；需装 Inno 后复跑 |
| 全新离线 Windows 10/11 x64 VM | **BLOCKED** | `matrix-environment.log`：本机无 VBox/Hyper-V/Windows Sandbox（非提权无法查 feature，WindowsSandbox.exe 不存在），Docker daemon 未运行；无法在本机创建全新 VM，需在发布验收 VM 补跑 |
| 多显示器/DPI | **BLOCKED** | `matrix-environment.log`：本机 1 屏 96 DPI；需在多屏/缩放环境补跑（不能伪造通过） |

## 2. 矩阵脚本（均不修改用户真实数据）

- `artifacts/matrix-browser.mjs`：通用 page_* smoke（profile 参数）。
- `artifacts/matrix-no-system-lookup.mjs`：系统浏览器候选为空验证。
- `artifacts/matrix-concurrency.mjs`、`artifacts/matrix-crash-recovery.mjs`、`artifacts/matrix-doc-viewer.mjs`。
- 所有矩阵使用临时 profile / 合成 dataDir；退出即 cleanup。

## 3. 结论

可自动化的本机验收项全部通过；未通过项不是代码失败，而是当前开发机无法提供全新 Windows VM 与多显示器/DPI 环境。发布前需在对应环境补跑并将证据补进来。
