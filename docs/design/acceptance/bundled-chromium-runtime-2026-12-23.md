# 内置 Chromium 运行时与 L3 授权架构升级验收（2026-12-23）

分支：`feat/session-container`（工作区改动，未提交） · 环境：Windows 11 专业版 x64 (10.0.26200) · Node v24.21.0 · 32 GB RAM

## 1. 结论

- 网页操作已切换到插件内置 `chromium-headless-shell` 159.0.8154.112，默认无头、独立 profile、CDP；系统 Edge/Chrome 只在 `EVOCU_BROWSER_ALLOW_SYSTEM=1` 时作为显式 fallback。
- 首次自测在内置 Chromium 下跑通，浏览器流程不再 skip；文档打开/关闭 13 项矩阵通过，无默认程序时走内置查看器并记 warning。
- L3 自测 8 项、后台不干扰前台自测 3 项通过；全量测试 984 tests / 982 pass / 0 fail / 2 skipped。

## 2. 证据文件

| 证据 | 文件 |
| --- | --- |
| 全量测试（984/982/0/2） | `docs/design/acceptance/evidence/bundled-chromium-runtime-2026-12-23/full-tests.log` |
| 定向契约/安全测试（80/80） | `docs/design/acceptance/evidence/bundled-chromium-runtime-2026-12-23/targeted-tests.log` |
| typecheck / build | `…/typecheck.log`、`…/build.log`（均 exit 0） |
| 内置运行时 verify | `…/runtime-verify.log` |
| 运行时启动 CDP smoke | `…/runtime-smoke.log` |
| page_* 本地页面 smoke | `…/browser-smoke.log` |
| L3 逻辑 smoke | `…/l3-smoke.log` |
| L3 非抢焦点通知超时实测 | `…/l3-prompt-timeout.log` |
| 真实首次自测报告与日志 | `…/real-selftest-report.json`、`…/real-selftest.log` |
| 冷启动/内存测量 | `…/runtime-measure.json` |
| 包体积 | `…/package-size.json` |
| git diff --check | `…/git-diff-check.log`（空输出） |

## 3. 本轮实测结果

### 3.1 全量测试

- `npm run typecheck` → exit 0；`npm run build` → exit 0（先删 `lib` 再 tsc）。
- `npm test` → **984 tests / 982 pass / 0 fail / 2 skipped**（2 个 skip 是原有两个需要真实环境的 live 用例，未设置 `ECU_EDGE_TEST` / `ECU_DESKTOP_TEST`，不是浏览器流程）。
- 定向 80 项：`browserRuntime` 16、`l3` 13、`browserClose` 8、`documentViewerFallback` 5、`selftest` 11、`win32UrlEscape` 10、`win32LeakGuard` 4、`desktopBrowserSteer` 2、`mcp` 1 等 → 80/80。

### 3.2 真实首次自测（`artifacts/run-real-selftest.mjs`，临时 dataDir）

| 自测项 | 状态 | 明细 |
| --- | --- | --- |
| environment | passed | win32/x64，dataDir 可写 |
| browser-local | passed | 本地 HTTP 页面 open/type/click/read/eval/shot，`#out = HELLO SELFTEST 42`，1 张截图 |
| desktop-window | passed | 13/13：left-click、double-click、right-click、scroll、drag、move、stream-input、plain-input、shortcut、open-app、close-app、open-doc、close-doc；4 张过程截图 |
| l3-auth | passed | 8/8：l3-alert、l3-timeout、l3-allow、l3-session、l3-restore、l3-audit、l3-secure、l3-snapshot |
| background-isolation | passed | 3/3：bg-env-shape、bg-env-stable、bg-overlay-static（SetWindowDisplayAffinity 0x11） |
| web-demo | skipped | 未开启 allowNetwork（可选联网项，不是浏览器流程 skip） |
| cleanup | passed | 临时 server / 窗口 / 文件清理 |
| warnings | 0 | 本机有默认文本程序，未触发内置查看器 warning；回退路径由定向测试与 `assoc` 模拟验证 |

### 3.3 运行时与体积

- 版本：`chromium-headless-shell` 159.0.8154.112 / revision 1739869 / win64；`HeadlessChrome/159.0.8154.112`，CDP 1.3。
- entry SHA-256：`3447dd83b710b350a045daa0590ad126d1923840b6907d3e19b4965982e20c41`
- archive SHA-256：`7ad3b156ffc0c19e6cb6ecb2767c00b4d97496425d1792688e1a98bed58e8ccd`
- 冷启动（hash 校验 + 启动 + /json/version）：verify 475 ms，launch 376 ms，首次 CDP 3 ms，总计 854 ms；独占 Working Set 约 161 MiB（168,652,800 bytes）。
- 包体：`npm pack --dry-run --json` = 121,142,889 bytes（约 115.5 MiB）压缩，259,239,562 bytes（约 247.2 MiB）解压。其中 `vendor/chromium/win64-159.0.8154.112` 约 254 MB（主要是 226.6 MB 的 chrome-headless-shell.exe）。
- 裁剪：仅保留 `en-US.pak` / `zh-CN.pak`，删除 hyphen-data 与 resources/accessibility；保留 `LICENSE.headless_shell`、`NOTICE.md`、SBOM 与源码获取说明。
- 许可证：项目 MIT（`LICENSE`）；内置运行时完整许可文本 `vendor/chromium/LICENSE.headless_shell`；`vendor/chromium/SBOM.json`（SPDX 2.3）与 `vendor/chromium/NOTICE.md`。

### 3.4 安全测试结果

- 内置运行时：manifest/schema 校验、入口逃出 root 拒绝、entry SHA-256 mismatch 拒绝、缺失/损坏给出 `BROWSER_RUNTIME_*` 错误码与修复建议；默认只读 independent profile；`--disable-extensions`、`--disable-sync`、`--disable-component-update`、`--disable-background-networking`、`--disable-breakpad` 等启动参数有断言；未传 `--no-sandbox`（Chromium 默认沙箱保持开启）。
- 浏览器：默认路径不调用系统浏览器查找；只有 `EVOCU_BROWSER_ALLOW_SYSTEM=1` 才报告 system fallback；`page_close` 对不存在/重复关闭幂等；下载策略 `Browser.setDownloadBehavior: deny` 由 `configureBrowserPolicy` 设置。
- L3：安全桌面/LogonUI/consent 直接 `L3_SECURE_DESKTOP`；超时 `L3_AUTH_TIMEOUT` 默认拒绝；快照失败 `L3_SNAPSHOT_FAILED`；恢复失败会进审计并在结果文案加 warning；审计 sink 抛错不影响授权；count 会话级授权有 `remaining` 扣减、durationMs 计入 `expiresAt`。
- 既有安全回归：`win32UrlEscape`（URL 参数校验/转义）、`win32LeakGuard`、`nativeLoader`（precompiled hash 校验）、`desktopBrowserSteer` 均通过。

### 3.5 第二轮完整验收矩阵（2026-12-23 补跑）

- 已补跑并记录：无 Edge/Chrome 模拟、无默认程序文档回退、低权限用户、中文路径、代理/无网络、并发任务、崩溃恢复、卸载无残留、L3 提示音超时、安装脚本生成。逐项结果与证据见 `docs/design/acceptance/acceptance-matrix-2026-12-23.md` 与同目录 `matrix-*.log`。
- 仍 **BLOCKED**（当前开发机无法提供）：全新离线 Windows 10/11 x64 虚拟机（无 VBox/Windows Sandbox/Docker daemon，且非提权）；多显示器/DPI（本机 1 屏 96 DPI）；Inno Setup 实际编译（未安装 ISCC，仅生成 `.iss`，exit 2 已给安装指引）。
- 开发机有系统 Edge/Chrome 与默认文本程序，因此“无 Edge/Chrome”“无默认程序”是环境模拟（候选路径置空 / assoc 强制空），不是真实卸载后的 VM 结论；内置流程本身 `source: bundled`。
- L3 提示音未接入既有 `foreground-sound.mjs` 的 4s/15s cue 冷却（现有 cue 是文本检测路径，L3 使用独立 `playL3Alert`）；上传上限 25 MiB 是策略常量，当前 page_* 尚无文件上传入口；这两项在 `docs/design` 中如实标为待补。
